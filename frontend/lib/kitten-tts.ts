import { detectScript } from "./language";
import { stripMarkdownForSpeech } from "./formatting";
import { makeProportionalWordBoundaries } from "./words";
import {
  KittenWorkerClient,
  type KittenSynthesisTiming,
  type KittenWorkerProgressDetails,
  type KittenWorkerRuntimeInfo,
} from "./kitten-worker-client";
import type { WordBoundary } from "./types";
import type { VoiceGender } from "./voices";
import {
  parseKittenThreadPreference,
  splitKittenClauses,
  type KittenThreadPreference,
} from "./kitten-runtime";
import {
  KITTEN_MODEL_ID,
  KITTEN_PACK_SIZE_LABEL,
  KITTEN_SAMPLE_RATE,
  isValidKittenVoice,
} from "./kitten-voices";
import {
  concatKittenClauses,
  decodePcm16Wav,
  pcmToWavBlob,
} from "./pcm-wav";
import {
  getTtsAudioBlob,
  saveTtsAudioBlob,
  type TtsAudioCacheKeyInput,
} from "./tts-audio-cache";

/**
 * KittenTTS 0.8 "nano" local voice pack manager.
 *
 * Mirrors the `local-tts.ts` Kokoro store (singleton worker, status store,
 * session circuit-breaker, honest fallback reasons) with three Kitten-specific
 * guarantees:
 *
 * 1. **Strictly worker-side inference.** A single `@biwills/kittentts` module
 *    worker owns the ONNX Runtime session; every request returns transferable
 *    24 kHz `Float32Array` PCM. No WAV encoding, no Blob URLs, no main-thread
 *    inference.
 * 2. **One-time, integrity-checked download.** Weights stream once from the
 *    pinned Hugging Face revision, are SHA-256-verified by the SDK, and live
 *    in the browser Cache API — fully offline afterwards, strictly on-device.
 *    A slow first download is never killed (10-minute request budget); the UI
 *    shows live 0→100% progress instead.
 * 3. **English-only routing + clean fallback.** `routeKittenSentence` keeps
 *    non-Latin scripts (Japanese, Hindi, Mandarin, Cantonese, …) on Browser
 *    TTS, and a warm-up timing test trips a per-session circuit-breaker when
 *    the device cannot synthesize faster than real-time, so playback falls
 *    back to instant Browser TTS with the exact reason + a manual
 *    "Retry KittenTTS" instead of looping spinners.
 *
 * Cloud Neural (`local-tts.ts`) and instant Browser TTS stay intact as
 * seamless alternatives: every failure path here resolves to a device-engine
 * narration, never a hang.
 */

export type KittenTtsState =
  | "idle"
  | "downloading"
  | "initializing"
  | "ready"
  | "error";

export interface KittenTtsStatus {
  state: KittenTtsState;
  /** Execution provider actually in use (e.g. "wasm"), when known. */
  device: string | null;
  /** 0..1 download progress while downloading, null otherwise. */
  progress: number | null;
  /** Exact reason when `state === "error"`. */
  error: string | null;
  /** True once the warm-up synthesis proved the engine real-time capable. */
  producedAudio: boolean;
  /**
   * Session circuit-breaker: set after a warm-up failure, a slower-than-
   * realtime engine, or repeated synthesis failures. While true, playback
   * skips KittenTTS entirely and narrates with instant Browser TTS. Cleared
   * only by an explicit ``retryKittenTts()`` (the "Retry KittenTTS" button).
   */
  tripped: boolean;
  /** Short reason surfaced in Choose a voice whenever playback left KittenTTS. */
  fallbackReason: string | null;
  /**
   * Set when a non-Latin sentence was routed to Browser TTS because
   * KittenTTS 0.8 Nano is `en-us` only. Cleared by the next successful
   * KittenTTS sentence or voice change. Shown as a subtle badge.
   */
  nonEnglishReason: string | null;
  /** True once the ~25 MB pack is verified present in the Cache API. */
  packInstalled: boolean;
  /** True while a download/init/synthesis warm-up is in flight. */
  busy: boolean;
  /**
   * Opt-in preference: automatically retry KittenTTS after a timeout (cold
   * load or synthesis). Persisted under ``KITTEN_AUTO_RETRY_KEY``; off by
   * default so nothing retries behind the listener's back.
   */
  autoRetry: boolean;
  /** 1-based auto-retry attempt currently scheduled/running (0 = none). */
  retryAttempt: number;
  /** True once the bounded auto-retry streak (3 attempts) is exhausted. */
  retryExhausted: boolean;
  /** Measured real-time factor (elapsedMs / audioDurationMs) of the warm-up / latest synthesis. */
  rtf: number | null;
  /** Effective WASM thread count reported by the worker runtime. */
  threads: number | null;
  /** Whether WASM SIMD was enabled in the worker runtime. */
  simd: boolean | null;
  /** Whether the page was cross-origin isolated (SharedArrayBuffer available). */
  isolated: boolean | null;
  /**
   * In-worker phase timings of the latest synthesis (ms): text cleaning +
   * phonemization before the first ONNX `session.run`, the summed
   * `session.run` inference time, and the post-inference trim/concat tail.
   */
  phonemizeMs: number | null;
  inferMs: number | null;
  postMs: number | null;
  /**
   * The ONNX `graphOptimizationLevel` actually applied to the runtime
   * session (captured from the patched `InferenceSession.create`), e.g.
   * "all" — proves the optimization level is not silently dropped.
   */
  graphOptimizationLevel: string | null;
  /** Persisted thread selector choice ("auto" | 1 | 2 | 4). */
  threadPreference: KittenThreadPreference;
  /**
   * "Use KittenTTS Anyway": opt-in override persisted under
   * ``shaberu_force_kittentts`` that bypasses the automatic slow-engine /
   * session fallback and keeps KittenTTS active.
   */
  forceOverride: boolean;
}

/** One synthesized sentence: transferable PCM + word cursor metadata. */
export interface KittenSpeech {
  kind: "kitten";
  /** 24 kHz mono PCM (never encoded to WAV, never wrapped in a Blob URL). */
  audio: Float32Array;
  sampleRate: number;
  durationMs: number;
  wordBoundaries: WordBoundary[];
}

/**
 * Where a sentence should be narrated when a KittenTTS voice is selected.
 * Pure + exported so routing rules are unit-testable without a browser.
 */
export type KittenRoute =
  | "kitten"
  | "non-english"
  | "not-installed"
  | "tripped"
  | "error";

export type KittenTtsErrorCode =
  | "unsupported"
  | "pack-not-installed"
  | "download-failed"
  | "init-failed"
  | "slow-engine"
  | "synthesis-timeout"
  | "synthesis-failed"
  | "unknown-voice"
  | "cancelled";

export class KittenTtsError extends Error {
  code: KittenTtsErrorCode;

