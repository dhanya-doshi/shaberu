import {
  DEFAULT_SHABERU_VOICE_ID,
  KOKORO_DTYPE,
  KOKORO_MODEL_ID,
  findVoice,
} from "./voices";
import {
  pickWebSpeechLocale,
} from "./web-speech";
import { stripMarkdownForSpeech } from "./formatting";
import {
  estimateSentenceDurationMs,
  makeProportionalWordBoundaries,
} from "./words";
import type { VoicePreset, WordBoundary } from "./types";

/**
 * Client-side speech engine manager.
 *
 * Primary engine: the Apache-2.0 Kokoro-82M model running in a dedicated Web
 * Worker (`src/workers/ttsWorker.ts`) with WebGPU detection and WASM fallback;
 * model weights are cached in browser storage after the first load.
 *
 * Instant fallback: the native Web Speech API narrates immediately while the
 * model downloads on a first visit, handles locales Kokoro does not ship
 * (Cantonese `zh-HK`, Indian English `en-IN`, ...), and catches any Kokoro
 * synthesis failure so playback never stops.
 */

export type LocalTtsState = "idle" | "loading" | "ready" | "error";

export interface LocalTtsStatus {
  state: LocalTtsState;
  device: "webgpu" | "wasm" | null;
  /** 0..1 download progress while loading, null when unknown. */
  progress: number | null;
  error: string | null;
}

export type LocalSpeechEngine = "kokoro" | "device";

export interface LocalKokoroSpeech {
  kind: "kokoro";
  /** 16-bit PCM WAV blob synthesized by Kokoro-82M. */
  blob: Blob;
  wordBoundaries: WordBoundary[];
  durationMs: number;
}

export interface LocalDeviceSpeech {
  kind: "device";
  /** BCP-47 tag for `SpeechSynthesisUtterance.lang`. */
  lang: string;
  rate: number;
  voice: SpeechSynthesisVoice | null;
  wordBoundaries: WordBoundary[];
  durationMs: number;
}

export type LocalSpeech = LocalKokoroSpeech | LocalDeviceSpeech;

export type LocalTtsErrorCode =
  | "unknown-voice"
  | "voice-not-kokoro"
  | "engine-not-ready"
  | "unsupported-language"
  | "synthesis-failed"
  | "synthesis-timeout"
  | "worker-error"
  | "empty-chapter"
  | "cancelled";

export class LocalTtsError extends Error {
  code: LocalTtsErrorCode;

  constructor(code: LocalTtsErrorCode, message: string) {
    super(message);
    this.name = "LocalTtsError";
    this.code = code;
  }
}

interface WorkerResult {
  audio: Float32Array;
  sampleRate: number;
  durationMs: number;
}

interface PendingRequest {
  resolve: (result: WorkerResult | null) => void;
  reject: (error: LocalTtsError) => void;
  /** ``prepare`` requests are fire-and-forget and must not reject loudly. */
  prepare?: boolean;
}

/**
 * A hung Kokoro inference must never stall playback: after this budget the
 * sentence is narrated by the device engine instead. Real per-sentence
 * synthesis is a few seconds even on slow WASM, so this only trips on a hang.
 */
const SYNTHESIS_TIMEOUT_MS = 60_000;
/**
 * Model-download budget before callers stop waiting. The worker keeps loading
 * in the background; a late "ready" status message still upgrades the engine,
 * so this only changes who waits and for how long.
 */
const INIT_TIMEOUT_MS = 180_000;

let worker: Worker | null = null;
let status: LocalTtsStatus = {
  state: "idle",
  device: null,
  progress: null,
  error: null,
};
const listeners = new Set<() => void>();
const pending = new Map<number, PendingRequest>();
let nextRequestId = 1;
let readyPromise: Promise<LocalTtsStatus> | null = null;
let readyResolve: ((value: LocalTtsStatus) => void) | null = null;
let readyTimer: ReturnType<typeof setTimeout> | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

/** Resolve (once) the pending ``ensureLocalTts`` promise and clear its timer. */
function settleReady(): void {
  if (readyTimer !== null) {
    clearTimeout(readyTimer);
    readyTimer = null;
  }
  if (!readyResolve) return;
  const resolve = readyResolve;
  readyResolve = null;
  readyPromise = null;
  resolve(status);
}

