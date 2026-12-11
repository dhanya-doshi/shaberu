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
import { splitSentences } from "@/lib/audio";

export const DEFAULT_VOICE_ID = "us-aria";

export interface PlaybackMeta {
  title: string;
  docTitle?: string;
}

interface PlayerApi {
  playing: boolean;
  loading: boolean;
  rate: number;
  sentenceIndex: number;
  sentenceCount: number;
  label: string | null;
  setRate: (rate: number) => void;
  playText: (
    text: string,
    options?: { voiceId?: string; meta?: PlaybackMeta },
  ) => Promise<void>;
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

export function PlayerProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const rateRef = useRef(1);
  const sentencesRef = useRef<string[]>([]);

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
        setPlaying(false);
        setSentenceIndex(-1);
      });
    }
    return audioRef.current;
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

  const skip = useCallback(
    (seconds: number) => {
      const audio = getAudio();
      if (!Number.isFinite(audio.duration)) return;
      const next = Math.min(
        Math.max(audio.currentTime + seconds, 0),
        audio.duration || Number.MAX_SAFE_INTEGER,
      );
      audio.currentTime = next;
    },
    [getAudio],
  );

  const playBlob = useCallback(
    async (blob: Blob, options?: { meta?: PlaybackMeta; sentences?: string[] }) => {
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

      if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: options?.meta?.title ?? "Shaberu",
          artist: "Shaberu (喋る)",
          album: options?.meta?.docTitle ?? "",
          artwork: [
            { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
            { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
          ],
        });
      }

      await audio.play();
    },
    [applySentences, getAudio],
  );

  const playText = useCallback(
    async (text: string, options?: { voiceId?: string; meta?: PlaybackMeta }) => {
      setLoading(true);
      try {
        const blob = await synthesizeSpeech(
          text,
          options?.voiceId ?? DEFAULT_VOICE_ID,
          "+0%",
        );
        await playBlob(blob, {
          meta: options?.meta,
          sentences: splitSentences(text),
        });
      } finally {
        setLoading(false);
      }
    },
    [playBlob],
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
      void audio.play();
    } else {
      audio.pause();
    }
  }, [getAudio]);

  const stop = useCallback(() => {
    const audio = getAudio();
    audio.pause();
    audio.currentTime = 0;
    setSentenceIndex(-1);
  }, [getAudio]);

  useEffect(() => {
    const audio = getAudio();

    const onTimeUpdate = () => {
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
      const sentences = sentencesRef.current;
      if (!sentences.length) return;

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
