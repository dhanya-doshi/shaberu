/**
 * Main-thread client for the OCR Web Worker (Batch 18).
 *
 * Owns the worker session: ONE worker is spawned lazily and reused
 * sequentially across a whole batch (every page of a scanned PDF / photo
 * set). Every request is raced against a hard timeout via
 * `raceWithTimeout` — a failed language download can never leave the UI
 * pending forever: on timeout/cancel/error the worker is TERMINATED and the
 * next `recognize` recreates it cleanly (test group 4: the pending guard).
 *
 * The worker factory is injectable so unit tests run the exact same
 * session/timeout/cancel logic against a fake worker in node.
 */

import { type OcrEngineResult, type OcrStage } from "./ocr-engine";

/** Structural subset of `Worker` this client needs (test-injectable). */
export interface OcrWorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(
    type: "message",
    listener: (event: { data: unknown }) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: { data: unknown }) => void,
  ): void;
}

export interface OcrRecognizeInput {
  /** Encoded page image (PNG blob) from the main-thread preprocessor. */
  blob: Blob;
  width: number;
  height: number;
  language: string;
}

export interface OcrClientOptions {
  /** Production spawns the bundled worker; tests inject a fake. */
  workerFactory?: () => OcrWorkerLike;
  /** Guard for a hung `createWorker()` (language download stall). */
  initTimeoutMs?: number;
  /** Hard per-page budget. */
  pageTimeoutMs?: number;
  onProgress?: (stage: OcrStage, progress: number) => void;
}

export interface OcrClient {
  recognize(
    input: OcrRecognizeInput,
    signal?: AbortSignal,
  ): Promise<OcrEngineResult>;
  /** Cancel the in-flight page (and terminate for a clean recreation). */
  cancel(): void;
  dispose(): Promise<void>;
}

/** Default budgets: generous (first run downloads a language pack) but hard. */
export const OCR_INIT_TIMEOUT_MS = 120_000;
export const OCR_PAGE_TIMEOUT_MS = 150_000;