function setStatus(patch: Partial<LocalTtsStatus>): void {
  status = { ...status, ...patch };
  emit();
}

/** Snapshot of the Kokoro engine state (idle/loading/ready/error). */
export function getLocalTtsStatus(): LocalTtsStatus {
  return status;
}

/** Subscribe to engine state changes; returns an unsubscribe function. */
export function subscribeLocalTts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function rejectAllPending(error: LocalTtsError): void {
  for (const request of pending.values()) request.reject(error);
  pending.clear();
}

function ensureWorker(): Worker {
  if (worker) return worker;
  // webpack bundles the worker referenced through `new URL(...)` at build time.
  worker = new Worker(
    new URL("../src/workers/ttsWorker.ts", import.meta.url),
  );
  worker.onmessage = (event: MessageEvent) => {
    const data = event.data as {
      type?: string;
      state?: LocalTtsState;
      device?: "webgpu" | "wasm" | null;
      progress?: number | null;
      error?: string;
      requestId?: number;
      code?: LocalTtsErrorCode;
      message?: string;
      audio?: Float32Array;
      sampleRate?: number;
      durationMs?: number;
    };
    if (!data || typeof data !== "object") return;

    if (data.type === "status") {
      const nextState = data.state ?? "idle";
      setStatus({
        state: nextState,
        device: data.device ?? status.device,
        progress: data.progress ?? status.progress,
        error: nextState === "error" ? data.error ?? "Unknown error" : null,
      });
      if (nextState === "ready" || nextState === "error") {
        settleReady();
      }
      return;
    }

    const requestId = data.requestId ?? 0;
    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);

    if (data.type === "result") {
      request.resolve({
        audio: data.audio ?? new Float32Array(0),
        sampleRate: data.sampleRate ?? 24000,
        durationMs: data.durationMs ?? 0,
      });
      return;
    }
    if (data.type === "prepared") {
      request.resolve(null);
      return;
    }
    if (data.type === "error") {
      request.reject(
        new LocalTtsError(
          data.code ?? "synthesis-failed",
          data.message ?? "Speech synthesis failed.",
        ),
      );
    }
  };
  worker.onerror = (event: ErrorEvent) => {
    setStatus({ state: "error", error: event.message || "Speech worker crashed." });
    rejectAllPending(
      new LocalTtsError("worker-error", event.message || "Speech worker crashed."),
    );
    settleReady();
  };
  return worker;
}

/**
 * Start (or join) the Kokoro model load. Resolves once the engine reaches
 * `ready` or `error` so callers can await a definite state.
 */
export function ensureLocalTts(): Promise<LocalTtsStatus> {
  if (status.state === "ready") return Promise.resolve(status);
  if (readyPromise) return readyPromise;
  let instance: Worker;
  try {
    instance = ensureWorker();
  } catch (cause) {
    // No Worker support (SSR, very old browsers): stay degraded and let the
    // Web Speech engine narrate instead of crashing playback.
    const message = cause instanceof Error ? cause.message : String(cause);
    setStatus({ state: "error", error: message });
    return Promise.resolve(status);
  }
  setStatus({ state: "loading", progress: 0, error: null });
  const pending = new Promise<LocalTtsStatus>((resolve) => {
    readyResolve = resolve;
  });
  readyPromise = pending;
  // The first-visit model download can be slow; stop making callers wait after
  // INIT_TIMEOUT_MS and surface a real error. The worker keeps loading, and a
  // late "ready" status message still upgrades the engine when it lands.
  readyTimer = setTimeout(() => {
    readyTimer = null;
    if (status.state !== "ready") {
      setStatus({
        state: "error",
        error:
          "The Kokoro engine did not finish loading in time; using the device voice.",
      });
    }
    settleReady();
  }, INIT_TIMEOUT_MS);
  instance.postMessage({ type: "init", modelId: KOKORO_MODEL_ID, dtype: KOKORO_DTYPE });
  // Return the captured promise: a worker that answers during postMessage can
  // settle (and null ``readyPromise``) before this line runs.
  return pending;
}

function speechText(text: string): string {
  return stripMarkdownForSpeech(text) || String(text ?? "");
}

