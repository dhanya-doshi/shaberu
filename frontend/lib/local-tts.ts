import {
  DEFAULT_SHABERU_VOICE_ID,
  KOKORO_DTYPE,
  KOKORO_MODEL_ID,
  findVoice,
  normalizeVoiceGender,
} from "./voices";
import { pickWebSpeechLocale } from "./web-speech";
import { stripMarkdownForSpeech } from "./formatting";
import {
  estimateSentenceDurationMs,
  makeProportionalWordBoundaries,
} from "./words";
import type { VoicePreset, WordBoundary } from "./types";

/**
 * Client-side speech engine manager.
 *
 * Primary engine: the Apache-2.0 Kokoro-82M v1.0 model running in a dedicated
 * Web Worker (`src/workers/ttsWorker.ts`) on WASM+q8 by default (WebGPU+fp32
 * only when an adapter probe succeeds). Model weights are cached in browser
 * storage after the first load, and a slow first load is never abandoned or
 * killed — the UI shows live download progress instead.
 *
 * Browser Web Speech: primary for the explicit device-only catalog extras
 * (Cantonese `zh-HK`, Indian English `en-IN`), explicit Fast Native Voice
 * opt-in, or as a visibly surfaced fallback when Kokoro genuinely crashes.
 */

export type LocalTtsState =
  | "idle"
  | "loading"
  | "warming"
  | "ready"
  | "error";

export interface LocalTtsStatus {
  state: LocalTtsState;
  device: "webgpu" | "wasm" | null;
  /** 0..1 download progress while loading, null when unknown. */
  progress: number | null;
  error: string | null;
  /** True once the worker actually returned synthesized Kokoro audio. */
  producedAudio: boolean;
  /**
   * Short reason shown in the UI whenever playback is using browser TTS
   * instead of Kokoro (e.g. after a genuine load/synthesis crash).
   */
  fallbackReason: string | null;
}

export type LocalSpeechEngine = "kokoro" | "device";

export const ENGINE_LABEL_ACTIVE = "Kokoro Neural · Active";
export const ENGINE_LABEL_LOADING = "Loading neural model...";
export const ENGINE_LABEL_WARMING = "Warming up...";
export const ENGINE_LABEL_READY = "Kokoro Neural · Ready";
export const ENGINE_LABEL_FALLBACK = "Fallback: Browser TTS";

/** Compact copy shown while the post-load warm-up synthesis runs. */
export const WARMING_TEXT = "Warming up neural voice...";

export type LocalTtsBadgeKind = "active" | "loading" | "ready" | "fallback";

export interface LocalTtsEngineBadge {
  kind: LocalTtsBadgeKind;
  /** Badge label shown in the voice picker header. */
  label: string;
  /** Compact detail/reason shown on hover or click. */
  detail: string;
  /** Short fallback reason when `kind === "fallback"`. */
  reason: string | null;
  /** 0..100 download percentage while loading, otherwise null. */
  percent: number | null;
  /** Compact loading copy, e.g. `Loading neural voice 45%...`. */
  loadingText: string | null;
}

/** 0..100 percentage derived from a 0..1 progress value, or null. */
export function progressPercent(progress: number | null): number | null {
  if (progress === null || !Number.isFinite(progress)) return null;
  return Math.round(Math.min(Math.max(progress, 0), 1) * 100);
}

/** Compact loading progress copy shown inside the trigger/popover. */
export function formatLoadingProgress(progress: number | null): string {
  const percent = progressPercent(progress);
  return percent === null
    ? "Loading neural voice..."
    : `Loading neural voice ${percent}%...`;
}

/**
 * Pure helper describing the live engine indicator for the voice picker.
 * Never lets a Kokoro voice name mask an active browser-TTS fallback.
 */
