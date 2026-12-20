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

let tts: KokoroTTS | null = null;
let initPromise: Promise<void> | null = null;
let activeDevice: KokoroDevice | null = null;
const progressTracker = createKokoroProgressTracker();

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
    const threads = lowMemory
      ? 1
      : Math.min(Math.max(cores - 1, 1), 4);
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

interface RawAudioLike {
  /** transformers.js `RawAudio` exposes the PCM samples as `.audio`. */
  audio: Float32Array;
  sampling_rate: number;
}

function toPrepared(audio: RawAudioLike): PreparedAudio {
  const samples = audio.audio;
  const sampleRate = audio.sampling_rate;
  if (!samples || samples.length === 0) {
    throw new Error("Kokoro-82M returned empty audio.");
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`Kokoro-82M returned an invalid sample rate: ${sampleRate}.`);
  }
  return {
    audio: samples,
    sampleRate,
    durationMs: Math.round((samples.length / sampleRate) * 1000),
  };
}

/**
 * Phonemize text with uccharan (covers every Kokoro-82M v1.0 language) and
 * feed the phonemes straight into the Kokoro tokenizer + model.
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

  const phones = (await phonemizeKokoro(text, kokoroVoice)).trim();
  if (!phones) {
    throw new Error(`No phonemes were produced for Kokoro voice "${kokoroVoice}".`);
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
    speed: effectiveSpeed,
  });
  return toPrepared(audio);
}

async function handleInit(message: InitMessage): Promise<void> {
  if (tts) {
    scope.postMessage({
      type: "status",
      state: "ready",
      device: activeDevice,
      progress: 1,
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
  scope.postMessage({
    type: "status",
    state: "ready",
    device: activeDevice,
    progress: 1,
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