function requestSynthesis(
  text: string,
  voiceId: string,
): Promise<WorkerResult> {
  const instance = ensureWorker();
  const requestId = nextRequestId++;
  return new Promise<WorkerResult>((resolve, reject) => {
    // A hung worker (deadlocked WebGPU inference, stalled WASM) must never
    // leave playback waiting forever: reject after SYNTHESIS_TIMEOUT_MS so
    // the caller falls back to the device engine and audio keeps playing.
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (!pending.has(requestId)) return;
      pending.delete(requestId);
      try {
        instance.postMessage({ type: "cancel", requestId });
      } catch {
        // Ignore worker post failures during teardown.
      }
      reject(
        new LocalTtsError(
          "synthesis-timeout",
          "Kokoro synthesis timed out; the device engine will narrate this sentence.",
        ),
      );
    }, SYNTHESIS_TIMEOUT_MS);
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    pending.set(requestId, {
      resolve: (result) => {
        clearTimer();
        resolve(
          result ?? { audio: new Float32Array(0), sampleRate: 24000, durationMs: 0 },
        );
      },
      reject: (error) => {
        clearTimer();
        reject(error);
      },
    });
    instance.postMessage({
      type: "synthesize",
      requestId,
      text: speechText(text),
      voice: voiceId,
      // Playback speed is applied to the audio element (pitch-preserving and
      // live-adjustable); Kokoro synthesizes at its native 1.0x.
      speed: 1,
    });
  });
}

/**
 * Cancel in-flight and queued synthesis work (called on skip/seek/new track).
 * ONNX inference cannot abort mid-call, so pending requests are rejected and
 * the worker ignores stale results by request id.
 */
export function cancelPendingSynthesis(): void {
  if (pending.size === 0) return;
  const instance = worker;
  const error = new LocalTtsError("cancelled", "Synthesis was cancelled.");
  for (const [requestId, request] of [...pending.entries()]) {
    pending.delete(requestId);
    try {
      instance?.postMessage({ type: "cancel", requestId });
    } catch {
      // Ignore worker post failures during teardown.
    }
    if (!request.prepare) request.reject(error);
  }
}

/** Which engine should narrate a catalog voice right now. */
export function resolveSentenceEngine(
  preset: VoicePreset | null,
): LocalSpeechEngine {
  if (!preset || preset.engine === "web-speech") return "device";
  if (preset.kokoro_support === "full") return "kokoro";
  return "device";
}

function deviceSpeech(
  text: string,
  preset: VoicePreset,
  speed: number,
): LocalDeviceSpeech {
  const spoken = speechText(text);
  const locales =
    preset.web_speech_locales && preset.web_speech_locales.length > 0
      ? preset.web_speech_locales
      : [preset.language];
  const pick = pickWebSpeechLocale(locales);
  const safeSpeed = Number.isFinite(speed) ? Math.min(Math.max(speed, 0.5), 3) : 1;
  const durationMs = Math.max(
    Math.round(estimateSentenceDurationMs(spoken) / safeSpeed),
    200,
  );
  return {
    kind: "device",
    lang: pick.lang,
    rate: safeSpeed,
    voice: pick.voice,
    wordBoundaries: makeProportionalWordBoundaries(spoken, durationMs),
    durationMs,
  };
}

function kokoroSpeech(
  text: string,
  result: WorkerResult,
): LocalKokoroSpeech {
  const spoken = speechText(text);
  return {
    kind: "kokoro",
    blob: encodeWav(result.audio, result.sampleRate),
    wordBoundaries: makeProportionalWordBoundaries(spoken, result.durationMs),
    durationMs: result.durationMs,
  };
}

/**
 * Build a device-engine (Web Speech) narration for one sentence without
 * touching the Kokoro engine. Used as the instant fallback while the model
 * downloads, whenever Kokoro synthesis fails or times out, and when a
 * synthesized audio element rejects ``play()`` — so playback always produces
 * audio on desktop and mobile. Returns ``null`` only for an unknown voice.
 */
export function deviceSpeechForPlayback(
  text: string,
  voiceId: string,
  speed = 1,
): LocalDeviceSpeech | null {
  const preset = findVoice(voiceId) ?? findVoice(DEFAULT_SHABERU_VOICE_ID);
  if (!preset) return null;
  return deviceSpeech(text, preset, speed);
}

