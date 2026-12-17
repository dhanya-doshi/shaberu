"use client";

import { useEffect } from "react";

import { ListIcon, XIcon } from "@/components/icons";
import { QueuePanel } from "@/components/queue-panel";
import { usePlayback } from "@/components/playback-provider";

/**
 * Quick queue drawer kept for reader/card shortcuts. The full Queue tab lives
 * on the home screen; both use the same drag/swipe panel.
 */
export function PlaybackQueueDrawer() {
  const player = usePlayback();
  const open = player.queueOpen;

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") player.closeQueue();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, player]);

  return (
    <div
      className={`fixed inset-0 z-[70] ${open ? "pointer-events-auto" : "pointer-events-none"}`}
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
              {player.queue.length} {player.queue.length === 1 ? "item" : "items"}
            </span>
          </div>
          <div className="flex items-center gap-1">
            {player.queue.length > 0 && (
              <button
                type="button"
                onClick={() => player.clearQueue()}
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
          <QueuePanel />
        </div>
      </aside>
    </div>
  );
}
