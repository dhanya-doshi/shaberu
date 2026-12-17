"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";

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

function dateLabel(value: string | null | undefined): string {
  if (!value) return "Just added";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Just added";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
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
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState(document.title);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // Older caches stored ``document_id`` and no ``id``; resolve both so a delete
  // can never be sent to ``/api/documents/`` (which answers with 405).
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
    if (!renameOpen && !deleteOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setRenameOpen(false);
        setDeleteOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [renameOpen, deleteOpen]);

  const openRename = () => {
    setMenuOpen(false);
    setDraftTitle(document.title);
    setDialogError(null);
    setRenameOpen(true);
  };

  const openDelete = () => {
    setMenuOpen(false);
    setDialogError(null);
    setDeleteOpen(true);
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
      setDialogError(
        "This document is missing its storage id. Refresh the library and try again.",
      );
      return;
    }
    setBusy(true);
    setDialogError(null);
    try {
      await onDelete(docId);
      setDeleteOpen(false);
    } catch (cause) {
      setDialogError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="group relative flex h-full min-w-0 flex-col justify-between overflow-visible rounded-2xl border border-line p-4 transition hover:border-accent/60 hover:bg-white/[0.02] sm:p-5">
      <Link
        href={readHref}
        className="absolute inset-0 z-0 rounded-2xl"
        aria-label={`Open ${document.title}`}
      />

      <div className="pointer-events-none relative z-10">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[10px] uppercase tracking-[0.18em] text-white/40">
          <span className="rounded-full border border-line px-2 py-0.5 text-accent">
            {sourceLabel(document.source_type)}
          </span>
          <span>{metaLabel(document)}</span>
        </div>
        <h3 className="mt-3 line-clamp-2 text-base font-semibold leading-snug tracking-tight">
          <Link
            href={readHref}
            className="pointer-events-auto hover:text-accent"
          >
            {document.title}
          </Link>
        </h3>
      </div>

      <div className="pointer-events-none relative z-10 mt-6 flex items-center justify-between text-xs text-white/35">
        <span>{dateLabel(document.created_at)}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className={`pointer-events-auto flex h-11 w-11 items-center justify-center rounded-lg transition hover:bg-white/10 hover:text-white sm:h-8 sm:w-8 ${
              queued ? "text-accent" : "text-white/45"
            }`}
            aria-label={
              queued
                ? `Open playback queue with ${document.title}`
                : `Add ${document.title} to playback queue`
            }
            title={queued ? "In playback queue — open queue" : "Add to Queue"}
            disabled={!docId}
            onClick={addToQueue}
          >
            {queued ? (
              <CheckIcon className="h-3.5 w-3.5" />
            ) : (
              <ListIcon className="h-3.5 w-3.5" />
            )}
          </button>
          <div ref={menuRef} className="pointer-events-auto relative">
            <button
              type="button"
              aria-label={`Actions for ${document.title}`}
              aria-expanded={menuOpen}
              className="flex h-11 w-11 items-center justify-center rounded-lg text-lg leading-none text-white/45 transition hover:bg-white/10 hover:text-white sm:h-8 sm:w-8"
              onClick={() => setMenuOpen((open) => !open)}
            >
              ⋮
            </button>
            {menuOpen && (
              <div className="absolute bottom-9 right-0 w-44 overflow-hidden rounded-xl border border-line bg-black py-1 text-xs shadow-xl">
                <button
                  type="button"
                  className="block min-h-11 w-full px-3 py-3 text-left text-white/75 transition hover:bg-white/5 hover:text-white sm:min-h-0 sm:py-2"
                  onClick={() => {
                    setMenuOpen(false);
                    addToQueue();
                  }}
                >
                  {queued ? "Open Queue" : "Add to Queue"}
                </button>
                <button
                  type="button"
                  className="block min-h-11 w-full px-3 py-3 text-left text-white/75 transition hover:bg-white/5 hover:text-white sm:min-h-0 sm:py-2"
                  onClick={openRename}
                >
                  Rename
                </button>
                <button
                  type="button"
                  className="block min-h-11 w-full px-3 py-3 text-left text-red-300 transition hover:bg-red-400/10 sm:min-h-0 sm:py-2"
                  onClick={openDelete}
                >
                  Delete
                </button>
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

      {deleteOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 backdrop-blur-sm sm:items-center">
          <button
            type="button"
            aria-label="Close delete confirmation"
            className="absolute inset-0 cursor-default"
            onClick={() => setDeleteOpen(false)}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-title"
            className="relative w-full max-w-md rounded-3xl border border-line bg-black p-6 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-4">
              <h2 id="delete-title" className="text-lg font-semibold tracking-tight">
                Delete “{document.title}”?
              </h2>
              <button
                type="button"
                aria-label="Close"
                className="rounded-full p-1 text-white/50 hover:text-white"
                onClick={() => setDeleteOpen(false)}
              >
                <XIcon className="h-5 w-5" />
              </button>
            </div>
            <p className="mt-3 text-sm leading-relaxed text-white/55">
              This removes the document, its pages, reading progress, and chat history.
              This cannot be undone.
            </p>
            {dialogError && <p className="mt-3 text-xs text-red-300">{dialogError}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={() => setDeleteOpen(false)}>
                Keep it
              </button>
              <button
                type="button"
                className="inline-flex items-center justify-center rounded-xl bg-red-500/90 px-4 py-3 text-sm font-semibold text-white transition hover:bg-red-500 disabled:opacity-40"
                onClick={() => void handleDelete()}
                disabled={busy}
              >
                {busy ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}
    </article>
  );
}