interface PendingRequest {
  resolve: (value: OcrEngineResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  onTimeout: () => void;
}

class OcrCancelledError extends Error {
  constructor() {
    super("OCR request was cancelled.");
    this.name = "OcrCancelledError";
  }
}

export function isOcrCancelled(error: unknown): boolean {
  return (
    error instanceof OcrCancelledError ||
    (error instanceof Error &&
      (error.name === "AbortError" ||
        /cancel|abort/i.test(error.message)))
  );
}

function defaultWorkerFactory(): OcrWorkerLike {
  return new Worker(
    new URL("../src/workers/ocrWorker.ts", import.meta.url),
  ) as unknown as OcrWorkerLike;
}

export function createOcrClient(options: OcrClientOptions = {}): OcrClient {
  const workerFactory = options.workerFactory ?? defaultWorkerFactory;
  const initTimeoutMs = Math.max(
    Number(options.initTimeoutMs) || OCR_INIT_TIMEOUT_MS,
    1,
  );
  const pageTimeoutMs = Math.max(
    Number(options.pageTimeoutMs) || OCR_PAGE_TIMEOUT_MS,
    1,
  );

  let worker: OcrWorkerLike | null = null;
  let workerListener: ((event: { data: unknown }) => void) | null = null;
  /** True once one request has completed — flips the budget from the
   *  (generous) init guard to the hard per-page budget. */
  let initializedOnce = false;
  const pending = new Map<number, PendingRequest>();
  let nextRequestId = 1;
  let disposed = false;

  function failPending(error: Error): void {
    for (const entry of pending.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  /**
   * Terminate the worker and reject everything in flight. The NEXT
   * `recognize` spawns a fresh worker — this is the "terminate and recreate
   * cleanly" half of the pending guard.
   */
  function terminateWorker(error: Error): void {
    const current = worker;
    worker = null;
    if (current && workerListener) {
      try {
        current.removeEventListener("message", workerListener);
        current.terminate();
      } catch {
        // Termination races are harmless.
      }
    }
    workerListener = null;
    failPending(error);
  }

  function ensureWorker(): OcrWorkerLike {
    if (disposed) throw new Error("OCR client disposed.");
    if (worker) return worker;
    const spawned = workerFactory();
    const listener = (event: { data: unknown }) => {
      const message = event.data as {
        type?: string;
        stage?: OcrStage;
        progress?: number;
        id?: number;
        ok?: boolean;
        result?: OcrEngineResult | null;
        error?: string;
      };
      if (message?.type === "progress") {
        options.onProgress?.(
          (message.stage ?? "recognizing") as OcrStage,
          Number(message.progress) || 0,
        );
        return;
      }
      if (message?.type === "error") {
        terminateWorker(new Error(message.error ?? "OCR worker error."));
        return;
      }
      const id = message?.id;
      if (id === undefined) return;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (entry.timer !== null) clearTimeout(entry.timer);
      if (message.ok && message.result) {
        initializedOnce = true;
        entry.resolve(message.result);
      } else {
        entry.reject(new Error(message.error ?? "OCR request failed."));
      }
    };
    workerListener = listener;
    spawned.addEventListener("message", listener);
    worker = spawned;
    return spawned;
  }

  return {
    async recognize(
      input: OcrRecognizeInput,
      signal?: AbortSignal,
    ): Promise<OcrEngineResult> {
      if (disposed) throw new Error("OCR client disposed.");
      if (signal?.aborted) throw new OcrCancelledError();
      const target = ensureWorker();
      // A language change recreates the inner worker INSIDE the worker
      // script (ensureWorker); the client stays language-agnostic.

      const id = nextRequestId;
      nextRequestId += 1;

      return new Promise<OcrEngineResult>((resolve, reject) => {
        let settled = false;
        // The FIRST request carries the generous init guard (the worker may
        // still be downloading a language pack); every later request gets the
        // hard per-page budget. Either way a hung engine is terminated and
        // recreated on the next call — pending UI state can never hang.
        const budgetMs = initializedOnce ? pageTimeoutMs : initTimeoutMs;
        const budgetLabel = initializedOnce
          ? `OCR timed out after ${Math.round(pageTimeoutMs / 1000)}s.`
          : `OCR engine failed to initialize within ${Math.round(
              initTimeoutMs / 1000,
            )}s.`;
        const entry: PendingRequest = {
          resolve: (value) => {
            settled = true;
            resolve(value);
          },
          reject: (error) => {
            settled = true;
            reject(error);
          },
          timer: null,
          onTimeout: () => {
            // Hard budget: terminate now so the next request recreates
            // cleanly — pending UI state can never hang.
            terminateWorker(new Error(budgetLabel));
          },
        };
        entry.timer = setTimeout(() => {
          entry.timer = null;
          if (!settled && pending.has(id)) {
            // Do NOT delete here: onTimeout → terminateWorker → failPending
            // rejects (and clears) THIS entry too, so the promise can never
            // be left unsettled.
            entry.onTimeout();
          }
        }, budgetMs);
        pending.set(id, entry);

        const onAbort = () => {
          if (settled) return;
          if (entry.timer !== null) clearTimeout(entry.timer);
          try {
            target.postMessage({ id, type: "cancel", payload: null });
          } catch {
            // The worker may already be gone; the termination below is enough.
          }
          // terminateWorker → failPending rejects this entry with the
          // cancellation error (never left pending).
          terminateWorker(new OcrCancelledError());
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
          target.postMessage({
            id,
            type: "recognize",
            payload: {
              blob: input.blob,
              width: input.width,
              height: input.height,
              language: input.language,
            },
          });
        } catch (error) {
          pending.delete(id);
          if (entry.timer !== null) clearTimeout(entry.timer);
          reject(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      });
    },

    cancel(): void {
      const current = worker;
      if (current) {
        try {
          current.postMessage({ type: "cancel", payload: null });
        } catch {
          // Ignore post failures; termination below is what matters.
        }
      }
      terminateWorker(new OcrCancelledError());
    },

    async dispose(): Promise<void> {
      disposed = true;
      terminateWorker(new Error("OCR client disposed."));
    },
  };
}