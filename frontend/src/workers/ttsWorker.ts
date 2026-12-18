/**
 * Shaberu text-to-speech Web Worker.
 *
 * Runs the Apache-2.0 licensed Kokoro-82M model (ONNX weights:
 * `onnx-community/Kokoro-82M-ONNX`, quantized `q8`) fully in the browser:
 *
 * - **Device selection** — probes WebGPU (`navigator.gpu.requestAdapter`) and
 *   falls back to WebAssembly automatically; if a WebGPU load fails on a
 *   particular driver, the model is retried on WASM.
 * - **Weight caching** — Transformers.js caches the downloaded model weights
 *   in the browser's Cache Storage, and kokoro-js caches each voice style
 *   vector in a dedicated `kokoro-voices` Cache Storage bucket, so repeat
 *   visits synthesize without re-downloading.
 * - **Pre-buffering** — `prepare` messages synthesize the next sentence into
 *   an in-worker cache while the current sentence is still playing, so
 *   sentence transitions are gapless. Requests keep the caller's playback
 *   speed, which the client re-applies to the audio element for the whole
 *   queue.
 *
 * The native Web Speech API (see `lib/web-speech.ts`) covers the download
 * window on a first visit and locales Kokoro does not ship.
 */

import { KokoroTTS, type GenerateOptions } from "kokoro-js";
import { env } from "@huggingface/transformers";
import { phonemize } from "phonemizer";

import {
  KOKORO_DTYPE,
  KOKORO_MODEL_ID,
  findVoice,
  isValidKokoroVoice,
} from "../../lib/voices";
import { stripMarkdownForSpeech } from "../../lib/formatting";
import {
  detectKokoroDevice,
  type GpuLike,
  type KokoroDevice,
} from "../../lib/tts-device";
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

let tts: KokoroTTS | null = null;
let initPromise: Promise<void> | null = null;
let activeDevice: KokoroDevice | null = null;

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
    const wasm = (
      env as unknown as {
        backends?: { onnx?: { wasm?: { numThreads?: number } } };
      }
    )?.backends?.onnx?.wasm;
    if (wasm) wasm.numThreads = threads;
  } catch {
    // Thread tuning is an optimization; defaults remain safe.
  }
}

/** espeak-ng languages for Kokoro voices that ship an espeak fallback. */
const ESPEAK_LANG_BY_LETTER: Record<string, string> = {
  e: "es", // Spanish
  f: "fr-fr", // French
  h: "hi", // Hindi
  i: "it", // Italian
  p: "pt-br", // Brazilian Portuguese
};

class UnsupportedLanguageError extends Error {}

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

function progressCallback(item: {
  status?: string;
  progress?: number;
  loaded?: number;
  total?: number;
}): void {
  if (item.status === "ready" || item.status === "done") return;
  const progress =
    typeof item.progress === "number" && Number.isFinite(item.progress)
      ? Math.min(Math.max(item.progress, 0), 1)
      : typeof item.loaded === "number" &&
          typeof item.total === "number" &&
          item.total > 0
        ? Math.min(item.loaded / item.total, 1)
        : null;
  if (progress === null) return;
  scope.postMessage({
    type: "status",
    state: "loading",
    device: activeDevice,
    progress,
  });
}

async function loadModel(modelId: string, dtype: "q8" | "fp32"): Promise<void> {
  configureWasmThreads();
  // A rejecting or hanging WebGPU adapter probe must never stall model init:
  // detectKokoroDevice catches the rejection and times out to WASM.
  const nav = self as unknown as { gpu?: GpuLike };
  activeDevice = await detectKokoroDevice(nav.gpu);
  try {
    tts = await KokoroTTS.from_pretrained(modelId, {
      dtype,
      device: activeDevice,
      progress_callback: progressCallback,
    });
  } catch (webgpuFailure) {
    if (activeDevice !== "webgpu") throw webgpuFailure;
    // Some drivers advertise WebGPU but fail during model init; retry on WASM.
    activeDevice = "wasm";
    scope.postMessage({
      type: "status",
      state: "loading",
      device: "wasm",
      progress: null,
    });
    tts = await KokoroTTS.from_pretrained(modelId, {
      dtype,
      device: "wasm",
      progress_callback: progressCallback,
    });
  }
}