/**
 * Adaptive engine selection.
 *
 * On slower phones/CPUs the in-browser Kokoro model can synthesize more
 * slowly than real time, which would stall gapless playback. A one-phrase
 * warm-up measures the compute speed; when Kokoro cannot beat the
 * ~1.5x-real-time bar, playback permanently prefers the instant native Web
 * Speech engine (and the worker is terminated to free memory) so listening
 * never stalls.
 */
export const ADAPTIVE_SPEED_THRESHOLD = 1.5;
const PREFER_DEVICE_ENGINE_KEY = "shaberu.preferDeviceEngine";

let preferDeviceEngine = false;
let preferDeviceEngineLoaded = false;
let warmupAttempted = false;

export function getPreferDeviceEngine(): boolean {
  if (!preferDeviceEngineLoaded && typeof window !== "undefined") {
    preferDeviceEngineLoaded = true;
    try {
      preferDeviceEngine =
        window.localStorage.getItem(PREFER_DEVICE_ENGINE_KEY) === "true";
    } catch {
      // Storage can be unavailable in private modes; keep the in-memory flag.
    }
  }
  return preferDeviceEngine;
}

export function setPreferDeviceEngine(value: boolean): void {
  preferDeviceEngine = value;
  preferDeviceEngineLoaded = true;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(PREFER_DEVICE_ENGINE_KEY, String(value));
    } catch {
      // Persisting is best-effort.
    }
  }
}

/**
 * True when synthesizing one phrase took longer than `threshold` times the
 * phrase's own real-time duration — i.e. the model cannot keep up with
 * playback on this device, so Web Speech is the safer narrator.
 */
export function shouldPreferDeviceEngine(
  synthesisMs: number,
  phraseDurationMs: number,
  threshold: number = ADAPTIVE_SPEED_THRESHOLD,
): boolean {
  if (!Number.isFinite(phraseDurationMs) || phraseDurationMs <= 0) return false;
  if (!Number.isFinite(synthesisMs) || synthesisMs <= 0) return false;
  return synthesisMs > phraseDurationMs * threshold;
}

/** Stop the worker and reset engine state (used when preferring Web Speech). */
export function terminateLocalTts(): void {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // Ignore teardown races.
    }
    worker = null;
  }
  if (readyTimer !== null) {
    clearTimeout(readyTimer);
    readyTimer = null;
  }
  rejectAllPending(new LocalTtsError("worker-error", "Speech worker terminated."));
  readyPromise = null;
  readyResolve = null;
  setStatus({ state: "idle", device: null, progress: null, error: null });
}

const WARMUP_PHRASE = "This is a short warm-up phrase.";

/**
 * Warm the singleton Kokoro worker as soon as a document opens (not only after
 * pressing Play), then time one phrase to decide whether this device is fast
 * enough for neural speech. When it is not, the device engine is preferred and
 * the worker is released. Runs at most once per session.
 */
export async function runAdaptiveWarmup(
  phrase: string = WARMUP_PHRASE,
): Promise<void> {
  if (getPreferDeviceEngine() || warmupAttempted) return;
  warmupAttempted = true;
  const loaded = await ensureLocalTts();
  if (loaded.state !== "ready") return; // No Kokoro; per-sentence device fallback covers it.
  const phraseDurationMs = estimateSentenceDurationMs(phrase);
  const startedAt = Date.now();
  try {
    await requestSynthesis(phrase, DEFAULT_SHABERU_VOICE_ID);
  } catch {
    return; // Warm-up synthesis failed; leave the call to per-sentence fallback.
  }
  const synthesisMs = Date.now() - startedAt;
  if (shouldPreferDeviceEngine(synthesisMs, phraseDurationMs)) {
    setPreferDeviceEngine(true);
    terminateLocalTts();
  }
}

/**
 * Synthesize one sentence with the best available engine.
 *
 * Falls back to the instant Web Speech engine while Kokoro downloads and for
 * locales/voices Kokoro cannot cover, so playback always starts immediately.
 */