  constructor(code: KittenTtsErrorCode, message: string) {
    super(message);
    this.name = "KittenTtsError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/**
 * Request budget for the SDK worker client. Covers the one-time ~25 MB weight
 * download: a slow first download is never killed (the Kokoro store applies
 * the same rule), while a genuinely dead worker still settles via the client's
 * own error propagation.
 */
const KITTEN_REQUEST_TIMEOUT_MS = 600_000;
/** Warm-up synthesis budget (first run compiles WASM kernels). */
const WARMUP_TIMEOUT_MS = 30_000;
/** Cold per-sentence synthesis budget. */
const COLD_SYNTHESIS_TIMEOUT_MS = 20_000;
/** Warm per-sentence synthesis budget (engine already proven fast). */
const WARM_SYNTHESIS_TIMEOUT_MS = 10_000;
/**
 * Real-time-factor ceiling from the warm-up timing test. KittenTTS Nano may
 * run up to ~1.35× real-time on slower devices without tripping; beyond that
 * the device is flagged slow and offers "Use KittenTTS Anyway" instead of
 * locking the engine out permanently.
 */
const SLOW_ENGINE_RTF_THRESHOLD = 1.35;
/** Consecutive slow warm syntheses before a calm warning is surfaced. */
const SLOW_SUSTAINED_LIMIT = 3;
/** Consecutive synthesis failures that trip the session breaker. */
const MAX_CONSECUTIVE_FAILURES = 3;
/** Tiny config.json placeholder until the download reports a real total. */
const CONFIG_BYTES_FALLBACK = 8_192;
/** Never report 100% before the runtime signals ready. */
const DOWNLOAD_PROGRESS_CAP = 0.98;

/**
 * KittenTTS synthesis speed is always 1.0. Playback speed is applied exactly
 * once, by the pitch-preserving ``HTMLAudioElement.playbackRate``. Passing the
 * user's speed to the model *and* to the element would double-apply it (and
 * the model's speed knob changes tempo, not just duration), so this constant
 * is the single source of truth for the synthesis payload.
 */
export const KITTEN_MODEL_SPEED = 1;
/** Bounded automatic retries per timeout streak. */
export const KITTEN_MAX_AUTO_RETRIES = 3;
/** Short backoff between automatic retries: 1s → 2s → 4s. */
export const KITTEN_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
/** Persisted opt-in preference for automatic timeout retries. */
export const KITTEN_AUTO_RETRY_KEY = "shaberu_kittentts_auto_retry";
/** Persisted thread selector choice ("auto" | "1" | "2" | "4"). */
export const KITTEN_THREADS_KEY = "shaberu_kittentts_threads";
/** Persisted "Use KittenTTS Anyway" override that bypasses auto-fallback. */
export const KITTEN_FORCE_KEY = "shaberu_force_kittentts";

/** Test seam: shorten the backoff so retry tests settle in milliseconds. */
export function setKittenRetryDelaysForTests(delays?: number[]): void {
  retryDelaysMs =
    Array.isArray(delays) && delays.length > 0
      ? delays.map((value) => Math.max(Number(value) || 0, 0))
      : [...KITTEN_RETRY_DELAYS_MS];
}

/**
 * Mutable budget seams (see `setKittenTimeoutsForTests`): production keeps
 * the constants above; tests shrink them so the hang and slower-than-real-
 * time paths settle in milliseconds of real time.
 */
let warmupTimeoutMs = WARMUP_TIMEOUT_MS;
let coldSynthesisTimeoutMs = COLD_SYNTHESIS_TIMEOUT_MS;
let warmSynthesisTimeoutMs = WARM_SYNTHESIS_TIMEOUT_MS;
let retryDelaysMs: number[] = [...KITTEN_RETRY_DELAYS_MS];

/**
 * Test-only seam: shorten the warm-up/synthesis budgets. `vi.resetModules()`
 * in each test restores the production defaults.
 */
export function setKittenTimeoutsForTests(budgets: {
  warmupMs?: number;
  coldMs?: number;
  warmMs?: number;
}): void {
  if (budgets.warmupMs !== undefined) warmupTimeoutMs = budgets.warmupMs;
  if (budgets.coldMs !== undefined) coldSynthesisTimeoutMs = budgets.coldMs;
  if (budgets.warmMs !== undefined) warmSynthesisTimeoutMs = budgets.warmMs;
}

/** Short warm-up phrase used by the throwaway kernel-compilation pass. */
const WARMUP_PRIME_TEXT = "Warm up.";
/** Short warm-up phrase (~6–10 words) used for the timed RTF measurement. */
const WARMUP_TEXT = "This is your local neural voice.";

export const KITTEN_ENGINE_LABEL_ACTIVE = "KittenTTS Local · Active";
export const KITTEN_ENGINE_LABEL_DOWNLOADING = `Downloading ${KITTEN_PACK_SIZE_LABEL}…`;
export const KITTEN_ENGINE_LABEL_WARMING = "Warming up local neural voice...";
export const KITTEN_ENGINE_LABEL_BROWSER = "Browser TTS · Instant";

export type KittenBadgeKind = "active" | "loading" | "ready" | "fallback";

export interface KittenEngineBadge {
  kind: KittenBadgeKind;
  /** Badge label shown in the voice picker header. */
  label: string;
  /** Compact detail/reason shown on hover or click. */
  detail: string;
  /** Short fallback reason when `kind === "fallback"`. */
  reason: string | null;
  /** 0..100 download percentage while downloading, otherwise null. */
  percent: number | null;
  /** Compact loading copy, e.g. `Downloading local neural voices 45%...`. */
  loadingText: string | null;
}

// ---------------------------------------------------------------------------
// localStorage persistence (preferred voices + one-time setup card)
// ---------------------------------------------------------------------------

/** Preferred male KittenTTS voice for this device (e.g. "Jasper"). */
export const PREFERRED_MALE_VOICE_KEY = "shaberu.preferred_male_voice_id";
/** Preferred female KittenTTS voice for this device (e.g. "Bella"). */
export const PREFERRED_FEMALE_VOICE_KEY = "shaberu.preferred_female_voice_id";
/** True once the "Local Neural Voices Setup" card was shown/skipped once. */
export const KITTEN_SETUP_SEEN_KEY = "shaberu.kitten_setup_seen";

function readStoredValue(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    // Storage can be unavailable in private modes.
    return null;
  }
}

function writeStoredValue(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Persisting is best-effort.
  }
}

/**
 * The device's preferred KittenTTS voice for a gender, or null. Male and
 * female preferences are stored under separate keys and never overwrite each
 * other — independently of the cached model state.
 */
export function getPreferredKittenVoice(gender: VoiceGender): string | null {
  const stored = readStoredValue(
    gender === "male" ? PREFERRED_MALE_VOICE_KEY : PREFERRED_FEMALE_VOICE_KEY,
  );
  if (!stored) return null;
  return isValidKittenVoice(stored) ? stored.trim() : null;
}

/** Remember the device's preferred KittenTTS voice for a gender. */
export function setPreferredKittenVoice(
  gender: VoiceGender,
  voiceId: string,
): void {
  const clean = String(voiceId ?? "").trim();
  if (!isValidKittenVoice(clean)) return;
  writeStoredValue(
    gender === "male" ? PREFERRED_MALE_VOICE_KEY : PREFERRED_FEMALE_VOICE_KEY,
    clean,
  );
}

/** Persisted WASM thread selector choice ("auto" when unset). */
export function getKittenThreadPreference(): KittenThreadPreference {
  return parseKittenThreadPreference(readStoredValue(KITTEN_THREADS_KEY));
}

/** Sync the persisted thread choice into the status store (mount/init). */
export function refreshKittenThreadPreference(): KittenThreadPreference {
  const preference = getKittenThreadPreference();
  if (status.threadPreference !== preference) {
    setStatus({ threadPreference: preference });
  }
  return preference;
}

/**
 * Persist the thread selector choice and, when the engine is already ready,
 * recycle the worker with the new thread count so the change applies live.
 */
export function setKittenThreadPreference(
  preference: KittenThreadPreference | string | number,
): void {
  const next = parseKittenThreadPreference(
    typeof preference === "number" ? String(preference) : preference,
  );
  writeStoredValue(
    KITTEN_THREADS_KEY,
    next === "auto" ? "auto" : String(next),
  );
  setStatus({ threadPreference: next });
  if (status.state === "ready" && client) {
    cancelKittenSynthesis();
    cancelKittenAutoRetry();
    synthesisWarm = false;
    consecutiveFailures = 0;
    void (async () => {
      await teardownClient();
      setStatus({
        state: "idle",
        tripped: false,
        error: null,
        fallbackReason: null,
        progress: null,
        rtf: null,
        threads: null,
      });
      await ensureKittenTts({ allowDownload: true });
    })();
  }
}

/** Persisted "Use KittenTTS Anyway" override (default off). */
export function getKittenForceOverride(): boolean {
  return readStoredValue(KITTEN_FORCE_KEY) === "true";
}

/** Sync the persisted force override into the status store (mount/init). */
export function refreshKittenForceOverride(): boolean {
  const enabled = getKittenForceOverride();
  if (status.forceOverride !== enabled) setStatus({ forceOverride: enabled });
  return enabled;
}

/**
 * Toggle "Use KittenTTS Anyway". Enabling it clears a slow-engine/session
 * breaker and re-initializes the engine with the override active; playback
 * then keeps KittenTTS instead of falling back automatically.
 */
