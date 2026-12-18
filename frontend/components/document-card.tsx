"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { DocumentCover } from "@/components/document-cover";
import { HoldToConfirmButton } from "@/components/hold-to-confirm-button";
import { CheckIcon, ListIcon, XIcon } from "@/components/icons";
import { usePlayback } from "@/components/playback-provider";
import { errorMessage } from "@/lib/api";
import { formatListeningDuration } from "@/lib/timeline";
import { readingModeLabel, type ReadingMode } from "@/lib/reading-modes";
import type { DocumentSummary, Progress } from "@/lib/types";

const LISTENING_WORDS_PER_MINUTE = 200;

function sourceLabel(source: string): string {
  if (source === "pdf") return "PDF";
  if (source === "url") return "Article";
  if (source === "docx") return "Word";
  if (source === "txt") return "Text";
  return source.toUpperCase();
}

/** Estimated remaining listening seconds for the unread share of a document. */
function remainingSeconds(
  document: DocumentSummary,
  progress: Progress | null,
  rate: number,
): number {
  const words = document.word_count ?? 0;
  if (words <= 0) return 0;
  const pages = Math.max(document.total_pages || 1, 1);
  const readFraction = progress
    ? Math.min(Math.max(progress.current_page / pages, 0), 1)
    : 0;
  const speed = Number(rate) > 0 ? Number(rate) : 1;
  const remainingWords = words * (1 - readFraction);
  return Math.round((remainingWords / (LISTENING_WORDS_PER_MINUTE * speed)) * 60);
}

function progressPercent(
  document: DocumentSummary,
  progress: Progress | null,
): number | null {
  const pages = Math.max(document.total_pages || 1, 1);
  if (!progress) return null;
  return Math.min(Math.max(Math.round((progress.current_page / pages) * 100), 0), 100);
}

function segmentLabel(
  document: DocumentSummary,
  progress: Progress | null,
): string {
  if (progress && progress.current_page > 0) {
    const pages = Math.max(document.total_pages || 1, 1);
    return `Page ${Math.min(progress.current_page, pages)} of ${pages} · listening position saved`;
  }
  const words = document.word_count ?? 0;
  if (words > 0) {
    const minutes = Math.max(1, Math.round(words / LISTENING_WORDS_PER_MINUTE));
    return `${words.toLocaleString()} words · ~${minutes} min at 1x`;
  }
  const pages = document.total_pages || 0;
  return `${pages} page${pages === 1 ? "" : "s"}`;
}

interface DocumentCardProps {
  document: DocumentSummary;
  mode?: ReadingMode | null;
  progress?: Progress | null;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onSetMode: (id: string, mode: ReadingMode | null) => void;
}

/**
 * Library card capped to four scannable signals per Hick's law: reading-mode
 * badge, format + progress, title + current segment, and listening speed +
 * remaining time with a single primary action.
 */
