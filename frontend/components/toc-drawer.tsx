"use client";

import { ListIcon, XIcon } from "@/components/icons";
import { formatReadingClock } from "@/lib/reading-time";
import { formatListeningDuration } from "@/lib/timeline";
import type { TocEntry } from "@/lib/types";

export function TocDrawer({
  open,
  entries,
  currentPage,
  pageStartSeconds = {},
  totalSeconds = 0,
  onClose,
  onSelect,
}: {
  open: boolean;
  entries: TocEntry[];
  currentPage: number;
  /** Speed-adjusted start clock (seconds) keyed by document page number. */
  pageStartSeconds?: Record<number, number>;
  /** Whole-document duration (seconds) at the current speed. */
  totalSeconds?: number;
  onClose: () => void;
  onSelect: (page: number) => void;
}) {
  return (
    <div
      className={`fixed inset-0 z-50 ${open ? "pointer-events-auto" : "pointer-events-none"}`}
      aria-hidden={!open}
    >
      <button
        type="button"
        aria-label="Close table of contents"
        onClick={onClose}
        className={`absolute inset-0 bg-black/70 backdrop-blur-sm transition-opacity ${
          open ? "opacity-100" : "opacity-0"
        }`}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Table of contents"
        className={`absolute inset-y-0 right-0 flex w-full max-w-sm flex-col border-l border-line bg-black transition-transform duration-300 ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
      >
        <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-accent/40 bg-accent/10 text-accent">
              <ListIcon className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Contents</h2>
              <p className="text-[11px] text-white/40">
                {entries.length} chapters
                {totalSeconds > 0
                  ? ` · ${formatListeningDuration(totalSeconds)} at current speed`
                  : ""}
              </p>
            </div>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            <XIcon className="h-4 w-4" />
          </button>
        </header>

        <nav className="hide-scrollbar flex-1 overflow-y-auto py-2">
          {entries.length === 0 && (
            <p className="px-4 py-6 text-xs text-white/50">
              This document has no embedded outline. Use the page controls instead.
            </p>
          )}
          {entries.map((entry, index) => {
            const active = entry.page === currentPage;
            const startSeconds = pageStartSeconds[entry.page];
            return (
              <button
                key={`${entry.page}-${index}`}
                type="button"
                onClick={() => {
                  onSelect(entry.page);
                  onClose();
                }}
                className={`flex w-full items-start gap-3 border-l-2 px-4 py-2.5 text-left transition ${
                  active
                    ? "border-l-accent bg-accent/10 text-white"
                    : "border-l-transparent text-white/70 hover:bg-white/[0.04] hover:text-white"
                }`}
                style={{ paddingLeft: `${16 + (Math.max(entry.level, 1) - 1) * 16}px` }}
              >
                <span className="mt-0.5 w-7 shrink-0 text-[10px] tabular-nums text-white/35">
                  {entry.page}
                </span>
                <span className="min-w-0 flex-1 truncate text-xs">{entry.title}</span>
                {typeof startSeconds === "number" && (
                  <span className="mt-0.5 shrink-0 font-mono text-[10px] tabular-nums text-white/35">
                    {formatReadingClock(startSeconds)}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </aside>
    </div>
  );
}