export function setKittenForceOverride(enabled: boolean): void {
  const next = Boolean(enabled);
  writeStoredValue(KITTEN_FORCE_KEY, next ? "true" : "false");
  setStatus({ forceOverride: next });
  if (next && (status.tripped || status.state === "error")) {
    retryKittenTts();
  }
}

/** True once the local-pack setup card has been shown or skipped on this device. */
export function hasSeenKittenSetup(): boolean {
  return readStoredValue(KITTEN_SETUP_SEEN_KEY) === "true";
}

/** Mark the local-pack setup card as seen (shown or explicitly skipped). */
export function markKittenSetupSeen(): void {
  writeStoredValue(KITTEN_SETUP_SEEN_KEY, "true");
}

/**
 * Whether the device opted into automatic KittenTTS timeout retries. Reads
 * localStorage directly so the default is always a clean, explicit ``false``.
 */
export function getKittenAutoRetry(): boolean {
  return readStoredValue(KITTEN_AUTO_RETRY_KEY) === "true";
}

/** Sync the persisted auto-retry preference into the status store (mount). */
export function refreshKittenAutoRetry(): boolean {
  const enabled = getKittenAutoRetry();
  if (status.autoRetry !== enabled) setStatus({ autoRetry: enabled });
  return enabled;
}

/**
 * Persist the opt-in auto-retry preference. Turning it off also cancels any
 * pending retry timer so nothing re-initializes behind the listener's back.
 */
export function setKittenAutoRetry(enabled: boolean): void {
  const next = Boolean(enabled);
  writeStoredValue(KITTEN_AUTO_RETRY_KEY, next ? "true" : "false");
  setStatus({ autoRetry: next });
  if (!next) cancelKittenAutoRetry();
}

// ---------------------------------------------------------------------------
// Status store
// ---------------------------------------------------------------------------

function initialStatus(): KittenTtsStatus {
  return {
    state: "idle",
    device: null,
    progress: null,
    error: null,
    producedAudio: false,
    tripped: false,
    fallbackReason: null,
    nonEnglishReason: null,
    packInstalled: false,
    busy: false,
    autoRetry: false,
    retryAttempt: 0,
    retryExhausted: false,
    rtf: null,
    threads: null,
    simd: null,
    isolated: null,
    phonemizeMs: null,
    inferMs: null,
    postMs: null,
    graphOptimizationLevel: null,
    threadPreference: "auto",
    forceOverride: false,
  };
}

let status: KittenTtsStatus = initialStatus();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setStatus(patch: Partial<KittenTtsStatus>): void {
  status = { ...status, ...patch };
  emit();
}

/** Snapshot of the KittenTTS pack state. */
export function getKittenStatus(): KittenTtsStatus {
  return status;
}

/** Subscribe to pack state changes; returns an unsubscribe function. */
export function subscribeKittenTts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function shortReason(reason: string, fallback = "KittenTTS failed."): string {
  const cleaned = String(reason ?? "").trim();
  if (!cleaned) return fallback;
  const singleLine = cleaned.replace(/\s+/g, " ");
  return singleLine.length > 160
    ? `${singleLine.slice(0, 157)}...`
    : singleLine;
}

function reasonOf(cause: unknown): string {
  if (cause instanceof KittenTtsError) return cause.message;
  if (cause instanceof Error) return cause.message;
  return String(cause ?? "Unknown error");
}

function codeOf(cause: unknown): KittenTtsErrorCode {
  return cause instanceof KittenTtsError ? cause.code : "init-failed";
}

// ---------------------------------------------------------------------------
// SDK session (singleton worker client)
// ---------------------------------------------------------------------------

/** Raw synthesize result (transferable PCM, no WAV encoding involved). */
interface KittenRawResult {
  sampleRate: number;
  cleanedText: string;
  audio: Float32Array;
  /** In-worker phase timing (phonemize / infer / post), when reported. */
  timing?: KittenSynthesisTiming;
}

/**
 * Version tag for the cached neural renders. Part of the speed-agnostic
 * IndexedDB cache key: a model upgrade invalidates old renders automatically.
 */
export const KITTEN_MODEL_VERSION = "kitten-nano-0.8-int8";

let client: KittenWorkerClient | null = null;
let ensurePromise: Promise<KittenTtsStatus> | null = null;
/** True once the warm-up proved the engine warm (tighter synthesis budget). */
let synthesisWarm = false;
/** Consecutive synthesis failures (trips the breaker after MAX_CONSECUTIVE_FAILURES). */
let consecutiveFailures = 0;
/** Consecutive slow warm syntheses (surfaces a calm warning, never trips). */
let sustainedSlowCount = 0;
/** Abort controller for the in-flight synthesis (skip/seek cancellation). */
let activeAbort: AbortController | null = null;
/** Race-gate rejecter for the in-flight synthesis (timeout + cancel). */
let activeRejectGate: ((error: KittenTtsError) => void) | null = null;
/** Cached Cache-API presence check; invalidated after download/removal. */
let installedCheck: Promise<boolean> | null = null;
/** Pending bounded auto-retry timer (null when idle). */
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** 1-based attempt of the current auto-retry streak (0 = none). */
let retryAttempt = 0;
/** Bumped whenever a pending/in-flight retry streak is cancelled. */
let retryGeneration = 0;

/** Compact live label shared by the picker card and the player badge. */
export function kittenRetryingLabel(
  attempt: number,
  max = KITTEN_MAX_AUTO_RETRIES,
): string {
  const bounded = Math.min(Math.max(Math.trunc(attempt) || 1, 1), max);
  return `Retrying KittenTTS (${bounded}/${max})…`;
}

/**
 * Cancel any pending retry timer and reset the streak counter. Called when the
 * listener pauses, leaves the tab, changes voice, turns the preference off, or
 * manually retries — never when a sentence is merely skipped (that is not a
 * failure and must not reset a healthy streak mid-timeout).
 */
export function cancelKittenAutoRetry(): void {
  retryGeneration += 1;
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  retryAttempt = 0;
  if (status.retryAttempt !== 0 || status.retryExhausted) {
    setStatus({ retryAttempt: 0, retryExhausted: false });
  }
}

/** Reset the streak after a success, voice change, or manual retry. */
export function resetKittenRetryStreak(): void {
  cancelKittenAutoRetry();
}

/**
 * Schedule the next bounded auto-retry after a timeout. Returns false when the
 * preference is off or the streak is already exhausted, so the caller keeps
 * the honest per-session Browser TTS fallback.
 */
function scheduleKittenAutoRetry(reason: string): boolean {
  if (!status.autoRetry) return false;
  if (retryTimer !== null) return true;
  const max = retryDelaysMs.length;
  if (retryAttempt >= max) {
    setStatus({
      tripped: true,
      retryAttempt: 0,
      retryExhausted: true,
      fallbackReason: shortReason(reason),
    });
    return false;
  }
  retryAttempt += 1;
  const attempt = retryAttempt;
  setStatus({
    tripped: true,
    retryAttempt: attempt,
    retryExhausted: false,
    fallbackReason: shortReason(reason),
  });
  const delay = Math.max(retryDelaysMs[attempt - 1] ?? 0, 0);
  const generation = retryGeneration;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (generation !== retryGeneration) return;
    void runKittenAutoRetry(attempt, generation);
  }, delay);
  return true;
}

/**
 * One bounded retry attempt: recycle the worker (a timed-out inference can
 * leave WASM wedged), then re-initialize from the verified cache and run the
 * warm-up timing test again. Playback is never blocked — Browser TTS narrates
 * meanwhile, and the next sentence uses KittenTTS once healthy.
 */
async function runKittenAutoRetry(
  attempt: number,
  generation: number,
): Promise<void> {
  await teardownClient();
  if (generation !== retryGeneration) return;
  synthesisWarm = false;
  consecutiveFailures = 0;
  // Mirror a manual retry: clear the tripped snapshot (the worker is gone) so
  // ensureKittenTts re-initializes from the verified cache instead of
  // returning the stale "ready" snapshot.
  setStatus({
    state: "idle",
    tripped: false,
    error: null,
    fallbackReason: null,
    progress: null,
    retryAttempt: attempt,
    retryExhausted: false,
  });
  const result = await ensureKittenTts({ allowDownload: true });
  if (generation !== retryGeneration) return;
  if (result.state === "ready" && !result.tripped) {
    retryAttempt = 0;
    setStatus({
      retryAttempt: 0,
      retryExhausted: false,
      fallbackReason: null,
    });
    return;
  }
  // A timeout during this attempt already scheduled the next one through
  // `scheduleKittenAutoRetry`. Anything else stops the streak honestly.
  if (retryTimer === null) {
    retryAttempt = retryDelaysMs.length;
    setStatus({
      tripped: true,
      retryAttempt: 0,
      retryExhausted: true,
      fallbackReason: shortReason(
        result.fallbackReason ?? result.error ?? "KittenTTS retry failed.",
      ),
    });
  }
}

