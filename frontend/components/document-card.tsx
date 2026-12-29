"use client";

import Link from "next/link";
import { memo, useEffect, useRef, useState, type FormEvent } from "react";

import { DocumentCover } from "@/components/document-cover";
import { HoldToConfirmButton } from "@/components/hold-to-confirm-button";
import { CheckIcon, DownloadIcon, ListIcon, XIcon } from "@/components/icons";
import { PrepareChapterModal } from "@/components/prepare-chapter-modal";
import { usePlayback } from "@/components/playback-provider";
import { errorMessage } from "@/lib/api";
import { durationSecondsFromWords } from "@/lib/reading-time";
import { readingModeLabel, type ReadingMode } from "@/lib/reading-modes";
import { formatListeningDuration } from "@/lib/timeline";
import type { DocumentSummary } from "@/lib/types";

function formatShort(source: string): string {
  if (source === "pdf") return "PDF";
  if (source === "docx") return "DOC";
  if (source === "url") return "WEB";
  if (source === "txt") return "TXT";
  return String(source || "TXT").slice(0, 4).toUpperCase();
}

/**
 * Compact mini-document tile for non-PDF sources. Shows the first extracted
 * heading (DOCX Heading 1 / Markdown `#`) or falls back to the title, styled
 * like a small sheet of paper so the library grid never dominates the page.
 */
function MiniDocumentGlyph({
  label,
  sourceType,
}: {
  label: string;
  sourceType: string;
}) {
  return (
    <div className="mini-doc-glyph" aria-hidden="true">
      <span className="mini-doc-format">{formatShort(sourceType)}</span>
      <span className="mini-doc-title line-clamp-4">{label}</span>
      <span className="mini-doc-lines">
        <span />
        <span />
        <span />
      </span>
    </div>
  );
}

interface DocumentCardProps {
  document: DocumentSummary;
  mode?: ReadingMode | null;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onSetMode: (id: string, mode: ReadingMode | null) => void;
}

/**
 * Icon-sized library tile: a compact cover (PDF page 1) or mini-document
 * glyph (text sources), a one-to-two-line label, and hover/card actions.
 * Deliberately small so the grid stays a calm shelf instead of a wall of cards.
 */
function DocumentCardBase({
  document,
  mode = null,
  onRename,
  onDelete,
  onSetMode,
}: DocumentCardProps) {
  const player = usePlayback();
  const [menuOpen, setMenuOpen] = useState(false);
  // Batch 17: phone-specific "Prepare chapter before opening" entry.
  const [prepareOpen, setPrepareOpen] = useState(false);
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
  const isPdf = document.source_type === "pdf";
  const glyphLabel = (document.first_heading ?? "").trim() || document.title;
  // Dynamic duration badge: word count at the listener's current speed.
  const durationLabel =
    (document.word_count ?? 0) > 0
      ? formatListeningDuration(
          durationSecondsFromWords(document.word_count ?? 0, player.rate),
        )
      : null;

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
    <article className="document-tile group relative">
      <div className="relative">
        <Link
          href={readHref}
          className="document-tile-cover focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          aria-label={`Open ${document.title}`}
        >
          {isPdf ? (
            <DocumentCover
              document={document}
              pdfUrl={docId ? `/api/documents/${docId}/file` : null}
              durationLabel={durationLabel}
              className="document-cover"
            />
          ) : (
            <MiniDocumentGlyph label={glyphLabel} sourceType={document.source_type} />
          )}
          {mode && (
            <span className="document-tile-mode" title={readingModeLabel(mode)}>
              {mode === "fiction" ? "F" : "N"}
            </span>
          )}
        </Link>

        <div className="document-tile-actions">
          {/* Batch 17 (mobile <768px only): prepare the chapter audio BEFORE
              opening the PDF — cloud worker when connected, resumable local
              IndexedDB pre-renderer otherwise. Desktop stays uncluttered
              (the subtle link lives in the reader sheet's Audio tab). */}
          <button
            type="button"
            className="document-card-action md:hidden"
            aria-label={`Prepare chapter before opening ${document.title}`}
            title="Prepare chapter before opening"
            disabled={!docId}
            onClick={() => {
              setMenuOpen(false);
              setPrepareOpen(true);
            }}
          >
            <DownloadIcon className="h-3 w-3" />
          </button>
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
            {queued ? <CheckIcon className="h-3 w-3" /> : <ListIcon className="h-3 w-3" />}
          </button>
          <div ref={menuRef} className="relative">
            <button
              type="button"
              className="document-card-action text-base leading-none"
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

      <Link
        href={readHref}
        className="document-tile-label focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        title={document.title}
      >
        <span className="line-clamp-2">{document.title}</span>
      </Link>

      {/* Tiny mono metadata tag (PDF · 533 PGS). Hidden by default; the
          Editorial themes reveal it as a crisp uppercase spec line. Purely
          decorative, so it never affects the other themes or behavior. */}
      <span className="document-tile-meta" aria-hidden="true">
        {formatShort(document.source_type)}
        {document.total_pages ? ` · ${document.total_pages} PGS` : ""}
        {durationLabel ? ` · ${durationLabel}` : ""}
      </span>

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

      {docId && (
        <PrepareChapterModal
          open={prepareOpen}
          onClose={() => setPrepareOpen(false)}
          bookId={docId}
          title={document.title}
          totalPages={document.total_pages ?? 1}
        />
      )}
    </article>
  );
}

/**
 * Memoized so an unrelated LibraryPage re-render (tab switch, notice, usage
 * dashboard, progress bookkeeping) does not re-render every tile. The
 * `document` object identity and the callback props are stable between data
 * refreshes, so tiles skip re-rendering while the library is idle.
 */
export const DocumentCard = memo(DocumentCardBase);
