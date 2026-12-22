/**
 * Shaberu text-to-speech Web Worker.
 *
 * Runs the Apache-2.0 licensed Kokoro-82M v1.0 model
 * (`onnx-community/Kokoro-82M-v1.0-ONNX`) fully in the browser:
 *
 * - **Device selection** — probes WebGPU (`navigator.gpu.requestAdapter`);
 *   only a successful adapter probe selects WebGPU, and WebGPU always loads
 *   the full-precision `fp32` weights. The default is WebAssembly with
 *   quantized `q8` weights; if a WebGPU load fails on a particular driver,
 *   the model is retried on WASM + `q8`.
 * - **Local ONNX Runtime assets** — `wasmPaths` points at our same-origin
 *   `/onnx/` directory (copied from the installed `onnxruntime-web` by
 *   `scripts/copy-tts-assets.mjs`), so Transformers.js never loads the
 *   blocked jsDelivr ESM `.mjs` shim.
 * - **Grapheme-to-phoneme** — every Kokoro-82M v1.0 language (English,
 *   Japanese, Mandarin, Hindi, French, Spanish, Italian, Portuguese) is
 *   phonemized by uccharan WASM assets served from `/uccharan/`.
 * - **Weight caching** — Transformers.js caches model weights in Cache
 *   Storage and kokoro-js caches voice style vectors in `kokoro-voices`.
 * - **Pre-buffering** — `prepare` messages synthesize the next sentence into
 *   an in-worker cache while the current sentence is still playing.
 *
 * The native Web Speech API (see `lib/web-speech.ts`) is only used for the
 * explicit device-only catalog extras or as a visibly reported last resort
 * when Kokoro genuinely crashes.
 */

import { KokoroTTS, type GenerateOptions } from "kokoro-js";
import { env } from "@huggingface/transformers";

import {
  KOKORO_DTYPE,
  KOKORO_MODEL_ID,
  findVoice,
  isValidKokoroVoice,
} from "../../lib/voices";
import { phonemizeKokoro } from "../../lib/kokoro-g2p";
import { splitIntoSpeechClauses } from "../../lib/speech-chunks";
import { stripMarkdownForSpeech } from "../../lib/formatting";
import {
  detectKokoroDevice,
  resolveKokoroModelOptions,
  type GpuLike,
  type KokoroDevice,
} from "../../lib/tts-device";
import {
  createKokoroProgressTracker,
  type TransformersProgressInfo,
} from "../../lib/tts-progress";
import type { VoicePreset } from "../../lib/types";

// The project tsconfig ships the DOM lib, not the webworker lib, so type the
// worker scope structurally instead of pulling in duplicate globals.
interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent) => void,
  ): void;
}

const scope = self as unknown as WorkerScope;

interface InitMessage {
  type: "init";
  modelId?: string;
  dtype?: "q8" | "fp32";
}

interface SynthesisMessage {
  type: "synthesize" | "prepare";
  requestId: number;
  text: string;
  voice: string;
  speed?: number;
}

interface CancelMessage {
  type: "cancel";
  requestId: number;
}

type WorkerRequest = InitMessage | SynthesisMessage | CancelMessage;

interface PreparedAudio {
  audio: Float32Array;
  sampleRate: number;
  durationMs: number;
}

/** Sentences synthesized ahead of playback are cached here. */
const PREPARED_CACHE_LIMIT = 12;
const prepared = new Map<string, PreparedAudio>();
/** Request ids cancelled by the client (skip/seek/new track). */
const cancelledRequests = new Set<number>();

const ONNX_WASM_PATHS = "/onnx/";

// A tiny, discarded synthesis run right after the model loads. It forces the
// WASM/GPU kernels to compile and the tokenizer + default style vector to
// initialise, so the first *real* sentence is fast instead of tripping the
// cold-start synthesis timeout. Two words keeps it trivially cheap, and the
// audio is thrown away (never played) — it is purely a warm-up.
const WARMUP_TEXT = "Testing audio.";
const WARMUP_VOICE = "af_heart";
const WARMUP_TIMEOUT_MS = 20_000;

