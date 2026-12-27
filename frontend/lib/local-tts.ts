import {
  getCloudTtsStatus,
  synthesizeCloudTts,
} from "./api";
import {
  DEFAULT_SHABERU_VOICE_ID,
  KOKORO_DTYPE,
  KOKORO_MODEL_ID,
  findVoice,
  normalizeVoiceGender,
} from "./voices";
import { isMobileTtsDevice } from "./tts-device";
import { pickWebSpeechLocaleWithPreference } from "./web-speech";
import { isNeuralOnlyEnforced } from "./neural-only";
import { stripMarkdownForSpeech } from "./formatting";
import {
  KittenTtsError,
  cancelKittenSynthesis,
  describeKittenBadge,
  ensureKittenTts,
  getKittenForceOverride,
  getKittenStatus,
  noteKittenNonEnglishRouting,
  noteKittenPackMissing,
  refreshKittenPackInstalled,
  routeKittenSentence,
  synthesizeKittenSentence,
  type KittenSpeech,
  type KittenTtsStatus,
} from "./kitten-tts";
import {
  estimateSentenceDurationMs,
  makeProportionalWordBoundaries,
} from "./words";
import type { CloudTtsStatus, VoicePreset, WordBoundary } from "./types";

/**
 * Speech engine manager: Cloud Neural → opt-in desktop WASM → instant browser.
 *
 * Priority for narration:
 * 1. **Cloud Neural** (`TTS_API_URL` proxied by the backend's `/api/tts`):
 *    primary on mobile and desktop whenever `/api/tts/status` reports
 *    `configured && reachable`. Small MP3/WAV clips stream from the backend
 *    with rolling prefetch of the next two sentences — no WASM, no ~90 MB
 *    mobile download, no 18-second synthesis timeout.
 * 2. **Local Browser Kokoro WASM**: strictly an explicit desktop-only opt-in,
 *    off by default and never auto-started on phones/tablets.
 * 3. **Browser Web Speech** (`window.speechSynthesis`): instant zero-wait
 *    fallback whenever Cloud Neural is unconfigured, sleeping, or returns 503,
 *    and the engine for explicit device-only catalog voices (Cantonese zh-HK,
 *    Indian English en-IN) or the user's Fast Native Voice choice.
 */

export type LocalTtsState =
  | "idle"
  | "loading"
  | "warming"
  | "ready"
  | "error";

/** Last known state of the optional Cloud Neural TTS proxy. */
export interface CloudTtsSnapshot {
  configured: boolean;
  reachable: boolean;
  provider: "cloud_kokoro" | "none";
  voices: string[];
  /** True once a probe has settled (success, unconfigured, or timeout). */
  checked: boolean;
  /** True while the bounded status probe is in flight. */
  checking: boolean;
  /** Short explanation when the cloud endpoint is asleep/unreachable. */
  reason: string | null;
}

export interface LocalTtsStatus {
  state: LocalTtsState;
  device: "webgpu" | "wasm" | null;
  /** 0..1 download progress while loading, null when unknown. */
  progress: number | null;
  error: string | null;
  /** True once the local WASM worker actually returned synthesized audio. */
  producedAudio: boolean;
  /**
   * Short reason shown in the UI whenever playback had to leave an explicitly
   * enabled local WASM engine (e.g. after a genuine load/synthesis crash).
   */
  fallbackReason: string | null;
  /** Honest snapshot of the backend Cloud Neural TTS proxy status. */
  cloud: CloudTtsSnapshot;
  /** True once Cloud Neural actually returned narration audio. */
  cloudProducedAudio: boolean;
  /**
   * Session circuit-breaker: set the moment a local Kokoro-82M synthesis
   * times out on this device. While true, playback skips the local WASM
   * engine entirely and narrates with instant Browser TTS instead of paying
   * the (e.g. 18s) timeout on every single sentence. Cleared only by an
   * explicit ``retryLocalKokoro()`` (the popover's "Retry Neural" button).
   */
  localTripped: boolean;
}

