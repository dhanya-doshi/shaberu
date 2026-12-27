/**
 * Minimal transport client for the KittenTTS singleton Web Worker.
 *
 * `@biwills/kittentts` ships a ready-made worker client, but it spawns the
 * worker from a URL computed inside `node_modules`, which Turbopack cannot
 * bundle (the worker file would be emitted as a raw, unresolvable asset).
 * This client instead uses the same inline `new Worker(new URL(...))`
 * pattern as the Kokoro worker in `local-tts.ts`, which Next.js/Turbopack
 * bundles into a self-contained worker chunk at build time.
 *
 * The wire protocol is the SDK worker's own (see
 * `node_modules/@biwills/kittentts/dist/browser/worker.js`):
 *
 * - main → worker: `{ id, type: "init" | "synthesize" | "cancel" | "dispose", payload }`
 * - worker → main: `{ type: "boot" }`, `{ type: "progress", phase, asset?, loadedBytes?, totalBytes? }`,
 *   and `{ id, ok: true, result }` / `{ id, ok: false, error: { message, stack } }`
 *
 * Synthesis results carry the transferable 24 kHz `Float32Array` PCM straight
 * from the worker — no WAV encoding and no Blob URLs anywhere in the chain.
 */

export interface KittenWorkerProgressDetails {
  asset?: string;
  loadedBytes?: number;
  totalBytes?: number;
}

export interface KittenWorkerRuntimeInfo {
  sampleRate: number;
  executionProviders: string[];
  executionMode: "auto" | "wasm" | "webgpu";
  numThreads: number;
  /** Whether the worker enabled WASM SIMD. */
  simd?: boolean;
  /** Whether the page is cross-origin isolated (multi-threading available). */
  isolated?: boolean;
  manifestUrl?: string;
  modelUrl?: string;
  voicesUrl?: string;
  /**
   * The ONNX session options actually applied by the patched
   * `InferenceSession.create` — proves `graphOptimizationLevel: "all"` and
   * `executionProviders: ["wasm"]` really reached the runtime session.
   */
  sessionOptions?: {
    graphOptimizationLevel?: string | null;
    executionProviders?: string[];
  };
}

/**
 * Per-synthesis phase timing measured inside the worker:
 * - `phonemizeMs`: text cleaning + phonemization + feed building (before the
 *   first `session.run`).
 * - `inferMs`: the sum of all ONNX `session.run` durations.
 * - `postMs`: model-audio trim + segment concatenation after inference.
 */
export interface KittenSynthesisTiming {
  phonemizeMs: number;
  inferMs: number;
  postMs: number;
  totalMs: number;
  runs: number;
}

export interface KittenWorkerClientOptions {
  /** Per-request ceiling; generous so a slow first download is never killed. */
  requestTimeoutMs?: number;
  /** Worker boot budget (the bundle is small; a slow boot means a real failure). */
  bootTimeoutMs?: number;
  onProgress?: (
    phase: string,
    details?: KittenWorkerProgressDetails,
  ) => void;
  /**
   * Called when the worker crashes or a message cannot be deserialized — the
   * store mirrors this into the session circuit-breaker, exactly like the
   * Kokoro worker's `onerror` handling.
   */
  onError?: (error: Error) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface WorkerMessage {
  type?: string;
  phase?: string;
  id?: number;
  ok?: boolean;
  result?: unknown;
  error?: { message?: string; stack?: string };
  asset?: string;
  loadedBytes?: number;
  totalBytes?: number;
}

/** Default ceiling: a ~25 MB download on a slow link must never be killed. */
export const KITTEN_WORKER_DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
/** The worker bundle is tiny; 15 s without a boot message is a real failure. */
export const KITTEN_WORKER_DEFAULT_BOOT_TIMEOUT_MS = 15_000;

export class KittenWorkerClient {
  private worker: Worker;
  private pending = new Map<number, PendingRequest>();
  private requestTimeoutMs: number;
  private bootTimeoutMs: number;
  private onProgress?: (
    phase: string,
    details?: KittenWorkerProgressDetails,
  ) => void;
  private bootPromise: Promise<void>;
  private resolveBoot: (() => void) | null = null;
  private rejectBoot: ((error: Error) => void) | null = null;
  private bootTimeout: ReturnType<typeof setTimeout> | null = null;
  private nextRequestId = 1;
  private closed = false;
  private workerError: Error | null = null;
  private lastProgress = "worker-created";
  private runtimeInfo: KittenWorkerRuntimeInfo | undefined;
  private onError?: (error: Error) => void;