let tts: KokoroTTS | null = null;
let initPromise: Promise<void> | null = null;
let activeDevice: KokoroDevice | null = null;
let warmUpComplete = false;
const progressTracker = createKokoroProgressTracker();

/** Resolve with ``promise`` or reject once ``ms`` elapse (whichever first). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface OnnxRuntimeEnvironment {
  wasmPaths?: string;
  backends?: {
    onnx?: {
      wasm?: {
        wasmPaths?: string;
        numThreads?: number;
      };
    };
  };
}

/**
 * Keep WASM thread usage conservative on mobile and low-memory (<= 8 GB)
 * devices; spawning the maximum thread pool can freeze the UI and stutter
 * playback on phones.
 */
function configureWasmThreads(): void {
  try {
    const nav = self as unknown as {
      hardwareConcurrency?: number;
      deviceMemory?: number;
      userAgent?: string;
      crossOriginIsolated?: boolean;
    };
    const cores = Number.isFinite(nav.hardwareConcurrency)
      ? Number(nav.hardwareConcurrency)
      : 4;
    const memory = Number.isFinite(nav.deviceMemory)
      ? Number(nav.deviceMemory)
      : undefined;
    const ua = String(nav.userAgent ?? "");
    const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
    const lowMemory =
      (memory !== undefined && memory <= 8) ||
      mobile ||
      cores <= 4;
    const desired = lowMemory
      ? 1
      : Math.min(Math.max(cores - 1, 1), 4);
    // Multi-threaded WASM needs SharedArrayBuffer, which only exists when the
    // page is cross-origin isolated (COOP: same-origin + COEP: credentialless).
    // If the isolation headers never arrived — a proxy stripped them, or an
    // older deployment is serving the app — asking for >1 thread makes
    // onnxruntime-web throw or hang while creating the session, which surfaces
    // as synthesis that never completes. Single-threaded works everywhere, so
    // that is the safe floor whenever isolation is not confirmed.
    const isolated = nav.crossOriginIsolated === true;
    const threads = isolated ? desired : 1;
    const runtime = env as unknown as OnnxRuntimeEnvironment;
    const wasm = runtime.backends?.onnx?.wasm;
    if (wasm) wasm.numThreads = threads;
  } catch {
    // Thread tuning is an optimization; defaults remain safe.
  }
}

/**
 * Point ONNX Runtime Web at the same-origin assets copied from the exact
 * installed `onnxruntime-web` package. Both the legacy top-level `wasmPaths`
 * and the ONNX backend `wasmPaths` must be set so neither Next.js nor a proxy
 * setup can fall back to the blocked `cdn.jsdelivr.net` `.mjs` URL.
 */
function configureOnnxRuntime(): void {
  try {
    const runtime = env as unknown as OnnxRuntimeEnvironment;
    runtime.wasmPaths = ONNX_WASM_PATHS;
    if (!runtime.backends) runtime.backends = {};
    if (!runtime.backends.onnx) runtime.backends.onnx = {};
    if (!runtime.backends.onnx.wasm) runtime.backends.onnx.wasm = {};
    runtime.backends.onnx.wasm.wasmPaths = ONNX_WASM_PATHS;
  } catch (cause) {
    console.error("[shaberu] Could not configure ONNX Runtime wasmPaths", cause);
  }
  configureWasmThreads();
}

function preparedKey(text: string, voice: string, speed: number): string {
  return `${voice}\u0000${text}\u0000${speed}`;
}

function cachePrepared(key: string, result: PreparedAudio): void {
  // Store a private copy: the buffer handed back to the client is transferred
  // (detached), while the cache entry must stay usable.
  prepared.set(key, {
    audio: result.audio.slice(),
    sampleRate: result.sampleRate,
    durationMs: result.durationMs,
  });
  while (prepared.size > PREPARED_CACHE_LIMIT) {
    const oldest = prepared.keys().next();
    if (oldest.done) break;
    prepared.delete(oldest.value);
  }
}

function progressCallback(item: TransformersProgressInfo): void {
  const progress = progressTracker.update(item);
  if (progress === null) return;
  scope.postMessage({
    type: "status",
    state: "loading",
    device: activeDevice,
    progress,
  });
}