export type LocalSpeechEngine = "kokoro" | "kitten" | "device" | "cloud";

export const ENGINE_LABEL_CLOUD_ACTIVE = "Cloud Neural · Active";
export const ENGINE_LABEL_LOCAL_DESKTOP = "Local Neural · Desktop";
export const ENGINE_LABEL_BROWSER_INSTANT = "Browser TTS · Instant";
export const ENGINE_LABEL_LOADING = "Loading neural model...";
export const ENGINE_LABEL_WARMING = "Warming up...";
export const ENGINE_LABEL_READY = "Kokoro Neural · Ready";
export const ENGINE_LABEL_FALLBACK = ENGINE_LABEL_BROWSER_INSTANT;
export const ENGINE_LABEL_ACTIVE = ENGINE_LABEL_CLOUD_ACTIVE;

/** Compact copy shown while the post-load warm-up synthesis runs. */
export const WARMING_TEXT = "Warming up neural voice...";

/** Shown on the local WASM toggle for phone/tablet users. */
export const LOCAL_WASM_MOBILE_NOTE = "Desktop only — heavy on mobile";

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
 *
 * Honest priority mirroring playback: Cloud Neural (configured + reachable) →
 * Local Neural (explicit desktop-only WASM opt-in) → Browser TTS Instant
 * (unconfigured/waking cloud or explicit device voice). Normal browser-TTS
 * playback is a calm, healthy "ready" badge, never a red error banner.
 */