export async function synthesizeForPlayback(
  text: string,
  voiceId: string,
  speed = 1,
): Promise<LocalSpeech> {
  const preset = findVoice(voiceId) ?? findVoice(DEFAULT_SHABERU_VOICE_ID);
  if (!preset) {
    throw new LocalTtsError("unknown-voice", `Unknown voice "${voiceId}".`);
  }
  if (getPreferDeviceEngine()) {
    // Adaptive fallback: warm-up proved Kokoro synthesizes too slowly to keep
    // up on this device, so the instant Web Speech engine narrates instead.
    return deviceSpeech(text, preset, speed);
  }
  if (resolveSentenceEngine(preset) !== "kokoro") {
    return deviceSpeech(text, preset, speed);
  }

  // Kick the model download in the background on first use.
  if (status.state === "idle") void ensureLocalTts().catch(() => undefined);
  if (status.state !== "ready") {
    // First visit: narrate instantly with the device engine while Kokoro
    // initializes; later sentences pick up the neural voice automatically.
    return deviceSpeech(text, preset, speed);
  }

  try {
    const result = await requestSynthesis(text, preset.id);
    return kokoroSpeech(text, result);
  } catch (cause) {
    if (cause instanceof LocalTtsError) {
      console.warn(
        `[shaberu] Kokoro synthesis unavailable (${cause.code}); using device voice: ${cause.message}`,
      );
    } else {
      console.warn("[shaberu] Kokoro synthesis failed; using device voice", cause);
    }
    return deviceSpeech(text, preset, speed);
  }
}

/**
 * Kokoro-only synthesis used by the prefetch cache and offline downloads.
 * Rejects when the engine is not ready or the voice cannot run in-browser.
 */
export async function synthesizeKokoro(
  text: string,
  voiceId: string,
): Promise<LocalKokoroSpeech> {
  const preset = findVoice(voiceId);
  if (!preset) {
    throw new LocalTtsError("unknown-voice", `Unknown voice "${voiceId}".`);
  }
  if (resolveSentenceEngine(preset) !== "kokoro") {
    throw new LocalTtsError(
      "voice-not-kokoro",
      `Voice "${preset.name}" is narrated by the device engine.`,
    );
  }
  if (status.state !== "ready") {
    throw new LocalTtsError(
      "engine-not-ready",
      "The Kokoro engine is still initializing.",
    );
  }
  const result = await requestSynthesis(text, preset.id);
  return kokoroSpeech(text, result);
}

/**
 * Pre-buffer the next sentence inside the worker while the current one plays,
 * so sentence transitions stay gapless. Fire-and-forget by design.
 */
export function prepareSentence(text: string, voiceId: string): void {
  const trimmed = speechText(text);
  if (!trimmed) return;
  const preset = findVoice(voiceId);
  if (!preset || resolveSentenceEngine(preset) !== "kokoro") return;
  if (status.state !== "ready") return;
  try {
    const instance = ensureWorker();
    const requestId = nextRequestId++;
    pending.set(requestId, {
      resolve: () => undefined,
      reject: () => undefined,
      prepare: true,
    });
    instance.postMessage({
      type: "prepare",
      requestId,
      text: trimmed,
      voice: preset.id,
      speed: 1,
    });
  } catch {
    // Pre-buffering is an optimization; failures are silent.
  }
}

/** Encode 32-bit mono PCM samples as a 16-bit WAV blob. */
export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * Synthesize a whole page for offline storage. Requires the in-browser Kokoro
 * engine (Web Speech audio cannot be captured to a file).
 */
export async function synthesizeChapter(
  sentences: string[],
  voiceId: string,
): Promise<Blob> {
  const preset = findVoice(voiceId) ?? findVoice(DEFAULT_SHABERU_VOICE_ID);
  if (!preset || resolveSentenceEngine(preset) !== "kokoro") {
    throw new LocalTtsError(
      "voice-not-kokoro",
      "Offline chapters need an in-browser Kokoro voice (American or British English).",
    );
  }
  if (status.state !== "ready") {
    throw new LocalTtsError(
      "engine-not-ready",
      "The Kokoro engine is still downloading. Try again in a moment.",
    );
  }
  const chunks: Float32Array[] = [];
  let sampleRate = 24000;
  for (const sentence of sentences) {
    const trimmed = speechText(sentence);
    if (!trimmed) continue;
    const result = await requestSynthesis(trimmed, preset.id);
    chunks.push(result.audio);
    sampleRate = result.sampleRate || sampleRate;
  }
  if (chunks.length === 0) {
    throw new LocalTtsError("empty-chapter", "This page has no text to save.");
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return encodeWav(merged, sampleRate);
}