/** Per-asset download bookkeeping for the 0→100% progress bar. */
const downloadLoaded = new Map<string, number>();
const downloadTotals = new Map<string, number>();
let downloadExpectedBytes = 0;

function resetDownloadBookkeeping(): void {
  downloadLoaded.clear();
  downloadTotals.clear();
  downloadExpectedBytes = 0;
}

function handleProgressPhase(phase: string): void {
  switch (phase) {
    case "init-start":
    case "asset-download":
    case "repo-assets-ready":
    case "resolving-model":
      // Weights/config still streaming (or already cached and resolving).
      if (status.state !== "downloading") {
        setStatus({ state: "downloading" });
      }
      return;
    case "ort-loaded":
    case "loading-runtime":
    case "voices-loaded":
    case "loading-voices":
    case "session-created":
    case "creating-session":
      if (status.state !== "initializing") {
        setStatus({ state: "initializing", progress: 1 });
      }
      return;
    default:
      // "runtime-ready" and unknown phases: the worker is still finishing;
      // the store flips to "ready" only after the warm-up timing test.
      return;
  }
}

function handleDownloadProgress(
  asset: string | undefined,
  loadedBytes: number | undefined,
  totalBytes: number | undefined,
): void {
  if (!asset || typeof loadedBytes !== "number") return;
  const total =
    typeof totalBytes === "number" && totalBytes > 0
      ? totalBytes
      : asset.endsWith(".json")
        ? CONFIG_BYTES_FALLBACK
        : 0;
  downloadLoaded.set(asset, total > 0 ? Math.min(loadedBytes, total) : loadedBytes);
  if (total > 0) downloadTotals.set(asset, total);
  let expected = 0;
  let loaded = 0;
  for (const value of downloadTotals.values()) expected += value;
  for (const value of downloadLoaded.values()) loaded += value;
  if (downloadExpectedBytes > 0) expected = Math.max(expected, downloadExpectedBytes);
  if (expected <= 0) return;
  const fraction = Math.min(loaded / expected, DOWNLOAD_PROGRESS_CAP);
  const percent = Math.round(fraction * 100);
  if (
    status.progress === null ||
    Math.round((status.progress ?? 0) * 100) !== percent
  ) {
    setStatus({ state: "downloading", progress: fraction });
  }
}

/**
 * Create (or join) the singleton worker client: dynamic SDK import, worker
 * boot, integrity-checked weight download (Cache API), and the warm-up timing
 * test. Never rejects — the status store carries the exact failure reason.
 */
export function ensureKittenTts(
  options: { allowDownload?: boolean } = {},
): Promise<KittenTtsStatus> {
  if (status.state === "ready") return Promise.resolve(status);
  if (ensurePromise) return ensurePromise;
  if (typeof window === "undefined") {
    const message = "KittenTTS requires a browser environment.";
    setStatus({ state: "error", error: message, busy: false });
    return Promise.resolve(status);
  }
  if (typeof Worker === "undefined") {
    const message = "This browser does not support Web Workers.";
    setStatus({ state: "error", error: message, busy: false });
    return Promise.resolve(status);
  }

  const pending = runEnsure(options.allowDownload === true).then((result) => {
    ensurePromise = null;
    return result;
  });
  ensurePromise = pending;
  return pending;
}

async function runEnsure(allowDownload: boolean): Promise<KittenTtsStatus> {
  // A cache-backed init starts in "initializing"; the phase handler flips to
  // "downloading" only if weights actually have to stream.
  setStatus({
    state: allowDownload ? "downloading" : "initializing",
    progress: allowDownload ? 0 : null,
    error: null,
    busy: true,
    fallbackReason: null,
    producedAudio: false,
    rtf: null,
    threads: null,
    simd: null,
    isolated: null,
    phonemizeMs: null,
    inferMs: null,
    postMs: null,
    graphOptimizationLevel: null,
    threadPreference: getKittenThreadPreference(),
    forceOverride: getKittenForceOverride(),
  });
  sustainedSlowCount = 0;
  resetDownloadBookkeeping();
  try {
    if (!allowDownload) {
      // Playback path: initialize from the verified cache only. A missing
      // pack must never trigger a surprise multi-MB download mid-read.
      const installed = await refreshKittenPackInstalled(true);
      if (!installed) {
        throw new KittenTtsError(
          "pack-not-installed",
          `The local KittenTTS pack (${KITTEN_PACK_SIZE_LABEL}) is not downloaded yet.`,
        );
      }
    }

    const instance = await createWorkerClient();
    client = instance;

    // Warm-up timing test: the first synthesis must render audio faster than
    // real-time, otherwise this device falls back to Browser TTS for the
    // session (clean, per-session, with the exact reason + manual retry).
    const warmDevice = await runWarmUp(instance, instance.info);

    consecutiveFailures = 0;
    synthesisWarm = true;
    installedCheck = null;
    // A healthy init is a success for the streak: clear the retry counter.
    retryAttempt = 0;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    setStatus({
      state: "ready",
      device: warmDevice,
      progress: 1,
      error: null,
      busy: false,
      producedAudio: true,
      fallbackReason: null,
      nonEnglishReason: null,
      packInstalled: true,
      tripped: false,
      retryAttempt: 0,
      retryExhausted: false,
    });
    return status;
  } catch (cause) {
    const code = codeOf(cause);
    const reason = reasonOf(cause);
    console.error(`[shaberu] KittenTTS init failed (${code}):`, cause);
    await teardownClient();
    if (code === "synthesis-timeout") {
      // Cold-load/warm-up timeout: opt-in bounded auto-retry recycles the
      // worker in the background while Browser TTS narrates.
      scheduleKittenAutoRetry(reason);
    }
    if (code === "pack-not-installed") {
      // Not a failure of an installed engine: no circuit-breaker, the Local
      // Pack section simply offers the download.
      setStatus({
        state: "error",
        error: reason,
        busy: false,
        progress: null,
        fallbackReason: shortReason(
          reason,
          "Local KittenTTS pack is not downloaded.",
        ),
      });
      return status;
    }
    setStatus({
      state: "error",
      error: reason,
      busy: false,
      progress: null,
      producedAudio: false,
      tripped: true,
      fallbackReason: shortReason(reason),
    });
    return status;
  }
}

async function createWorkerClient(): Promise<KittenWorkerClient> {
  const sdk = await import("@biwills/kittentts");
  const definition = sdk.resolveKittenTtsModel(KITTEN_MODEL_ID);
  downloadExpectedBytes =
    definition.modelBytes + definition.voicesBytes + CONFIG_BYTES_FALLBACK;

  const initPayload = {
    repoId: definition.repoId,
    revision: definition.revision,
    integrity: {
      "config.json": definition.configSha256,
      [definition.modelFilename]: definition.modelSha256,
      [definition.voicesFilename]: definition.voicesSha256,
    },
    // Deterministic WASM path: one code path on every device, no WebGPU
    // adapter lottery for a 15M-parameter model. The worker injects its
    // bundled ONNX Runtime module + same-origin wasm binary (see
    // src/workers/kittenWorker.ts), so no ORT URLs travel over the wire.
    executionMode: "wasm",
    // The worker clamps this to SIMD/SharedArrayBuffer availability and to the
    // mobile (2) / desktop (4) cap; "auto" picks the hardware maximum.
    threadPreference: getKittenThreadPreference(),
  };

  // Our own thin client spawns the Turbopack-bundled worker with the inline
  // `new Worker(new URL(...))` pattern (the SDK's internal spawn would not be
  // bundled); the worker runtime itself is the SDK's, so downloads stay
  // integrity-checked and Cache-API-backed.
  const instance = new KittenWorkerClient({
    requestTimeoutMs: KITTEN_REQUEST_TIMEOUT_MS,
    onProgress: (phase: string, details?: KittenWorkerProgressDetails) => {
      handleProgressPhase(phase);
      if (details) {
        handleDownloadProgress(
          details.asset,
          details.loadedBytes,
          details.totalBytes,
        );
      }
    },
    onError: (error: Error) => {
      // The worker crashed (or booted badly): mirror the Kokoro onerror
      // handling — error state, session breaker, exact reason for the badge.
      console.error("[shaberu] KittenTTS speech worker crashed:", error);
      void teardownClient();
      setStatus({
        state: "error",
        tripped: true,
        error: error.message,
        producedAudio: false,
        fallbackReason: shortReason(error.message, "KittenTTS worker crashed."),
      });
    },
  });
  try {
    await instance.init(initPayload);
  } catch (cause) {
    void instance.release().catch(() => undefined);
    throw cause;
  }
  return instance;
}

