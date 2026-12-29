"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { ChevronLeftIcon, PauseIcon, PlayIcon, XIcon } from "@/components/icons";
import { usePlayback } from "@/components/playback-provider";
import { VoicePicker } from "@/components/voice-picker";
import { estimateSentenceDurationMs, tokenizeSentence } from "@/lib/words";
import {
  getActiveWord,
  subscribeActiveWord,
  type ActiveWordPosition,
} from "@/lib/word-highlight";

/**
 * Batch 17 — Speechify-style dedicated listening section.
 *
 * A clean, full-screen view for the temporary narration surfaces (Recap and
 * AI Companion) with the exact same listening experience as the document /
 * pasted-text reader:
 *
 * - interactive timeline scrubber (speed-adjusted `tabular-nums`
 *   elapsed/total clocks),
 * - voice selector,
 * - speed control (0.75x – 2.00x band),
 * - word + sentence highlighted read-along cursor driven by the provider's
 *   active-word publication.
 *
 * Deliberately free of document-only controls (automatic skipping, manual
 * highlights, bookmarks, the table-of-contents drawer, PDF theme, offline
 * file tools) — those stay on real document views only. A clear back button
 * returns to the exact page & sentence the reader was on (the reader's
 * position is never moved by this overlay).
 */

const SPEED_MIN = 0.75;
const SPEED_MAX = 2;

function formatClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export interface TextListeningViewProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  /**
   * The narration text queued for playback. Sentence indices match
   * `player.sentenceIndex` while this text is the active queue.
   */
  sentences: string[];
  /** The surface body (recap markdown / companion chat). */
  children?: ReactNode;
  /** Primary listen action (starts/restarts the narration queue). */
  onListen?: () => void;
  listenLabel?: string;
  /** Optional refresh control (recap). */
  onRefresh?: () => void;
  refreshLabel?: string;
  refreshDisabled?: boolean;
}

