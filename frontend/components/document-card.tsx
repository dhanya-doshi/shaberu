"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { DocumentCover } from "@/components/document-cover";
import { HoldToConfirmButton } from "@/components/hold-to-confirm-button";
import { CheckIcon, ListIcon, XIcon } from "@/components/icons";
import { usePlayback } from "@/components/playback-provider";
import { errorMessage } from "@/lib/api";
import type { DocumentSummary } from "@/lib/types";

const LISTENING_WORDS_PER_MINUTE = 200;

function sourceLabel(source: string): string {
  if (source === "pdf") return "PDF";
  if (source === "url") return "Article";
  if (source === "docx") return "Word";
  if (source === "txt") return "Text";
  return source.toUpperCase();
}

function metaLabel(document: DocumentSummary): string {
  const words = document.word_count ?? 0;
  if (words > 0) {
    const minutes = Math.max(1, Math.round(words / LISTENING_WORDS_PER_MINUTE));
    return `${words.toLocaleString()} words · ~${minutes} min`;
  }
  return `${document.total_pages || 0} page${(document.total_pages || 0) === 1 ? "" : "s"}`;
}

interface DocumentCardProps {
  document: DocumentSummary;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

export function DocumentCard({ document, onRename, onDelete }: DocumentCardProps) {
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
        <Link href={readHref} className="min-w-0 hover:text-accent">
          <h3 className="line-clamp-2 text-sm font-semibold leading-snug tracking-tight">
            {document.title}
          </h3>
          <p className="mt-1 truncate text-[10px] uppercase tracking-[0.14em] text-white/35">
            {metaLabel(document)}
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
