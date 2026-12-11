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

import { synthesizeSpeech } from "@/lib/api";
import { buildParagraphs, flattenParagraphs } from "@/lib/audio";

export const DEFAULT_VOICE_ID = "us-aria";

/** Sentences synthesised ahead of the one currently playing. */
export const LOOKAHEAD_SENTENCES = 3;

export interface PlaybackMeta {
  title: string;
  docTitle?: string;
}

interface PlayTextOptions {
  voiceId?: string;
  meta?: PlaybackMeta;
  /** Return a voice id for a sentence, enabling auto language detection. */
  autoVoice?: (sentence: string) => string | undefined;
}

interface PlayerApi {
  playing: boolean;
  loading: boolean;
  rate: number;
  sentenceIndex: number;
  sentenceCount: number;
  label: string | null;
  setRate: (rate: number) => void;
  playText: (text: string, options?: PlayTextOptions) => Promise<void>;
  playBlob: (blob: Blob, options?: { meta?: PlaybackMeta; sentences?: string[] }) => Promise<void>;
  playFromUrl: (url: string, options?: { meta?: PlaybackMeta }) => Promise<void>;
  toggle: () => void;
  skip: (seconds: number) => void;
  stop: () => void;
}

const PlayerContext = createContext<PlayerApi | null>(null);