/**
 * Warm-up timing test. Resolves with the execution provider actually used;
 * rejects with ``slow-engine`` when the device cannot beat real-time.
 */
function runWarmUpPhrase(
  target: KittenWorkerClient,
  text: string,
): Promise<{ result: KittenRawResult; elapsedMs: number }> {
  const controller = new AbortController();
  // The worker may hang completely (a dead WASM loop never rejects), so the
  // budget rejects through a race gate instead of relying on the abort alone.
  let rejectGate: ((error: KittenTtsError) => void) | null = null;
  const timeoutGate = new Promise<never>((_resolve, reject) => {
    rejectGate = reject;
  });
  const timer = setTimeout(() => {
    controller.abort();
    rejectGate?.(
      new KittenTtsError(
        "synthesis-timeout",
        `KittenTTS warm-up timed out after ${Math.round(warmupTimeoutMs / 1000)}s.`,
      ),
    );
  }, warmupTimeoutMs);
  const startedAt = Date.now();
  const synthesis = target.synthesize<KittenRawResult>(
    {
      text,
      voice: "Bella",
      speed: KITTEN_MODEL_SPEED,
      cleanText: true,
    },
    controller.signal,
  );
  // A losing race branch must never surface as an unhandled rejection.
  synthesis.catch(() => undefined);
  return Promise.race([synthesis, timeoutGate])
    .then((result) => ({
      result,
      elapsedMs: Math.max(Date.now() - startedAt, 1),
    }))
    .finally(() => clearTimeout(timer));
}

/**
 * Two-phase warm-up timing test:
 * 1. One short throwaway synthesis compiles WASM kernels and warms caches.
 *    Its duration is never used for the fallback verdict (the first inference
 *    on a cold worker is always much slower).
 * 2. One short phrase (~6–10 words) is timed to compute
 *    `RTF = elapsedMs / audioDurationMs`; above 1.35× flags the device slow
 *    unless "Use KittenTTS Anyway" is enabled.
 */
async function runWarmUp(
  target: KittenWorkerClient,
  info: KittenWorkerRuntimeInfo | undefined,
): Promise<string> {
  try {
    await runWarmUpPhrase(target, WARMUP_PRIME_TEXT).catch((cause) => {
      // A throwaway timeout still means the worker is not usable; surface it
      // through the same synthesis-timeout code as the timed pass.
      throw cause;
    });
    const { result, elapsedMs } = await runWarmUpPhrase(target, WARMUP_TEXT);
    const audioMs =
      result && result.audio && result.sampleRate
        ? (result.audio.length / result.sampleRate) * 1000
        : 0;
    if (!(audioMs > 0)) {
      throw new KittenTtsError(
        "synthesis-failed",
        "KittenTTS warm-up produced no audio.",
      );
    }
    const rtf = Math.round((elapsedMs / audioMs) * 100) / 100;
    const device = info?.executionProviders?.[0] ?? "wasm";
    const warmTiming = result?.timing;
    setStatus({
      rtf,
      device,
      threads: typeof info?.numThreads === "number" ? info.numThreads : null,
      simd: typeof info?.simd === "boolean" ? info.simd : null,
      isolated: typeof info?.isolated === "boolean" ? info.isolated : null,
      graphOptimizationLevel:
        info?.sessionOptions?.graphOptimizationLevel ?? null,
      phonemizeMs:
        typeof warmTiming?.phonemizeMs === "number"
          ? warmTiming.phonemizeMs
          : null,
      inferMs:
        typeof warmTiming?.inferMs === "number" ? warmTiming.inferMs : null,
      postMs:
        typeof warmTiming?.postMs === "number" ? warmTiming.postMs : null,
    });
    if (rtf > SLOW_ENGINE_RTF_THRESHOLD && !getKittenForceOverride()) {
      throw new KittenTtsError(
        "slow-engine",
        `KittenTTS runs slower than real-time on this device (${rtf.toFixed(2)}× real-time, limit ${SLOW_ENGINE_RTF_THRESHOLD}×); Browser TTS will narrate for this session.`,
      );
    }
    return device;
  } catch (cause) {
    if (cause instanceof KittenTtsError) throw cause;
    throw new KittenTtsError("init-failed", reasonOf(cause));
  }
}

async function teardownClient(): Promise<void> {
  const current = client;
  client = null;
  synthesisWarm = false;
  if (!current) return;
  try {
    await current.release();
  } catch {
    // Teardown races are harmless.
  }
}

// ---------------------------------------------------------------------------
// Pack cache presence (Cache API)
// ---------------------------------------------------------------------------

/**
 * Check (and cache) whether the integrity-verified KittenTTS weights are
 * present in the browser Cache API. Cheap (<1ms once warm) but still cached
 * per session; pass ``force`` to re-probe (after a download or removal).
 */
export async function refreshKittenPackInstalled(
  force = false,
): Promise<boolean> {
  if (!force && installedCheck) return installedCheck;
  if (typeof window === "undefined" || !("caches" in window)) {
    installedCheck = Promise.resolve(false);
    setStatus({ packInstalled: false });
    return installedCheck;
  }
  installedCheck = (async () => {
    try {
      const browserSdk = await import("@biwills/kittentts/browser");
      const info = await browserSdk.browserAssetCacheInfo();
      const installed =
        info.available === true &&
        Array.isArray(info.entries) &&
        info.entries.some((entry) => entry.endsWith(".onnx"));
      setStatus({ packInstalled: installed });
      return installed;
    } catch {
      setStatus({ packInstalled: false });
      return false;
    }
  })();
  return installedCheck;
}

/**
 * Delete the downloaded weights (Cache API) and tear the worker down. The
 * engine returns to "not installed"; preferred voice choices are untouched.
 */
export async function removeKittenModel(): Promise<void> {
  cancelKittenAutoRetry();
  cancelKittenSynthesis();
  await teardownClient();
  if (typeof window === "undefined" || !("caches" in window)) {
    installedCheck = Promise.resolve(false);
    setStatus({ ...initialStatus(), packInstalled: false });
    return;
  }
  try {
    const browserSdk = await import("@biwills/kittentts/browser");
    await browserSdk.clearBrowserAssetCache();
  } catch {
    // Removal is best-effort; the state reset below still applies.
  }
  installedCheck = Promise.resolve(false);
  resetDownloadBookkeeping();
  setStatus({ ...initialStatus(), packInstalled: false });
}

/** Hard teardown for tests/unmount (does not touch the Cache API). */
export async function terminateKittenTts(): Promise<void> {
  ensurePromise = null;
  cancelKittenAutoRetry();
  cancelKittenSynthesis();
  await teardownClient();
  setStatus(initialStatus());
}

// ---------------------------------------------------------------------------
// Routing + synthesis
// ---------------------------------------------------------------------------

/**
 * Decide where a sentence narrates when a KittenTTS voice is selected.
 *
 * - Non-Latin scripts (Japanese kana, Devanagari, Han) → Browser TTS:
 *   KittenTTS 0.8 Nano is `en-us` only.
 * - Tripped breaker / prior error → Browser TTS for the session.
 * - Pack not downloaded → Browser TTS until the user installs it.
 * - Otherwise → KittenTTS (initialized from cache on demand).
 */
