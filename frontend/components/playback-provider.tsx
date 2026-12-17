"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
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
  getLocalTtsStatus,
  prepareSentence,
  resolveSentenceEngine,
  synthesizeForPlayback,
  synthesizeKokoro,
  type LocalDeviceSpeech,
  type LocalKokoroSpeech,
} from "@/lib/local-tts";
import {
  cancelWebSpeech,
  createWebSpeechUtterance,
  pauseWebSpeech,
  resumeWebSpeech,
} from "@/lib/web-speech";
import {
  DEFAULT_SHABERU_VOICE_ID,
  findVoice,
  isKnownVoice,
} from "@/lib/voices";
import { applyAutoSkip, readAutoSkipOverrides } from "@/lib/annotations";
import {
  applyPlaybackSpeed,
  buildPlaybackQueue,
  enforcePlaybackSpeed,
  formatPlaybackPosition,
  PLAYBACK_VOICE_STORAGE_KEY,
  readResumePosition,
  readStoredPlaybackSpeed,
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

/** Default narrator: the highest-graded American English Kokoro-82M voice. */
export const DEFAULT_VOICE_ID = DEFAULT_SHABERU_VOICE_ID;

/** Sentences synthesised ahead of the one currently playing. */
export const LOOKAHEAD_SENTENCES = 3;

/** A sentence prepared for playback: Kokoro audio or device speech. */
type PrimedSentence =
  | { kind: "audio"; boundaries: WordBoundary[] }
  | { kind: "device"; speech: LocalDeviceSpeech };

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
  clearQueue: () => void;
  playQueueEntry: (entryId: string) => Promise<void>;
  label: string | null;
  /** 0-based word index inside the active spoken sentence (-1 when idle). */
  activeWordIndex: number;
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

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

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
  const speedRef = useRef(1);
  const voiceRef = useRef(DEFAULT_VOICE_ID);
  const playingRef = useRef(false);
  const labelPrefixRef = useRef<string | null>(null);
  const queueRef = useRef<Queue | null>(null);
  const queueModeRef = useRef(false);
  const sentencesRef = useRef<string[]>([]);
  const indexRef = useRef(0);
  const sessionRef = useRef(0);
  const pendingResolveRef = useRef<(() => void) | null>(null);
  const synthesisCacheRef = useRef(new Map<string, Promise<LocalKokoroSpeech>>());
  const primedRef = useRef<PrimedSentence | null>(null);
  const activeSpeechRef = useRef<ActiveSpeech | null>(null);
  const speechEndResolveRef = useRef<(() => void) | null>(null);
  const speechArmResolveRef = useRef<(() => void) | null>(null);
  const speechWordTimerRef = useRef<number | null>(null);
  const activeDocumentRef = useRef<PlaybackDocument | null>(null);
  const positionRef = useRef({ page: 1, sentence: 0 });
  const lastSyncRef = useRef<{ page: number; sentence: number; at: number } | null>(
    null,
  );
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
  const [activeWordIndex, setActiveWordIndexState] = useState(-1);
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

  /** Write the position locally on every change; sync remotely when it moves. */
  const syncPosition = useCallback(
    (
      documentId: string,
      page: number,
      sentence: number,
      options?: { immediate?: boolean },
    ) => {
      const nextPage = Math.max(Math.trunc(page) || 1, 1);
      const nextSentence = Math.max(Math.trunc(sentence) || 0, 0);
      writeResumePosition(documentId, {
        page: nextPage,
        sentence: nextSentence,
      });

      const now = Date.now();
      const last = lastSyncRef.current;
      const shouldSync =
        options?.immediate ||
        !last ||
        last.page !== nextPage ||
        Math.abs(last.sentence - nextSentence) >= 5 ||
        now - last.at >= 10_000;
      if (!shouldSync) return;
      lastSyncRef.current = { page: nextPage, sentence: nextSentence, at: now };
      void updateProgress(documentId, nextPage, 0, nextSentence).catch(
        () => undefined,
      );
    },
    [],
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
    const boundaries = boundariesForAudio(audio);
    const next = findActiveWordIndex(boundaries, audio.currentTime * 1000);
    if (next !== activeWordIndexRef.current) {
      activeWordIndexRef.current = next;
      setActiveWordIndexState(next);
    }
  }, [boundariesForAudio]);

  const resetActiveWord = useCallback(() => {
    if (activeWordIndexRef.current !== -1) {
      activeWordIndexRef.current = -1;
      setActiveWordIndexState(-1);
    }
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
    cancelWebSpeech();
  }, [stopSpeechWordTimer]);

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
          setActiveWordIndexState(next);
        }
      }, 200);
    },
    [stopSpeechWordTimer],
  );

  const applyPosition = useCallback(
    (index: number, item: PlaybackQueueItem) => {
      indexRef.current = index;
      setSentenceIndex(index);
      // The queue is flat across pages, so crossing a page boundary updates
      // currentPage to N+1 and resets currentSentenceIndex to 0 automatically.
      setCurrentPage(item.page);
      setCurrentSentenceIndex(item.sentence);
      activeWordIndexRef.current = -1;
      setActiveWordIndexState(-1);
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

  /**
   * Kokoro-only synthesis used to warm the prefetch cache. Device-engine
   * sentences and "engine still downloading" are skipped here; playback
   * handles them through ``synthesizeForPlayback`` at prime time.
   */
  const synthSentence = useCallback(
    (text: string, voice: string): Promise<LocalKokoroSpeech> => {
      const store = synthesisCacheRef.current;
      const key = `${voice}\u0000${text}`;
      const existing = store.get(key);
      if (existing) return existing;

      const promise = synthesizeKokoro(text, voice);
      store.set(key, promise);
      promise.catch(() => {
        if (store.get(key) === promise) store.delete(key);
      });

      if (store.size > 300) {
        const oldest = store.keys().next();
        if (!oldest.done) store.delete(oldest.value);
      }
      return promise;
    },
    [],
  );

  const prefetchFrom = useCallback(
    (sentences: string[], voices: string[], start: number) => {
      // Prefetching only helps once the Kokoro engine is ready; device
      // sentences are narrated instantly and need no lookahead.
      if (getLocalTtsStatus().state !== "ready") return;
      const end = Math.min(start + LOOKAHEAD_SENTENCES, sentences.length);
      for (let cursor = start; cursor < end; cursor += 1) {
        const voice = findVoice(voices[cursor]);
        if (!voice || resolveSentenceEngine(voice) !== "kokoro") continue;
        void synthSentence(sentences[cursor], voices[cursor]).catch(
          () => undefined,
        );
      }
    },
    [synthSentence],
  );

  const waitForEnd = useCallback((audio: HTMLAudioElement): Promise<void> => {
    return new Promise<void>((resolve) => {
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
  }, [cancelSpeech]);

  const attachGuards = useCallback((audio: HTMLAudioElement) => {
    // A new src, loadedmetadata, canplay, or play can each reset playbackRate
    // to 1.0x. Re-assert the user's speed on every one of those events.
    const enforce = () => {
      enforcePlaybackSpeed(audio, speedRef.current);
    };
    for (const eventName of ["loadedmetadata", "canplay", "play", "ratechange"]) {
      audio.addEventListener(eventName, enforce);
    }

    audio.addEventListener("play", () => {
      playingRef.current = true;
      setPlaying(true);
    });
    audio.addEventListener("pause", () => {
      playingRef.current = false;
      setPlaying(false);
    });
    audio.addEventListener("ended", () => {
      playingRef.current = false;
      setPlaying(false);
      if (!queueModeRef.current && audio === audioRef.current) {
        // A downloaded chapter keeps its last sentence as the resume point.
        remember(positionRef.current.page, positionRef.current.sentence, {
          immediate: true,
        });
      }
    });
    audio.addEventListener("timeupdate", () => {
      if (audio === audioRef.current) updateActiveWord();
      if (queueModeRef.current || audio !== audioRef.current) return;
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
    applyPlaybackSpeed(audio, speedRef.current);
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
        speedRef.current,
      );
      if (token !== sessionRef.current) return null;

      if (speech.kind === "device") {
        return { kind: "device", speech };
      }

      const url = URL.createObjectURL(speech.blob);
      const isActive = audio === audioRef.current;
      const previous = isActive ? activeUrlRef.current : spareUrlRef.current;
      if (isActive) activeUrlRef.current = url;
      else spareUrlRef.current = url;

      const boundaries = normalizeWordBoundaries(
        item.text,
        speech.wordBoundaries,
        speech.durationMs,
      );
      audioSentenceRef.current.set(audio, item.text);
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
      applyPlaybackSpeed(audio, speedRef.current);
      if (previous) URL.revokeObjectURL(previous);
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
      playingRef.current = false;
      setPlaying(false);
    }
  }, [clearSleepTimerState, fadeOutAndPause, stopSpeechWordTimer]);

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
   * utterance ends, errors, or is cancelled/stale — playback never hangs.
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
          item.text,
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
        const settle = () => {
          stopSpeechWordTimer();
          if (activeSpeechRef.current === active) {
            activeSpeechRef.current = null;
          }
          if (speechEndResolveRef.current === settle) {
            speechEndResolveRef.current = null;
          }
          playingRef.current = false;
          setPlaying(false);
          resolve();
        };
        speechEndResolveRef.current = settle;
        utterance.onstart = () => {
          if (token !== sessionRef.current) {
            settle();
            return;
          }
          playingRef.current = true;
          setPlaying(true);
          startSpeechWordTimer();
        };
        utterance.onend = settle;
        utterance.onerror = settle;
        window.speechSynthesis.speak(utterance);
      });
    },
    [startSpeechWordTimer, stopSpeechWordTimer],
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
      activePrimedIndexRef.current = -1;
      primedRef.current = null;
      setHasQueue(true);
      setLoading(true);
      prefetchFrom(
        items.map((item) => item.text),
        voices,
        startIndex,
      );

      let cursor = startIndex;
      try {
        while (cursor < items.length) {
          if (token !== sessionRef.current) return;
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
              await waitForSpeechArm();
              if (token !== sessionRef.current) return;
            }
            shouldAutoplay = true;
            await playSpeechSentence(item, primed.speech, token);
            if (token !== sessionRef.current) return;
            prefetchFrom(
              items.map((entry) => entry.text),
              voices,
              cursor + 1,
            );
            cursor = cursor + 1;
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
              item.text,
              startWordIndex,
            );
            if (token !== sessionRef.current) return;
          }

          applyPlaybackSpeed(active, speedRef.current);
          setLoading(false);
          if (!shouldAutoplay) {
            // Stay paused on this exact sentence; once Play is pressed the
            // queue loop continues so later sentences still auto-advance.
            await waitForPlay(active);
            if (token !== sessionRef.current) return;
            if (active.paused) return;
            // Resume auto-advancing for the rest of the queue so pressing Play
            // does not require a tap on every following sentence.
            shouldAutoplay = true;
          }

          try {
            await active.play();
          } catch (error) {
            if (token !== sessionRef.current) return;
            setPlaying(false);
            throw error;
          }

          prefetchFrom(
            items.map((entry) => entry.text),
            voices,
            cursor + 1,
          );

          const nextIndex = cursor + 1;
          const hasNext = nextIndex < items.length;
          // Pre-buffer the next sentence inside the worker while this one
          // plays, so the transition is gapless.
          if (hasNext) {
            prepareSentence(items[nextIndex].text, voices[nextIndex]);
          }
          const prebufferPromise = hasNext
            ? primeAudio(spare, items[nextIndex], voices[nextIndex], token)
            : null;

          await waitForEnd(active);
          if (token !== sessionRef.current) return;

          const prebuffered =
            prebufferPromise === null
              ? null
              : await prebufferPromise.catch(() => null);
          if (!hasNext) break;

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
          } else {
            // Pre-buffering failed, or the next sentence uses the device
            // engine; re-prime the active element on the next iteration.
            activePrimedIndexRef.current = -1;
            primedRef.current = null;
          }
          cursor = nextIndex;
        }

        if (token === sessionRef.current) {
          playingRef.current = false;
          setPlaying(false);
          setLoading(false);
          resetActiveWord();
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
        if (token === sessionRef.current) {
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
      playSpeechSentence,
      prefetchFrom,
      primeAudio,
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
    speedRef.current = next;
    setRateState(next);
    if (audioRef.current) applyPlaybackSpeed(audioRef.current, next);
    if (spareRef.current) applyPlaybackSpeed(spareRef.current, next);
  }, []);

  const setVoiceId = useCallback((next: string) => {
    voiceRef.current = next;
    setVoiceIdState(next);
    try {
      safeLocalStorage()?.setItem(PLAYBACK_VOICE_STORAGE_KEY, next);
    } catch {
      // Ignore private-mode write failures.
    }
  }, []);

  const playTrack = useCallback(
    async (track: PlaybackTrack, options?: { autoplay?: boolean }) => {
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

      sessionRef.current += 1;
      const token = sessionRef.current;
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
      lastSyncRef.current = null;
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
    [applyMediaSession, cancelPending, runQueue],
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
      const sentences = flattenParagraphs(buildParagraphs(text));
      if (!sentences.length) return;

      sessionRef.current += 1;
      const token = sessionRef.current;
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
    [applyMediaSession, cancelPending, runQueue],
  );

  const playBlob = useCallback(
    async (blob: Blob, options?: PlayBlobOptions) => {
      sessionRef.current += 1;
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
      applyPlaybackSpeed(audio, speedRef.current);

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
      activeWordIndexRef.current = -1;
      setActiveWordIndexState(-1);
      applyMediaSession(options?.meta);

      await audio.play();
    },
    [applyMediaSession, cancelPending, getAudio],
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
    const activeSpeech = activeSpeechRef.current;
    if (activeSpeech) {
      // Pause the device narration mid-sentence (resumable position kept).
      if (activeSpeech.pausedAt === null) activeSpeech.pausedAt = Date.now();
      stopSpeechWordTimer();
      pauseWebSpeech();
      playingRef.current = false;
      setPlaying(false);
      remember(positionRef.current.page, positionRef.current.sentence, {
        immediate: true,
      });
      return;
    }
    const audio = getAudio();
    if (audio.src && !audio.paused) audio.pause();
    remember(positionRef.current.page, positionRef.current.sentence, {
      immediate: true,
    });
  }, [getAudio, remember, stopSpeechWordTimer]);

  const resume = useCallback(() => {
    // 1. Resume a paused device-narrated utterance.
    const activeSpeech = activeSpeechRef.current;
    if (activeSpeech) {
      if (activeSpeech.pausedAt !== null) {
        activeSpeech.pausedMs += Date.now() - activeSpeech.pausedAt;
        activeSpeech.pausedAt = null;
        startSpeechWordTimer();
      }
      resumeWebSpeech();
      playingRef.current = true;
      setPlaying(true);
      return;
    }
    // 2. Arm a device sentence the queue is paused on.
    const arm = speechArmResolveRef.current;
    if (arm) {
      speechArmResolveRef.current = null;
      arm();
      return;
    }
    // 3. Resume ordinary audio playback.
    const audio = getAudio();
    if (!audio.src) return;
    audio.volume = 1;
    applyPlaybackSpeed(audio, speedRef.current);
    void audio.play().catch(() => {
      setPlaying(false);
    });
  }, [getAudio, startSpeechWordTimer]);

  const toggle = useCallback(() => {
    if (activeSpeechRef.current) {
      const paused =
        typeof window !== "undefined" &&
        "speechSynthesis" in window &&
        window.speechSynthesis.paused;
      if (paused) resume();
      else pause();
      return;
    }
    // A device sentence the queue is waiting to arm: Play starts it.
    if (speechArmResolveRef.current) {
      resume();
      return;
    }
    const audio = getAudio();
    if (!audio.src) return;
    if (audio.paused) resume();
    else pause();
  }, [getAudio, pause, resume]);

  const jumpSentence = useCallback(
    (delta: number) => {
      const queue = queueRef.current;
      if (!queue) return;
      const target = clamp(
        indexRef.current + delta,
        0,
        queue.items.length - 1,
      );
      if (target === indexRef.current && activePrimedIndexRef.current === target) {
        return;
      }

      sessionRef.current += 1;
      const token = sessionRef.current;
      cancelPending();
      void runQueue(
        queue.items,
        queue.voices,
        token,
        target,
        playingRef.current,
      );
    },
    [cancelPending, runQueue],
  );

  const nextSentence = useCallback(() => jumpSentence(1), [jumpSentence]);
  const previousSentence = useCallback(() => jumpSentence(-1), [jumpSentence]);

  const skip = useCallback(
    (seconds: number) => {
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
      const nextIndex = clamp(
        indexRef.current + step,
        0,
        queue.items.length - 1,
      );
      if (nextIndex === indexRef.current) {
        if (Number.isFinite(duration)) {
          audio.currentTime = seconds >= 0 ? duration : 0;
        }
        return;
      }

      sessionRef.current += 1;
      const token = sessionRef.current;
      cancelPending();
      void runQueue(
        queue.items,
        queue.voices,
        token,
        nextIndex,
        playingRef.current || seconds > 0,
      );
    },
    [cancelPending, getAudio, runQueue],
  );

  const stop = useCallback(() => {
    sessionRef.current += 1;
    cancelPending();

    const document = activeDocumentRef.current;
    if (document) {
      syncPositionDocument(document.id);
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

    playingRef.current = false;
    setPlaying(false);
    setLoading(false);
    setSentenceIndex(-1);
    setSentenceCount(0);
    setCurrentPage(1);
    setCurrentSentenceIndex(0);
    setLabel(null);
    labelPrefixRef.current = null;
    activeWordIndexRef.current = -1;
    setActiveWordIndexState(-1);
    clearSleepTimerState();

    function syncPositionDocument(documentId: string) {
      syncPosition(
        documentId,
        positionRef.current.page,
        positionRef.current.sentence,
        { immediate: true },
      );
    }
  }, [cancelPending, clearSleepTimerState, syncPosition]);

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
    speedRef.current = storedSpeed;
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
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [syncPosition]);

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
    };
  }, [stopSpeechWordTimer]);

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
      void recordUsageSession({
        document_id: documentId,
        mode,
        seconds: USAGE_HEARTBEAT_SECONDS,
        words_processed: estimateUsageWords(USAGE_HEARTBEAT_SECONDS),
        recorded_at: new Date().toISOString(),
      }).catch(() => undefined);
    };
    const timer = window.setInterval(
      sendHeartbeat,
      USAGE_HEARTBEAT_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [activeDocument?.id, playing]);

  const value: PlaybackApi = {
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
    clearQueue,
    playQueueEntry,
    label,
    activeWordIndex,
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
  };

  return (
    <PlaybackContext.Provider value={value}>{children}</PlaybackContext.Provider>
  );
}
