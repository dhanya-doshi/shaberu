/**
 * Shaberu OCR Web Worker (Batch 18 — on-device Tesseract.js v7).
 *
 * This is the OUTER worker: it owns the Tesseract.js worker lifecycle so the
 * main thread never runs OCR. Design guarantees (unit-tested via the client's
 * injectable-worker seam in `lib/ocr-client.ts`):
 *
 * - **v7 API only**: `createWorker(lang, OEM.LSTM_ONLY, options)` — the
 *   removed v4 load-language / initialize lifecycle methods are never used.
 * - **Self-hosted runtime**: `workerPath` + `corePath` point at the local
 *   `public/tesseract/` copies (scripts/copy-tts-assets.mjs), so Next.js /
 *   Vercel builds never break on a missing dynamic CDN import.
 * - **Language packs on demand**: v7's default `langPath` is
 *   `https://cdn.jsdelivr.net/npm/@tesseract.js-data/<lang>/4.0.0_best_int`
 *   and `cacheMethod: "write"` persists each traineddata in IndexedDB
 *   (idb-keyval). Under `COEP: credentialless` the credential-less CORS
 *   fetch to jsdelivr (`ACAO: *`) succeeds, so downloads work while the page
 *   stays cross-origin isolated for the WASM speech engines.
 * - **Block output**: `worker.recognize(image, {}, { blocks: true })` returns
 *   line/word `bbox` coordinates, normalized to 0..1 here.
 * - **Hard per-page timeout**: a failed language download can never leave
 *   `createWorker()` pending forever — on timeout/cancel/error the inner
 *   worker is TERMINATED and the next request recreates it cleanly.
 * - **Sequential reuse**: ONE initialized worker serves every page in a
 *   batch; only a language change recreates it.
 */

import { createWorker, OEM } from "tesseract.js";

import {
  cleanOcrText,
  normalizeBoxes,
  raceWithTimeout,
  type OcrEngineResult,
  type OcrPageBoxes,
  type OcrPixelBox,
  type OcrStage,
} from "../../lib/ocr-engine";

// The project tsconfig ships the DOM lib, not the webworker lib — type the
// worker scope structurally (same approach as kittenWorker.ts / ttsWorker.ts).
interface OcrWorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent) => void,
  ): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerScope = globalThis as unknown as OcrWorkerScope;

/** Self-hosted runtime (public/tesseract/, copied by copy-tts-assets.mjs). */
const TESSERACT_WORKER_PATH = "/tesseract/worker.min.js";
const TESSERACT_CORE_PATH = "/tesseract";

/** Hard per-page budget: a hung inference is terminated, never left pending. */
const PAGE_TIMEOUT_MS = 120_000;

interface RecognizePayload {
  /** Encoded page image (PNG blob) produced by the main-thread preprocessor. */
  blob: Blob;
  width: number;
  height: number;
  language: string;
}

interface IncomingMessage {
  id?: number;
  type?: string;
  payload?: unknown;
}

interface TesseractBbox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface TesseractWord {
  text: string;
  confidence: number;
  bbox: TesseractBbox;
}

interface TesseractLine {
  text: string;
  confidence: number;
  bbox: TesseractBbox;
  words: TesseractWord[];
}

interface TesseractParagraph {
  lines: TesseractLine[];
}

interface TesseractBlock {
  paragraphs: TesseractParagraph[];
}

interface TesseractPage {
  text: string;
  confidence: number;
  blocks: TesseractBlock[] | null;
}

interface TesseractWorkerLike {
  recognize(
    image: Blob,
    options?: Record<string, unknown>,
    output?: { blocks?: boolean },
    jobId?: string,
  ): Promise<{ data: TesseractPage }>;
  terminate(): Promise<unknown> | unknown;
}

let innerWorker: TesseractWorkerLike | null = null;
let activeLanguage: string | null = null;
let initializing: Promise<TesseractWorkerLike> | null = null;
let disposed = false;

function postProgress(stage: OcrStage, progress: number): void {
  workerScope.postMessage({ type: "progress", stage, progress });
}

function stageFromStatus(status: string): OcrStage | null {
  const lowered = String(status ?? "").toLowerCase();
  if (lowered.includes("loading language") || lowered.includes("traineddata")) {
    return "loading-language";
  }
  if (
    lowered.includes("loading tesseract core") ||
    lowered.includes("loading engine") ||
    lowered.includes("initializing api")
  ) {
    return "loading-engine";
  }
  if (lowered.includes("recognizing")) return "recognizing";
  return null;
}

async function terminateInner(): Promise<void> {
  const current = innerWorker;
  innerWorker = null;
  activeLanguage = null;
  initializing = null;
  if (!current) return;
  try {
    await current.terminate();
  } catch {
    // Termination races are harmless; the worker is gone either way.
  }
}

/**
 * Ensure ONE initialized inner worker for `language`. A language change (or a
 * previous failure/cancel) terminates and recreates cleanly — never a
 * half-initialized worker left behind.
 */
