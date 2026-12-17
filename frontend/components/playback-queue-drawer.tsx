"use client";

import { useEffect, useState } from "react";

import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ListIcon,
  PlayIcon,
  TrashIcon,
  XIcon,
} from "@/components/icons";
import { usePlayback } from "@/components/playback-provider";
import { errorMessage } from "@/lib/api";

function sourceLabel(sourceType: string | undefined): string {
  if (!sourceType) return "TEXT";
  if (sourceType === "pdf") return "PDF";
  if (sourceType === "url") return "ARTICLE";
  if (sourceType === "docx") return "WORD";
  if (sourceType === "txt") return "TEXT";
  return sourceType.toUpperCase();
}

export function PlaybackQueueDrawer() {
  const player = usePlayback();
  const [error, setError] = useState<string | null>(null);
  const [startingId, setStartingId] = useState<string | null>(null);

  useEffect(() => {
    if (!player.queueOpen) {
      setError(null);
      setStartingId(null);
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") player.closeQueue();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [player]);

  const open = player.queueOpen;

  const startEntry = async (entryId: string) => {
    if (startingId) return;
    setStartingId(entryId);
    setError(null);
    try {
      await player.playQueueEntry(entryId);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setStartingId(null);
    }
  };

  return (
    <div
      className={`fixed inset-0 z-[70] ${
        open ? "pointer-events-auto" : "pointer-events-none"
      }`}
      aria-hidden={!open}
    >
      <button
        type="button"
        aria-label="Close playback queue"
        onClick={player.closeQueue}
        tabIndex={open ? 0 : -1}
        className={`absolute inset-0 bg-black/70 backdrop-blur-sm transition-opacity ${
          open ? "opacity-100" : "opacity-0"
        }`}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Playback Queue"
        className={`absolute inset-y-0 right-0 flex w-full max-w-md flex-col border-l border-line bg-black shadow-2xl transition-transform duration-300 ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
      >
        <header className="flex items-center justify-between border-b border-line px-4 py-3">
          <div className="flex items-center gap-2">
            <ListIcon className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-semibold">Playback Queue</h2>
            <span className="text-[10px] text-white/35">
              {player.queue.length}{" "}
              {player.queue.length === 1 ? "item" : "items"}
            </span>
          </div>
          <div className="flex items-center gap-1">
            {player.queue.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  player.clearQueue();
                  setError(null);
                }}
                className="rounded-lg px-2 py-1 text-[11px] text-white/45 transition hover:bg-white/5 hover:text-white"
              >
                Clear
              </button>
            )}
            <button
              type="button"
              className="icon-button h-9 w-9"
              aria-label="Close playback queue"
              onClick={player.closeQueue}
            >
              <XIcon className="h-4 w-4" />
            </button>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-4 py-4">
          <p className="mb-3 text-[11px] leading-relaxed text-white/40">
            Queued documents and pasted text play one after another. Drag-free
            reorder controls move items up or down; finished items advance
            automatically.
          </p>

          {error && (
            <p className="mb-3 rounded-xl border border-red-400/30 bg-red-400/10 px-3 py-2 text-[11px] text-red-200">
              {error}
            </p>
          )}

          {player.queue.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line px-4 py-12 text-center">
              <ListIcon className="h-6 w-6 text-white/25" />
              <p className="mt-3 text-sm font-medium text-white/70">
                Your queue is empty.
              </p>
              <p className="mt-1 max-w-xs text-[11px] leading-relaxed text-white/40">
                Use “Add to Queue” on any document card or inside a reader’s
                More menu.
              </p>
            </div>
          ) : (
            <ol className="space-y-2">
              {player.queue.map((entry, index) => {
                const active = player.activeQueueEntryId === entry.id;
                const starting = startingId === entry.id;
                return (
                  <li
                    key={entry.id}
                    className={`rounded-xl border p-3 transition ${
                      active
                        ? "border-accent/70 bg-accent/10"
                        : "border-line bg-white/[0.02]"
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <button
                        type="button"
                        onClick={() => void startEntry(entry.id)}
                        aria-label={`Play ${entry.title}`}
                        disabled={Boolean(startingId)}
                        className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition ${
                          active
                            ? "bg-accent text-white shadow-glow"
                            : "border border-line text-white/65 hover:border-accent/60 hover:text-accent"
                        } disabled:opacity-50`}
                      >
                        {starting ? (
                          <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                        ) : (
                          <PlayIcon className="ml-0.5 h-4 w-4" />
                        )}
                      </button>

                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-semibold text-white/90">
                          {entry.title}
                        </p>
                        <p className="mt-1 flex items-center gap-1.5 text-[10px] uppercase tracking-[0.14em] text-white/35">
                          <span>{sourceLabel(entry.sourceType)}</span>
                          {active && (
                            <span className="normal-case tracking-normal text-accent">
                              · {player.playing ? "Now playing" : "Current item"}
                            </span>
                          )}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          className="icon-button h-8 w-8"
                          aria-label={`Move ${entry.title} up`}
                          disabled={index === 0}
                          onClick={() => player.moveQueueItem(entry.id, -1)}
                        >
                          <ChevronLeftIcon className="h-3.5 w-3.5 rotate-90" />
                        </button>
                        <button
                          type="button"
                          className="icon-button h-8 w-8"
                          aria-label={`Move ${entry.title} down`}
                          disabled={index === player.queue.length - 1}
                          onClick={() => player.moveQueueItem(entry.id, 1)}
                        >
                          <ChevronRightIcon className="h-3.5 w-3.5 rotate-90" />
                        </button>
                        <button
                          type="button"
                          className="icon-button h-8 w-8"
                          aria-label={`Remove ${entry.title} from queue`}
                          onClick={() => player.removeFromQueue(entry.id)}
                        >
                          <TrashIcon className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </aside>
    </div>
  );
}