export function DocumentCard({
  document,
  mode = null,
  progress = null,
  onRename,
  onDelete,
  onSetMode,
}: DocumentCardProps) {
  const player = usePlayback();
  const [menuOpen, setMenuOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState(document.title);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const docId = document.id || document.document_id;
  const readHref = docId ? `/read/${docId}` : "#";
  const queued =
    Boolean(docId) &&
    player.queue.some((entry) => entry.documentId === docId);
  const percent = progressPercent(document, progress);
  const remaining = remainingSeconds(document, progress, player.rate);

  const addToQueue = () => {
    if (!docId) return;
    if (queued) {
      player.openQueue();
      return;
    }
    player.addToQueue({
      documentId: docId,
      title: document.title,
      sourceType: document.source_type,
    });
  };

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.document.addEventListener("mousedown", onPointerDown);
    window.document.addEventListener("touchstart", onPointerDown);
    return () => {
      window.document.removeEventListener("mousedown", onPointerDown);
      window.document.removeEventListener("touchstart", onPointerDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!renameOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setRenameOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [renameOpen]);

  const openRename = () => {
    setMenuOpen(false);
    setDraftTitle(document.title);
    setDialogError(null);
    setRenameOpen(true);
  };

  const handleRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextTitle = draftTitle.trim();
    if (!nextTitle) return;
    if (!docId) {
      setDialogError(
        "This document is missing its storage id. Refresh the library and try again.",
      );
      return;
    }
    setBusy(true);
    setDialogError(null);
    try {
      await onRename(docId, nextTitle);
      setRenameOpen(false);
    } catch (cause) {
      setDialogError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!docId) {
      throw new Error(
        "This document is missing its storage id. Refresh the library and try again.",
      );
    }
    await onDelete(docId);
    setMenuOpen(false);
  };

  const applyMode = (next: ReadingMode | null) => {
    if (!docId) return;
    onSetMode(docId, next);
    setMenuOpen(false);
  };

  return (
    <article className="document-card group relative">
      <Link
        href={readHref}
        className="document-card-cover-link focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        aria-label={`Open ${document.title}`}
      >
        <DocumentCover
          document={document}
          pdfUrl={docId ? `/api/documents/${docId}/pdf` : null}
          className="document-cover"
        />
        <span className="document-cover-badge">{sourceLabel(document.source_type)}</span>
      </Link>

      <div className="document-card-meta">
        <div className="flex items-start justify-between gap-2">
          <Link href={readHref} className="min-w-0">
            <span className="flex flex-wrap items-center gap-1.5">
              <span
                className={`rounded-full border px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] ${
                  mode
                    ? "border-ochre/50 bg-ochre/10 text-ochre"
                    : "border-line text-white/40"
                }`}
              >
                {mode ? readingModeLabel(mode) : "Unclassified"}
              </span>
              <span className="font-mono text-[10px] tabular-nums text-white/40">
                {sourceLabel(document.source_type)}
                {percent !== null ? ` · ${percent}%` : ""}
              </span>
            </span>
            <h3 className="mt-1.5 line-clamp-2 font-headline text-sm font-semibold leading-snug tracking-tight hover:text-accent">
              {document.title}
            </h3>
            <p className="mt-1 truncate text-[10px] text-white/45">
              {segmentLabel(document, progress)}
            </p>
          </Link>

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              className={`document-card-action ${queued ? "text-accent" : ""}`}
              aria-label={
                queued
                  ? `Open playback queue with ${document.title}`
                  : `Add ${document.title} to playback queue`
              }
              title={queued ? "In playback queue — open queue" : "Add to Queue"}
              disabled={!docId}
              onClick={addToQueue}
            >
              {queued ? <CheckIcon className="h-3.5 w-3.5" /> : <ListIcon className="h-3.5 w-3.5" />}
            </button>
            <div ref={menuRef} className="relative">
              <button
                type="button"
                className="document-card-action text-lg leading-none"
                aria-label={`Actions for ${document.title}`}
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((open) => !open)}
              >
                ⋮
              </button>
              {menuOpen && (
                <div className="document-card-menu">
                  <button
                    type="button"
                    className="document-card-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      addToQueue();
                    }}
                  >
                    {queued ? "Open Queue" : "Add to Queue"}
                  </button>
                  {mode !== "fiction" && (
                    <button
                      type="button"
                      className="document-card-menu-item"
                      onClick={() => applyMode("fiction")}
                    >
                      Mark as Fiction
                    </button>
                  )}
                  {mode !== "nonfiction" && (
                    <button
                      type="button"
                      className="document-card-menu-item"
                      onClick={() => applyMode("nonfiction")}
                    >
                      Mark as Non-fiction
                    </button>
                  )}
                  {mode && (
                    <button
                      type="button"
                      className="document-card-menu-item"
                      onClick={() => applyMode(null)}
                    >
                      Clear Mode Badge
                    </button>
                  )}
                  <button
                    type="button"
                    className="document-card-menu-item"
                    onClick={openRename}
                  >
                    Rename
                  </button>
                  <HoldToConfirmButton
                    className="document-card-menu-hold"
                    iconOnly={false}
                    disabled={!docId}
                    onConfirm={() => handleDelete()}
                  />
                  {dialogError && (
                    <p className="px-3 pb-2 text-[10px] text-red-300">{dialogError}</p>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        <footer className="mt-2.5 flex items-center justify-between gap-2 border-t border-line pt-2.5">
          <span className="truncate font-mono text-[10px] tabular-nums text-white/40">
            {player.rate.toFixed(2)}x
            {remaining > 0 ? ` · ${formatListeningDuration(remaining)} left` : ""}
          </span>
          <Link
            href={readHref}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent px-3 py-1 text-[11px] font-semibold transition hover:bg-accent-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Listen
          </Link>
        </footer>
      </div>

      {renameOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 backdrop-blur-sm sm:items-center">
          <button
            type="button"
            aria-label="Close rename"
            className="absolute inset-0 cursor-default"
            onClick={() => setRenameOpen(false)}
          />
          <form
            className="relative w-full max-w-md rounded-3xl border border-line bg-black p-6 shadow-2xl"
            onSubmit={handleRename}
          >
            <div className="flex items-start justify-between gap-4">
              <h2 className="text-lg font-semibold tracking-tight">Rename document</h2>
              <button
                type="button"
                aria-label="Close"
                className="rounded-full p-1 text-white/50 hover:text-white"
                onClick={() => setRenameOpen(false)}
              >
                <XIcon className="h-5 w-5" />
              </button>
            </div>
            <input
              className="input mt-5"
              value={draftTitle}
              maxLength={300}
              autoFocus
              onChange={(event) => setDraftTitle(event.target.value)}
            />
            {dialogError && <p className="mt-3 text-xs text-red-300">{dialogError}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={() => setRenameOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary" disabled={busy || !draftTitle.trim()}>
                {busy ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        </div>
      )}
    </article>
  );
}