async function ensureWorker(language: string): Promise<TesseractWorkerLike> {
  if (disposed) throw new Error("OCR worker disposed.");
  if (innerWorker && activeLanguage === language) return innerWorker;
  if (initializing) {
    await initializing.catch(() => undefined);
    if (innerWorker && activeLanguage === language) return innerWorker;
  }
  await terminateInner();

  const language_ = String(language || "eng").trim() || "eng";
  postProgress("loading-engine", 0);
  const promise = createWorker(language_, OEM.LSTM_ONLY, {
    workerPath: TESSERACT_WORKER_PATH,
    corePath: TESSERACT_CORE_PATH,
    cacheMethod: "write",
    errorHandler: (error: unknown) => {
      const detail =
        error instanceof Error ? error.message : String(error ?? "OCR error");
      // Field name matches the client's protocol (`message.error`).
      workerScope.postMessage({ type: "error", error: detail });
      void terminateInner();
    },
    logger: (message: { status?: string; progress?: number }) => {
      const stage = stageFromStatus(message.status ?? "");
      if (stage) postProgress(stage, Number(message.progress) || 0);
    },
  }) as unknown as Promise<TesseractWorkerLike>;
  initializing = promise;
  try {
    const worker = await promise;
    innerWorker = worker;
    activeLanguage = language_;
    initializing = null;
    postProgress("done", 1);
    return worker;
  } catch (error) {
    initializing = null;
    await terminateInner();
    throw error instanceof Error ? error : new Error(String(error));
  }
}

function collectBoxes(page: TesseractPage): {
  lines: OcrPixelBox[];
  words: OcrPixelBox[];
} {
  const lines: OcrPixelBox[] = [];
  const words: OcrPixelBox[] = [];
  for (const block of page.blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        const bbox = line.bbox ?? { x0: 0, y0: 0, x1: 0, y1: 0 };
        lines.push({
          text: line.text ?? "",
          x0: bbox.x0,
          y0: bbox.y0,
          x1: bbox.x1,
          y1: bbox.y1,
        });
        for (const word of line.words ?? []) {
          const wordBbox = word.bbox ?? { x0: 0, y0: 0, x1: 0, y1: 0 };
          words.push({
            text: word.text ?? "",
            x0: wordBbox.x0,
            y0: wordBbox.y0,
            x1: wordBbox.x1,
            y1: wordBbox.y1,
          });
        }
      }
    }
  }
  return { lines, words };
}

function mapResult(
  page: TesseractPage,
  payload: RecognizePayload,
  durationMs: number,
): OcrEngineResult {
  const collected = collectBoxes(page);
  const boxes: OcrPageBoxes = normalizeBoxes(
    collected,
    payload.width,
    payload.height,
  );
  // Tesseract reports page confidence on a 0..100 scale; normalize to 0..1.
  const avgConfidence =
    Number.isFinite(page.confidence) && page.confidence > 0
      ? Math.min(Math.max(page.confidence / 100, 0), 1)
      : 0;
  return {
    text: cleanOcrText(page.text ?? ""),
    blocks: (page.blocks ?? []).length,
    lines: collected.lines.length,
    words: collected.words.length,
    avgConfidence,
    durationMs,
    width: payload.width,
    height: payload.height,
    boxes,
  };
}

async function handleRecognize(
  id: number | undefined,
  payload: RecognizePayload,
): Promise<void> {
  const startedAt = Date.now();
  try {
    const worker = await ensureWorker(payload.language);
    postProgress("recognizing", 0);
    // v7 output format: `{ blocks: true }` returns line/word bboxes.
    const recognized = await raceWithTimeout(
      worker.recognize(payload.blob, {}, { blocks: true }),
      PAGE_TIMEOUT_MS,
      () => {
        // Hard timeout: terminate the wedged worker so the NEXT request
        // recreates it cleanly instead of hanging forever.
        void terminateInner();
      },
    );
    const result = mapResult(recognized.data, payload, Date.now() - startedAt);
    postProgress("done", 1);
    workerScope.postMessage({ id, ok: true, result });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error ?? "OCR failed");
    workerScope.postMessage({ id, ok: false, error: message });
  }
}

workerScope.addEventListener("message", (event: MessageEvent) => {
  const { id, type, payload } = (event.data ?? {}) as IncomingMessage;
  void (async () => {
    try {
      switch (type) {
        case "recognize": {
          await handleRecognize(id, payload as RecognizePayload);
          return;
        }
        case "cancel": {
          // Cancel mid-flight: terminate now; the client rejects its pending
          // promise and the next recognize recreates the worker cleanly.
          await terminateInner();
          workerScope.postMessage({ id, ok: true, result: null });
          return;
        }
        case "dispose": {
          disposed = true;
          await terminateInner();
          workerScope.postMessage({ id, ok: true, result: null });
          return;
        }
        default:
          workerScope.postMessage({
            id,
            ok: false,
            error: `unsupported OCR worker message '${type}'`,
          });
      }
    } catch (error) {
      workerScope.postMessage({
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
});