export function describeLocalTtsBadge(
  status: LocalTtsStatus = getLocalTtsStatus(),
  options: { preferDeviceEngine?: boolean; deviceVoice?: boolean } = {},
): LocalTtsEngineBadge {
  if (options.preferDeviceEngine) {
    const reason = "Fast Native Voice is enabled.";
    return {
      kind: "fallback",
      label: ENGINE_LABEL_FALLBACK,
      detail: reason,
      reason,
      percent: null,
      loadingText: null,
    };
  }
  if (options.deviceVoice) {
    const reason = "Device voice uses browser TTS.";
    return {
      kind: "fallback",
      label: ENGINE_LABEL_FALLBACK,
      detail: reason,
      reason,
      percent: null,
      loadingText: null,
    };
  }
  if (status.fallbackReason) {
    return {
      kind: "fallback",
      label: ENGINE_LABEL_FALLBACK,
      detail: status.fallbackReason,
      reason: status.fallbackReason,
      percent: null,
      loadingText: null,
    };
  }
  if (status.state === "error") {
    const reason = status.error || "Kokoro failed to load.";
    return {
      kind: "fallback",
      label: ENGINE_LABEL_FALLBACK,
      detail: reason,
      reason,
      percent: null,
      loadingText: null,
    };
  }
  if (status.state === "warming") {
    // Model weights are resident; the worker is running its tiny discarded
    // warm-up synthesis so the first real sentence is fast.
    return {
      kind: "loading",
      label: ENGINE_LABEL_WARMING,
      detail: WARMING_TEXT,
      reason: null,
      percent: 100,
      loadingText: WARMING_TEXT,
    };
  }
  if (status.state === "loading" || status.state === "idle") {
    const percent = progressPercent(status.progress);
    const loadingText = formatLoadingProgress(status.progress);
    return {
      kind: "loading",
      label:
        percent === null
          ? ENGINE_LABEL_LOADING
          : `${ENGINE_LABEL_LOADING} ${percent}%`,
      detail: loadingText,
      reason: null,
      percent,
      loadingText,
    };
  }
  if (status.producedAudio) {
    return {
      kind: "active",
      label: ENGINE_LABEL_ACTIVE,
      detail: "Kokoro-82M is synthesizing speech locally in your browser.",
      reason: null,
      percent: null,
      loadingText: null,
    };
  }
  return {
    kind: "ready",
    label: ENGINE_LABEL_READY,
    detail: "Kokoro-82M is loaded and ready to narrate.",
    reason: null,
    percent: null,
    loadingText: null,
  };
}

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
 * A hung Kokoro inference must never stall playback: after the budget the
 * sentence is narrated by the device engine instead. The first synthesis of a
 * session is "cold" (WASM/GPU kernels may still be compiling) and gets a
 * generous budget; once the engine has proven it can synthesize — via the
 * post-load warm-up or a first successful result — inference is "warm" and a
 * tighter budget trips faster, so a genuine hang recovers quickly instead of
 * leaving the reader stuck on "buffering".
 */
const COLD_SYNTHESIS_TIMEOUT_MS = 30_000;
const WARM_SYNTHESIS_TIMEOUT_MS = 18_000;

let worker: Worker | null = null;
let status: LocalTtsStatus = {
  state: "idle",
  device: null,
  progress: null,
  error: null,
  producedAudio: false,
  fallbackReason: null,
};
const listeners = new Set<() => void>();
const pending = new Map<number, PendingRequest>();
let nextRequestId = 1;
let readyPromise: Promise<LocalTtsStatus> | null = null;
let readyResolve: ((value: LocalTtsStatus) => void) | null = null;
/** True once the engine has proven it can synthesize (warm-up or a result). */
let synthesisWarm = false;
/** Count of in-flight synthesize requests (drives the buffering flag). */
let inFlightSynthesis = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