export function routeKittenSentence(
  text: string,
  current: KittenTtsStatus = status,
): KittenRoute {
  if (detectScript(String(text ?? "")) !== "latin") return "non-english";
  const force = current.forceOverride || getKittenForceOverride();
  if (!current.packInstalled) return "not-installed";
  if (current.tripped && !force) return "tripped";
  if (current.state === "error" && !force) return "error";
  return "kitten";
}

/** Subtle badge copy for the non-English routing rule. */
export const KITTEN_NON_ENGLISH_REASON =
  "KittenTTS voices are English-only — Browser TTS narrates non-English text.";

/** Record that a non-Latin sentence bypassed KittenTTS (subtle badge). */
export function noteKittenNonEnglishRouting(): void {
  if (status.nonEnglishReason !== KITTEN_NON_ENGLISH_REASON) {
    setStatus({ nonEnglishReason: KITTEN_NON_ENGLISH_REASON });
  }
}

/**
 * Calm nudge (not an alarm, no console.error) shown while a KittenTTS voice
 * is selected but the ~25 MB pack has not been downloaded yet.
 */
export function noteKittenPackMissing(): void {
  const reason = `Local KittenTTS pack not downloaded — install it from Local Pack (${KITTEN_PACK_SIZE_LABEL}, one time, works offline).`;
  if (status.fallbackReason !== reason) {
    setStatus({ fallbackReason: reason });
  }
}

/** Clear the non-English routing badge (successful kitten sentence/voice change). */
export function clearKittenNonEnglishRouting(): void {
  if (status.nonEnglishReason !== null) {
    setStatus({ nonEnglishReason: null });
  }
}

function synthesisTimeoutMs(): number {
  return synthesisWarm ? warmSynthesisTimeoutMs : coldSynthesisTimeoutMs;
}

/**
 * The singleton worker serializes inference: prefetch and playback requests
 * are chained here so exactly one synthesize is ever in flight. Cancelling
 * (skip/seek/new track/voice hot-swap) bumps the generation so queued stale
 * requests skip themselves instead of delaying the next sentence.
 */
let synthesisQueue: Promise<unknown> = Promise.resolve();
let synthesisGeneration = 0;

function enqueueSynthesis<T>(task: () => Promise<T>): Promise<T> {
  const run = synthesisQueue.then(task, task);
  synthesisQueue = run.catch(() => undefined);
  return run;
}

/**
 * Synthesize one sentence with the singleton KittenTTS worker. Returns
 * transferable 24 kHz PCM + proportional word boundaries; playback speed is
 * applied later via `playbackRate` (never re-synthesized). Rejects with
 * ``KittenTtsError``; timeouts trip the session circuit-breaker so playback
 * never re-pays the stall on every sentence.
 */
export function synthesizeKittenSentence(
  text: string,
  voiceId: string,
): Promise<KittenSpeech> {
  const generation = synthesisGeneration;
  return enqueueSynthesis(async () => {
    if (generation !== synthesisGeneration) {
      throw new KittenTtsError(
        "cancelled",
        "KittenTTS synthesis was cancelled.",
      );
    }
    const spoken = stripMarkdownForSpeech(text) || String(text ?? "");
    if (!spoken.trim()) {
      throw new KittenTtsError("synthesis-failed", "Empty sentence.");
    }

    // Speed-agnostic IndexedDB cache: one rendered 24 kHz WAV per
    // (voice, model version, normalized text) serves every playback speed.
    // Reads and writes are best-effort — a miss (or no IndexedDB) simply
    // synthesizes fresh audio.
    const cacheInput: TtsAudioCacheKeyInput = {
      voiceId: String(voiceId ?? "").trim(),
      modelVersion: KITTEN_MODEL_VERSION,
      text: spoken,
    };
    let cachedBlob: Blob | null = null;
    try {
      cachedBlob = await getTtsAudioBlob(cacheInput);
    } catch {
      cachedBlob = null;
    }
    if (cachedBlob) {
      try {
        const decoded = decodePcm16Wav(await cachedBlob.arrayBuffer());
        if (decoded && decoded.pcm.length > 0) {
          const cachedDurationMs = Math.max(
            Math.round((decoded.pcm.length / decoded.sampleRate) * 1000),
            50,
          );
          return {
            kind: "kitten",
            audio: decoded.pcm,
            sampleRate: decoded.sampleRate,
            durationMs: cachedDurationMs,
            wordBoundaries: makeProportionalWordBoundaries(
              spoken,
              cachedDurationMs,
            ),
          };
        }
      } catch {
        // Corrupt cache entry: fall through to a fresh synthesis.
      }
    }

    const clauses = splitKittenClauses(spoken);
    // Long sentences are rendered clause-by-clause (short first clause for a
    // fast start, 12–16 word follow-ups) so each inference is small and the
    // playback pre-buffer can keep the narrator fed.
    const parts: KittenSpeech[] = [];
    for (const clause of clauses) {
      if (generation !== synthesisGeneration) {
        throw new KittenTtsError(
          "cancelled",
          "KittenTTS synthesis was cancelled.",
        );
      }
      parts.push(await synthesizeKittenSentenceOnce(clause, voiceId));
    }
    const sampleRate = parts[0]?.sampleRate || KITTEN_SAMPLE_RATE;
    // Controlled breath pacing: edge-trim near-silence (~20 ms pad), ~15 ms
    // raised-cosine fades, ~40 ms mid-sentence joins, ~150 ms sentence end.
    // Synthetic/silent test audio trims to nothing — keep the raw join then.
    const prepared = concatKittenClauses(
      parts.map((part) => part.audio),
      sampleRate,
    );
    let audio = prepared;
    if (audio.length === 0) {
      const totalSamples = parts.reduce(
        (count, part) => count + part.audio.length,
        0,
      );
      audio = new Float32Array(totalSamples);
      let offset = 0;
      for (const part of parts) {
        audio.set(part.audio, offset);
        offset += part.audio.length;
      }
    }
    const durationMs = Math.max(
      Math.round((audio.length / sampleRate) * 1000),
      50,
    );
    // Cache the finished render (fire-and-forget; quota errors are no-ops).
    void saveTtsAudioBlob(cacheInput, pcmToWavBlob(audio, sampleRate));
    return {
      kind: "kitten",
      audio,
      sampleRate,
      durationMs,
      wordBoundaries: makeProportionalWordBoundaries(spoken, durationMs),
    };
  });
}