async function loadModel(
  modelId: string,
  requestedDtype: "q8" | "fp32",
): Promise<void> {
  configureOnnxRuntime();
  // A rejecting or hanging WebGPU adapter probe must never stall model init:
  // detectKokoroDevice catches the rejection and times out to WASM.
  const nav = self as unknown as { gpu?: GpuLike };
  activeDevice = await detectKokoroDevice(nav.gpu);
  const options = resolveKokoroModelOptions(activeDevice, requestedDtype);
  progressTracker.reset();
  try {
    tts = await KokoroTTS.from_pretrained(modelId, {
      ...options,
      progress_callback: progressCallback,
    });
  } catch (webgpuFailure) {
    if (activeDevice !== "webgpu") throw webgpuFailure;
    // Some drivers advertise WebGPU but fail during model init; retry on WASM
    // with quantized q8 weights (never q8 on WebGPU).
    console.warn(
      "[shaberu] Kokoro-82M WebGPU load failed; retrying on WASM q8",
      webgpuFailure,
    );
    activeDevice = "wasm";
    progressTracker.reset();
    scope.postMessage({
      type: "status",
      state: "loading",
      device: "wasm",
      progress: 0,
    });
    tts = await KokoroTTS.from_pretrained(modelId, {
      ...resolveKokoroModelOptions("wasm", requestedDtype),
      progress_callback: progressCallback,
    });
  }
}

function resolveKokoroVoice(
  voiceId: string,
  preset: VoicePreset | null,
): string | null {
  if (preset) {
    if (preset.engine !== "kokoro") return null;
    const id = (preset.voice_id ?? "").trim().toLowerCase();
    return isValidKokoroVoice(id) ? id : null;
  }
  // Accept raw Kokoro v1.0 voice ids (e.g. "af_heart", "jf_alpha") for
  // advanced callers, validated against the model's own voice list.
  const raw = (voiceId ?? "").trim().toLowerCase();
  return isValidKokoroVoice(raw) ? raw : null;
}

class VoiceSelectionError extends Error {
  code: "unknown-voice" | "voice-not-kokoro";

  constructor(code: "unknown-voice" | "voice-not-kokoro", message: string) {
    super(message);
    this.name = "VoiceSelectionError";
    this.code = code;
  }
}

interface ClauseAudio {
  audio: Float32Array;
  sampleRate: number;
}

/**
 * Phonemize ONE clause with uccharan (covers every Kokoro-82M v1.0 language)
 * and feed the phonemes straight into the Kokoro tokenizer + model.
 *
 * We deliberately do **not** call ``tts.generate(clause, { voice })`` here:
 * kokoro-js's own ``generate``/``stream`` phonemize with a bundled espeak-ng
 * that only covers English (``en``/``en-us``), so Japanese, Mandarin, Hindi,
 * French, Spanish, Italian and Portuguese would come out as mispronounced
 * English. ``generate_from_ids`` is exactly what ``generate`` calls *after*
 * phonemizing, so this is the multilingual-correct equivalent of "generate per
 * chunk". ``stream()`` is never used: its async sentence splitter can deadlock
 * on a single long input — the very hang these timeouts exist to recover from.
 */
async function synthesizeClause(
  clause: string,
  kokoroVoice: string,
  speed: number,
): Promise<ClauseAudio> {
  if (!tts) throw new Error("The Kokoro engine is still initializing.");
  const phones = (await phonemizeKokoro(clause, kokoroVoice)).trim();
  if (!phones) {
    throw new Error(
      `No phonemes were produced for Kokoro voice "${kokoroVoice}".`,
    );
  }
  const encoded = tts.tokenizer(phones, { truncation: true });
  const inputIds = encoded?.input_ids;
  const dims = inputIds?.dims;
  if (!inputIds || !Array.isArray(dims) || dims.length === 0) {
    throw new Error("The Kokoro tokenizer returned no input ids.");
  }
  if (dims[dims.length - 1] < 3) {
    throw new Error("The Kokoro tokenizer input is too short.");
  }
  const audio = await tts.generate_from_ids(inputIds, {
    voice: kokoroVoice as GenerateOptions["voice"],
    speed,
  });
  const samples = audio.audio;
  const sampleRate = audio.sampling_rate;
  if (!samples || samples.length === 0) {
    throw new Error("Kokoro-82M returned empty audio.");
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(
      `Kokoro-82M returned an invalid sample rate: ${sampleRate}.`,
    );
  }
  return { audio: samples, sampleRate };
}