/** Resolve (once) the pending ``ensureLocalTts`` promise. */
function settleReady(): void {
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

function shortReason(reason: string, fallback = "Kokoro failed."): string {
  const cleaned = String(reason ?? "").trim();
  if (!cleaned) return fallback;
  const singleLine = cleaned.replace(/\s+/g, " ");
  return singleLine.length > 160
    ? `${singleLine.slice(0, 157)}...`
    : singleLine;
}

function noteFallback(reason: string): void {
  const short = shortReason(reason);
  if (status.fallbackReason !== short) {
    console.error(
      `[shaberu] Kokoro-82M unavailable; using browser TTS fallback: ${short}`,
    );
  }
  setStatus({ fallbackReason: short });
}

function noteKokoroSuccess(): void {
  // The first successful result also proves the engine is warm.
  synthesisWarm = true;
  setStatus({ producedAudio: true, fallbackReason: null, error: null });
}

/** True while at least one Kokoro synthesis request is in flight. */
export function isLocalTtsBuffering(): boolean {
  return inFlightSynthesis > 0;
}

/** `crossOriginIsolated` for timeout diagnostics (false when headers are absent). */
function getCrossOriginIsolated(): boolean {
  if (typeof window === "undefined") return false;
  return window.crossOriginIsolated === true;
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
  const instance = worker;
  instance.onmessage = (event: MessageEvent) => {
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
      /** True when the worker's post-load warm-up synthesis succeeded. */
      warm?: boolean;
    };
    if (!data || typeof data !== "object") return;

    if (data.type === "status") {
      const nextState = data.state ?? "idle";
      // A successful post-load warm-up means inference is already proven fast;
      // subsequent syntheses use the tighter warm budget.
      if (data.warm === true) synthesisWarm = true;
      const nextProgress =
        data.progress !== undefined
          ? data.progress
          : nextState === "ready" || nextState === "warming"
            ? 1
            : nextState === "error"
              ? null
              : status.progress;
      const nextError =
        nextState === "error" ? data.error ?? "Unknown error" : null;
      if (nextState === "error") {
        console.error(`[shaberu] Kokoro-82M failed to load: ${nextError}`);
      }
      setStatus({
        state: nextState,
        device: data.device ?? status.device,
        progress: nextProgress,
        error: nextError,
        producedAudio: nextState === "loading" ? false : status.producedAudio,
        fallbackReason:
          nextState === "error"
            ? shortReason(nextError ?? "Kokoro failed to load.")
            : nextState === "loading" ||
                nextState === "warming" ||
                nextState === "ready"
              ? null
              : status.fallbackReason,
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
      noteKokoroSuccess();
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
  instance.onerror = (event: ErrorEvent) => {
    const message = event.message || "Speech worker crashed.";
    console.error("[shaberu] Kokoro-82M speech worker crashed:", message);
    const failed = worker;
    worker = null;
    try {
      failed?.terminate();
    } catch {
      // Ignore teardown races.
    }
    setStatus({
      state: "error",
      progress: null,
      error: message,
      producedAudio: false,
      fallbackReason: shortReason(message, "Speech worker crashed."),
    });
    rejectAllPending(new LocalTtsError("worker-error", message));
    settleReady();
  };
  return instance;
}

/**
 * Start (or join) the Kokoro model load. Resolves once the engine reaches
 * `ready` or `error` so callers can await a definite state. A slow first
 * download is never timed out or killed; the UI shows live progress.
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
    console.error("[shaberu] Kokoro-82M worker could not start:", cause);
    setStatus({
      state: "error",
      progress: null,
      error: message,
      producedAudio: false,
      fallbackReason: shortReason(message, "Kokoro worker could not start."),
    });
    return Promise.resolve(status);
  }
  setStatus({
    state: "loading",
    progress: 0,
    error: null,
    producedAudio: false,
    fallbackReason: null,
  });
  const pendingLoad = new Promise<LocalTtsStatus>((resolve) => {
    readyResolve = resolve;
  });
  readyPromise = pendingLoad;
  try {
    instance.postMessage({
      type: "init",
      modelId: KOKORO_MODEL_ID,
      dtype: KOKORO_DTYPE,
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error("[shaberu] Could not start Kokoro-82M initialization:", cause);
    setStatus({
      state: "error",
      progress: null,
      error: message,
      producedAudio: false,
      fallbackReason: shortReason(message, "Could not start Kokoro."),
    });
    settleReady();
  }
  // Return the captured promise: a worker that answers during postMessage can
  // settle (and null ``readyPromise``) before this line runs.
  return pendingLoad;
}

/**
 * Warm the singleton Kokoro worker when a document opens. Simple preload only:
 * it never times out, never measures speed, and never disables or terminates
 * the worker after a slow first load.
 */
export function preloadLocalTts(): void {
  if (getPreferDeviceEngine()) return;
  if (status.state === "idle") {
    void ensureLocalTts().catch((cause) => {
      console.error("[shaberu] Kokoro-82M preload failed:", cause);
    });
  }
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
  const startedAt = Date.now();
  inFlightSynthesis += 1;
  return new Promise<WorkerResult>((resolve, reject) => {
    // Single settlement gate: clears the timer and the buffering flag exactly
    // once, whether the request resolves, errors, times out, or is cancelled.
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      inFlightSynthesis = Math.max(inFlightSynthesis - 1, 0);
      settle();
    };
    // A hung worker (deadlocked WebGPU inference, stalled WASM) must never
    // leave playback waiting forever. Cold synthesis gets a generous budget;
    // warm synthesis trips faster so a genuine hang recovers quickly instead
    // of leaving the reader stuck on "buffering".
    const timeoutMs = synthesisWarm
      ? WARM_SYNTHESIS_TIMEOUT_MS
      : COLD_SYNTHESIS_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (!pending.has(requestId)) {
        finish(() => {});
        return;
      }
      // Invalidate the request token first so a late result can never play.
      pending.delete(requestId);
      try {
        instance.postMessage({ type: "cancel", requestId });
      } catch {
        // Ignore worker post failures during teardown.
      }
      const elapsedMs = Date.now() - startedAt;
      const error = new LocalTtsError(
        "synthesis-timeout",
        `Kokoro synthesis timed out after ${Math.round(elapsedMs / 1000)}s; the device engine will narrate this sentence.`,
      );
      console.error(
        `[shaberu] Kokoro-82M synthesis timed out after ${elapsedMs}ms ` +
          `(device=${status.device ?? "unknown"}, dtype=${KOKORO_DTYPE}, ` +
          `crossOriginIsolated=${getCrossOriginIsolated()}); ` +
          `falling back to browser TTS.`,
        error,
      );
      finish(() => reject(error));
    }, timeoutMs);
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    pending.set(requestId, {
      resolve: (result) => {
        clearTimer();
        finish(() =>
          resolve(
            result ?? {
              audio: new Float32Array(0),
              sampleRate: 24000,
              durationMs: 0,
            },
          ),
        );
      },
      reject: (error) => {
        clearTimer();
        finish(() => reject(error));
      },
    });
    try {
      instance.postMessage({
        type: "synthesize",
        requestId,
        text: speechText(text),
        voice: voiceId,
        // Playback speed is applied to the audio element (pitch-preserving and
        // live-adjustable); Kokoro synthesizes at its native 1.0x.
        speed: 1,
      });
    } catch (cause) {
      clearTimer();
      pending.delete(requestId);
      finish(() =>
        reject(
          new LocalTtsError(
            "worker-error",
            cause instanceof Error ? cause.message : String(cause),
          ),
        ),
      );
    }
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

/** Which engine should narrate a catalog voice. */
export function resolveSentenceEngine(
  preset: VoicePreset | null,
): LocalSpeechEngine {
  if (!preset) return "device";
  return preset.engine === "kokoro" ? "kokoro" : "device";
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
  const gender = normalizeVoiceGender(preset.gender);
  const pick = pickWebSpeechLocale(locales, undefined, gender);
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
 * touching the Kokoro engine. Used for explicit device-only catalog voices,
 * Fast Native Voice opt-in, and the visibly surfaced fallback when Kokoro
 * genuinely crashes. Returns ``null`` only for an unknown voice.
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
 * Explicit Fast Native Voice opt-in. Defaults to `false` so Kokoro-82M is the
 * primary narrator; only the user's toggle (or a persisted explicit choice)
 * switches playback to browser TTS.
 */
const PREFER_DEVICE_ENGINE_KEY = "shaberu.preferDeviceEngine";

let preferDeviceEngine = false;
let preferDeviceEngineLoaded = false;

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
  emit();
}

/**
 * Record a visibly surfaced browser-TTS fallback that happened outside the
 * worker synthesis path (for example when `HTMLAudioElement.play()` rejects
 * and the sentence must be narrated by Web Speech instead).
 */
export function reportPlaybackFallback(reason: string): void {
  noteFallback(reason || "Browser audio playback failed.");
}

/**
 * Prime the native Web Speech engine inside a user gesture.
 *
 * Some mobile browsers keep `speechSynthesis` muted until it is first "touched"
 * by a real user activation. Calling this from the Play/Pause handler (which
 * runs synchronously inside the tap) populates the voice list and unlocks the
 * engine, so the Kokoro→browser-TTS fallback can actually produce audio on the
 * first attempt instead of staying silent. Best-effort: every playback path
 * keeps its own fallbacks.
 */
export function primeSpeechSynthesis(): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    // The device-voice list loads asynchronously in some browsers; touch it.
    window.speechSynthesis.getVoices();
    // A silent utterance within the gesture unlocks the engine on iOS/Android.
    const utterance = new SpeechSynthesisUtterance(" ");
    utterance.volume = 0;
    window.speechSynthesis.speak(utterance);
  } catch {
    // Priming is an optimization; narration paths handle their own fallbacks.
  }
}

/** Stop the worker and reset engine state (explicit teardown only). */
export function terminateLocalTts(): void {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // Ignore teardown races.
    }
    worker = null;
  }
  rejectAllPending(new LocalTtsError("worker-error", "Speech worker terminated."));
  readyPromise = null;
  readyResolve = null;
  setStatus({
    state: "idle",
    device: null,
    progress: null,
    error: null,
    producedAudio: false,
    fallbackReason: null,
  });
}