async function synthesizeKittenSentenceOnce(
  text: string,
  voiceId: string,
): Promise<KittenSpeech> {
  const cleanVoice = String(voiceId ?? "").trim();
  if (!isValidKittenVoice(cleanVoice)) {
    throw new KittenTtsError(
      "unknown-voice",
      `Unknown KittenTTS voice "${voiceId}".`,
    );
  }
  const spoken = stripMarkdownForSpeech(text) || String(text ?? "");
  if (!spoken.trim()) {
    throw new KittenTtsError("synthesis-failed", "Empty sentence.");
  }
  const target = client;
  if (!target || status.state !== "ready") {
    throw new KittenTtsError(
      "init-failed",
      "The KittenTTS engine is not ready.",
    );
  }

  const controller = new AbortController();
  activeAbort = controller;
  const timeoutMs = synthesisTimeoutMs();
  const startedAt = Date.now();
  // A hung worker never rejects on its own: the budget (and explicit
  // cancellation) reject through a race gate so playback falls back to
  // Browser TTS immediately instead of looping on a spinner.
  let rejectGate: ((error: KittenTtsError) => void) | null = null;
  const timeoutGate = new Promise<never>((_resolve, reject) => {
    rejectGate = reject;
  });
  activeRejectGate = rejectGate;
  const timer = setTimeout(() => {
    controller.abort();
    const elapsedMs = Date.now() - startedAt;
    rejectGate?.(
      new KittenTtsError(
        "synthesis-timeout",
        `KittenTTS synthesis timed out after ${Math.round(elapsedMs / 1000)}s; Browser TTS narrates this sentence.`,
      ),
    );
  }, timeoutMs);

  try {
    const synthStartedAt = Date.now();
    const synthesis = target.synthesize<KittenRawResult>(
      {
        text: spoken,
        voice: cleanVoice,
        speed: KITTEN_MODEL_SPEED,
        cleanText: true,
      },
      controller.signal,
    );
    // A losing race branch must never surface as an unhandled rejection.
    synthesis.catch(() => undefined);
    const result = await Promise.race([synthesis, timeoutGate]);
    const audio = result?.audio ?? new Float32Array(0);
    const sampleRate = result?.sampleRate || KITTEN_SAMPLE_RATE;
    if (audio.length === 0) {
      throw new KittenTtsError(
        "synthesis-failed",
        "KittenTTS returned no audio for this sentence.",
      );
    }
    const durationMs = Math.max(
      Math.round((audio.length / sampleRate) * 1000),
      50,
    );
    const elapsedMs = Math.max(Date.now() - synthStartedAt, 1);
    const rtf = Math.round((elapsedMs / Math.max(durationMs, 1)) * 100) / 100;
    const force = getKittenForceOverride();
    consecutiveFailures = 0;
    synthesisWarm = true;
    // Audio succeeded: reset the auto-retry streak (success rule).
    if (retryAttempt !== 0 || retryTimer !== null || status.retryAttempt !== 0) {
      cancelKittenAutoRetry();
    }
    clearKittenNonEnglishRouting();
    const patch: Partial<KittenTtsStatus> = { rtf };
    // In-worker phase timing (phonemize / infer / post) for the diagnostics
    // line: RTF · Threads · SIMD · Isolated · Phonemize · Infer · Post.
    if (result.timing) {
      if (typeof result.timing.phonemizeMs === "number") {
        patch.phonemizeMs = result.timing.phonemizeMs;
      }
      if (typeof result.timing.inferMs === "number") {
        patch.inferMs = result.timing.inferMs;
      }
      if (typeof result.timing.postMs === "number") {
        patch.postMs = result.timing.postMs;
      }
    }
    if (rtf > SLOW_ENGINE_RTF_THRESHOLD) {
      sustainedSlowCount += 1;
      if (sustainedSlowCount >= SLOW_SUSTAINED_LIMIT && !force) {
        patch.fallbackReason = `KittenTTS is running slowly on this device (${rtf.toFixed(2)}× real-time).`;
        console.warn(
          `[shaberu] KittenTTS sustained slow synthesis (${sustainedSlowCount}× at ${rtf.toFixed(2)}× real-time).`,
        );
      }
    } else {
      sustainedSlowCount = 0;
      if (status.fallbackReason !== null) {
        patch.fallbackReason = null;
        patch.error = null;
      }
    }
    if (status.fallbackReason !== null && patch.fallbackReason === undefined) {
      patch.fallbackReason = null;
      patch.error = null;
    }
    setStatus(patch);
    return {
      kind: "kitten",
      audio,
      sampleRate,
      durationMs,
      wordBoundaries: makeProportionalWordBoundaries(spoken, durationMs),
    };
  } catch (cause) {
    if (cause instanceof KittenTtsError) {
      if (cause.code === "synthesis-timeout") {
        const elapsedMs = Date.now() - startedAt;
        const force = getKittenForceOverride();
        console.error(
          `[shaberu] KittenTTS synthesis timed out after ${elapsedMs}ms; ` +
            (force
              ? "force override is active, pausing instead of falling back."
              : "falling back to browser TTS and tripping the KittenTTS " +
                "circuit-breaker for the rest of this session."),
        );
        // Record the exact reason on the kitten store itself so the picker
        // badge shows it even when no local-Kokoro fallback note exists.
        setStatus({
          tripped: !force,
          fallbackReason: shortReason(
            cause.message,
            "KittenTTS synthesis timed out.",
          ),
        });
        if (!force) scheduleKittenAutoRetry(cause.message);
        throw cause;
      }
      if (cause.code === "cancelled") {
        // Explicit cancellation (skip/seek/new track): not an engine failure.
        throw cause;
      }
    }
    const force = getKittenForceOverride();
    if (force) {
      // "Use KittenTTS Anyway": never lock the engine out or fall back to
      // Browser TTS; the caller pauses gracefully when the pre-buffer runs dry.
      throw new KittenTtsError(
        "synthesis-failed",
        reasonOf(cause),
      );
    }
    consecutiveFailures += 1;
    const reason = reasonOf(cause);
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      console.error(
        `[shaberu] KittenTTS failed ${consecutiveFailures}× consecutively; tripping the session breaker: ${reason}`,
      );
      await teardownClient();
      setStatus({
        state: "error",
        tripped: true,
        error: reason,
        fallbackReason: shortReason(reason),
      });
      throw new KittenTtsError("synthesis-failed", reason);
    }
    throw new KittenTtsError("synthesis-failed", reason);
  } finally {
    clearTimeout(timer);
    if (activeAbort === controller) activeAbort = null;
    if (activeRejectGate === rejectGate) activeRejectGate = null;
  }
}

/**
 * Abort any in-flight synthesis (skip/seek/new track). Not a failure: the
 * pending request rejects with code `cancelled` through the race gate, so a
 * hung worker can never keep playback waiting.
 */
export function cancelKittenSynthesis(): void {
  synthesisGeneration += 1;
  const current = activeAbort;
  const rejectGate = activeRejectGate;
  activeAbort = null;
  activeRejectGate = null;
  if (current) {
    try {
      current.abort();
    } catch {
      // Aborting an already-settled request is a no-op.
    }
  }
  rejectGate?.(
    new KittenTtsError("cancelled", "KittenTTS synthesis was cancelled."),
  );
}

/** True while a KittenTTS synthesis request is in flight. */
export function isKittenTtsBusy(): boolean {
  return activeAbort !== null;
}

/**
 * Clear the KittenTTS session circuit-breaker — the "Retry KittenTTS" button
 * in Choose a voice. Re-attempts initialization (and the warm-up timing
 * test); a device that genuinely cannot keep up simply trips again with the
 * same honest reason.
 */
export function retryKittenTts(): void {
  if (!status.tripped && status.state !== "error" && !status.retryExhausted) return;
  // Manual retry always starts a fresh streak (even after auto-retry stopped).
  resetKittenRetryStreak();
  cancelKittenSynthesis();
  synthesisWarm = false;
  consecutiveFailures = 0;
  setStatus({
    tripped: false,
    fallbackReason: null,
    error: null,
    state: "idle",
    progress: null,
    retryAttempt: 0,
    retryExhausted: false,
  });
  void ensureKittenTts({ allowDownload: true }).catch(() => undefined);
}

/**
 * The picker's "Download & Enable" action: initialize the pack, downloading
 * the ~25 MB weights once when they are not cached yet. Live 0→100% progress
 * streams through the status store. Never rejects.
 */
export function downloadKittenPack(): Promise<KittenTtsStatus> {
  return ensureKittenTts({ allowDownload: true });
}

// ---------------------------------------------------------------------------
// Voice preview (one-shot, cancels the previous preview)
// ---------------------------------------------------------------------------

let previewContext: AudioContext | null = null;
let previewSource: AudioBufferSourceNode | null = null;

function stopPreviewPlayback(): void {
  if (previewSource) {
    try {
      previewSource.onended = null;
      previewSource.stop();
    } catch {
      // Stopping a never-started source is a harmless error.
    }
    previewSource = null;
  }
}

/**
 * Audition one KittenTTS voice through the local engine (requires the pack to
 * be ready). Cancels any previous preview first; never plays through Blob
 * URLs or the Web Speech engine.
 */