export function usePlayer(): PlayerApi {
  const context = useContext(PlayerContext);
  if (!context) {
    throw new Error("usePlayer must be used inside PlayerProvider");
  }
  return context;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const rateRef = useRef(1);
  const sentencesRef = useRef<string[]>([]);
  const queueModeRef = useRef(false);
  const queueRef = useRef<{ sentences: string[]; voices: string[] } | null>(null);
  const indexRef = useRef(0);
  const sessionRef = useRef(0);
  const pendingResolveRef = useRef<(() => void) | null>(null);
  const synthesisCacheRef = useRef(new Map<string, Promise<Blob>>());

  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rate, setRateState] = useState(1);
  const [sentenceIndex, setSentenceIndex] = useState(-1);
  const [sentenceCount, setSentenceCount] = useState(0);
  const [label, setLabel] = useState<string | null>(null);

  const getAudio = useCallback((): HTMLAudioElement => {
    if (!audioRef.current) {
      const audio = new Audio();
      audio.preload = "auto";
      audioRef.current = audio;
      audio.addEventListener("play", () => setPlaying(true));
      audio.addEventListener("pause", () => setPlaying(false));
      audio.addEventListener("ended", () => {
        if (queueModeRef.current) return;
        setPlaying(false);
        setSentenceIndex(-1);
      });
    }
    return audioRef.current;
  }, []);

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

  const applySentences = useCallback((sentences: string[]) => {
    sentencesRef.current = sentences;
    setSentenceCount(sentences.length);
    setSentenceIndex(-1);
  }, []);

  const setRate = useCallback((value: number) => {
    rateRef.current = value;
    setRateState(value);
    if (audioRef.current) {
      audioRef.current.playbackRate = value;
    }
  }, []);

  const synthSentence = useCallback((text: string, voiceId: string): Promise<Blob> => {
    const store = synthesisCacheRef.current;
    const key = `${voiceId}\u0000${text}`;
    const existing = store.get(key);
    if (existing) return existing;

    const promise = synthesizeSpeech(text, voiceId);
    store.set(key, promise);
    promise.catch(() => {
      if (store.get(key) === promise) store.delete(key);
    });

    if (store.size > 300) {
      const oldest = store.keys().next();
      if (!oldest.done) store.delete(oldest.value);
    }
    return promise;
  }, []);

  /** Warm the synthesis cache for the next few sentences in parallel. */
  const prefetchFrom = useCallback(
    (sentences: string[], voices: string[], start: number) => {
      const end = Math.min(start + LOOKAHEAD_SENTENCES, sentences.length);
      for (let cursor = start; cursor < end; cursor += 1) {
        void synthSentence(sentences[cursor], voices[cursor]).catch(() => undefined);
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

  const cancelPending = useCallback(() => {
    pendingResolveRef.current?.();
  }, []);

  const runQueue = useCallback(
    async (sentences: string[], voices: string[], token: number, startIndex: number) => {
      const audio = getAudio();
      queueModeRef.current = true;
      setSentenceCount(sentences.length);
      prefetchFrom(sentences, voices, startIndex);

      try {
        for (let cursor = startIndex; cursor < sentences.length; cursor += 1) {
          if (token !== sessionRef.current) return;

          indexRef.current = cursor;
          setSentenceIndex(cursor);
          prefetchFrom(sentences, voices, cursor + 1);

          const blob = await synthSentence(sentences[cursor], voices[cursor]);
          if (token !== sessionRef.current) return;

          const url = URL.createObjectURL(blob);
          if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
          objectUrlRef.current = url;
          audio.src = url;
          audio.playbackRate = rateRef.current;
          setLoading(false);

          try {
            await audio.play();
          } catch (error) {
            if (token !== sessionRef.current) return;
            setPlaying(false);
            throw error;
          }

          await waitForEnd(audio);
        }

        if (token === sessionRef.current) {
          setSentenceIndex(-1);
          setPlaying(false);
          queueRef.current = null;
          queueModeRef.current = false;
        }
      } finally {
        if (token === sessionRef.current) {
          setLoading(false);
          queueModeRef.current = false;
        }
      }
    },
    [getAudio, prefetchFrom, synthSentence, waitForEnd],
  );

  const playText = useCallback(
    async (text: string, options?: PlayTextOptions) => {
      const sentences = flattenParagraphs(buildParagraphs(text));
      if (!sentences.length) return;

      sessionRef.current += 1;
      const token = sessionRef.current;
      cancelPending();

      const baseVoice = options?.voiceId ?? DEFAULT_VOICE_ID;
      const voices = sentences.map((sentence) => {
        const detected = options?.autoVoice?.(sentence);
        return detected || baseVoice;
      });

      queueRef.current = { sentences, voices };
      indexRef.current = 0;
      sentencesRef.current = [];
      queueModeRef.current = true;
      setLoading(true);
      setSentenceIndex(-1);
      setLabel(options?.meta?.title ?? null);
      applyMediaSession(options?.meta);

      await runQueue(sentences, voices, token, 0);
    },
    [applyMediaSession, cancelPending, runQueue],
  );

  const playBlob = useCallback(
    async (blob: Blob, options?: { meta?: PlaybackMeta; sentences?: string[] }) => {
      sessionRef.current += 1;
      cancelPending();
      queueRef.current = null;
      queueModeRef.current = false;

      const audio = getAudio();
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      const url = URL.createObjectURL(blob);
      objectUrlRef.current = url;
      audio.src = url;
      audio.playbackRate = rateRef.current;
      applySentences(options?.sentences ?? []);
      setLabel(options?.meta?.title ?? null);
      applyMediaSession(options?.meta);

      await audio.play();
    },
    [applyMediaSession, applySentences, cancelPending, getAudio],
  );

  const playFromUrl = useCallback(
    async (url: string, options?: { meta?: PlaybackMeta }) => {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error("Could not load the audio file.");
      }
      const blob = await response.blob();
      await playBlob(blob, { meta: options?.meta });
    },
    [playBlob],
  );

  const toggle = useCallback(() => {
    const audio = getAudio();
    if (audio.paused) {
      void audio.play().catch(() => undefined);
    } else {
      audio.pause();
    }
  }, [getAudio]);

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
        queue.sentences.length - 1,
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
      void runQueue(queue.sentences, queue.voices, token, nextIndex);
    },
    [cancelPending, getAudio, runQueue],
  );

  const stop = useCallback(() => {
    sessionRef.current += 1;
    cancelPending();
    queueRef.current = null;
    queueModeRef.current = false;

    const audio = getAudio();
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    setPlaying(false);
    setLoading(false);
    setSentenceIndex(-1);
    setSentenceCount(0);
  }, [cancelPending, getAudio]);

  useEffect(() => {
    const audio = getAudio();

    const onTimeUpdate = () => {
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;

      if (!queueModeRef.current) {
        const sentences = sentencesRef.current;
        if (sentences.length) {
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
          setSentenceIndex(index);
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
    };

    audio.addEventListener("timeupdate", onTimeUpdate);
    return () => audio.removeEventListener("timeupdate", onTimeUpdate);
  }, [getAudio]);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;

    const offset = (details: MediaSessionActionDetails) =>
      typeof details.seekOffset === "number" ? details.seekOffset : 15;

    try {
      session.setActionHandler("play", () => {
        void getAudio().play();
      });
      session.setActionHandler("pause", () => getAudio().pause());
      session.setActionHandler("stop", () => {
        getAudio().pause();
        getAudio().currentTime = 0;
      });
      session.setActionHandler("seekbackward", (details) => skip(-Math.abs(offset(details))));
      session.setActionHandler("seekforward", (details) => skip(Math.abs(offset(details))));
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
      } catch {
        // Ignore teardown failures.
      }
    };
  }, [getAudio, skip]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      pendingResolveRef.current?.();
      if (audioRef.current) {
        audioRef.current.pause();
      }
    };
  }, []);

  const value: PlayerApi = {
    playing,
    loading,
    rate,
    sentenceIndex,
    sentenceCount,
    label,
    setRate,
    playText,
    playBlob,
    playFromUrl,
    toggle,
    skip,
    stop,
  };

  return <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>;
}
