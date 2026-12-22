"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  getDocument,
  recordUsageSession,
  updateProgress,
} from "@/lib/api";
import {
  synthesizeForPlayback,
  deviceSpeechForPlayback,
  reportPlaybackFallback,
  primeSpeechSynthesis,
  prefetchCloudTtsSentences,
  type LocalDeviceSpeech,
  cancelPendingSynthesis,
} from "@/lib/local-tts";
import { unlockAudioOnGesture } from "@/lib/audio-unlock";
import {
  GaplessAudioEngine,
  createGaplessContext,
  type GaplessAudioContext,
} from "@/lib/gapless-engine";
import type { KittenSpeech } from "@/lib/kitten-tts";
import {
  cancelWebSpeech,
  createWebSpeechUtterance,
  isWebSpeechSupported,
  pauseWebSpeech,
  resumeWebSpeech,
  startWebSpeechWatchdog,
} from "@/lib/web-speech";
import { DEFAULT_SHABERU_VOICE_ID, findVoice, isKnownVoice } from "@/lib/voices";
import { applyAutoSkip, readAutoSkipOverrides } from "@/lib/annotations";
import { moveQueueItemToIndex } from "@/lib/queue";
import { clearPrebufferedAudio, selectVoice } from "@/lib/voice-hot-swap";
import {
  applyPlaybackSpeed,
  buildPlaybackQueue,
  enforcePlaybackSpeed,
  formatPlaybackPosition,
  nextReadableSentenceIndex,
  PLAYBACK_VOICE_STORAGE_KEY,
  readResumePosition,
  readStoredPlaybackSpeed,
  resolveNaturalEndAdvance,
  storePlaybackSpeed,
  writeResumePosition,
  type PlaybackPageSentences,
  type PlaybackQueueItem,
} from "@/lib/playback";
import {
  isSleepTimerOptionId,
  remainingSleepMs,
  sleepTimerDurationMs,
  sleepTimerEndsAt as computeSleepTimerEndsAt,
  SLEEP_FADE_MS,
  type SleepTimerOptionId,
} from "@/lib/sleep-timer";
import type { WordBoundary } from "@/lib/types";
import {
  USAGE_HEARTBEAT_INTERVAL_MS,
  USAGE_HEARTBEAT_SECONDS,
  appendLocalUsageSession,
  classifyUsageMode,
  estimateUsageWords,
} from "@/lib/usage-analytics";
import {
  findActiveWordIndex,
  normalizeWordBoundaries,
  resolveWordStartMs,
  splitWordTokens,
} from "@/lib/words";
import { buildParagraphs, flattenParagraphs } from "@/lib/audio";
import { stripMarkdownForSpeech } from "@/lib/formatting";
import { clearActiveWord, publishActiveWord } from "@/lib/word-highlight";

/** Default narrator: the highest-graded American English Kokoro-82M voice. */
export const DEFAULT_VOICE_ID = DEFAULT_SHABERU_VOICE_ID;

/** Sentences pre-fetched ahead of the one currently playing (rolling cloud prefetch). */
export const LOOKAHEAD_SENTENCES = 2;

/** Minimum spacing between localStorage/API progress writes. */
const POSITION_WRITE_INTERVAL_MS = 1500;

/** A sentence prepared for playback: Kokoro/cloud audio, device speech, or
 * raw KittenTTS PCM for the gapless Web Audio queue. */
type PrimedSentence =
  | { kind: "audio"; boundaries: WordBoundary[] }
  | { kind: "device"; speech: LocalDeviceSpeech }
  | { kind: "kitten"; speech: KittenSpeech };

/**
 * KittenTTS playback rig: the gapless AudioBuffer scheduler plus the master
 * gain the sleep timer fades. PCM never touches a Blob URL or <audio>
 * element; speed changes ride `playbackRate` without re-synthesis.
 */
interface KittenAudioRig {
  engine: GaplessAudioEngine;
  /** Master gain (sleep-timer fades); null when Web Audio lacks createGain. */
  gain: GainNode | null;
  /** Routed context (sources connect through the master gain). */
  context: GaplessAudioContext;
}

/** State of the sentence currently narrated by the Web Speech engine. */
interface ActiveSpeech {
  boundaries: WordBoundary[];
  durationMs: number;
  startedAt: number;
  pausedMs: number;
  pausedAt: number | null;
}

export interface PlaybackMeta {
  title: string;
  docTitle?: string;
}

export interface PlaybackDocument {
  id: string;
  title: string;
}

export interface PlaybackQueueEntry {
  id: string;
  documentId?: string;
  title: string;
  text?: string;
  sourceType?: string;
}

export type PlaybackQueueInput = Omit<PlaybackQueueEntry, "id"> & {
  id?: string;
};

export interface PlaybackTrack {
  document: PlaybackDocument;
  /** Per-page sentence lists, already split by the reader. */
  pages: PlaybackPageSentences[];
  startPage: number;
  /** 0-based index inside ``startPage``. */
  startSentence?: number;
  /** Optional word inside ``startSentence`` to begin playback from. */
  startWordIndex?: number;
  /** Overrides the provider voice for this track. */
  voiceId?: string;
  /** Optional per-sentence voice resolver (auto language detection). */
  resolveVoice?: (sentence: string) => string | undefined;
  /** Multi-document queue entry that owns this track, when playing a queue. */
  queueEntryId?: string;
}

interface PlayTextOptions {
  voiceId?: string;
  meta?: PlaybackMeta;
  /** Return a voice id for a sentence, enabling auto language detection. */
  autoVoice?: (sentence: string) => string | undefined;
}

interface PlayBlobOptions {
  meta?: PlaybackMeta;
  sentences?: string[];
  document?: PlaybackDocument;
  page?: number;
  startSentence?: number;
}

export interface PlaybackApi {
  playing: boolean;
  loading: boolean;
  rate: number;
  voiceId: string;
  /** Index of the active item in the current queue (-1 when idle). */
  sentenceIndex: number;
  sentenceCount: number;
  /** Page currently being spoken. */
  currentPage: number;
  /** 0-based sentence index inside ``currentPage``. */
  currentSentenceIndex: number;
  activeDocument: PlaybackDocument | null;
  /** True when previous/next sentence can navigate a live queue. */
  hasQueue: boolean;
  /** Multi-document/text playback queue. */
  queue: PlaybackQueueEntry[];
  queueOpen: boolean;
  activeQueueEntryId: string | null;
  openQueue: () => void;
  closeQueue: () => void;
  addToQueue: (entry: PlaybackQueueInput) => boolean;
  removeFromQueue: (entryId: string) => void;
  moveQueueItem: (entryId: string, direction: -1 | 1) => void;
  moveQueueToIndex: (entryId: string, targetIndex: number) => void;
  insertQueueEntry: (entry: PlaybackQueueEntry, index: number) => void;
  clearQueue: () => void;
  playQueueEntry: (entryId: string) => Promise<void>;
  label: string | null;
  /** Active sleep-timer preset (or ``"off"``). */
  sleepTimerOption: SleepTimerOptionId;
  /** Remaining milliseconds for minute presets (null for off/end-of-page). */
  sleepTimerRemainingMs: number | null;
  setSleepTimer: (option: SleepTimerOptionId) => void;
  clearSleepTimer: () => void;
  setRate: (rate: number) => void;
  setVoiceId: (voiceId: string) => void;
  playTrack: (
    track: PlaybackTrack,
    options?: { autoplay?: boolean },
  ) => Promise<void>;
  playText: (text: string, options?: PlayTextOptions) => Promise<void>;
  playBlob: (blob: Blob, options?: PlayBlobOptions) => Promise<void>;
  playFromUrl: (url: string, options?: { meta?: PlaybackMeta }) => Promise<void>;
  toggle: () => void;
  pause: () => void;
  resume: () => void;
  nextSentence: () => void;
  previousSentence: () => void;
  skip: (seconds: number) => void;
  stop: () => void;
  /** Persist a manual position from the reader (page/local sentence index). */
  reportPosition: (documentId: string, page: number, sentence: number) => void;
}

const PlaybackContext = createContext<PlaybackApi | null>(null);

export function usePlayback(): PlaybackApi {
  const context = useContext(PlaybackContext);
  if (!context) {
    throw new Error("usePlayback must be used inside PlaybackProvider");
  }
  return context;
}

/** Kept for components that predate the playback rename. */
export const usePlayer = usePlayback;
export const PlayerProvider = PlaybackProvider;

function safeLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

interface Queue {
  items: PlaybackQueueItem[];
  voices: string[];
}