export async function previewKittenVoice(voiceId: string): Promise<void> {
  const cleanVoice = String(voiceId ?? "").trim();
  if (!isValidKittenVoice(cleanVoice)) return;
  const target = client;
  if (!target || status.state !== "ready") {
    throw new KittenTtsError(
      "init-failed",
      "Install the local pack to preview KittenTTS voices.",
    );
  }
  stopPreviewPlayback();
  const controller = new AbortController();
  let rejectGate: ((error: KittenTtsError) => void) | null = null;
  const timeoutGate = new Promise<never>((_resolve, reject) => {
    rejectGate = reject;
  });
  const timer = setTimeout(() => {
    controller.abort();
    rejectGate?.(
      new KittenTtsError("synthesis-timeout", "KittenTTS preview timed out."),
    );
  }, 15_000);
  let result: KittenRawResult;
  try {
    const synthesis = target.synthesize<KittenRawResult>(
      {
        text: `Hi, I'm ${cleanVoice}. This is how I sound.`,
        voice: cleanVoice,
        speed: KITTEN_MODEL_SPEED,
        cleanText: true,
      },
      controller.signal,
    );
    synthesis.catch(() => undefined);
    result = await Promise.race([synthesis, timeoutGate]);
  } catch (cause) {
    if (cause instanceof KittenTtsError) throw cause;
    throw new KittenTtsError("synthesis-failed", reasonOf(cause));
  } finally {
    clearTimeout(timer);
  }
  if (typeof window === "undefined") return;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctor) return;
  if (!previewContext || previewContext.state === "closed") {
    previewContext = new Ctor();
  }
  const context = previewContext;
  if (context.state === "suspended") {
    await context.resume().catch(() => undefined);
  }
  const buffer = context.createBuffer(
    1,
    Math.max(result.audio.length, 1),
    result.sampleRate || KITTEN_SAMPLE_RATE,
  );
  buffer.getChannelData(0).set(result.audio);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  previewSource = source;
  source.onended = () => {
    if (previewSource === source) previewSource = null;
  };
  source.start();
}

// ---------------------------------------------------------------------------
// Badge description (pure, unit-testable)
// ---------------------------------------------------------------------------

/** 0..100 percentage derived from a 0..1 progress value, or null. */
function badgePercent(progress: number | null): number | null {
  if (progress === null || !Number.isFinite(progress)) return null;
  return Math.round(Math.min(Math.max(progress, 0), 1) * 100);
}

/**
 * Honest engine indicator for the KittenTTS local pack, mirroring
 * `describeLocalTtsBadge`'s shape: active / downloading / warming /
 * fallback-with-exact-reason / not-installed.
 */
export function describeKittenBadge(
  current: KittenTtsStatus = status,
): KittenEngineBadge {
  const nonEnglishSuffix = current.nonEnglishReason
    ? ` ${current.nonEnglishReason}`
    : "";

  if (current.retryAttempt > 0) {
    const label = kittenRetryingLabel(current.retryAttempt);
    const reason =
      current.fallbackReason ?? current.error ?? "KittenTTS timed out.";
    return {
      kind: "loading",
      label,
      detail: `${reason} ${label} Browser TTS narrates meanwhile.`,
      reason: null,
      percent: null,
      loadingText: label,
    };
  }
  if (current.tripped || current.state === "error") {
    const reason =
      current.fallbackReason ?? current.error ?? "KittenTTS failed.";
    return {
      kind: "fallback",
      label: KITTEN_ENGINE_LABEL_BROWSER,
      detail: current.retryExhausted
        ? `${reason} Auto-retry stopped after ${KITTEN_MAX_AUTO_RETRIES} attempts.`
        : reason,
      reason,
      percent: null,
      loadingText: null,
    };
  }
  if (current.state === "downloading" || current.state === "initializing") {
    const percent =
      current.state === "downloading" ? badgePercent(current.progress) : 100;
    const loadingText =
      current.state === "downloading"
        ? percent === null
          ? `Downloading local neural voices (${KITTEN_PACK_SIZE_LABEL})...`
          : `Downloading local neural voices ${percent}%...`
        : KITTEN_ENGINE_LABEL_WARMING;
    return {
      kind: "loading",
      label:
        current.state === "downloading"
          ? percent === null
            ? KITTEN_ENGINE_LABEL_DOWNLOADING
            : `${KITTEN_ENGINE_LABEL_DOWNLOADING} ${percent}%`
          : KITTEN_ENGINE_LABEL_WARMING,
      detail: loadingText,
      reason: null,
      percent,
      loadingText,
    };
  }
  if (current.state === "ready") {
    return {
      kind: "active",
      label: KITTEN_ENGINE_LABEL_ACTIVE,
      detail: `KittenTTS 0.8 Nano narrates locally on this device — Apache-2.0, English only, $0 server cost.${nonEnglishSuffix}`,
      reason: null,
      percent: null,
      loadingText: null,
    };
  }
  // idle / not installed: calm prompt, never a red error banner.
  return {
    kind: "ready",
    label: KITTEN_ENGINE_LABEL_BROWSER,
    detail: current.packInstalled
      ? `Instant browser voice — the local pack is idle. ${nonEnglishSuffix}`
      : `Local KittenTTS pack not downloaded — install it from Local Pack (${KITTEN_PACK_SIZE_LABEL}, one time, works offline).${nonEnglishSuffix}`,
    reason: null,
    percent: null,
    loadingText: null,
  };
}

/**
 * One-line engine diagnostics for the Local Pack card:
 * `RTF · Threads · SIMD · Isolated · Phonemize · Infer · Post`.
 *
 * Phonemize/Infer/Post are measured inside the worker around the ONNX
 * `session.run` calls, so a slow device can be told apart from a slow
 * phonemizer or a slow post-processing tail at a glance.
 */
export function describeKittenDiagnostics(
  current: KittenTtsStatus = status,
): string {
  const formatMs = (value: number | null): string =>
    value !== null && Number.isFinite(value) ? `${Math.round(value)} ms` : "—";
  return (
    `RTF: ${current.rtf !== null ? `${current.rtf.toFixed(1)}x` : "—"} · ` +
    `Threads: ${current.threads ?? "—"} · ` +
    `SIMD: ${current.simd === null ? "—" : current.simd ? "on" : "off"} · ` +
    `Isolated: ${current.isolated === null ? "—" : current.isolated ? "yes" : "no"} · ` +
    `Phonemize: ${formatMs(current.phonemizeMs)} · ` +
    `Infer: ${formatMs(current.inferMs)} · ` +
    `Post: ${formatMs(current.postMs)}`
  );
}

// ---------------------------------------------------------------------------
// Speculative warm-up + one-tap page pre-rendering (Batch 13)
// ---------------------------------------------------------------------------

/**
 * Speculative worker warm-up: initialize the engine from the verified Cache
 * API only (never downloads mid-read) when a KittenTTS voice is about to be
 * used — document open, or ~250 ms after a scrub release. Fire-and-forget;
 * failures stay inside the status store.
 */
export function warmKittenEngine(): void {
  if (status.state === "ready") return;
  if (typeof window === "undefined" || typeof Worker === "undefined") return;
  void ensureKittenTts({ allowDownload: false }).catch(() => undefined);
}

export interface KittenPagePreparation {
  /** Clauses/sentences successfully rendered + cached. */
  done: number;
  /** Total readable sentences on the page. */
  total: number;
  cancelled: boolean;
}

/**
 * One-tap "Prepare this page": render every readable sentence of the active
 * page into the speed-agnostic IndexedDB audio cache up front, reporting
 * inline `done / total` progress. Aborts cleanly via the signal (Cancel);
 * completed clauses stay cached.
 */
export async function prepareKittenPage(
  sentences: string[],
  voiceId: string,
  options: {
    onProgress?: (done: number, total: number) => void;
    signal?: AbortSignal;
  } = {},
): Promise<KittenPagePreparation> {
  const cleanVoice = String(voiceId ?? "").trim();
  if (!isValidKittenVoice(cleanVoice)) {
    throw new KittenTtsError("unknown-voice", `Unknown KittenTTS voice "${voiceId}".`);
  }
  const readable = (sentences ?? []).filter((sentence) =>
    String(sentence ?? "").trim(),
  );
  const total = readable.length;
  let done = 0;
  options.onProgress?.(0, total);
  for (const sentence of readable) {
    if (options.signal?.aborted) {
      return { done, total, cancelled: true };
    }
    try {
      await synthesizeKittenSentence(sentence, cleanVoice);
      done += 1;
      options.onProgress?.(done, total);
    } catch (cause) {
      if (cause instanceof KittenTtsError && cause.code === "cancelled") {
        return { done, total, cancelled: true };
      }
      // A failing sentence never blocks the rest of the page.
    }
  }
  return { done, total, cancelled: Boolean(options.signal?.aborted) };
}