export function TextListeningView({
  open,
  onClose,
  title,
  subtitle,
  sentences,
  children,
  onListen,
  listenLabel = "Listen",
  onRefresh,
  refreshLabel,
  refreshDisabled = false,
}: TextListeningViewProps) {
  const player = usePlayback();
  const [activeWord, setActiveWord] = useState<ActiveWordPosition | null>(null);
  const [dragFraction, setDragFraction] = useState<number | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);

  // Read-along cursor: subscribe to the provider's active-word publication.
  useEffect(() => {
    if (!open) return undefined;
    setActiveWord(getActiveWord());
    return subscribeActiveWord(setActiveWord);
  }, [open]);

  // Esc closes; the back button stays the primary affordance.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const hasQueue = sentences.length > 0;
  const rate = Math.min(Math.max(player.rate, 0.5), 3);
  const currentIndex = Math.min(
    Math.max(player.sentenceIndex, 0),
    Math.max(sentences.length - 1, 0),
  );

  // Speed-adjusted clocks: word-count estimates at the model's natural pace,
  // divided by the playback rate (the same speed-adjusted timeline contract
  // as the document dock).
  const cumulative = useMemo(() => {
    const result: number[] = [0];
    let acc = 0;
    for (const sentence of sentences) {
      acc += estimateSentenceDurationMs(sentence) / 1000;
      result.push(acc);
    }
    return result;
  }, [sentences]);
  const totalSeconds = cumulative[cumulative.length - 1] ?? 0;
  const elapsedSeconds = hasQueue
    ? (cumulative[currentIndex] ?? 0) / rate
    : 0;
  const totalDisplay = totalSeconds / rate;
  const fraction =
    dragFraction ??
    (totalDisplay > 0 ? Math.min(elapsedSeconds / totalDisplay, 1) : 0);

  const ratioFromClientX = useCallback((clientX: number): number | null => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    return Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
  }, []);

  const handleBarPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!hasQueue) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture can be unavailable in older embedded webviews.
    }
    const ratio = ratioFromClientX(event.clientX);
    if (ratio !== null) setDragFraction(ratio);
  };

  const handleBarPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragFraction === null) return;
    const ratio = ratioFromClientX(event.clientX);
    if (ratio !== null) setDragFraction(ratio);
  };

  const handleBarPointerUp = () => {
    if (dragFraction === null) return;
    const ratio = dragFraction;
    setDragFraction(null);
    const target = Math.round(ratio * Math.max(sentences.length - 1, 0));
    player.seekToSentence(target);
  };

  const handleBarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!hasQueue) return;
    const step = event.shiftKey ? 0.1 : 0.02;
    let next: number | null = null;
    if (event.key === "ArrowRight") next = Math.min(fraction + step, 1);
    else if (event.key === "ArrowLeft") next = Math.max(fraction - step, 0);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = 1;
    if (next === null) return;
    event.preventDefault();
    player.seekToSentence(Math.round(next * Math.max(sentences.length - 1, 0)));
  };

  // Read-along sentence + word cursor.
  const activeSentenceText = hasQueue ? sentences[currentIndex] : "";
  const activeWords = useMemo(
    () => tokenizeSentence(activeSentenceText),
    [activeSentenceText],
  );
  const activeWordIndex =
    activeWord && player.playing && activeWord.sentence === currentIndex
      ? activeWord.wordIndex
      : -1;
  let wordCursor = -1;

  if (!open) return null;

  return (
    <div
      data-text-listening-view=""
      className="fixed inset-0 z-[70] flex flex-col bg-black"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top))]">
        <button
          type="button"
          data-listening-back=""
          onClick={onClose}
          aria-label="Back to reading"
          title="Back to the exact page & sentence you were on"
          className="icon-button h-9 w-9 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <ChevronLeftIcon className="h-4 w-4" />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-title text-[13px] font-semibold text-white">
            {title}
          </h2>
          {subtitle && (
            <p className="truncate font-mono text-[9px] tabular-nums text-white/40">
              {subtitle}
            </p>
          )}
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshDisabled}
            className="shrink-0 rounded-full border border-line px-2.5 py-1 font-label text-[10px] text-white/65 transition hover:border-accent/50 hover:text-white disabled:opacity-40 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {refreshLabel ?? "Refresh"}
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="icon-button h-9 w-9 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <XIcon className="h-4 w-4" />
        </button>
      </header>

      <div
        data-listening-body=""
        className="hide-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain touch-pan-y"
      >
        {children}
      </div>

      {/* Word + sentence highlighted read-along cursor. */}
      <div
        data-read-along=""
        className="shrink-0 border-t border-line px-4 py-2"
      >
        <p className="line-clamp-2 text-[12px] leading-5 text-white/70">
          {hasQueue ? (
            activeWords.map((part, partIndex) => {
              if (part.type === "space") {
                return <span key={`space-${partIndex}`}>{part.text}</span>;
              }
              wordCursor += 1;
              const speaking = wordCursor === activeWordIndex;
              return (
                <span
                  key={`word-${partIndex}`}
                  data-word-index={wordCursor}
                  className={
                    speaking ? "reader-word is-speaking" : "reader-word"
                  }
                >
                  {part.text}
                </span>
              );
            })
          ) : (
            <span className="text-white/35">
              Press Listen to start the read-along cursor.
            </span>
          )}
        </p>
      </div>

      {/* Transport: scrubber + clocks, voice, speed band, play/pause. */}
      <footer className="shrink-0 border-t border-line bg-black/95 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2">
        <div className="flex items-center gap-2">
          <span
            data-listening-elapsed=""
            className="shrink-0 font-mono text-[10px] tabular-nums text-white/55"
          >
            {formatClock(elapsedSeconds)}
          </span>
          <div
            ref={barRef}
            role="slider"
            tabIndex={hasQueue ? 0 : -1}
            aria-label="Listening position"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(fraction * 100)}
            aria-valuetext={`${formatClock(elapsedSeconds)} of ${formatClock(totalDisplay)}`}
            aria-disabled={!hasQueue}
            onPointerDown={handleBarPointerDown}
            onPointerMove={handleBarPointerMove}
            onPointerUp={handleBarPointerUp}
            onPointerCancel={() => setDragFraction(null)}
            onKeyDown={handleBarKeyDown}
            className="group relative flex h-6 min-w-0 flex-1 cursor-pointer touch-none select-none items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-variant/60">
              <div
                className="h-full w-full rounded-full bg-accent"
                style={{
                  transform: `scaleX(${fraction})`,
                  transformOrigin: "left",
                }}
              />
            </div>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/40 bg-accent opacity-80 transition group-hover:opacity-100"
              style={{ left: `${fraction * 100}%` }}
            />
          </div>
          <span
            data-listening-total=""
            className="shrink-0 font-mono text-[10px] tabular-nums text-white/55"
          >
            {formatClock(totalDisplay)}
          </span>
        </div>

        <div className="mt-1.5 flex items-center justify-between gap-2">
          <VoicePicker
            selectedId={player.voiceId}
            onSelect={player.setVoiceId}
            className="shrink-0"
          />
          <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
            <input
              type="range"
              min={SPEED_MIN}
              max={SPEED_MAX}
              step={0.05}
              value={Math.min(Math.max(player.rate, SPEED_MIN), SPEED_MAX)}
              onChange={(event) => player.setRate(Number(event.target.value))}
              className="h-5 w-full accent-accent"
              aria-label={`Playback speed ${player.rate.toFixed(2)} times`}
            />
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-white/70">
              {player.rate.toFixed(2)}x
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {onListen && (
              <button
                type="button"
                onClick={onListen}
                className="inline-flex min-h-9 items-center rounded-full border border-accent/40 bg-accent/10 px-3 py-1.5 font-label text-[11px] font-semibold text-accent transition hover:bg-accent/20 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {listenLabel}
              </button>
            )}
            <button
              type="button"
              onClick={() => player.toggle()}
              disabled={!hasQueue && !player.playing}
              aria-label={player.playing ? "Pause" : "Play"}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent text-white transition hover:bg-accent-strong disabled:opacity-50 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {player.playing ? (
                <PauseIcon className="h-5 w-5" />
              ) : (
                <PlayIcon className="ml-0.5 h-5 w-5" />
              )}
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}