/**
 * Synthesize one sentence with the local Kokoro-82M engine.
 *
 * Kokoro is always the primary engine. While the model loads, callers await
 * `ensureLocalTts()` (the UI shows progress) instead of abandoning the worker;
 * only an explicit Fast Native opt-in, a device-only catalog voice, or a
 * genuine Kokoro crash falls back to browser TTS, and crashes are logged with
 * `console.error` and recorded in `status.fallbackReason` for the UI badge.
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
    // Explicit opt-in only: never triggered automatically.
    return deviceSpeech(text, preset, speed);
  }
  if (resolveSentenceEngine(preset) !== "kokoro") {
    return deviceSpeech(text, preset, speed);
  }

  if (
    status.state === "idle" ||
    status.state === "loading" ||
    status.state === "warming"
  ) {
    await ensureLocalTts();
  }
  if (status.state !== "ready") {
    noteFallback(status.error || status.fallbackReason || "Kokoro failed to load.");
    return deviceSpeech(text, preset, speed);
  }

  try {
    const result = await requestSynthesis(text, preset.id);
    noteKokoroSuccess();
    return kokoroSpeech(text, result);
  } catch (cause) {
    // A skipped/seeked request is not an engine failure: let the stale caller
    // discard the result without flagging a browser-TTS fallback.
    if (cause instanceof LocalTtsError && cause.code === "cancelled") {
      return deviceSpeech(text, preset, speed);
    }
    const reason =
      cause instanceof LocalTtsError
        ? `${cause.code}: ${cause.message}`
        : cause instanceof Error
          ? cause.message
          : String(cause);
    noteFallback(reason || "Kokoro synthesis failed.");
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
  noteKokoroSuccess();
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
      "Offline chapters need an in-browser Kokoro voice.",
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