export function describeLocalTtsBadge(
  status: LocalTtsStatus = getLocalTtsStatus(),
  options: {
    preferDeviceEngine?: boolean;
    deviceVoice?: boolean;
    localWasmOptIn?: boolean;
    mobile?: boolean;
    /** True when the selected catalog voice belongs to the KittenTTS pack. */
    kittenVoice?: boolean;
    /** Live KittenTTS pack state (defaults to the store snapshot). */
    kittenStatus?: KittenTtsStatus;
  } = {},
): LocalTtsEngineBadge {
  const mobile = options.mobile ?? isMobileTtsDevice();
  const wasmOptIn =
    (options.localWasmOptIn ?? getLocalWasmOptIn()) && !mobile;
  const cloud = status.cloud ?? emptyCloudSnapshot();
  const browserInstant = (detail: string): LocalTtsEngineBadge => ({
    kind: "ready",
    label: ENGINE_LABEL_BROWSER_INSTANT,
    detail,
    reason: null,
    percent: null,
    loadingText: null,
  });

  if (options.preferDeviceEngine) {
    return browserInstant("Fast Native Voice is enabled — instant browser TTS.");
  }
  if (options.deviceVoice) {
    return browserInstant("Device voice uses the browser's Web Speech engine.");
  }
  if (options.kittenVoice) {
    // KittenTTS voices are narrated by the local pack engine (or Browser TTS
    // when the pack is missing/tripped/non-English); Cloud Kokoro cannot
    // speak kitten voice ids, so the pack badge wins over the cloud badge.
    const kitten = describeKittenBadge(options.kittenStatus ?? getKittenStatus());
    return {
      kind: kitten.kind,
      label: kitten.label,
      detail: kitten.detail,
      reason: kitten.reason,
      percent: kitten.percent,
      loadingText: kitten.loadingText,
    };
  }
  if (cloud.configured && cloud.reachable) {
    if (status.fallbackReason) {
      return {
        kind: "fallback",
        label: ENGINE_LABEL_BROWSER_INSTANT,
        detail: status.fallbackReason,
        reason: status.fallbackReason,
        percent: null,
        loadingText: null,
      };
    }
    return {
      kind: "active",
      label: ENGINE_LABEL_CLOUD_ACTIVE,
      detail: "Cloud Kokoro-82M is narrating with rolling sentence prefetch.",
      reason: null,
      percent: null,
      loadingText: null,
    };
  }
  if (wasmOptIn) {
    if (status.fallbackReason) {
      return {
        kind: "fallback",
        label: ENGINE_LABEL_BROWSER_INSTANT,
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
        label: ENGINE_LABEL_BROWSER_INSTANT,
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
    return {
      kind: "active",
      label: ENGINE_LABEL_LOCAL_DESKTOP,
      detail: "Kokoro-82M WASM is running locally on this desktop.",
      reason: null,
      percent: null,
      loadingText: null,
    };
  }
  if (cloud.checking) {
    return browserInstant(
      "Checking Cloud Neural TTS — browser voice narrates instantly meanwhile.",
    );
  }
  if (cloud.configured && !cloud.reachable) {
    return browserInstant(
      cloud.reason
        ? `Cloud Neural TTS unavailable (${cloud.reason}); browser voice narrates instantly.`
        : "Cloud Neural TTS is sleeping or unreachable — browser voice narrates instantly.",
    );
  }
  if (cloud.checked && !cloud.configured) {
    return browserInstant(
      "Cloud Neural TTS is not configured — instant browser voice.",
    );
  }
  return browserInstant(
    "Instant browser voice — no model download or timeout.",
  );
}

export interface LocalKokoroSpeech {
  kind: "kokoro";
  /** Audio blob synthesized by the local in-browser Kokoro-82M worker. */
  blob: Blob;
  wordBoundaries: WordBoundary[];
  durationMs: number;
}

export interface CloudKokoroSpeech {
  kind: "cloud";
  /** Audio blob streamed from the backend's Cloud Neural TTS proxy. */
  blob: Blob;
  wordBoundaries: WordBoundary[];
  durationMs: number;
  /** Shaberu preset id used for the cloud request. */
  voiceId: string;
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

export type LocalSpeech =
  | LocalKokoroSpeech
  | CloudKokoroSpeech
  | LocalDeviceSpeech
  | KittenSpeech;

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

const CLOUD_STATUS_TTL_MS = 30_000;
const CLOUD_STATUS_UNREACHABLE_TTL_MS = 20_000;
const CLOUD_STATUS_UNCONFIGURED_TTL_MS = 60_000;
const CLOUD_AUDIO_CACHE_MAX_ENTRIES = 12;

function emptyCloudSnapshot(): CloudTtsSnapshot {
  return {
    configured: false,
    reachable: false,
    provider: "none",
    voices: [],
    checked: false,
    checking: false,
    reason: null,
  };
}

let worker: Worker | null = null;
let status: LocalTtsStatus = {
  state: "idle",
  device: null,
  progress: null,
  error: null,
  producedAudio: false,
  fallbackReason: null,
  cloud: emptyCloudSnapshot(),
  cloudProducedAudio: false,
  localTripped: false,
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
/** Bounded rolling cache of cloud audio keyed by voice + spoken text. */
const cloudAudioCache = new Map<string, Promise<Blob>>();
let cloudStatusExpiresAt = 0;
let cloudStatusPromise: Promise<CloudTtsSnapshot> | null = null;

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

/** True while the local-neural session circuit-breaker is tripped. */
export function isLocalKokoroTripped(): boolean {
  return status.localTripped;
}

/**
 * Clear the local-neural session circuit-breaker — the "Retry Neural" button
 * inside the Choose-a-voice popover. Resets the paused state so the next
 * sentence attempts local Kokoro again, and kicks a fresh engine load if the
 * worker was torn down. The timeout that tripped the breaker is deliberately
 * NOT retried automatically: a device that genuinely stalls would otherwise
 * re-freeze playback on every sentence. The user opts back in with one tap.
 */
export function retryLocalKokoro(): void {
  if (!status.localTripped && status.state !== "error") return;
  setStatus({ localTripped: false, fallbackReason: null, error: null });
  if (status.state === "idle" || status.state === "error") {
    void ensureLocalTts().catch(() => undefined);
  }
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
  if (isMobileTtsDevice()) {
    // Hard guard: phones/tablets must never download the ~90 MB WASM model or
    // auto-start the worker, even if a stale opt-in flag or direct caller tries.
    const message =
      "Local Browser Kokoro WASM is desktop-only; mobile uses Cloud Neural or Instant Browser TTS.";
    if (status.state !== "error" || status.error !== message) {
      console.warn(`[shaberu] ${message}`);
      setStatus({
        state: "error",
        progress: null,
        error: message,
        producedAudio: false,
        fallbackReason: shortReason(message, "Local WASM is disabled on mobile."),
      });
    }
    return Promise.resolve(status);
  }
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
 * Warm the right engine when a document opens, without ever forcing heavy
 * work on phones:
 * - Always kick off the bounded Cloud Neural status probe (~3s max, cached).
 * - Only start the local WASM worker when the desktop user explicitly opted
 *   in via Local WASM Voice. Mobile devices never auto-load the worker.
 */
export function preloadLocalTts(): void {
  void ensureCloudTtsStatus().catch(() => undefined);
  if (getPreferDeviceEngine()) return;
  if (!isLocalWasmEnabled()) return;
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
          `crossOriginIsolated=${getCrossOriginIsolated()}, ` +
          `sentenceLen=${text.length}); ` +
          `falling back to browser TTS and tripping the local-neural ` +
          `circuit-breaker for the rest of this session.`,
        error,
      );
      // Trip the session circuit-breaker. One timeout on this device is enough
      // evidence that local Kokoro will stall again, so playback skips it for
      // the remainder of the session instead of re-paying the full timeout
      // budget on every single sentence. The popover's "Retry Neural" button
      // (retryLocalKokoro) is the only way to clear it.
      if (!status.localTripped) setStatus({ localTripped: true });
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
  // The KittenTTS store serializes its own requests; cancelling it here keeps
  // skip/seek/new-track teardown uniform across every local engine.
  kittenPrefetchCache.clear();
  cancelKittenSynthesis();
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
  if (preset.engine === "kokoro") return "kokoro";
  if (preset.engine === "kitten") return "kitten";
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
  const gender = normalizeVoiceGender(preset.gender);
  // Honor the reader's explicitly chosen device `voiceURI` (persisted under
  // `shaberu_browser_voice_uri`) whenever it still matches the locale; never
  // silently substitute a different Browser TTS voice over the choice.
  const pick = pickWebSpeechLocaleWithPreference(locales, undefined, gender);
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

// ---------------------------------------------------------------------------
// KittenTTS 0.8 Nano local pack (singleton worker, ~25 MB one-time download)
// ---------------------------------------------------------------------------

/**
 * Narrate one sentence with a KittenTTS catalog voice.
 *
 * Routing rules (all fallbacks are instant Browser TTS, never a hang):
 * - Non-Latin scripts bypass KittenTTS entirely (the pack is `en-us` only)
 *   with a subtle badge reason.
 * - A missing pack never auto-downloads mid-read: playback stays on Browser
 *   TTS and the Local Pack section offers "Download & Enable".
 * - The session circuit-breaker (warm-up slower-than-realtime, repeated
 *   synthesis failures) skips the engine with the exact reason + Retry.
 * - Otherwise the engine initializes from the verified Cache API copy and
 *   synthesizes transferable 24 kHz PCM (no WAV, no Blob URLs).
 */
/** Rolling KittenTTS prefetch cache (up to 3 clauses/sentences ahead). */
export const KITTEN_PREFETCH_LOOKAHEAD = 3;
const kittenPrefetchCache = new Map<string, Promise<LocalSpeech>>();

function kittenSpeechCacheKey(text: string, voiceId: string): string {
  return `${voiceId}\u0000${speechText(text)}`;
}

/**
 * Start synthesizing up to the next 3 KittenTTS sentences/clauses ahead of
 * playback. The worker serializes inference, so these queue behind the
 * current sentence and are consumed by `kittenSpeechForPlayback` when their
 * turn arrives — keeping a rolling pre-buffer without re-synthesis.
 */
export function prefetchKittenSpeech(
  sentences: Array<{ text: string; voiceId: string }>,
): void {
  if (getPreferDeviceEngine()) return;
  let queued = 0;
  for (const sentence of sentences) {
    if (queued >= KITTEN_PREFETCH_LOOKAHEAD) break;
    const preset = findVoice(sentence.voiceId);
    if (!preset || resolveSentenceEngine(preset) !== "kitten") continue;
    const key = kittenSpeechCacheKey(sentence.text, preset.id);
    if (kittenPrefetchCache.has(key)) {
      queued += 1;
      continue;
    }
    const promise = synthesizeKittenForPlayback(sentence.text, preset, 1);
    kittenPrefetchCache.set(key, promise);
    promise.catch(() => {
      if (kittenPrefetchCache.get(key) === promise) {
        kittenPrefetchCache.delete(key);
      }
    });
    queued += 1;
  }
}

async function kittenSpeechForPlayback(
  text: string,
  preset: VoicePreset,
  speed: number,
): Promise<LocalSpeech> {
  const key = kittenSpeechCacheKey(text, preset.id);
  const cached = kittenPrefetchCache.get(key);
  if (cached) {
    kittenPrefetchCache.delete(key);
    try {
      const speech = await cached;
      if (speech.kind === "kitten") return speech;
      if (speech.kind === "device" && speech.rate === speed) return speech;
    } catch {
      // Prefetch was cancelled/failed; fall through to a fresh request.
    }
  }
  return synthesizeKittenForPlayback(text, preset, speed);
}

async function synthesizeKittenForPlayback(
  text: string,
  preset: VoicePreset,
  speed: number,
): Promise<LocalSpeech> {
  const spoken = speechText(text);
  // "Neural voices only (no browser fallback)": when strictly enforced, a
  // neural voice must NEVER degrade to `window.speechSynthesis` — playback
  // pauses smoothly ("Buffering neural audio…") until the next neural chunk
  // arrives instead of silently swapping in a random device voice.
  const neuralOnly = isNeuralOnlyEnforced();
  const strictUnavailable = (reason: string): LocalSpeech => {
    if (!neuralOnly) return deviceSpeech(text, preset, speed);
    throw new KittenTtsError("synthesis-failed", reason);
  };
  // Probe the Cache API first (cheap, cached): the routing decision must see
  // the real install state, not a stale idle snapshot.
  await refreshKittenPackInstalled();
  const route = routeKittenSentence(spoken, getKittenStatus());
  if (route === "non-english") {
    // KittenTTS 0.8 Nano is `en-us` only: non-Latin scripts always stay on
    // the device engine (a language constraint, not a fallback).
    noteKittenNonEnglishRouting();
    return deviceSpeech(text, preset, speed);
  }
  if (route === "not-installed") {
    noteKittenPackMissing();
    return strictUnavailable(
      "The local KittenTTS pack is not downloaded yet.",
    );
  }
  if (route === "tripped" || route === "error") {
    // The exact reason already lives in the KittenTTS status store and is
    // surfaced by the picker badge + "Retry KittenTTS" button.
    return strictUnavailable(
      getKittenStatus().fallbackReason ??
        getKittenStatus().error ??
        "KittenTTS unavailable.",
    );
  }

  const force = getKittenForceOverride();
  try {
    if (!getKittenStatus().packInstalled) {
      noteKittenPackMissing();
      return strictUnavailable(
        "The local KittenTTS pack is not downloaded yet.",
      );
    }
    if (getKittenStatus().state !== "ready") {
      // Cache-backed init only (allowDownload=false): a vanished cache must
      // never trigger a surprise multi-MB download mid-read.
      await ensureKittenTts();
    }
    const current = getKittenStatus();
    if (current.state !== "ready" || (!force && current.tripped)) {
      if (force || neuralOnly) {
        // "Use KittenTTS Anyway" / neural-only: keep trying the local engine;
        // pause gracefully upstream instead of silently falling back to
        // Browser TTS.
        throw new KittenTtsError(
          "synthesis-failed",
          current.fallbackReason ?? current.error ?? "KittenTTS unavailable.",
        );
      }
      noteFallback(
        current.fallbackReason ?? current.error ?? "KittenTTS unavailable.",
      );
      return deviceSpeech(text, preset, speed);
    }
    return await synthesizeKittenSentence(spoken, preset.voice_id);
  } catch (cause) {
    // A cancelled (skipped/seeked) request is not an engine failure: let the
    // stale caller discard it without flagging a browser-TTS fallback.
    if (cause instanceof KittenTtsError && cause.code === "cancelled") {
      return deviceSpeech(text, preset, speed);
    }
    const reason =
      cause instanceof KittenTtsError
        ? `${cause.code}: ${cause.message}`
        : errorReason(cause);
    if (force || neuralOnly) {
      // Keep KittenTTS active; the playback queue pauses instead of locking
      // the engine out or silently switching to Browser TTS.
      throw cause instanceof KittenTtsError
        ? cause
        : new KittenTtsError("synthesis-failed", reason);
    }
    noteFallback(reason || "KittenTTS synthesis failed.");
    return deviceSpeech(text, preset, speed);
  }
}

// ---------------------------------------------------------------------------
// Cloud Neural TTS (backend proxy at /api/tts, remote TTS_API_URL)
// ---------------------------------------------------------------------------

function errorReason(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return String(cause ?? "Unknown error");
}

function cloudSpeech(
  text: string,
  blob: Blob,
  voiceId: string,
): CloudKokoroSpeech {
  const spoken = speechText(text);
  // Cloud audio is requested at 1.0x; playback speed is applied to the audio
  // element (pitch-preserving), so word timings stay in media time.
  const durationMs = Math.max(
    Math.round(estimateSentenceDurationMs(spoken)),
    200,
  );
  return {
    kind: "cloud",
    voiceId,
    blob,
    wordBoundaries: makeProportionalWordBoundaries(spoken, durationMs),
    durationMs,
  };
}

export function isCloudTtsReady(): boolean {
  return status.cloud.configured && status.cloud.reachable;
}

function applyCloudStatus(
  report: CloudTtsStatus,
  reason: string | null,
): CloudTtsSnapshot {
  const configured = report.configured === true;
  return {
    configured,
    reachable: configured && report.reachable === true,
    provider:
      configured && report.provider !== "none" ? "cloud_kokoro" : "none",
    voices: configured && Array.isArray(report.voices) ? report.voices : [],
    checked: true,
    checking: false,
    reason: configured ? reason : null,
  };
}

/** Bounded (~3.2s) status probe; cached briefly so polling never stalls play. */
function ensureCloudTtsStatus(
  options: { force?: boolean } = {},
): Promise<CloudTtsSnapshot> {
  const now = Date.now();
  if (
    !options.force &&
    status.cloud.checked &&
    !status.cloud.checking &&
    now < cloudStatusExpiresAt
  ) {
    return Promise.resolve(status.cloud);
  }
  if (cloudStatusPromise && !options.force) return cloudStatusPromise;

  const run = (async (): Promise<CloudTtsSnapshot> => {
    setStatus({
      cloud: {
        ...status.cloud,
        checking: true,
        reason: null,
      },
    });
    try {
      const report = await getCloudTtsStatus();
      const snapshot = applyCloudStatus(
        report,
        report.configured && !report.reachable
          ? "Cloud Neural TTS endpoint is sleeping or unreachable."
          : null,
      );
      cloudStatusExpiresAt =
        Date.now() +
        (snapshot.reachable
          ? CLOUD_STATUS_TTL_MS
          : snapshot.configured
            ? CLOUD_STATUS_UNREACHABLE_TTL_MS
            : CLOUD_STATUS_UNCONFIGURED_TTL_MS);
      setStatus({ cloud: snapshot });
      return snapshot;
    } catch (cause) {
      const snapshot = applyCloudStatus(
        {
          configured: status.cloud.configured,
          reachable: false,
          provider: status.cloud.configured ? status.cloud.provider : "none",
          voices: [],
        },
        "Cloud Neural TTS status is unavailable.",
      );
      snapshot.reason = `Cloud Neural TTS status unavailable (${errorReason(cause)}).`;
      cloudStatusExpiresAt = Date.now() + CLOUD_STATUS_UNREACHABLE_TTL_MS;
      setStatus({ cloud: snapshot });
      return snapshot;
    } finally {
      cloudStatusPromise = null;
    }
  })();
  cloudStatusPromise = run;
  return run;
}

/** Force (or reuse) the Cloud Neural readiness probe and return its snapshot. */
export function refreshCloudTtsStatus(
  force = false,
): Promise<CloudTtsSnapshot> {
  return ensureCloudTtsStatus({ force });
}

function noteCloudSuccess(): void {
  const patch: Partial<LocalTtsStatus> = {};
  if (!status.cloudProducedAudio) patch.cloudProducedAudio = true;
  if (
    !status.cloud.reachable ||
    !status.cloud.checked ||
    status.cloud.checking ||
    status.cloud.reason !== null
  ) {
    patch.cloud = {
      ...status.cloud,
      configured: true,
      reachable: true,
      checked: true,
      checking: false,
      reason: null,
    };
  }
  if (status.fallbackReason !== null) patch.fallbackReason = null;
  if (Object.keys(patch).length > 0) setStatus(patch);
}

function noteCloudUnavailable(reason: string): void {
  const short = shortReason(reason, "Cloud Neural TTS is unavailable.");
  cloudStatusExpiresAt = Date.now() + CLOUD_STATUS_UNREACHABLE_TTL_MS;
  setStatus({
    cloud: {
      ...status.cloud,
      configured: true,
      reachable: false,
      checked: true,
      checking: false,
      reason: short,
    },
  });
}

function cloudAudioKey(voiceId: string, text: string): string {
  return `${voiceId}\u0000${speechText(text)}`;
}

export function clearCloudAudioCache(): void {
  cloudAudioCache.clear();
}

function requestCloudSpeech(text: string, voiceId: string): Promise<Blob> {
  const spoken = speechText(text);
  const key = cloudAudioKey(voiceId, spoken);
  const cached = cloudAudioCache.get(key);
  if (cached) {
    // Refresh LRU order.
    cloudAudioCache.delete(key);
    cloudAudioCache.set(key, cached);
    return cached;
  }
  const pendingRequest = synthesizeCloudTts({
    text: spoken,
    voice_id: voiceId,
    speed: 1,
  }).catch((cause) => {
    cloudAudioCache.delete(key);
    throw cause;
  });
  cloudAudioCache.set(key, pendingRequest);
  while (cloudAudioCache.size > CLOUD_AUDIO_CACHE_MAX_ENTRIES) {
    const oldest = cloudAudioCache.keys().next().value;
    if (oldest === undefined) break;
    cloudAudioCache.delete(oldest);
  }
  return pendingRequest;
}

/**
 * Rolling prefetch for the next two cloud sentences. Blobs land in the bounded
 * LRU so the audio element can switch sentences without a network stall.
 * No-op when Cloud Neural is not currently reachable or a device voice is used.
 */
export function prefetchCloudTtsSentences(
  sentences: Array<{ text: string; voiceId: string }>,
): void {
  if (getPreferDeviceEngine() || !isCloudTtsReady()) return;
  for (const sentence of sentences) {
    const preset =
      findVoice(sentence.voiceId) ?? findVoice(DEFAULT_SHABERU_VOICE_ID);
    if (!preset || resolveSentenceEngine(preset) !== "kokoro") continue;
    const spoken = speechText(sentence.text);
    if (!spoken) continue;
    const key = cloudAudioKey(preset.id, spoken);
    if (cloudAudioCache.has(key)) continue;
    void requestCloudSpeech(sentence.text, preset.id).catch((cause) => {
      noteCloudUnavailable(errorReason(cause));
    });
  }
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
 * Local Browser Kokoro WASM is strictly an explicit desktop-only opt-in.
 * Off by default; phones/tablets can never enable or auto-load it (the ~90 MB
 * model and its synthesis cost are why Cloud Neural + Browser TTS exist).
 */
const LOCAL_WASM_OPT_IN_KEY = "shaberu.localWasmOptIn";

let localWasmOptIn = false;
let localWasmOptInLoaded = false;

export function getLocalWasmOptIn(): boolean {
  if (!localWasmOptInLoaded && typeof window !== "undefined") {
    localWasmOptInLoaded = true;
    try {
      localWasmOptIn =
        window.localStorage.getItem(LOCAL_WASM_OPT_IN_KEY) === "true";
    } catch {
      // Storage can be unavailable in private modes; keep the in-memory flag.
    }
  }
  return localWasmOptIn;
}

/** True only on desktop AND when the user explicitly opted into local WASM. */
export function isLocalWasmEnabled(): boolean {
  return getLocalWasmOptIn() && !isMobileTtsDevice();
}

export function setLocalWasmOptIn(value: boolean): void {
  const effective = value && !isMobileTtsDevice();
  localWasmOptIn = effective;
  localWasmOptInLoaded = true;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LOCAL_WASM_OPT_IN_KEY, String(effective));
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
 * Synthesize one sentence with the best available engine.
 *
 * Priority:
 * 1. Cloud Neural (`/api/tts` → `TTS_API_URL`) whenever the bounded status
 *    probe says `configured && reachable`.
 * 2. Local Browser Kokoro WASM only when explicitly opted in on desktop.
 * 3. `window.speechSynthesis` immediately — never an 18-second spinner while
 *    mobile waits on a heavy model download or a sleeping cloud endpoint.
 *    A `503` from `/api/tts` marks cloud unreachable and returns device speech
 *    for this sentence at once.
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
  if (resolveSentenceEngine(preset) === "kitten") {
    // KittenTTS local pack voices: routed through the singleton kitten worker
    // with clean Browser-TTS fallbacks (non-English, missing pack, breaker).
    return kittenSpeechForPlayback(text, preset, speed);
  }
  if (resolveSentenceEngine(preset) !== "kokoro") {
    // Device-only catalog voices (Cantonese zh-HK, Indian English en-IN) use
    // the exact-locale browser voice directly.
    return deviceSpeech(text, preset, speed);
  }

  // 1. Cloud Neural primary whenever configured && reachable.
  let cloud = status.cloud;
  if (!cloud.checked || Date.now() >= cloudStatusExpiresAt) {
    cloud = await ensureCloudTtsStatus();
  }
  if (cloud.configured && cloud.reachable) {
    try {
      const blob = await requestCloudSpeech(text, preset.id);
      noteCloudSuccess();
      return cloudSpeech(text, blob, preset.id);
    } catch (cause) {
      const reason = errorReason(cause);
      noteCloudUnavailable(reason);
      console.warn(
        `[shaberu] Cloud Neural TTS unavailable; using instant browser TTS: ${reason}`,
      );
    }
  }

  // 2. Local Browser Kokoro WASM: explicit desktop-only opt-in, never mobile.
  //    Skipped entirely once the session circuit-breaker has tripped (a prior
  //    synthesis-timeout on this device), so playback narrates instantly with
  //    Browser TTS instead of stalling on the timeout budget every sentence.
  if (isLocalWasmEnabled() && !status.localTripped) {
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

  // 3. Instant Browser TTS fallback: zero wait, zero download.
  return deviceSpeech(text, preset, speed);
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