/**
 * Synthesize one utterance as short clauses (~10–14 words) and concatenate the
 * PCM.
 *
 * Splitting long sentences keeps every ``generate_from_ids`` call small and
 * fast: a single huge tensor is the usual cause of a synthesis hang/timeout,
 * and the Kokoro tokenizer truncates past ~510 tokens (silently dropping the
 * tail). Each clause is phonemized + synthesized independently, then the audio
 * is joined into one clip. Word boundaries are distributed proportionally over
 * the combined duration by the caller, so highlighting stays in sync.
 */
async function synthesize(
  text: string,
  voiceId: string,
  speed: number,
): Promise<PreparedAudio> {
  if (!tts) throw new Error("The Kokoro engine is still initializing.");
  const preset = findVoice(voiceId);
  const kokoroVoice = resolveKokoroVoice(voiceId, preset);
  if (!kokoroVoice) {
    if (preset && preset.engine === "kokoro") {
      throw new VoiceSelectionError(
        "voice-not-kokoro",
        `Voice "${preset.name}" is not mapped to a valid Kokoro-82M v1.0 voice id.`,
      );
    }
    throw new VoiceSelectionError(
      "unknown-voice",
      `Unknown Kokoro voice "${voiceId}".`,
    );
  }
  const effectiveSpeed = Number.isFinite(speed)
    ? Math.min(Math.max(speed, 0.5), 2)
    : 1;

  // Local WASM inference is the timeout-prone path, so clause chunks stay
  // short (~10–14 words) to keep every generate_from_ids tensor small and the
  // first audio fast. The shared chunker default (22) still serves callers
  // that are not latency-sensitive.
  const clauses = splitIntoSpeechClauses(text, { maxWords: 14 });
  if (clauses.length === 0) {
    throw new Error(
      `No phonemes were produced for Kokoro voice "${kokoroVoice}".`,
    );
  }

  const chunks: Float32Array[] = [];
  let sampleRate = 24000;
  for (const clause of clauses) {
    const result = await synthesizeClause(clause, kokoroVoice, effectiveSpeed);
    sampleRate = result.sampleRate;
    chunks.push(result.audio);
  }
  if (chunks.length === 0) {
    throw new Error(
      `No phonemes were produced for Kokoro voice "${kokoroVoice}".`,
    );
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return {
    audio: merged,
    sampleRate,
    durationMs: Math.round((merged.length / sampleRate) * 1000),
  };
}

/**
 * Tiny discarded synthesis that compiles the WASM/GPU kernels and caches the
 * default style vector so the first real sentence is fast. Best-effort and
 * time-boxed: a failure or hang here never blocks readiness.
 */
async function runWarmUp(): Promise<boolean> {
  try {
    await withTimeout(
      synthesizeClause(WARMUP_TEXT, WARMUP_VOICE, 1),
      WARMUP_TIMEOUT_MS,
    );
    return true;
  } catch (cause) {
    console.warn("[shaberu] Kokoro-82M warm-up skipped:", cause);
    return false;
  }
}

async function handleInit(message: InitMessage): Promise<void> {
  if (tts) {
    scope.postMessage({
      type: "status",
      state: "ready",
      device: activeDevice,
      progress: 1,
      warm: warmUpComplete,
    });
    return;
  }
  if (!initPromise) {
    const modelId = message.modelId || KOKORO_MODEL_ID;
    const dtype = message.dtype === "fp32" ? "fp32" : KOKORO_DTYPE;
    scope.postMessage({
      type: "status",
      state: "loading",
      device: activeDevice,
      progress: 0,
    });
    initPromise = loadModel(modelId, dtype).catch((cause: unknown) => {
      initPromise = null;
      throw cause;
    });
  }
  await initPromise;
  // Weights are resident. Run the tiny warm-up, then report ready. Readiness is
  // always reported (the warm-up is time-boxed), so a slow/hung warm-up can
  // never reintroduce the stuck-buffering bug it exists to prevent.
  scope.postMessage({
    type: "status",
    state: "warming",
    device: activeDevice,
    progress: 1,
  });
  warmUpComplete = await runWarmUp();
  scope.postMessage({
    type: "status",
    state: "ready",
    device: activeDevice,
    progress: 1,
    warm: warmUpComplete,
  });
}

async function handleSynthesis(message: SynthesisMessage): Promise<void> {
  if (!tts) {
    scope.postMessage({
      type: "error",
      requestId: message.requestId,
      code: "engine-not-ready",
      message: "The Kokoro engine is still initializing.",
    });
    return;
  }
  if (cancelledRequests.has(message.requestId)) {
    cancelledRequests.delete(message.requestId);
    return;
  }
  const text = stripMarkdownForSpeech(String(message.text ?? "")) || String(message.text ?? "").trim();
  if (!text) {
    scope.postMessage({
      type: "error",
      requestId: message.requestId,
      code: "synthesis-failed",
      message: "Empty text cannot be synthesized.",
    });
    return;
  }
  const speed = Number.isFinite(message.speed) ? Number(message.speed) : 1;
  const key = preparedKey(text, message.voice, speed);

  if (message.type === "prepare") {
    if (prepared.has(key)) {
      scope.postMessage({ type: "prepared", requestId: message.requestId });
      return;
    }
    try {
      const result = await synthesize(text, message.voice, speed);
      if (cancelledRequests.delete(message.requestId)) return;
      cachePrepared(key, result);
      scope.postMessage({ type: "prepared", requestId: message.requestId });
    } catch {
      cancelledRequests.delete(message.requestId);
      // Pre-buffering is best-effort; the client synthesizes on demand.
      scope.postMessage({ type: "prepared", requestId: message.requestId });
    }
    return;
  }

  const cached = prepared.get(key);
  if (cached) {
    if (cancelledRequests.delete(message.requestId)) return;
    const copy = cached.audio.slice();
    scope.postMessage(
      {
        type: "result",
        requestId: message.requestId,
        audio: copy,
        sampleRate: cached.sampleRate,
        durationMs: cached.durationMs,
      },
      [copy.buffer],
    );
    return;
  }

  try {
    const result = await synthesize(text, message.voice, speed);
    if (cancelledRequests.delete(message.requestId)) return;
    cachePrepared(key, result);
    scope.postMessage(
      {
        type: "result",
        requestId: message.requestId,
        audio: result.audio,
        sampleRate: result.sampleRate,
        durationMs: result.durationMs,
      },
      [result.audio.buffer],
    );
  } catch (cause) {
    cancelledRequests.delete(message.requestId);
    if (cause instanceof VoiceSelectionError) {
      scope.postMessage({
        type: "error",
        requestId: message.requestId,
        code: cause.code,
        message: cause.message,
      });
      return;
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    console.error(
      `[shaberu] Kokoro-82M synthesis failed for voice "${message.voice}":`,
      cause,
    );
    scope.postMessage({
      type: "error",
      requestId: message.requestId,
      code: "synthesis-failed",
      message: detail,
    });
  }
}

scope.addEventListener("message", (event) => {
  const message = event.data as WorkerRequest;
  if (!message || typeof message !== "object") return;
  void (async () => {
    try {
      switch (message.type) {
        case "init":
          await handleInit(message);
          break;
        case "synthesize":
        case "prepare":
          await handleSynthesis(message);
          break;
        case "cancel":
          // Inference cannot be aborted mid-flight; mark the request stale so
          // its result is skipped and never enters the prepared cache.
          cancelledRequests.add(message.requestId);
          if (cancelledRequests.size > 256) {
            const oldest = cancelledRequests.values().next();
            if (!oldest.done) cancelledRequests.delete(oldest.value);
          }
          break;
      }
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      if (message.type === "init") {
        console.error("[shaberu] Kokoro-82M failed to load:", cause);
        scope.postMessage({
          type: "status",
          state: "error",
          device: activeDevice,
          progress: null,
          error: detail,
        });
        return;
      }
      const requestId = (message as SynthesisMessage).requestId ?? 0;
      scope.postMessage({
        type: "error",
        requestId,
        code: "synthesis-failed",
        message: detail,
      });
    }
  })();
});
