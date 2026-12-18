"use client";

import { HeadphonesIcon, SparklesIcon, XIcon } from "@/components/icons";
import { CompanionChatPanel } from "@/components/companion-drawer";
import { RecapBody } from "@/components/recap-panel";
import type { Recap } from "@/lib/types";

export type StudyTab = "recap" | "companion";

interface StudyDrawerProps {
  open: boolean;
  variant: "sidebar" | "sheet";
  tab: StudyTab;
  onTabChange: (tab: StudyTab) => void;
  onClose: () => void;
  /** Grounded recap state, anchored to the current timeline position. */
  recap: Recap | null;
  recapLoading: boolean;
  recapError: string | null;
  onRefreshRecap: () => void;
  onPlayRecap: () => void;
  /** Companion chat grounding. */
  documentId: string;
  title: string;
  voiceId: string;
}

const TABS: Array<{ id: StudyTab; label: string; icon: typeof SparklesIcon }> = [
  { id: "recap", label: "Recap", icon: HeadphonesIcon },
  { id: "companion", label: "Companion", icon: SparklesIcon },
];

/**
 * Unified study assistant: tabbed Recap + Companion chat. Renders as a fixed
 * right-hand sidebar on desktop (three-zone reading studio) and as a bottom
 * sheet on mobile, keeping Q&A grounded in the active document without
 * obscuring the reading column.
 */
export function StudyDrawer({
  open,
  variant,
  tab,
  onTabChange,
  onClose,
  recap,
  recapLoading,
  recapError,
  onRefreshRecap,
  onPlayRecap,
  documentId,
  title,
  voiceId,
}: StudyDrawerProps) {
  if (!open) return null;

  const isSidebar = variant === "sidebar";

  const tabs = (
    <div
      role="tablist"
      aria-label="Study Assistant panels"
      className="flex items-center gap-1 border-b border-line px-3"
    >
      {TABS.map((entry) => {
        const active = tab === entry.id;
        const Icon = entry.icon;
        return (
          <button
            key={entry.id}
            role="tab"
            type="button"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 font-label text-label-lg transition-colors duration-state-change ${
              active
                ? "border-accent text-accent"
                : "border-transparent text-white/50 hover:text-white"
            }`}
            onClick={() => onTabChange(entry.id)}
          >
            <Icon className="h-4 w-4" />
            {entry.label}
          </button>
        );
      })}
      <button
        type="button"
        className="icon-button ml-auto h-8 w-8"
        aria-label="Close study assistant"
        onClick={onClose}
      >
        <XIcon className="h-3.5 w-3.5" />
      </button>
    </div>
  );

  const panels = (
    <div className="flex min-h-0 flex-1 flex-col">
      {tab === "recap" ? (
        <>
          <div className="px-4 pt-3">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface-low px-3 py-2">
              <span className="font-mono text-mono-sm tabular-nums text-ochre">
                {recap ? `Up to page ${recap.to_page}` : "Grounded recap"}
              </span>
              <button
                type="button"
                className="inline-flex items-center gap-1 font-label text-label-sm text-accent hover:underline disabled:opacity-50"
                onClick={onRefreshRecap}
                disabled={recapLoading}
              >
                {recapLoading ? "Refreshing…" : "Refresh recap"}
              </button>
            </div>
          </div>
          <RecapBody loading={recapLoading} recap={recap} error={recapError} />
          {recap && (
            <div className="safe-bottom border-t border-line px-4 py-3">
              <button type="button" className="btn-primary w-full rounded-full" onClick={onPlayRecap}>
                <HeadphonesIcon className="h-4 w-4" />
                Listen to recap
              </button>
            </div>
          )}
        </>
      ) : (
        <CompanionChatPanel documentId={documentId} title={title} voiceId={voiceId} />
      )}
    </div>
  );

  if (isSidebar) {
    return (
      <aside
        aria-label="Study Assistant: Recap and Companion Chat"
        data-study-panel={variant}
        className="fixed bottom-0 right-0 top-0 z-40 hidden w-[340px] flex-col border-l border-line bg-black/95 backdrop-blur lg:flex"
      >
        <div className="flex items-center gap-2 px-4 pb-1 pt-4">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-accent/40 bg-accent/10 text-accent">
            <SparklesIcon className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h2 className="truncate font-title text-title-md text-white">Study Assistant</h2>
            <p className="truncate font-label text-label-sm text-white/40">
              Grounded in this document
            </p>
          </div>
        </div>
        {tabs}
        {panels}
      </aside>
    );
  }

  return (
    <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Study Assistant">
      <button
        type="button"
        aria-label="Close study assistant"
        className="absolute inset-0 bg-black/80 backdrop-blur-sm"
        onClick={onClose}
      />
      <section
        data-study-panel={variant}
        className="absolute inset-x-0 bottom-0 mx-auto flex max-h-[85vh] w-full max-w-xl animate-slide-up flex-col overflow-hidden rounded-t-3xl border border-line bg-black"
      >
        <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-white/20" aria-hidden="true" />
        {tabs}
        {panels}
      </section>
    </div>
  );
}