function resolveKokoroVoice(
  voiceId: string,
  preset: VoicePreset | null,
): string | null {
  if (preset && preset.engine === "kokoro" && preset.voice_id) {
    return preset.voice_id;
  }
  // Accept raw Kokoro voice ids (e.g. "af_heart") for advanced callers,
  // validated against the model's own voice list. The remaining multilingual
  // prefixes route through the espeak phonemizer path (and intentionally
  // surface UnsupportedLanguageError for locales it cannot G2P in-browser).
  if (isValidKokoroVoice(voiceId)) return voiceId;
  if (/^[jzefhip][a-z]?_[a-z0-9]+$/.test(voiceId)) return voiceId;
  return null;
}

/**
 * Phonemize non-English text and run it through the model's tokenizer.
 *
 * English voices take the library's own `generate()` path (text normalization
 * + espeak `en-us`/`en-gb`). Japanese and Mandarin need the misaki G2P
 * library, which is Python-only today, so they surface
 * `UnsupportedLanguageError` and the client narrates them with the native Web
 * Speech engine instead.
 */
async function synthesizeMultilingual(
  text: string,
  kokoroVoice: string,
  speed: number,
): Promise<PreparedAudio> {
  if (!tts) throw new Error("engine-not-ready");
  const letter = kokoroVoice.charAt(0);
  const lang = ESPEAK_LANG_BY_LETTER[letter];
  if (!lang) {
    throw new UnsupportedLanguageError(
      `Kokoro voice "${kokoroVoice}" needs a G2P path unavailable in-browser.`,
    );
  }
  const phones = (await phonemize(text, lang)).join(" ");
  const { input_ids } = tts.tokenizer(phones, { truncation: true });
  const audio = await tts.generate_from_ids(input_ids, {
    voice: kokoroVoice as GenerateOptions["voice"],
    speed,
  });
  return toPrepared(audio);
}

interface RawAudioLike {
  /** transformers.js `RawAudio` exposes the PCM samples as `.audio`. */
  audio: Float32Array;
  sampling_rate: number;
}

function toPrepared(audio: RawAudioLike): PreparedAudio {
  const samples = audio.audio;
  const sampleRate = audio.sampling_rate;
  return {
    audio: samples,
    sampleRate,
    durationMs: Math.round((samples.length / sampleRate) * 1000),
  };
}

async function synthesize(
  text: string,
  voiceId: string,
  speed: number,
): Promise<PreparedAudio> {
  if (!tts) throw new Error("engine-not-ready");
  const preset = findVoice(voiceId);
  const kokoroVoice = resolveKokoroVoice(voiceId, preset);
  if (!kokoroVoice) {
    throw new UnsupportedLanguageError(`Unknown Shaberu voice "${voiceId}".`);
  }
  const effectiveSpeed = Number.isFinite(speed)
    ? Math.min(Math.max(speed, 0.5), 2)
    : 1;

  if (kokoroVoice.startsWith("a") || kokoroVoice.startsWith("b")) {
    // American/British English: kokoro-js handles normalization + phonemes.
    const audio = await tts.generate(text, {
      voice: kokoroVoice as GenerateOptions["voice"],
      speed: effectiveSpeed,
    });
    return toPrepared(audio);
  }
  return synthesizeMultilingual(text, kokoroVoice, effectiveSpeed);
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
    const dtype = message.dtype || KOKORO_DTYPE;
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
    scope.postMessage(
      {
        type: "result",
        requestId: message.requestId,
        audio: cached.audio.slice(),
        sampleRate: cached.sampleRate,
        durationMs: cached.durationMs,
      },
      [cached.audio.slice().buffer],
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
    if (cause instanceof UnsupportedLanguageError) {
      scope.postMessage({
        type: "error",
        requestId: message.requestId,
        code: "unsupported-language",
        message: cause.message,
      });
      return;
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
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
        scope.postMessage({
          type: "status",
          state: "error",
          device: activeDevice,
          error: detail,
        });
        return;
      }
      scope.postMessage({
        type: "error",
        requestId: (message as SynthesisMessage).requestId ?? 0,
        code: "synthesis-failed",
        message: detail,
      });
    }
  })();
});
