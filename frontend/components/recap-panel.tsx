"use client";

import { HeadphonesIcon, XIcon } from "@/components/icons";
import type { Recap } from "@/lib/types";

function cleanInline(text: string): string {
  return text.replace(/\*\*(.*?)\*\*/g, "$1").replace(/[*_`]/g, "");
}

function MarkdownView({ markdown }: { markdown: string }) {
  return (
    <div className="space-y-1.5">
      {markdown.split("\n").map((line, index) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={index} className="h-2" />;
        if (trimmed.startsWith("#")) {
          return (
            <h3
              key={index}
              className="pt-3 text-[11px] font-semibold uppercase tracking-[0.18em] text-accent"
            >
              {cleanInline(trimmed.replace(/^#+\s*/, ""))}
            </h3>
          );
        }
        if (/^[-*]\s+/.test(trimmed)) {
          return (
            <p key={index} className="pl-3 text-sm leading-6 text-white/75">
              <span className="mr-2 text-accent">•</span>
              {cleanInline(trimmed.replace(/^[-*]\s+/, ""))}
            </p>
          );
        }
        return (
          <p key={index} className="text-sm leading-6 text-white/75">
            {cleanInline(trimmed)}
          </p>
        );
      })}
    </div>
  );
}

/**
 * The grounded recap body, shared by the standalone modal and the tabbed
 * Study drawer. Anchored to the reader's current timeline position with
 * retrieved chunk citations.
 */
export function RecapBody({
  loading,
  recap,
  error,
}: {
  loading: boolean;
  recap: Recap | null;
  error: string | null;
}) {
  return (
    <div className="hide-scrollbar flex-1 overflow-y-auto px-4 py-4">
      {loading && (
        <div className="space-y-3 py-6">
          {[0, 1, 2, 3].map((key) => (
            <div
              key={key}
              className="h-4 animate-pulse rounded bg-white/[0.04]"
              style={{ width: `${90 - key * 12}%` }}
            />
          ))}
          <p className="pt-2 text-xs text-white/40">Reading up to your bookmark…</p>
        </div>
      )}

      {error && <p className="py-4 text-sm text-white/60">{error}</p>}

      {!loading && !error && recap && <MarkdownView markdown={recap.markdown} />}
    </div>
  );
}

export function RecapPanel({
  open,
  loading,
  recap,
  error,
  onClose,
  onPlay,
}: {
  open: boolean;
  loading: boolean;
  recap: Recap | null;
  error: string | null;
  onClose: () => void;
  onPlay: () => void;
}) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <button
        type="button"
        aria-label="Close recap"
        className="absolute inset-0 bg-black/85 backdrop-blur-sm"
        onClick={onClose}
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Recap"
        className="relative z-10 flex max-h-[88vh] w-full max-w-xl animate-slide-up flex-col overflow-hidden rounded-t-3xl border border-line bg-black sm:rounded-3xl"
      >
        <header className="flex items-center justify-between gap-4 border-b border-line px-5 py-4">
          <div>
            <p className="text-[10px] uppercase tracking-[0.22em] text-accent">Smart recap</p>
            <h2 className="mt-1 text-base font-semibold">
              {recap ? `Pages ${recap.from_page}–${recap.to_page}` : "Building your recap"}
            </h2>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            <XIcon className="h-4 w-4" />
          </button>
        </header>

        <RecapBody loading={loading} recap={recap} error={error} />

        {recap && (
          <footer className="safe-bottom border-t border-line px-5 py-4">
            <button type="button" className="btn-primary w-full" onClick={onPlay}>
              <HeadphonesIcon className="h-4 w-4" />
              Listen to recap
            </button>
          </footer>
        )}
      </section>
    </div>
  );
}
