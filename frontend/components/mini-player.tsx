"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import {
  ListIcon,
  NextSentenceIcon,
  PauseIcon,
  PlayIcon,
  PreviousSentenceIcon,
  SpeedIcon,
  XIcon,
} from "@/components/icons";
import { usePlayback } from "@/components/playback-provider";
import { SleepTimerButton } from "@/components/sleep-timer-control";
import { SpeedPopover } from "@/components/speed-control";
import { formatPlaybackPosition } from "@/lib/playback";

/**
 * Persistent player shown on every page except the full reader.
 *
 * The reader renders its own richer controls; everywhere else this dock keeps
 * playback visible and lets the listener jump back into the book at the exact
 * page and sentence that is currently being spoken.
 */
export function MiniPlayer() {
  const player = usePlayback();
  const pathname = usePathname();
  const [speedOpen, setSpeedOpen] = useState(false);
  const container = useRef<HTMLDivElement | null>(null);

  const activeDocument = player.activeDocument;
  const visible =
    Boolean(activeDocument || player.label) && !pathname?.startsWith("/read/");

  useEffect(() => {
    if (!speedOpen) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      if (
        container.current &&
        event.target instanceof Node &&
        !container.current.contains(event.target)
      ) {
        setSpeedOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSpeedOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [speedOpen]);

  // Reset the popover whenever playback disappears.
  useEffect(() => {
    if (!visible) setSpeedOpen(false);
  }, [visible]);

  if (!visible) return null;

  const title = activeDocument?.title ?? player.label ?? "Now playing";
  const position = player.hasQueue
    ? formatPlaybackPosition(player.currentPage, player.currentSentenceIndex)
    : "Narration";
  const readerHref =
    activeDocument?.id
      ? `/read/${encodeURIComponent(activeDocument.id)}?page=${Math.max(
          player.currentPage,
          1,
        )}&sentence=${Math.max(player.currentSentenceIndex, 0)}`
      : null;

  const info = (
    <div className="min-w-0 flex-1 text-left">
      <p className="truncate text-sm font-semibold text-white">{title}</p>
      <p className="mt-0.5 truncate text-[11px] uppercase tracking-[0.14em] text-white/45">
        {position}
      </p>
    </div>
  );

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div
        ref={container}
        className="pointer-events-auto relative w-full max-w-2xl rounded-2xl border border-line bg-black/95 px-3 py-2.5 shadow-2xl backdrop-blur"
        role="region"
        aria-label="Mini player"
      >
        {speedOpen && (
          <SpeedPopover
            rate={player.rate}
            onChange={player.setRate}
            className="absolute bottom-full right-0 mb-2 w-64"
          />
        )}

        <div className="flex items-center gap-2">
          {readerHref ? (
            <Link
              href={readerHref}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              aria-label={`Open ${title} at ${position}`}
            >
              {info}
            </Link>
          ) : (
            info
          )}

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              className="icon-button h-9 w-9"
              aria-label="Previous sentence"
              disabled={!player.hasQueue}
              onClick={() => player.previousSentence()}
            >
              <PreviousSentenceIcon className="h-5 w-5" />
            </button>

            <button
              type="button"
              className="icon-button h-10 w-10"
              aria-label={player.playing ? "Pause" : "Play"}
              disabled={player.loading}
              onClick={() => player.toggle()}
            >
              {player.playing ? (
                <PauseIcon className="h-5 w-5" />
              ) : (
                <PlayIcon className="h-5 w-5" />
              )}
            </button>

            <button
              type="button"
              className="icon-button h-9 w-9"
              aria-label="Next sentence"
              disabled={!player.hasQueue}
              onClick={() => player.nextSentence()}
            >
              <NextSentenceIcon className="h-5 w-5" />
            </button>

            <button
              type="button"
              className="icon-button h-9 w-9"
              aria-label={`Playback speed ${player.rate.toFixed(1)} times`}
              aria-expanded={speedOpen}
              onClick={() => setSpeedOpen((open) => !open)}
            >
              <span className="flex items-center gap-0.5 text-[11px] font-semibold">
                <SpeedIcon className="h-4 w-4 text-white/50" />
                {player.rate.toFixed(1)}x
              </span>
            </button>

            <SleepTimerButton className="shrink-0" />

            <button
              type="button"
              className="icon-button relative h-9 w-9"
              aria-label={`Open playback queue (${player.queue.length})`}
              title="Playback queue"
              onClick={() => player.openQueue()}
            >
              <ListIcon className="h-4 w-4" />
              {player.queue.length > 0 && (
                <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[9px] font-bold text-white">
                  {player.queue.length}
                </span>
              )}
            </button>

            <button
              type="button"
              className="icon-button h-9 w-9"
              aria-label="Stop playback"
              onClick={() => player.stop()}
            >
              <XIcon className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