  constructor(options: KittenWorkerClientOptions = {}) {
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? KITTEN_WORKER_DEFAULT_REQUEST_TIMEOUT_MS;
    this.bootTimeoutMs =
      options.bootTimeoutMs ?? KITTEN_WORKER_DEFAULT_BOOT_TIMEOUT_MS;
    this.onProgress = options.onProgress;
    this.onError = options.onError;
    this.bootPromise = new Promise<void>((resolve, reject) => {
      this.resolveBoot = resolve;
      this.rejectBoot = reject;
    });
    // Turbopack bundles this worker at build time (the inline
    // `new Worker(new URL(...))` pattern is required — the same one the
    // Kokoro worker uses). The SDK worker runtime self-registers the message
    // protocol inside the bundle.
    this.worker = new Worker(
      new URL("../src/workers/kittenWorker.ts", import.meta.url),
    );
    this.bootTimeout = setTimeout(() => {
      const error = new Error(
        `KittenTTS worker boot timed out after ${this.bootTimeoutMs}ms`,
      );
      this.workerError = error;
      this.rejectBoot?.(error);
    }, this.bootTimeoutMs);
    this.worker.addEventListener("message", (event: MessageEvent) => {
      this.handleMessage(event.data as WorkerMessage | null | undefined);
    });
    this.worker.addEventListener("error", (event: ErrorEvent) => {
      const error =
        event.error instanceof Error
          ? event.error
          : new Error(event.message || "KittenTTS worker crashed");
      this.workerError = error;
      this.clearBootTimeout();
      this.rejectBoot?.(error);
      this.failPending(error);
      this.onError?.(error);
    });
    this.worker.addEventListener("messageerror", () => {
      const error = new Error(
        "KittenTTS worker message could not be deserialized",
      );
      this.workerError = error;
      this.clearBootTimeout();
      this.rejectBoot?.(error);
      this.failPending(error);
      this.onError?.(error);
    });
  }

  private handleMessage(payload: WorkerMessage | null | undefined): void {
    if (!payload || typeof payload !== "object") return;
    if (payload.type === "boot") {
      this.lastProgress = "worker-booted";
      this.clearBootTimeout();
      this.resolveBoot?.();
      return;
    }
    if (payload.type === "progress") {
      this.lastProgress = payload.phase ?? "unknown-progress";
      this.onProgress?.(this.lastProgress, {
        asset: payload.asset,
        loadedBytes: payload.loadedBytes,
        totalBytes: payload.totalBytes,
      });
      return;
    }
    const id = payload.id;
    if (id === undefined) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (payload.ok) {
      entry.resolve(payload.result);
      return;
    }
    const error = new Error(payload.error?.message ?? "worker request failed");
    if (payload.error?.stack) error.stack = payload.error.stack;
    entry.reject(error);
  }

  private clearBootTimeout(): void {
    if (this.bootTimeout !== null) {
      clearTimeout(this.bootTimeout);
      this.bootTimeout = null;
    }
  }

  private failPending(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  private request(
    type: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed && type !== "dispose") {
      return Promise.reject(new Error("worker client already released"));
    }
    if (this.workerError) return Promise.reject(this.workerError);
    signal?.throwIfAborted();
    return this.bootPromise.then(() => {
      signal?.throwIfAborted();
      return new Promise<unknown>((resolve, reject) => {
        const id = this.nextRequestId;
        this.nextRequestId += 1;
        const onAbort = () => {
          this.pending.delete(id);
          clearTimeout(timeout);
          signal?.removeEventListener("abort", onAbort);
          try {
            this.worker.postMessage({ id, type: "cancel", payload: null });
          } catch {
            // The worker may already be gone; the rejection below is enough.
          }
          reject(
            signal?.reason ??
              new DOMException("The operation was aborted", "AbortError"),
          );
        };
        const timeout = setTimeout(() => {
          this.pending.delete(id);
          signal?.removeEventListener("abort", onAbort);
          reject(
            new Error(
              `worker request '${type}' timed out after ${this.requestTimeoutMs}ms (last progress: ${this.lastProgress})`,
            ),
          );
        }, this.requestTimeoutMs);
        this.pending.set(id, {
          resolve: (value) => {
            clearTimeout(timeout);
            signal?.removeEventListener("abort", onAbort);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timeout);
            signal?.removeEventListener("abort", onAbort);
            reject(error);
          },
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        this.worker.postMessage({ id, type, payload });
      });
    });
  }

  /** Boot the worker and load (or download) the model; resolves with runtime info. */
  async init(
    options: unknown,
    signal?: AbortSignal,
  ): Promise<KittenWorkerRuntimeInfo> {
    const info = (await this.request("init", options, signal)) as
      | KittenWorkerRuntimeInfo
      | undefined;
    if (!info) throw new Error("worker returned no runtime information");
    this.runtimeInfo = info;
    return info;
  }

  get info(): KittenWorkerRuntimeInfo | undefined {
    return this.runtimeInfo;
  }

  /** Synthesize one request; the result carries transferable Float32Array PCM. */
  synthesize<T>(request: unknown, signal?: AbortSignal): Promise<T> {
    return this.request("synthesize", request, signal) as Promise<T>;
  }

  /** Dispose the worker runtime and terminate it. Idempotent. */
  async release(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.request("dispose", null);
    } catch {
      // Teardown races are harmless.
    } finally {
      try {
        this.worker.terminate();
      } catch {
        // Ignore terminate races.
      }
      this.failPending(new Error("worker client released"));
    }
  }
}