export function PlaybackProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const spareRef = useRef<HTMLAudioElement | null>(null);
  const activeUrlRef = useRef<string | null>(null);
  const spareUrlRef = useRef<string | null>(null);
  const activePrimedIndexRef = useRef(-1);
  const playbackSpeedRef = useRef(1);
  const voiceRef = useRef(DEFAULT_VOICE_ID);
  const isPlayingRef = useRef(false);
  /** True only when the listener explicitly paused (vs. a sentence ending). */
  const userPausedRef = useRef(false);
  /** True after the last queue sentence finished naturally. */
  const completedRef = useRef(false);
  const labelPrefixRef = useRef<string | null>(null);
  const queueRef = useRef<Queue | null>(null);
  const queueModeRef = useRef(false);
  const sentencesRef = useRef<string[]>([]);
  const indexRef = useRef(0);
  const playbackTokenRef = useRef(0);
  const pendingResolveRef = useRef<(() => void) | null>(null);
  const primedRef = useRef<PrimedSentence | null>(null);
  const activeSpeechRef = useRef<ActiveSpeech | null>(null);
  const speechEndResolveRef = useRef<(() => void) | null>(null);
  const speechArmResolveRef = useRef<(() => void) | null>(null);
  const speechWordTimerRef = useRef<number | null>(null);
  /** KittenTTS gapless Web Audio rig (lazy: created on the first kitten sentence). */
  const kittenRigRef = useRef<KittenAudioRig | null>(null);
  /** Queue cursor of the sentence the kitten engine is narrating (-1 when none). */
  const kittenActiveIndexRef = useRef(-1);
  /** True while the listener paused a kitten sentence mid-way (resumable). */
  const kittenPausedRef = useRef(false);
  /** Resolves when the narrated kitten sentence ends (or is cancelled). */
  const kittenEndResolveRef = useRef<(() => void) | null>(null);
  const kittenEndIndexRef = useRef(-1);
  const kittenWordTimerRef = useRef<number | null>(null);
  const kittenBoundariesRef = useRef(new Map<number, WordBoundary[]>());
  const kittenPushedRef = useRef(new Set<number>());
  const activeDocumentRef = useRef<PlaybackDocument | null>(null);
  const positionRef = useRef({ page: 1, sentence: 0 });
  const currentPageRef = useRef(1);
  const currentSentenceIndexRef = useRef(0);
  const pendingPositionRef = useRef<{
    documentId: string;
    page: number;
    sentence: number;
  } | null>(null);
  const positionWriteTimerRef = useRef<number | null>(null);
  const lastPositionWriteRef = useRef(0);
  const audioBoundariesRef = useRef(new WeakMap<HTMLAudioElement, WordBoundary[]>());
  const audioSentenceRef = useRef(new WeakMap<HTMLAudioElement, string>());
  const activeWordIndexRef = useRef(-1);
  const sleepTimerOptionRef = useRef<SleepTimerOptionId>("off");
  const sleepTimerAnchorPageRef = useRef(1);
  const queueEntriesRef = useRef<PlaybackQueueEntry[]>([]);
  const advanceQueueRef = useRef<(currentDocumentId?: string | null) => void>(
    () => undefined,
  );
  const playQueueEntryRef = useRef<(entryId: string) => Promise<void>>(
    async () => undefined,
  );
  const activeQueueEntryIdRef = useRef<string | null>(null);

  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rate, setRateState] = useState(1);
  const [voiceId, setVoiceIdState] = useState(DEFAULT_VOICE_ID);
  const [sentenceIndex, setSentenceIndex] = useState(-1);
  const [sentenceCount, setSentenceCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [currentSentenceIndex, setCurrentSentenceIndex] = useState(0);
  const [activeDocument, setActiveDocument] = useState<PlaybackDocument | null>(
    null,
  );
  const [hasQueue, setHasQueue] = useState(false);
  const [label, setLabel] = useState<string | null>(null);
  const [sleepTimerOption, setSleepTimerOption] =
    useState<SleepTimerOptionId>("off");
  const [sleepTimerEndsAt, setSleepTimerEndsAt] = useState<number | null>(null);
  const [sleepTimerRemainingMs, setSleepTimerRemainingMs] = useState<
    number | null
  >(null);
  const [queue, setQueue] = useState<PlaybackQueueEntry[]>([]);
  const [queueOpen, setQueueOpen] = useState(false);
  const [activeQueueEntryId, setActiveQueueEntryId] = useState<string | null>(
    null,
  );

  const updateQueue = useCallback(
    (updater: (current: PlaybackQueueEntry[]) => PlaybackQueueEntry[]) => {
      const next = updater(queueEntriesRef.current);
      queueEntriesRef.current = next;
      setQueue(next);
    },
    [],
  );

  /**
   * Persist pending progress (localStorage + API) immediately. Callers other
   * than the throttle scheduler use this on hide/stop/unmount.
   */
  const flushPositionNow = useCallback(() => {
    const pending = pendingPositionRef.current;
    if (positionWriteTimerRef.current !== null) {
      window.clearTimeout(positionWriteTimerRef.current);
      positionWriteTimerRef.current = null;
    }
    if (!pending) return;
    pendingPositionRef.current = null;
    lastPositionWriteRef.current = Date.now();
    writeResumePosition(pending.documentId, {
      page: pending.page,
      sentence: pending.sentence,
    });
    void updateProgress(
      pending.documentId,
      pending.page,
      0,
      pending.sentence,
    ).catch(() => undefined);
  }, []);

  /**
   * Queue a position write for the filter. Both localStorage and the API are
   * written at most once per 1500 ms (never per word tick / sentence tick).
   */
  const syncPosition = useCallback(
    (
      documentId: string,
      page: number,
      sentence: number,
      options?: { immediate?: boolean },
    ) => {
      const nextPage = Math.max(Math.trunc(page) || 1, 1);
      const nextSentence = Math.max(Math.trunc(sentence) || 0, 0);
      pendingPositionRef.current = {
        documentId,
        page: nextPage,
        sentence: nextSentence,
      };
      const now = Date.now();
      const elapsed = now - lastPositionWriteRef.current;
      if (elapsed >= POSITION_WRITE_INTERVAL_MS) {
        flushPositionNow();
        return;
      }
      if (positionWriteTimerRef.current === null) {
        const delay =
          options?.immediate === true
            ? POSITION_WRITE_INTERVAL_MS - elapsed
            : POSITION_WRITE_INTERVAL_MS - elapsed;
        positionWriteTimerRef.current = window.setTimeout(() => {
          positionWriteTimerRef.current = null;
          flushPositionNow();
        }, Math.max(delay, 0));
      }
    },
    [flushPositionNow],
  );

  const remember = useCallback(
    (page: number, sentence: number, options?: { immediate?: boolean }) => {
      positionRef.current = { page, sentence };
      const document = activeDocumentRef.current;
      if (!document) return;
      syncPosition(document.id, page, sentence, options);
    },
    [syncPosition],
  );

  const boundariesForAudio = useCallback(
    (audio: HTMLAudioElement): WordBoundary[] => {
      const text = audioSentenceRef.current.get(audio) ?? "";
      const tokens = splitWordTokens(text);
      const existing = audioBoundariesRef.current.get(audio);
      if (existing && existing.length === tokens.length && tokens.length > 0) {
        return existing;
      }
      const durationMs =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration * 1000
          : undefined;
      const normalized = normalizeWordBoundaries(text, existing, durationMs);
      if (normalized.length > 0) {
        audioBoundariesRef.current.set(audio, normalized);
      }
      return normalized;
    },
    [],
  );

  const updateActiveWord = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !queueModeRef.current) return;
    // Device-engine sentences track their word cursor with a dedicated timer.
    if (activeSpeechRef.current) return;
    // KittenTTS sentences ride the gapless Web Audio engine and track their
    // word cursor from the AudioContext clock instead.
    if (kittenActiveIndexRef.current >= 0) return;
    const boundaries = boundariesForAudio(audio);
    const next = findActiveWordIndex(boundaries, audio.currentTime * 1000);
    if (next !== activeWordIndexRef.current) {
      activeWordIndexRef.current = next;
      if (next >= 0) {
        publishActiveWord({
          page: currentPageRef.current,
          sentence: currentSentenceIndexRef.current,
          wordIndex: next,
        });
      } else {
        clearActiveWord();
      }
    }
  }, [boundariesForAudio]);

  const resetActiveWord = useCallback(() => {
    activeWordIndexRef.current = -1;
    clearActiveWord();
  }, []);

  const stopSpeechWordTimer = useCallback(() => {
    if (speechWordTimerRef.current !== null) {
      window.clearInterval(speechWordTimerRef.current);
      speechWordTimerRef.current = null;
    }
  }, []);

  /** Tear down any in-flight device narration ( utterance + word timer). */
  const cancelSpeech = useCallback(() => {
    stopSpeechWordTimer();
    activeSpeechRef.current = null;
    clearActiveWord();
    cancelWebSpeech();
  }, [stopSpeechWordTimer]);

  // -- KittenTTS gapless Web Audio playback ---------------------------------

  const stopKittenWordTimer = useCallback(() => {
    if (kittenWordTimerRef.current !== null) {
      window.clearInterval(kittenWordTimerRef.current);
      kittenWordTimerRef.current = null;
    }
  }, []);

  /**
   * Advance the word cursor for a KittenTTS sentence from the AudioContext
   * clock. Boundaries live in 1.0× media time; the engine's wall-clock offset
   * is scaled by the live `playbackRate` so the highlight tracks speed
   * changes without re-synthesis.
   */
  const startKittenWordTimer = useCallback(() => {
    stopKittenWordTimer();
    kittenWordTimerRef.current = window.setInterval(() => {
      const rig = kittenRigRef.current;
      const cursor = kittenActiveIndexRef.current;
      if (!rig || cursor < 0) return;
      const position = rig.engine.position();
      if (!position || position.index !== cursor) return;
      const boundaries = kittenBoundariesRef.current.get(cursor);
      if (!boundaries || boundaries.length === 0) return;
      const mediaMs = position.offsetSec * rig.engine.getRate() * 1000;
      const last = boundaries[boundaries.length - 1];
      const totalMs = Math.max(last.offset_ms + last.duration_ms, 1);
      const next = findActiveWordIndex(
        boundaries,
        Math.min(mediaMs, totalMs),
      );
      if (next !== activeWordIndexRef.current) {
        activeWordIndexRef.current = next;
        if (next >= 0) {
          publishActiveWord({
            page: currentPageRef.current,
            sentence: currentSentenceIndexRef.current,
            wordIndex: next,
          });
        } else {
          clearActiveWord();
        }
      }
    }, 200);
  }, [stopKittenWordTimer]);

  /**
   * Lazily create the shared KittenTTS audio rig: one AudioContext, one
   * master gain (for sleep-timer fades), and the gapless scheduler that
   * turns transferable PCM into back-to-back AudioBuffers.
   */
  const ensureKittenRig = useCallback((): KittenAudioRig | null => {
    if (kittenRigRef.current) return kittenRigRef.current;
    const context = createGaplessContext();
    if (!context) return null;
    let gain: GainNode | null = null;
    try {
      const full = context as unknown as AudioContext;
      if (typeof full.createGain === "function") {
        gain = full.createGain();
        gain.connect(full.destination);
      }
    } catch {
      gain = null;
    }
    // Route every scheduled source through the master gain when available.
    const routed: GaplessAudioContext = gain
      ? {
          get currentTime() {
            return context.currentTime;
          },
          get state() {
            return context.state;
          },
          destination: gain,
          createBuffer: (channels, length, sampleRate) =>
            context.createBuffer(channels, length, sampleRate),
          createBufferSource: () => context.createBufferSource(),
          resume: () => context.resume(),
        }
      : context;
    const engine = new GaplessAudioEngine(routed, {
      onSentenceEnd: (index) => {
        if (kittenEndIndexRef.current !== index) return;
        const resolve = kittenEndResolveRef.current;
        kittenEndResolveRef.current = null;
        kittenEndIndexRef.current = -1;
        resolve?.();
      },
    });
    const rig: KittenAudioRig = { engine, gain, context: routed };
    kittenRigRef.current = rig;
    return rig;
  }, []);

  /**
   * Create/resume the KittenTTS AudioContext inside a user gesture — the
   * same mobile-unlock insurance `unlockAudioOnGesture` + `primeSpeechSynthesis`
   * give the element and Web Speech paths. No-op unless the current voice
   * belongs to the local pack, so non-KittenTTS listeners never pay for a
   * context.
   */
  const primeKittenContext = useCallback((voiceId?: string) => {
    const effective = voiceId?.trim() || voiceRef.current;
    if (findVoice(effective)?.engine !== "kitten") return;
    const rig = ensureKittenRig();
    if (!rig) return;
    try {
      if (rig.context.state === "suspended") {
        void rig.context.resume().catch(() => undefined);
      }
    } catch {
      // State probing can throw in exotic builds; start() resumes anyway.
    }
  }, [ensureKittenRig]);

  /** Cache one synthesized kitten sentence (PCM → AudioBuffer) for the queue. */
  const pushKittenSentence = useCallback(
    (index: number, speech: KittenSpeech) => {
      const rig = kittenRigRef.current;
      if (!rig) return;
      rig.engine.push(index, speech.audio, speech.sampleRate);
      kittenPushedRef.current.add(index);
      kittenBoundariesRef.current.set(index, speech.wordBoundaries);
    },
    [],
  );

  /**
   * Stop all kitten playback and resolve any pending sentence wait. Called on
   * skip/seek/new-track/voice hot-swap/stop; cancelling is not a failure and
   * records no fallback reason.
   */
  const cancelKittenPlayback = useCallback(() => {
    kittenEndResolveRef.current?.();
    kittenEndResolveRef.current = null;
    kittenEndIndexRef.current = -1;
    stopKittenWordTimer();
    kittenActiveIndexRef.current = -1;
    kittenPausedRef.current = false;
    kittenPushedRef.current.clear();
    kittenBoundariesRef.current.clear();
    const rig = kittenRigRef.current;
    if (rig) {
      rig.engine.invalidate();
      if (rig.gain) {
        try {
          rig.gain.gain.value = 1;
        } catch {
          // Gain automation races are harmless.
        }
      }
    }
  }, [stopKittenWordTimer]);

  /** Sleep-timer fade for a kitten sentence: ramp the master gain, then pause. */
  const fadeOutAndPauseKitten = useCallback(() => {
    const rig = kittenRigRef.current;
    if (!rig) return;
    const gain = rig.gain;
    const finishPause = () => {
      if (gain) {
        try {
          gain.gain.value = 1;
        } catch {
          // Ignore automation races.
        }
      }
      rig.engine.pause();
      kittenPausedRef.current = true;
      stopKittenWordTimer();
      userPausedRef.current = true;
      isPlayingRef.current = false;
      setPlaying(false);
    };
    if (!gain || !rig.engine.isPlaying()) {
      finishPause();
      return;
    }
    const initial = gain.gain.value || 1;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (!rig.engine.isPlaying()) {
        window.clearInterval(timer);
        try {
          gain.gain.value = initial;
        } catch {
          // Ignore automation races.
        }
        return;
      }
      const progress = Math.min((Date.now() - startedAt) / SLEEP_FADE_MS, 1);
      try {
        gain.gain.value = Math.max(0, Math.min(1, initial * (1 - progress)));
      } catch {
        // Ignore automation races.
      }
      if (progress >= 1) {
        window.clearInterval(timer);
        finishPause();
      }
    }, 50);
  }, [stopKittenWordTimer]);

  /**
   * Advance the word cursor for a device-narrated sentence. The Web Speech
   * engine exposes no timings, so progress is estimated from the sentence's
   * proportional word boundaries and elapsed time.
   */
  const startSpeechWordTimer = useCallback(
    () => {
      stopSpeechWordTimer();
      speechWordTimerRef.current = window.setInterval(() => {
        const current = activeSpeechRef.current;
        if (!current) return;
        const pausedExtra =
          current.pausedAt !== null ? Date.now() - current.pausedAt : 0;
        const elapsed =
          Date.now() - current.startedAt - current.pausedMs - pausedExtra;
        const totalMs = current.boundaries.length
          ? Math.max(
              current.boundaries[current.boundaries.length - 1].offset_ms +
                current.boundaries[current.boundaries.length - 1].duration_ms,
              1,
            )
          : current.durationMs;
        const progress =
          current.durationMs > 0
            ? Math.min(Math.max(elapsed / current.durationMs, 0), 1)
            : 0;
        const next = findActiveWordIndex(
          current.boundaries,
          progress * totalMs,
        );
        if (next !== activeWordIndexRef.current) {
          activeWordIndexRef.current = next;
          if (next >= 0) {
            publishActiveWord({
              page: currentPageRef.current,
              sentence: currentSentenceIndexRef.current,
              wordIndex: next,
            });
          } else {
            clearActiveWord();
          }
        }
      }, 200);
    },
    [stopSpeechWordTimer],
  );

  const applyPosition = useCallback(
    (index: number, item: PlaybackQueueItem) => {
      indexRef.current = index;
      currentPageRef.current = item.page;
      currentSentenceIndexRef.current = item.sentence;
      positionRef.current = { page: item.page, sentence: item.sentence };
      setSentenceIndex(index);
      // The queue is flat across pages, so crossing a page boundary updates
      // currentPage to N+1 and resets currentSentenceIndex to 0 automatically.
      setCurrentPage(item.page);
      setCurrentSentenceIndex(item.sentence);
      activeWordIndexRef.current = -1;
      clearActiveWord();
      if (labelPrefixRef.current) {
        setLabel(
          `${labelPrefixRef.current} — ${formatPlaybackPosition(
            item.page,
            item.sentence,
          )}`,
        );
      }
      remember(item.page, item.sentence);
    },
    [remember],
  );

  const applyMediaSession = useCallback((meta?: PlaybackMeta) => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: meta?.title ?? "Shaberu",
      artist: "Shaberu (喋る)",
      album: meta?.docTitle ?? "",
      artwork: [
        { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      ],
    });
  }, []);

  const waitForEnd = useCallback((audio: HTMLAudioElement): Promise<void> => {
    return new Promise<void>((resolve) => {
      if (audio.ended) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        audio.removeEventListener("ended", finish);
        audio.removeEventListener("error", finish);
        if (pendingResolveRef.current === finish) {
          pendingResolveRef.current = null;
        }
        resolve();
      };
      pendingResolveRef.current = finish;
      audio.addEventListener("ended", finish);
      audio.addEventListener("error", finish);
    });
  }, []);

  const waitForPlay = useCallback((audio: HTMLAudioElement): Promise<void> => {
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        audio.removeEventListener("play", finish);
        audio.removeEventListener("error", finish);
        if (pendingResolveRef.current === finish) {
          pendingResolveRef.current = null;
        }
        resolve();
      };
      pendingResolveRef.current = finish;
      audio.addEventListener("play", finish);
      audio.addEventListener("error", finish);
    });
  }, []);

  const cancelPending = useCallback(() => {
    pendingResolveRef.current?.();
    // Unblock a queue waiting on a device sentence (play or cancel).
    speechEndResolveRef.current?.();
    speechEndResolveRef.current = null;
    speechArmResolveRef.current?.();
    speechArmResolveRef.current = null;
    cancelSpeech();
    // Stop the gapless KittenTTS engine and resolve its pending sentence wait.
    cancelKittenPlayback();
    // Drop queued/in-flight synthesis so stale sentences never play after
    // skip/seek/new-track.
    cancelPendingSynthesis();
  }, [cancelSpeech, cancelKittenPlayback]);

  const attachGuards = useCallback((audio: HTMLAudioElement) => {
    // A new src, loadedmetadata, canplay, or play can each reset playbackRate
    // to 1.0x. Re-assert the user's speed on every one of those events.
    const enforce = () => {
      enforcePlaybackSpeed(audio, playbackSpeedRef.current);
    };
    for (const eventName of ["loadedmetadata", "canplay", "play", "ratechange"]) {
      audio.addEventListener(eventName, enforce);
    }

    audio.addEventListener("play", () => {
      if (audio !== audioRef.current) return;
      isPlayingRef.current = true;
      userPausedRef.current = false;
      completedRef.current = false;
      setPlaying(true);
    });
    audio.addEventListener("pause", () => {
      if (audio !== audioRef.current) return;
      // In queue mode only an explicit/manual pause (or engine sleep timer)
      // updates the state; natural sentence completion is owned by runQueue.
      if (queueModeRef.current && !userPausedRef.current) return;
      if (audio.ended) return;
      isPlayingRef.current = false;
      setPlaying(false);
    });
    audio.addEventListener("ended", () => {
      if (audio !== audioRef.current) return;
      if (queueModeRef.current) {
        // runQueue owns sentence transitions and keeps ``playing`` stable
        // across the gap until the next sentence starts.
        return;
      }
      isPlayingRef.current = false;
      setPlaying(false);
      clearActiveWord();
      // A downloaded chapter keeps its last sentence as the resume point.
      remember(positionRef.current.page, positionRef.current.sentence, {
        immediate: true,
      });
    });
    audio.addEventListener("timeupdate", () => {
      if (audio !== audioRef.current) return;
      updateActiveWord();
      if (queueModeRef.current) {
        if (
          "mediaSession" in navigator &&
          typeof navigator.mediaSession.setPositionState === "function"
        ) {
          try {
            navigator.mediaSession.setPositionState({
              duration: audio.duration,
              position: Math.min(audio.currentTime, audio.duration),
              playbackRate: audio.playbackRate,
            });
          } catch {
            // Some browsers reject position updates before metadata is ready.
          }
        }
        return;
      }
      const sentences = sentencesRef.current;
      if (sentences.length && Number.isFinite(audio.duration) && audio.duration > 0) {
        const total = sentences.reduce(
          (sum, sentence) => sum + Math.max(sentence.length, 1),
          0,
        );
        let remaining = (audio.currentTime / audio.duration) * total;
        let index = sentences.length - 1;
        for (let cursor = 0; cursor < sentences.length; cursor += 1) {
          remaining -= Math.max(sentences[cursor].length, 1);
          if (remaining <= 0) {
            index = cursor;
            break;
          }
        }
        if (index !== indexRef.current) {
          indexRef.current = index;
          currentSentenceIndexRef.current = index;
          positionRef.current = { ...positionRef.current, sentence: index };
          setSentenceIndex(index);
          setCurrentSentenceIndex(index);
          remember(positionRef.current.page, index);
        }
      }

      if (
        "mediaSession" in navigator &&
        typeof navigator.mediaSession.setPositionState === "function"
      ) {
        try {
          navigator.mediaSession.setPositionState({
            duration: audio.duration,
            position: Math.min(audio.currentTime, audio.duration),
            playbackRate: audio.playbackRate,
          });
        } catch {
          // Some browsers reject position updates before metadata is ready.
        }
      }
    });
  }, [remember, updateActiveWord]);

  const createAudio = useCallback((): HTMLAudioElement => {
    const audio = new Audio();
    audio.preload = "auto";
    attachGuards(audio);
    applyPlaybackSpeed(audio, playbackSpeedRef.current);
    return audio;
  }, [attachGuards]);

  const getAudio = useCallback((): HTMLAudioElement => {
    if (!audioRef.current) audioRef.current = createAudio();
    return audioRef.current;
  }, [createAudio]);

  const getSpare = useCallback((): HTMLAudioElement => {
    if (!spareRef.current) spareRef.current = createAudio();
    return spareRef.current;
  }, [createAudio]);

  /**
   * Prepare one sentence for playback.
   *
   * Kokoro voices are synthesized in the Web Worker and primed onto an audio
   * element (gapless pre-buffering + pitch-preserving playback speed). When
   * the engine is still downloading, or the voice is device-only, the native
   * Web Speech engine narrates the sentence instead.
   */
  const primeAudio = useCallback(
    async (
      audio: HTMLAudioElement,
      item: PlaybackQueueItem,
      voice: string,
      token: number,
    ): Promise<PrimedSentence | null> => {
      const speech = await synthesizeForPlayback(
        item.text,
        voice,
        playbackSpeedRef.current,
      );
      if (token !== playbackTokenRef.current) return null;

      if (speech.kind === "device") {
        return { kind: "device", speech };
      }

      if (speech.kind === "kitten") {
        // Raw transferable 24 kHz PCM: no WAV encoding, no Blob URL. The
        // gapless Web Audio engine turns it into back-to-back AudioBuffers.
        return { kind: "kitten", speech };
      }

      const url = URL.createObjectURL(speech.blob);
      const isActive = audio === audioRef.current;
      const previous = isActive ? activeUrlRef.current : spareUrlRef.current;
      if (isActive) activeUrlRef.current = url;
      else spareUrlRef.current = url;

      const spoken = stripMarkdownForSpeech(item.text) || item.text;
      const boundaries = normalizeWordBoundaries(
        spoken,
        speech.wordBoundaries,
        speech.durationMs,
      );
      audioSentenceRef.current.set(audio, spoken);
      audioBoundariesRef.current.set(audio, boundaries);

      audio.src = url;
      audio.volume = 1;
      try {
        audio.currentTime = 0;
      } catch {
        // Some browsers reject seeking before metadata; play starts at 0.
      }
      // Re-assert the user's speed on every sentence so playback stays at the
      // chosen rate across sentence transitions.
      applyPlaybackSpeed(audio, playbackSpeedRef.current);
      if (previous && previous !== url) URL.revokeObjectURL(previous);
      return { kind: "audio", boundaries };
    },
    [],
  );

  const seekAudioToWord = useCallback(
    async (
      audio: HTMLAudioElement,
      boundaries: WordBoundary[],
      text: string,
      wordIndex: number,
    ): Promise<void> => {
      if (!Number.isFinite(wordIndex) || wordIndex <= 0) return;
      const apply = () => {
        const durationMs =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration * 1000
            : undefined;
        const targetMs = resolveWordStartMs(
          boundaries,
          wordIndex,
          text,
          durationMs,
        );
        if (targetMs <= 0) return;
        try {
          audio.currentTime = targetMs / 1000;
        } catch {
          // Ignore browsers that reject seeking before metadata is ready.
        }
      };
      if (audio.readyState >= 1) {
        apply();
        return;
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          audio.removeEventListener("loadedmetadata", finish);
          audio.removeEventListener("error", finish);
          apply();
          resolve();
        };
        const timer = window.setTimeout(finish, 4000);
        audio.addEventListener("loadedmetadata", finish);
        audio.addEventListener("error", finish);
      });
    },
    [],
  );

  const clearSleepTimerState = useCallback(() => {
    sleepTimerOptionRef.current = "off";
    setSleepTimerOption("off");
    setSleepTimerEndsAt(null);
    setSleepTimerRemainingMs(null);
  }, []);

  const fadeOutAndPause = useCallback((audio: HTMLAudioElement) => {
    if (audio.paused) return;
    const initial = Number.isFinite(audio.volume) ? audio.volume : 1;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (audio.paused) {
        window.clearInterval(timer);
        audio.volume = initial > 0 ? initial : 1;
        return;
      }
      const progress = Math.min((Date.now() - startedAt) / SLEEP_FADE_MS, 1);
      audio.volume = Math.max(0, Math.min(1, initial * (1 - progress)));
      if (progress >= 1) {
        window.clearInterval(timer);
        userPausedRef.current = true;
        isPlayingRef.current = false;
        setPlaying(false);
        audio.pause();
        audio.volume = initial > 0 ? initial : 1;
      }
    }, 50);
  }, []);

  const expireSleepTimer = useCallback(() => {
    const audio = audioRef.current;
    clearSleepTimerState();
    if (audio && !audio.paused) {
      fadeOutAndPause(audio);
    } else if (activeSpeechRef.current) {
      // Device-engine sentence: pause the utterance at the timer boundary.
      const active = activeSpeechRef.current;
      if (active.pausedAt === null) active.pausedAt = Date.now();
      stopSpeechWordTimer();
      pauseWebSpeech();
      userPausedRef.current = true;
      isPlayingRef.current = false;
      setPlaying(false);
    } else if (
      kittenActiveIndexRef.current >= 0 &&
      kittenRigRef.current?.engine.isPlaying()
    ) {
      // KittenTTS sentence: fade the master gain, then pause the buffer.
      fadeOutAndPauseKitten();
    }
  }, [
    clearSleepTimerState,
    fadeOutAndPause,
    fadeOutAndPauseKitten,
    stopSpeechWordTimer,
  ]);

  const setSleepTimer = useCallback(
    (option: SleepTimerOptionId) => {
      if (!isSleepTimerOptionId(option) || option === "off") {
        clearSleepTimerState();
        return;
      }
      sleepTimerOptionRef.current = option;
      setSleepTimerOption(option);
      if (option === "end-of-page") {
        sleepTimerAnchorPageRef.current = positionRef.current.page;
        setSleepTimerEndsAt(null);
        setSleepTimerRemainingMs(null);
        return;
      }
      const duration = sleepTimerDurationMs(option);
      setSleepTimerEndsAt(computeSleepTimerEndsAt(option, Date.now()));
      setSleepTimerRemainingMs(duration);
    },
    [clearSleepTimerState],
  );

  // Tick the live countdown and smoothly pause when a minute preset expires.
  useEffect(() => {
    if (sleepTimerEndsAt === null || sleepTimerOption === "end-of-page") {
      return;
    }
    const tick = () => {
      const remaining = remainingSleepMs(sleepTimerEndsAt, Date.now());
      setSleepTimerRemainingMs(remaining);
      if (remaining !== null && remaining <= 0) {
        expireSleepTimer();
      }
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [expireSleepTimer, sleepTimerEndsAt, sleepTimerOption]);

  /**
   * Wait until the user presses Play while the queue is paused on a
   * device-narrated sentence. Resolves immediately when the session changes
   * (cancelPending), in which case the token check stops the stale run.
   */
  const waitForSpeechArm = useCallback(
    (): Promise<void> => {
      return new Promise<void>((resolve) => {
        speechArmResolveRef.current = resolve;
      });
    },
    [],
  );

  /**
   * Narrate one sentence with the native Web Speech engine. Resolves when the
   * utterance ends, errors, stalls, or is cancelled/stale — playback never
   * hangs and keeps ``playing`` stable across sentences.
   */
  const playSpeechSentence = useCallback(
    (
      item: PlaybackQueueItem,
      speech: LocalDeviceSpeech,
      token: number,
    ): Promise<void> => {
      return new Promise<void>((resolve) => {
        if (typeof window === "undefined" || !("speechSynthesis" in window)) {
          resolve();
          return;
        }
        cancelWebSpeech();
        const utterance = createWebSpeechUtterance(
          stripMarkdownForSpeech(item.text) || item.text,
          { lang: speech.lang, voice: speech.voice },
          speech.rate,
        );
        const active: ActiveSpeech = {
          boundaries: speech.wordBoundaries,
          durationMs: speech.durationMs,
          startedAt: Date.now(),
          pausedMs: 0,
          pausedAt: null,
        };
        activeSpeechRef.current = active;
        let settled = false;
        let started = false;
        let fallbackTimer: number | null = null;
        let stopWatchdog: (() => void) | null = null;

        function settle(): void {
          if (settled) return;
          settled = true;
          if (fallbackTimer !== null) {
            window.clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          stopWatchdog?.();
          stopWatchdog = null;
          stopSpeechWordTimer();
          if (activeSpeechRef.current === active) {
            activeSpeechRef.current = null;
          }
          if (speechEndResolveRef.current === settle) {
            speechEndResolveRef.current = null;
          }
          clearActiveWord();
          resolve();
        }

        function markStarted(): void {
          if (settled || started) return;
          if (token !== playbackTokenRef.current) {
            settle();
            return;
          }
          started = true;
          isPlayingRef.current = true;
          userPausedRef.current = false;
          setPlaying(true);
          startSpeechWordTimer();
        }

        speechEndResolveRef.current = settle;
        utterance.onstart = () => {
          if (active.pausedAt === null) markStarted();
        };
        utterance.onend = settle;
        utterance.onerror = settle;

        stopWatchdog = startWebSpeechWatchdog({
          isPaused: () => active.pausedAt !== null || userPausedRef.current,
          hasStarted: () => started,
          isSettled: () => settled,
          onStalled: () => settle(),
          intervalMs: 500,
          keepAliveMs: 9000,
          stallTicks: 6,
        });

        try {
          window.speechSynthesis.speak(utterance);
        } catch {
          settle();
          return;
        }
        // Some mobile engines omit ``onstart``; start the cursor shortly
        // after queuing unless the utterance already settled.
        fallbackTimer = window.setTimeout(() => {
          fallbackTimer = null;
          if (!settled && !started && active.pausedAt === null) {
            markStarted();
          }
        }, 350);
      });
    },
    [startSpeechWordTimer, stopSpeechWordTimer],
  );

  /**
   * Narrate one KittenTTS sentence through the gapless Web Audio engine.
   * Resolves when the sentence ends naturally, is resumed after a pause, or
   * is cancelled/stale — playback never hangs and ``playing`` stays stable.
   *
   * Gapless continuation: when the next sentence was already pre-buffered
   * (pushed while this one played), the engine has it scheduled
   * back-to-back, so this simply waits for its own end instead of restarting
   * the clock. A missing/rate-changed sentence restarts from its offset at
   * the live `playbackRate` — never re-synthesized.
   */
  const playKittenSentence = useCallback(
    async (
      cursor: number,
      speech: KittenSpeech,
      startOffsetSec = 0,
    ): Promise<boolean> => {
      const rig = ensureKittenRig();
      if (!rig) {
        // Web Audio unavailable: the caller narrates this sentence with the
        // device engine instead of silently skipping it.
        return false;
      }
      if (!kittenPushedRef.current.has(cursor)) {
        pushKittenSentence(cursor, speech);
      }
      kittenActiveIndexRef.current = cursor;
      kittenPausedRef.current = false;

      const position = rig.engine.position();
      const alreadySounding =
        rig.engine.isPlaying() &&
        position !== null &&
        position.index === cursor &&
        startOffsetSec === 0;
      if (!alreadySounding) {
        rig.engine.start(cursor, startOffsetSec);
      }

      isPlayingRef.current = true;
      userPausedRef.current = false;
      setPlaying(true);
      startKittenWordTimer();

      await new Promise<void>((resolve) => {
        kittenEndIndexRef.current = cursor;
        kittenEndResolveRef.current = resolve;
      });
      // Skip/seek/new-track resolve this promise early via cancelPending;
      // the run's own token checks then exit the stale loop. On a natural
      // end, release the word cursor so the next (possibly different-engine)
      // sentence tracks highlighting normally.
      stopKittenWordTimer();
      if (kittenActiveIndexRef.current === cursor) {
        kittenActiveIndexRef.current = -1;
      }
      return true;
    },
    [
      ensureKittenRig,
      pushKittenSentence,
      startKittenWordTimer,
      stopKittenWordTimer,
    ],
  );

  const runQueue = useCallback(
    async (
      items: PlaybackQueueItem[],
      voices: string[],
      token: number,
      startIndex: number,
      autoplay: boolean,
      startWordIndex?: number,
    ) => {
      let active = getAudio();
      let spare = getSpare();
      let shouldAutoplay = autoplay;
      queueModeRef.current = true;
      completedRef.current = false;
      activePrimedIndexRef.current = -1;
      primedRef.current = null;
      setHasQueue(true);
      setLoading(true);

      const primeNext = (from: number): Promise<PrimedSentence | null> | null => {
        const nextIndex = nextReadableSentenceIndex(items, from, 1);
        if (nextIndex < 0) return null;
        // Pre-buffer only the single next sentence while this one plays.
        return primeAudio(
          spare,
          items[nextIndex],
          voices[nextIndex],
          token,
        ).catch(() => null);
      };

      const applyPrebuffered = (
        nextIndex: number,
        prebuffered: PrimedSentence | null,
      ) => {
        if (prebuffered !== null && prebuffered.kind === "kitten") {
          // Cache the pre-buffered PCM now so the gapless engine can schedule
          // it back-to-back the moment the current sentence ends.
          pushKittenSentence(nextIndex, prebuffered.speech);
          activePrimedIndexRef.current = nextIndex;
          primedRef.current = prebuffered;
          return;
        }
        if (prebuffered !== null && prebuffered.kind === "audio") {
          // Promote the pre-buffered element: the next sentence starts with
          // the same speed and no synthesis gap.
          audioRef.current = spare;
          spareRef.current = active;
          const url = spareUrlRef.current;
          spareUrlRef.current = activeUrlRef.current;
          activeUrlRef.current = url;
          active = audioRef.current;
          spare = spareRef.current;
          activePrimedIndexRef.current = nextIndex;
          primedRef.current = prebuffered;
          return;
        }
        if (prebuffered !== null) {
          activePrimedIndexRef.current = nextIndex;
          primedRef.current = prebuffered;
          return;
        }
        // Pre-buffering failed: re-prime the active element on the next loop.
        activePrimedIndexRef.current = -1;
        primedRef.current = null;
      };

      let cursor = startIndex;
      try {
        while (cursor >= 0 && cursor < items.length) {
          if (token !== playbackTokenRef.current) return;
          const readableCursor = nextReadableSentenceIndex(items, cursor, 1, {
            includeCurrent: true,
          });
          if (readableCursor < 0) break;
          cursor = readableCursor;
          const item = items[cursor];

          if (
            sleepTimerOptionRef.current === "end-of-page" &&
            cursor > startIndex &&
            item.page !== sleepTimerAnchorPageRef.current
          ) {
            // Pause at the page/chapter boundary: prime the first sentence of
            // the next page so pressing Play resumes right there.
            shouldAutoplay = false;
            clearSleepTimerState();
          }

          applyPosition(cursor, item);

          // Rolling Cloud Neural prefetch for the next two sentences so
          // sentence transitions never wait on a network round-trip. No-op
          // when cloud isn't active or the voice is device-only.
          {
            const lookahead: Array<{ text: string; voiceId: string }> = [];
            let lookaheadIndex = cursor;
            for (let step = 0; step < LOOKAHEAD_SENTENCES; step += 1) {
              const lookaheadCursor = nextReadableSentenceIndex(
                items,
                lookaheadIndex,
                1,
              );
              if (lookaheadCursor < 0) break;
              lookahead.push({
                text: items[lookaheadCursor].text,
                voiceId: voices[lookaheadCursor] ?? "",
              });
              lookaheadIndex = lookaheadCursor;
            }
            prefetchCloudTtsSentences(lookahead);
          }

          // Prime the current sentence: Kokoro audio or device speech.
          let primed: PrimedSentence | null =
            activePrimedIndexRef.current === cursor
              ? primedRef.current
              : null;
          if (!primed) {
            setLoading(true);
            primed = await primeAudio(active, item, voices[cursor], token);
            if (!primed) return;
            activePrimedIndexRef.current = cursor;
            primedRef.current = primed;
          }

          if (primed.kind === "device") {
            // Device-engine sentence: the native Web Speech engine narrates it
            // directly; no audio element is involved.
            setLoading(false);
            if (!shouldAutoplay) {
              // Stay paused on this exact sentence; pressing Play arms it and
              // the queue loop continues so later sentences still auto-advance.
              userPausedRef.current = true;
              await waitForSpeechArm();
              if (token !== playbackTokenRef.current) return;
              userPausedRef.current = false;
            }
            shouldAutoplay = true;
            const prebufferPromise = primeNext(cursor);
            await playSpeechSentence(item, primed.speech, token);
            if (token !== playbackTokenRef.current) return;
            const nextIndex = resolveNaturalEndAdvance(
              items,
              cursor,
              token,
              playbackTokenRef.current,
            );
            if (nextIndex === null) break;
            const prebuffered =
              prebufferPromise === null
                ? null
                : await prebufferPromise;
            if (token !== playbackTokenRef.current) return;
            applyPrebuffered(nextIndex, prebuffered);
            cursor = nextIndex;
            continue;
          }

          if (primed.kind === "kitten") {
            // KittenTTS sentence: the gapless Web Audio engine schedules the
            // raw 24 kHz PCM; no audio element, no Blob URL involved.
            setLoading(false);
            if (!shouldAutoplay) {
              // Stay paused on this exact sentence; pressing Play arms it and
              // the queue loop continues so later sentences still auto-advance.
              userPausedRef.current = true;
              await waitForSpeechArm();
              if (token !== playbackTokenRef.current) return;
              userPausedRef.current = false;
            }
            shouldAutoplay = true;

            let startOffsetSec = 0;
            if (
              cursor === startIndex &&
              typeof startWordIndex === "number" &&
              startWordIndex > 0
            ) {
              startOffsetSec =
                resolveWordStartMs(
                  primed.speech.wordBoundaries,
                  startWordIndex,
                  stripMarkdownForSpeech(item.text) || item.text,
                  primed.speech.durationMs,
                ) / 1000;
            }

            const prebufferPromise = primeNext(cursor);
            const played = await playKittenSentence(
              cursor,
              primed.speech,
              startOffsetSec,
            );
            if (token !== playbackTokenRef.current) return;
            if (!played) {
              // No Web Audio at all: never skip a sentence silently —
              // narrate it with the device engine and surface the reason.
              reportPlaybackFallback(
                "Web Audio is unavailable; browser TTS narration.",
              );
              const fallback = isWebSpeechSupported()
                ? deviceSpeechForPlayback(
                    item.text,
                    voices[cursor] ?? "",
                    playbackSpeedRef.current,
                  )
                : null;
              if (!fallback) {
                isPlayingRef.current = false;
                setPlaying(false);
                throw new Error(
                  "Neither Web Audio nor Web Speech is available for KittenTTS narration.",
                );
              }
              await playSpeechSentence(item, fallback, token);
              if (token !== playbackTokenRef.current) return;
              const fallbackNext = resolveNaturalEndAdvance(
                items,
                cursor,
                token,
                playbackTokenRef.current,
              );
              if (fallbackNext === null) break;
              cursor = fallbackNext;
              continue;
            }
            const nextIndex = resolveNaturalEndAdvance(
              items,
              cursor,
              token,
              playbackTokenRef.current,
            );
            if (nextIndex === null) break;
            const prebuffered =
              prebufferPromise === null ? null : await prebufferPromise;
            if (token !== playbackTokenRef.current) return;
            applyPrebuffered(nextIndex, prebuffered);
            cursor = nextIndex;
            continue;
          }

          const boundaries = primed.boundaries;

          if (
            cursor === startIndex &&
            typeof startWordIndex === "number" &&
            startWordIndex > 0
          ) {
            await seekAudioToWord(
              active,
              boundaries,
              stripMarkdownForSpeech(item.text) || item.text,
              startWordIndex,
            );
            if (token !== playbackTokenRef.current) return;
          }

          applyPlaybackSpeed(active, playbackSpeedRef.current);
          setLoading(false);
          if (!shouldAutoplay) {
            // Stay paused on this exact sentence; once Play is pressed the
            // queue loop continues so later sentences still auto-advance.
            userPausedRef.current = true;
            await waitForPlay(active);
            if (token !== playbackTokenRef.current) return;
            if (active.paused) return;
            userPausedRef.current = false;
            // Resume auto-advancing for the rest of the queue so pressing Play
            // does not require a tap on every following sentence.
            shouldAutoplay = true;
          }

          const prebufferPromise = primeNext(cursor);
          const endPromise = waitForEnd(active);
          try {
            await active.play();
          } catch (error) {
            if (token !== playbackTokenRef.current) return;
            // Mobile autoplay policies or a decode failure can reject play().
            // Rather than dying silently, narrate this sentence with the
            // device engine so playback always produces audio, and surface the
            // fallback reason in the voice picker; later sentences retry the
            // Kokoro audio path.
            const playError =
              error instanceof Error ? error.message : String(error);
            reportPlaybackFallback(
              `Audio playback failed; browser TTS narration: ${playError}`,
            );
            pendingResolveRef.current?.();
            cancelPendingSynthesis();
            // Only the device engine can recover here, and only when the
            // browser actually has speechSynthesis; otherwise rethrow so the
            // failure stays visible instead of silently racing the queue.
            const fallback = isWebSpeechSupported()
              ? deviceSpeechForPlayback(
                  item.text,
                  voices[cursor] ?? "",
                  playbackSpeedRef.current,
                )
              : null;
            if (!fallback) {
              isPlayingRef.current = false;
              setPlaying(false);
              throw error;
            }
            await playSpeechSentence(item, fallback, token);
            if (token !== playbackTokenRef.current) return;
            const fallbackNext = resolveNaturalEndAdvance(
              items,
              cursor,
              token,
              playbackTokenRef.current,
            );
            if (fallbackNext === null) break;
            cursor = fallbackNext;
            continue;
          }

          await endPromise;
          if (token !== playbackTokenRef.current) return;

          const nextIndex = resolveNaturalEndAdvance(
            items,
            cursor,
            token,
            playbackTokenRef.current,
          );
          if (nextIndex === null) break;

          const prebuffered =
            prebufferPromise === null ? null : await prebufferPromise;
          if (token !== playbackTokenRef.current) return;
          applyPrebuffered(nextIndex, prebuffered);
          cursor = nextIndex;
        }

        if (token === playbackTokenRef.current) {
          completedRef.current = true;
          userPausedRef.current = false;
          isPlayingRef.current = false;
          setPlaying(false);
          setLoading(false);
          resetActiveWord();
          cancelPendingSynthesis();
          clearSleepTimerState();
          remember(positionRef.current.page, positionRef.current.sentence, {
            immediate: true,
          });
          const finishedEntryId = activeQueueEntryIdRef.current;
          activeQueueEntryIdRef.current = null;
          setActiveQueueEntryId(null);
          if (finishedEntryId && typeof window !== "undefined") {
            window.setTimeout(() => {
              advanceQueueRef.current?.(finishedEntryId);
            }, 0);
          }
        }
      } finally {
        if (token === playbackTokenRef.current) {
          setLoading(false);
          queueModeRef.current = false;
        }
      }
    },
    [
      applyPosition,
      clearSleepTimerState,
      getAudio,
      getSpare,
      playKittenSentence,
      playSpeechSentence,
      primeAudio,
      pushKittenSentence,
      remember,
      resetActiveWord,
      seekAudioToWord,
      waitForEnd,
      waitForPlay,
      waitForSpeechArm,
    ],
  );

  const setRate = useCallback((value: number) => {
    const next = storePlaybackSpeed(value);
    playbackSpeedRef.current = next;
    setRateState(next);
    if (audioRef.current) applyPlaybackSpeed(audioRef.current, next);
    if (spareRef.current) applyPlaybackSpeed(spareRef.current, next);
    // KittenTTS: re-time the AudioBuffer schedule at the new playbackRate —
    // the current sentence restarts from its offset, nothing is re-synthesized.
    kittenRigRef.current?.engine.setRate(next);
  }, []);

  const setVoiceId = useCallback(
    (next: string) => {
      const clean = next.trim();
      if (!clean || clean === voiceRef.current) return;

      // Update the active voice reference/state/localStorage immediately so a
      // hot-swap never waits for synthesis or a re-render.
      voiceRef.current = clean;
      setVoiceIdState(clean);
      try {
        safeLocalStorage()?.setItem(PLAYBACK_VOICE_STORAGE_KEY, clean);
      } catch {
        // Ignore private-mode write failures.
      }

      const queue = queueRef.current;
      if (!queue || queue.items.length === 0) return;

      const resumedPlaying = isPlayingRef.current;
      const resumedPaused = userPausedRef.current;
      const startIndex = Math.max(indexRef.current, 0);

      // Invalidate the stale run, cancel Kokoro/Web Speech work, and flush the
      // pre-buffered next sentence generated under the old voice.
      playbackTokenRef.current += 1;
      const token = playbackTokenRef.current;
      cancelPending();
      clearPrebufferedAudio(
        [audioRef.current, spareRef.current],
        [activeUrlRef.current, spareUrlRef.current],
      );
      activeUrlRef.current = null;
      spareUrlRef.current = null;
      activePrimedIndexRef.current = -1;
      primedRef.current = null;
      isPlayingRef.current = false;
      completedRef.current = false;
      userPausedRef.current = resumedPaused;

      const switched = selectVoice(clean, {
        voiceId: voiceRef.current,
        voices: queue.voices,
      });
      queueRef.current = { items: queue.items, voices: switched.voices };

      void runQueue(
        queue.items,
        switched.voices,
        token,
        startIndex,
        resumedPlaying,
      ).catch((cause) => {
        console.error("[shaberu] voice hot-swap failed", cause);
      });
    },
    [cancelPending, runQueue],
  );

  const playTrack = useCallback(
    async (track: PlaybackTrack, options?: { autoplay?: boolean }) => {
      // Synchronous head of the click handler: unlock audio AND prime the
      // Web Speech engine before the async synthesis pipeline starts, so the
      // browser-TTS fallback can produce audio on the first attempt (mobile
      // browsers mute speechSynthesis until a real user gesture touches it).
      unlockAudioOnGesture();
      primeSpeechSynthesis();
      primeKittenContext(track.voiceId);
      const items = buildPlaybackQueue(
        track.pages,
        track.startPage,
        track.startSentence ?? 0,
      );
      if (!items.length) return;

      const baseVoice = track.voiceId ?? voiceRef.current;
      const voices = items.map(
        (item) => track.resolveVoice?.(item.text) || baseVoice,
      );

      playbackTokenRef.current += 1;
      const token = playbackTokenRef.current;
      cancelPending();

      queueRef.current = { items, voices };
      indexRef.current = 0;
      activeDocumentRef.current = track.document;
      setActiveDocument(track.document);
      const matchedEntryId =
        track.queueEntryId ??
        queueEntriesRef.current.find(
          (entry) =>
            Boolean(entry.documentId) &&
            entry.documentId === track.document.id,
        )?.id ??
        null;
      activeQueueEntryIdRef.current = matchedEntryId;
      setActiveQueueEntryId(matchedEntryId);
      setHasQueue(true);
      setSentenceCount(items.length);
      setSentenceIndex(-1);
      setCurrentPage(items[0].page);
      setCurrentSentenceIndex(items[0].sentence);
      positionRef.current = {
        page: items[0].page,
        sentence: items[0].sentence,
      };
      labelPrefixRef.current = track.document.title;
      setLabel(
        `${track.document.title} — ${formatPlaybackPosition(
          items[0].page,
          items[0].sentence,
        )}`,
      );
      lastPositionWriteRef.current = 0;
      if (sleepTimerOptionRef.current === "end-of-page") {
        sleepTimerAnchorPageRef.current = items[0].page;
      }
      applyMediaSession({
        title: track.document.title,
        docTitle: track.document.title,
      });
      setLoading(true);

      await runQueue(
        items,
        voices,
        token,
        0,
        options?.autoplay ?? true,
        track.startWordIndex,
      );
    },
    [applyMediaSession, cancelPending, primeKittenContext, runQueue],
  );

  const playQueueEntry = useCallback(
    async (entryId: string) => {
      const entry = queueEntriesRef.current.find((item) => item.id === entryId);
      if (!entry) return;

      if (entry.documentId) {
        const detail = await getDocument(entry.documentId);
        const basePages: PlaybackPageSentences[] = detail.pages.map((page) => ({
          page: page.page,
          sentences: flattenParagraphs(
            buildParagraphs(String(page.text ?? "")),
          ),
          ...(page.blocks && page.blocks.length > 0
            ? { blocks: page.blocks }
            : {}),
        }));
        const overrides = readAutoSkipOverrides(detail.id);
        const playbackPages = applyAutoSkip(basePages, overrides);
        const hasSpoken = playbackPages.some((page) =>
          page.sentences.some((sentence) => sentence.trim().length > 0),
        );
        if (!hasSpoken) return;
        const resume = readResumePosition(detail.id);
        const startPage =
          resume && playbackPages.some((page) => page.page === resume.page)
            ? resume.page
            : (playbackPages[0]?.page ?? 1);
        const startSentence =
          resume && resume.page === startPage ? Math.max(resume.sentence, 0) : 0;
        await playTrack({
          document: { id: detail.id, title: detail.title || entry.title },
          pages: playbackPages,
          startPage,
          startSentence,
          voiceId: voiceRef.current,
          queueEntryId: entry.id,
        });
        return;
      }

      const rawText = String(entry.text ?? "");
      if (!rawText.trim()) return;
      const basePages: PlaybackPageSentences[] = [
        {
          page: 1,
          sentences: flattenParagraphs(buildParagraphs(rawText)),
        },
      ];
      const playbackPages = applyAutoSkip(
        basePages,
        readAutoSkipOverrides(entry.id),
      );
      if (
        !playbackPages.some((page) =>
          page.sentences.some((sentence) => sentence.trim().length > 0),
        )
      ) {
        return;
      }
      await playTrack({
        document: { id: "", title: entry.title },
        pages: playbackPages,
        startPage: 1,
        startSentence: 0,
        voiceId: voiceRef.current,
        queueEntryId: entry.id,
      });
    },
    [playTrack],
  );

  const openQueue = useCallback(() => setQueueOpen(true), []);
  const closeQueue = useCallback(() => setQueueOpen(false), []);

  const addToQueue = useCallback(
    (input: PlaybackQueueInput): boolean => {
      const documentId = input.documentId?.trim() || undefined;
      const id =
        input.id?.trim() ||
        (documentId
          ? `document:${documentId}`
          : `text:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
      const alreadyQueued = queueEntriesRef.current.some(
        (entry) =>
          entry.id === id ||
          (Boolean(documentId) && entry.documentId === documentId),
      );
      if (alreadyQueued) return false;
      const entry: PlaybackQueueEntry = {
        id,
        title: String(input.title ?? "").trim() || "Untitled",
      };
      if (documentId) entry.documentId = documentId;
      if (typeof input.text === "string" && input.text.trim()) {
        entry.text = input.text;
      }
      if (input.sourceType) entry.sourceType = input.sourceType;
      updateQueue((current) => [...current, entry]);
      return true;
    },
    [updateQueue],
  );

  const removeFromQueue = useCallback(
    (entryId: string) => {
      updateQueue((current) =>
        current.filter((entry) => entry.id !== entryId),
      );
      if (activeQueueEntryIdRef.current === entryId) {
        activeQueueEntryIdRef.current = null;
        setActiveQueueEntryId(null);
      }
    },
    [updateQueue],
  );

  const moveQueueItem = useCallback(
    (entryId: string, direction: -1 | 1) => {
      updateQueue((current) => {
        const index = current.findIndex((entry) => entry.id === entryId);
        if (index < 0) return current;
        const target = index + direction;
        if (target < 0 || target >= current.length) return current;
        const next = [...current];
        [next[index], next[target]] = [next[target], next[index]];
        return next;
      });
    },
    [updateQueue],
  );

  const moveQueueToIndex = useCallback(
    (entryId: string, targetIndex: number) => {
      updateQueue((current) => {
        const index = current.findIndex((entry) => entry.id === entryId);
        if (index < 0) return current;
        return moveQueueItemToIndex(current, index, targetIndex);
      });
    },
    [updateQueue],
  );

  const insertQueueEntry = useCallback(
    (entry: PlaybackQueueEntry, index: number) => {
      updateQueue((current) => {
        if (current.some((item) => item.id === entry.id)) return current;
        const next = [...current];
        next.splice(Math.min(Math.max(Math.trunc(index) || 0, 0), next.length), 0, entry);
        return next;
      });
    },
    [updateQueue],
  );

  const clearQueue = useCallback(() => {
    updateQueue(() => []);
    activeQueueEntryIdRef.current = null;
    setActiveQueueEntryId(null);
  }, [updateQueue]);

  useEffect(() => {
    playQueueEntryRef.current = playQueueEntry;
  }, [playQueueEntry]);

  useEffect(() => {
    advanceQueueRef.current = (finishedEntryId) => {
      if (!finishedEntryId) return;
      const entries = queueEntriesRef.current;
      const index = entries.findIndex((entry) => entry.id === finishedEntryId);
      if (index < 0) return;
      const next = entries[index + 1];
      if (next) {
        void playQueueEntryRef.current(next.id).catch((cause) => {
          console.error("[shaberu] queue advance failed", cause);
        });
      }
    };
    return () => {
      advanceQueueRef.current = () => undefined;
    };
  }, []);

  const playText = useCallback(
    async (text: string, options?: PlayTextOptions) => {
      unlockAudioOnGesture();
      primeKittenContext(options?.voiceId);
      const sentences = flattenParagraphs(buildParagraphs(text));
      if (!sentences.length) return;

      playbackTokenRef.current += 1;
      const token = playbackTokenRef.current;
      cancelPending();

      const baseVoice = options?.voiceId ?? voiceRef.current;
      const voices = sentences.map((sentence) => {
        const detected = options?.autoVoice?.(sentence);
        return detected || baseVoice;
      });
      const items: PlaybackQueueItem[] = sentences.map((sentence, index) => ({
        text: sentence,
        page: positionRef.current.page,
        sentence: index,
      }));

      queueRef.current = { items, voices };
      indexRef.current = 0;
      activeDocumentRef.current = null;
      activeQueueEntryIdRef.current = null;
      setActiveQueueEntryId(null);
      setActiveDocument(null);
      setHasQueue(true);
      setSentenceCount(items.length);
      setSentenceIndex(-1);
      labelPrefixRef.current = null;
      setLabel(options?.meta?.title ?? null);
      applyMediaSession(options?.meta);
      setLoading(true);

      await runQueue(items, voices, token, 0, true);
    },
    [applyMediaSession, cancelPending, primeKittenContext, runQueue],
  );

  const playBlob = useCallback(
    async (blob: Blob, options?: PlayBlobOptions) => {
      unlockAudioOnGesture();
      playbackTokenRef.current += 1;
      cancelPending();
      queueRef.current = null;
      queueModeRef.current = false;
      activeQueueEntryIdRef.current = null;
      setActiveQueueEntryId(null);
      setHasQueue(false);

      const audio = getAudio();
      if (activeUrlRef.current) URL.revokeObjectURL(activeUrlRef.current);
      const url = URL.createObjectURL(blob);
      activeUrlRef.current = url;
      audio.src = url;
      applyPlaybackSpeed(audio, playbackSpeedRef.current);

      const sentences = options?.sentences ?? [];
      sentencesRef.current = sentences;
      setSentenceCount(sentences.length);
      const document = options?.document ?? null;
      activeDocumentRef.current = document;
      setActiveDocument(document);
      labelPrefixRef.current = document?.title ?? null;
      const page = options?.page ?? positionRef.current.page;
      const startSentence = options?.startSentence ?? 0;
      positionRef.current = { page, sentence: startSentence };
      setCurrentPage(page);
      setCurrentSentenceIndex(startSentence);
      indexRef.current = startSentence;
      setSentenceIndex(sentences.length ? startSentence : -1);
      setLabel(options?.meta?.title ?? null);
      resetActiveWord();
      completedRef.current = false;
      userPausedRef.current = false;
      applyMediaSession(options?.meta);

      await audio.play();
    },
    [applyMediaSession, cancelPending, getAudio, resetActiveWord],
  );

  const playFromUrl = useCallback(
    async (url: string, options?: { meta?: PlaybackMeta }) => {
      let target = url;
      try {
        const parsed = new URL(
          url,
          typeof window !== "undefined"
            ? window.location.origin
            : "http://localhost",
        );
        target = `${parsed.pathname}${parsed.search}`;
      } catch {
        // Keep the raw URL when it cannot be parsed.
      }
      let response: Response;
      try {
        response = await fetch(url);
      } catch (cause) {
        const detail =
          cause instanceof Error ? cause.message : String(cause);
        throw new Error(`GET ${target} → network error: ${detail}`);
      }
      if (!response.ok) {
        throw new Error(
          `GET ${target} → HTTP ${response.status}: Could not load the audio file.`,
        );
      }
      const blob = await response.blob();
      await playBlob(blob, { meta: options?.meta });
    },
    [playBlob],
  );

  const pause = useCallback(() => {
    userPausedRef.current = true;
    isPlayingRef.current = false;
    clearActiveWord();
    const activeSpeech = activeSpeechRef.current;
    if (activeSpeech) {
      // Pause the device narration mid-sentence (resumable position kept).
      if (activeSpeech.pausedAt === null) activeSpeech.pausedAt = Date.now();
      stopSpeechWordTimer();
      pauseWebSpeech();
      setPlaying(false);
      remember(positionRef.current.page, positionRef.current.sentence);
      flushPositionNow();
      return;
    }
    // Pause a kitten sentence mid-way: the gapless engine remembers the
    // exact buffer offset and resume() restarts from it (no re-synthesis).
    const kittenRig = kittenRigRef.current;
    if (
      kittenActiveIndexRef.current >= 0 &&
      kittenRig &&
      kittenRig.engine.isPlaying() &&
      !speechArmResolveRef.current
    ) {
      kittenRig.engine.pause();
      kittenPausedRef.current = true;
      stopKittenWordTimer();
      setPlaying(false);
      remember(positionRef.current.page, positionRef.current.sentence);
      flushPositionNow();
      return;
    }
    const audio = getAudio();
    if (audio.src && !audio.paused) audio.pause();
    else setPlaying(false);
    remember(positionRef.current.page, positionRef.current.sentence);
    flushPositionNow();
  }, [
    flushPositionNow,
    getAudio,
    remember,
    stopSpeechWordTimer,
    stopKittenWordTimer,
  ]);

  const resume = useCallback(() => {
    unlockAudioOnGesture();
    primeKittenContext();
    // 0. Pressing Play after the queue finished naturally restarts cleanly
    // from the first readable sentence instead of replaying the last one.
    if (completedRef.current && queueRef.current) {
      const queue = queueRef.current;
      const startIndex = nextReadableSentenceIndex(
        queue.items,
        0,
        1,
        { includeCurrent: true },
      );
      if (startIndex < 0) return;
      completedRef.current = false;
      userPausedRef.current = false;
      playbackTokenRef.current += 1;
      const token = playbackTokenRef.current;
      cancelPending();
      void runQueue(queue.items, queue.voices, token, startIndex, true);
      return;
    }
    // 1. Resume a paused device-narrated utterance.
    const activeSpeech = activeSpeechRef.current;
    if (activeSpeech) {
      userPausedRef.current = false;
      if (activeSpeech.pausedAt !== null) {
        activeSpeech.pausedMs += Date.now() - activeSpeech.pausedAt;
        activeSpeech.pausedAt = null;
        startSpeechWordTimer();
      }
      resumeWebSpeech();
      isPlayingRef.current = true;
      setPlaying(true);
      return;
    }
    // 1b. Resume a kitten sentence paused mid-buffer (exact offset kept).
    const kittenRig = kittenRigRef.current;
    if (
      kittenPausedRef.current &&
      kittenRig &&
      kittenActiveIndexRef.current >= 0
    ) {
      kittenPausedRef.current = false;
      userPausedRef.current = false;
      kittenRig.engine.resume();
      startKittenWordTimer();
      isPlayingRef.current = true;
      setPlaying(true);
      return;
    }
    // 2. Arm a device sentence the queue is paused on.
    const arm = speechArmResolveRef.current;
    if (arm) {
      userPausedRef.current = false;
      speechArmResolveRef.current = null;
      arm();
      return;
    }
    // 3. Resume ordinary audio playback.
    const audio = getAudio();
    if (!audio.src) return;
    userPausedRef.current = false;
    audio.volume = 1;
    applyPlaybackSpeed(audio, playbackSpeedRef.current);
    void audio.play().catch(() => {
      isPlayingRef.current = false;
      setPlaying(false);
    });
  }, [
    cancelPending,
    getAudio,
    primeKittenContext,
    runQueue,
    startSpeechWordTimer,
    startKittenWordTimer,
  ]);

  const toggle = useCallback(() => {
    // Runs synchronously inside the user's click/tap: unlock audio for the
    // element/synthesis work that follows the async pipeline.
    unlockAudioOnGesture();
    primeKittenContext();
    if (activeSpeechRef.current) {
      const paused =
        typeof window !== "undefined" &&
        "speechSynthesis" in window &&
        window.speechSynthesis.paused;
      if (paused) resume();
      else pause();
      return;
    }
    // Completed queue: Play restarts from the beginning.
    if (completedRef.current && queueRef.current) {
      resume();
      return;
    }
    // A device sentence the queue is waiting to arm: Play starts it.
    if (speechArmResolveRef.current) {
      resume();
      return;
    }
    // Kitten sentence: toggle the gapless engine between pause and resume.
    if (kittenPausedRef.current) {
      resume();
      return;
    }
    if (
      kittenActiveIndexRef.current >= 0 &&
      kittenRigRef.current?.engine.isPlaying()
    ) {
      pause();
      return;
    }
    const audio = getAudio();
    if (!audio.src) return;
    if (audio.paused) resume();
    else pause();
  }, [getAudio, pause, primeKittenContext, resume]);

  const jumpSentence = useCallback(
    (delta: number) => {
      const queue = queueRef.current;
      if (!queue) return;
      const target = nextReadableSentenceIndex(
        queue.items,
        indexRef.current,
        delta >= 0 ? 1 : -1,
      );
      if (target < 0) return;
      if (target === indexRef.current && activePrimedIndexRef.current === target) {
        return;
      }

      playbackTokenRef.current += 1;
      const token = playbackTokenRef.current;
      cancelPending();
      void runQueue(
        queue.items,
        queue.voices,
        token,
        target,
        isPlayingRef.current,
      );
    },
    [cancelPending, runQueue],
  );

  const nextSentence = useCallback(() => jumpSentence(1), [jumpSentence]);
  const previousSentence = useCallback(() => jumpSentence(-1), [jumpSentence]);

  const skip = useCallback(
    (seconds: number) => {
      // Kitten sentence: seek inside the current AudioBuffer; past either
      // bound, jump to the neighbouring sentence like the element path does.
      const kittenRig = kittenRigRef.current;
      if (
        kittenActiveIndexRef.current >= 0 &&
        kittenRig &&
        kittenRig.engine.isPlaying()
      ) {
        const position = kittenRig.engine.position();
        if (position && position.index === kittenActiveIndexRef.current) {
          const target = position.offsetSec + seconds;
          if (target >= 0 && target < position.durationSec) {
            kittenRig.engine.seek(position.index, target);
            return;
          }
          jumpSentence(seconds > 0 ? 1 : -1);
          return;
        }
      }

      const audio = getAudio();
      if (!audio.src) return;

      const duration = audio.duration;
      const target = audio.currentTime + seconds;
      if (Number.isFinite(duration) && target >= 0 && target <= duration) {
        audio.currentTime = target;
        return;
      }

      const queue = queueRef.current;
      if (!queue) {
        if (Number.isFinite(duration)) {
          audio.currentTime = target < 0 ? 0 : duration;
        }
        return;
      }

      const step = seconds >= 0 ? 1 : -1;
      const nextIndex = nextReadableSentenceIndex(
        queue.items,
        indexRef.current,
        step,
      );
      if (nextIndex < 0) {
        if (Number.isFinite(duration)) {
          audio.currentTime = seconds >= 0 ? duration : 0;
        }
        return;
      }

      playbackTokenRef.current += 1;
      const token = playbackTokenRef.current;
      cancelPending();
      void runQueue(
        queue.items,
        queue.voices,
        token,
        nextIndex,
        isPlayingRef.current || seconds > 0,
      );
    },
    [cancelPending, getAudio, jumpSentence, runQueue],
  );

  const stop = useCallback(() => {
    playbackTokenRef.current += 1;
    cancelPending();

    const document = activeDocumentRef.current;
    if (document) {
      remember(positionRef.current.page, positionRef.current.sentence);
      flushPositionNow();
    }
    queueRef.current = null;
    queueModeRef.current = false;
    sentencesRef.current = [];
    activeDocumentRef.current = null;
    activeQueueEntryIdRef.current = null;
    setActiveQueueEntryId(null);
    setActiveDocument(null);
    setHasQueue(false);

    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    if (spareRef.current) {
      spareRef.current.pause();
      spareRef.current.removeAttribute("src");
      spareRef.current.load();
    }
    if (activeUrlRef.current) URL.revokeObjectURL(activeUrlRef.current);
    if (spareUrlRef.current) URL.revokeObjectURL(spareUrlRef.current);
    activeUrlRef.current = null;
    spareUrlRef.current = null;
    activePrimedIndexRef.current = -1;

    isPlayingRef.current = false;
    userPausedRef.current = false;
    completedRef.current = false;
    setPlaying(false);
    setLoading(false);
    setSentenceIndex(-1);
    setSentenceCount(0);
    setCurrentPage(1);
    setCurrentSentenceIndex(0);
    setLabel(null);
    labelPrefixRef.current = null;
    resetActiveWord();
    clearSleepTimerState();
  }, [
    cancelPending,
    clearSleepTimerState,
    flushPositionNow,
    remember,
    resetActiveWord,
  ]);

  const reportPosition = useCallback(
    (documentId: string, page: number, sentence: number) => {
      const nextPage = Math.max(Math.trunc(page) || 1, 1);
      const nextSentence = Math.max(Math.trunc(sentence) || 0, 0);
      syncPosition(documentId, nextPage, nextSentence, { immediate: true });
      if (activeDocumentRef.current?.id === documentId) {
        positionRef.current = { page: nextPage, sentence: nextSentence };
        setCurrentPage(nextPage);
        setCurrentSentenceIndex(nextSentence);
      }
    },
    [syncPosition],
  );

  // Track the spoken word on every animation frame while audio is playing.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      updateActiveWord();
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [playing, updateActiveWord]);

  // Load persisted speed/voice after hydration so SSR and client agree.
  useEffect(() => {
    const storedSpeed = readStoredPlaybackSpeed();
    playbackSpeedRef.current = storedSpeed;
    setRateState(storedSpeed);
    if (audioRef.current) applyPlaybackSpeed(audioRef.current, storedSpeed);
    if (spareRef.current) applyPlaybackSpeed(spareRef.current, storedSpeed);

    // Voices removed from the catalog (e.g. legacy ids) fall back to the
    // default Kokoro narrator instead of breaking playback.
    const storedVoice = safeLocalStorage()?.getItem(PLAYBACK_VOICE_STORAGE_KEY);
    if (storedVoice && isKnownVoice(storedVoice)) {
      voiceRef.current = storedVoice;
      setVoiceIdState(storedVoice);
    }
  }, []);

  // Flush the exact sentence when the tab is backgrounded or closed.
  useEffect(() => {
    const flush = () => {
      const document = activeDocumentRef.current;
      if (!document) return;
      syncPosition(
        document.id,
        positionRef.current.page,
        positionRef.current.sentence,
        { immediate: true },
      );
      flushPositionNow();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      flushPositionNow();
    };
  }, [flushPositionNow, syncPosition]);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;

    const offset = (details: MediaSessionActionDetails) =>
      typeof details.seekOffset === "number" ? details.seekOffset : 15;

    try {
      session.setActionHandler("play", () => {
        resume();
      });
      session.setActionHandler("pause", () => {
        pause();
      });
      session.setActionHandler("stop", () => {
        pause();
        const audio = getAudio();
        if (audio.src) audio.currentTime = 0;
      });
      session.setActionHandler("seekbackward", (details) =>
        skip(-Math.abs(offset(details))),
      );
      session.setActionHandler("seekforward", (details) =>
        skip(Math.abs(offset(details))),
      );
      session.setActionHandler("nexttrack", () => nextSentence());
      session.setActionHandler("previoustrack", () => previousSentence());
    } catch {
      // Unsupported actions are ignored by the browser.
    }

    return () => {
      try {
        session.setActionHandler("play", null);
        session.setActionHandler("pause", null);
        session.setActionHandler("stop", null);
        session.setActionHandler("seekbackward", null);
        session.setActionHandler("seekforward", null);
        session.setActionHandler("nexttrack", null);
        session.setActionHandler("previoustrack", null);
      } catch {
        // Ignore teardown failures.
      }
    };
  }, [getAudio, nextSentence, pause, previousSentence, resume, skip]);

  useEffect(() => {
    return () => {
      if (activeUrlRef.current) URL.revokeObjectURL(activeUrlRef.current);
      if (spareUrlRef.current) URL.revokeObjectURL(spareUrlRef.current);
      pendingResolveRef.current?.();
      speechEndResolveRef.current?.();
      audioRef.current?.pause();
      spareRef.current?.pause();
      stopSpeechWordTimer();
      cancelWebSpeech();
      flushPositionNow();
    };
  }, [flushPositionNow, stopSpeechWordTimer]);

  // Emit an active/passive heartbeat every 15 seconds while audio is playing.
  // Background tabs and locked-phone playback remain playing, so they keep
  // counting as passive intervals; foreground focused playback is active.
  useEffect(() => {
    if (!playing) return;
    const documentId = activeDocument?.id?.trim() || null;
    const sendHeartbeat = () => {
      const mode = classifyUsageMode({
        visibilityState: document.visibilityState,
        hasFocus:
          typeof document.hasFocus === "function"
            ? document.hasFocus()
            : document.visibilityState === "visible",
      });
      const session = {
        document_id: documentId,
        mode,
        seconds: USAGE_HEARTBEAT_SECONDS,
        words_processed: estimateUsageWords(USAGE_HEARTBEAT_SECONDS),
        recorded_at: new Date().toISOString(),
      };
      // Always mirror to the local event log so statistics still aggregate
      // when the API/Supabase is unreachable.
      appendLocalUsageSession(session, {
        documentTitle: activeDocumentRef.current?.title,
      });
      void recordUsageSession(session).catch(() => undefined);
    };
    const timer = window.setInterval(
      sendHeartbeat,
      USAGE_HEARTBEAT_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [activeDocument?.id, playing]);

  const value = useMemo<PlaybackApi>(
    () => ({
      playing,
      loading,
      rate,
      voiceId,
      sentenceIndex,
      sentenceCount,
      currentPage,
      currentSentenceIndex,
      activeDocument,
      hasQueue,
      queue,
      queueOpen,
      activeQueueEntryId,
      openQueue,
      closeQueue,
      addToQueue,
      removeFromQueue,
      moveQueueItem,
      moveQueueToIndex,
      insertQueueEntry,
      clearQueue,
      playQueueEntry,
      label,
      sleepTimerOption,
      sleepTimerRemainingMs,
      setSleepTimer,
      clearSleepTimer: clearSleepTimerState,
      setRate,
      setVoiceId,
      playTrack,
      playText,
      playBlob,
      playFromUrl,
      toggle,
      pause,
      resume,
      nextSentence,
      previousSentence,
      skip,
      stop,
      reportPosition,
    }),
    [
      playing,
      loading,
      rate,
      voiceId,
      sentenceIndex,
      sentenceCount,
      currentPage,
      currentSentenceIndex,
      activeDocument,
      hasQueue,
      queue,
      queueOpen,
      activeQueueEntryId,
      openQueue,
      closeQueue,
      addToQueue,
      removeFromQueue,
      moveQueueItem,
      moveQueueToIndex,
      insertQueueEntry,
      clearQueue,
      playQueueEntry,
      label,
      sleepTimerOption,
      sleepTimerRemainingMs,
      setSleepTimer,
      clearSleepTimerState,
      setRate,
      setVoiceId,
      playTrack,
      playText,
      playBlob,
      playFromUrl,
      toggle,
      pause,
      resume,
      nextSentence,
      previousSentence,
      skip,
      stop,
      reportPosition,
    ],
  );

  return (
    <PlaybackContext.Provider value={value}>{children}</PlaybackContext.Provider>
  );
}
