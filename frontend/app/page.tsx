"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { AddContentModal } from "@/components/add-content-modal";
import { AppearanceSettingsModal } from "@/components/appearance-settings";
import { useAppearance } from "@/components/appearance-provider";
import { AuthButton } from "@/components/auth-button";
import { LIBRARY_CHANGED_EVENT } from "@/components/auth-provider";
import { DocumentCard } from "@/components/document-card";
import {
  BookIcon,
  ChartIcon,
  CheckIcon,
  HeadphonesIcon,
  ListIcon,
  PaletteIcon,
  PlusIcon,
} from "@/components/icons";
import { usePlayback } from "@/components/playback-provider";
import { InstallPrompt } from "@/components/install-prompt";
import { ReportIssueButton } from "@/components/report-issue";
import {
  ApiError,
  deleteDocument,
  errorMessage,
  getUsageDashboard,
  listDocuments,
  renameDocument,
} from "@/lib/api";
import {
  aggregateUsageDashboard,
  formatUsageDuration,
  getUsageTimezoneOffsetMinutes,
  readLocalUsageSessions,
} from "@/lib/usage-analytics";
import type { DocumentSummary, UsageDashboard } from "@/lib/types";
import {
  readLibraryCache,
  removeCachedDocument,
  updateCachedDocument,
  upsertCachedDocument,
  writeLibraryCache,
} from "@/lib/library-cache";

function recentDocuments(documents: DocumentSummary[]): DocumentSummary[] {
  return documents
    .filter((document) => Boolean(document.last_opened_at))
    .sort(
      (left, right) =>
        new Date(right.last_opened_at ?? 0).getTime() -
        new Date(left.last_opened_at ?? 0).getTime(),
    )
    .slice(0, 4);
}

export default function LibraryPage() {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [usageDashboard, setUsageDashboard] = useState<UsageDashboard | null>(
    null,
  );
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageError, setUsageError] = useState<string | null>(null);
  const appearance = useAppearance();
  const player = usePlayback();

  const refreshUsage = useCallback(async (docs: DocumentSummary[] = []) => {
    const offset = getUsageTimezoneOffsetMinutes();
    try {
      const dashboard = await getUsageDashboard(offset);
      setUsageDashboard(dashboard);
      setUsageError(null);
    } catch (cause) {
      // Remote analytics unavailable: aggregate the local heartbeat log so
      // the dashboard cards still populate instead of going blank.
      setUsageDashboard(
        aggregateUsageDashboard(readLocalUsageSessions(), {
          documents: docs,
          tzOffsetMinutes: offset,
        }),
      );
      setUsageError(
        `Live usage statistics unavailable (${errorMessage(cause)}). Showing locally recorded activity.`,
      );
    } finally {
      setUsageLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const data = await listDocuments();
      setDocuments(data);
      writeLibraryCache(data);
      setError(null);
      void refreshUsage(data);
    } catch (cause) {
      setError(errorMessage(cause));
      void refreshUsage();
    } finally {
      setLoading(false);
    }
  }, [refreshUsage]);

  useEffect(() => {
    // Paint the last known library immediately, then revalidate silently.
    const cached = readLibraryCache();
    if (cached !== null) {
      setDocuments(cached);
      setLoading(false);
    }
    void refresh();
  }, [refresh]);

  useEffect(() => {
    // Signing in claims guest documents; adding content changes the library.
    const onLibraryChanged = () => void refresh();
    window.addEventListener(LIBRARY_CHANGED_EVENT, onLibraryChanged);
    return () => window.removeEventListener(LIBRARY_CHANGED_EVENT, onLibraryChanged);
  }, [refresh]);

  const handleAdded = useCallback(
    (message: string, document?: DocumentSummary) => {
      // Paint the created row immediately instead of waiting for the refetch,
      // and persist it so a refresh/new tab cannot lose it. The background
      // list still reconciles ids and metadata.
      if (document?.id) {
        setDocuments((current) => [
          document,
          ...current.filter((existing) => existing.id !== document.id),
        ]);
        upsertCachedDocument(document);
      }
      setNotice(message);
      setError(null);
      void refresh();
    },
    [refresh],
  );

  const handleRename = useCallback(
    async (id: string, title: string) => {
      const documentId = (id ?? "").trim();
      if (!documentId) {
        throw new Error(
          "This document is missing its storage id. Refresh the library and try again.",
        );
      }

      let remoteMissing = false;
      try {
        await renameDocument(documentId, title);
      } catch (cause) {
        // A legacy item that only lives in this browser's cache survives a
        // server restart but has no server row. Renaming it should still work
        // locally instead of blocking the user with an error banner.
        if (cause instanceof ApiError && cause.status === 404) {
          remoteMissing = true;
        } else {
          throw cause;
        }
      }

      updateCachedDocument(documentId, { title });
      setDocuments((current) =>
        current.map((document) =>
          document.id === documentId ? { ...document, title } : document,
        ),
      );
      setNotice(
        remoteMissing
          ? `Renamed on this device to “${title}”.`
          : `Renamed to “${title}”.`,
      );
      setError(null);
      // Re-reading the server list would drop a cache-only item, so only
      // revalidate when the rename actually landed on the server.
      if (!remoteMissing) {
        void refresh();
      }
    },
    [refresh],
  );

  const handleDelete = useCallback(
    async (id: string) => {
      const documentId = (id ?? "").trim();
      if (!documentId) {
        throw new Error(
          "This document is missing its storage id. Refresh the library and try again.",
        );
      }

      let alreadyGone = false;
      try {
        await deleteDocument(documentId);
      } catch (cause) {
        // A 404 means the row only existed in this browser's stale cache (for
        // example after a server restart). That is still a successful cleanup,
        // so drop it locally instead of surfacing an error.
        if (cause instanceof ApiError && cause.status === 404) {
          alreadyGone = true;
        } else {
          // Genuine server/network failures (500, 503, timeouts) keep the card
          // and let the menu dialog show the exact ``detail`` message.
          throw cause;
        }
      }

      removeCachedDocument(documentId);
      setDocuments((current) =>
        current.filter((document) => document.id !== documentId),
      );
      setNotice(
        alreadyGone
          ? "Removed a stale document from this device."
          : "Document deleted.",
      );
      setError(null);
      void refresh();
    },
    [refresh],
  );

  const recent = recentDocuments(documents);

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col px-5 pb-24 pt-8 sm:px-8">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-accent/40 bg-accent/10 text-lg font-semibold text-accent">
            喋
          </div>
          <div>
            <p className="text-base font-semibold leading-none tracking-tight">Shaberu</p>
            <p className="mt-1 text-[11px] uppercase tracking-[0.22em] text-white/40">
              喋る · to speak
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-tour="playback-queue"
            className="icon-button relative h-10 w-10"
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
          <Link
            href="/statistics"
            className="icon-button h-10 w-10"
            aria-label="Statistics"
            title="Statistics"
          >
            <ChartIcon className="h-4 w-4" />
          </Link>
          <button
            type="button"
            data-tour="appearance-settings"
            className="icon-button h-10 w-10"
            aria-label="Appearance Settings"
            title={`Theme: ${appearance.settings.theme === "warm" ? "Warm" : "Black & Blue"}`}
            onClick={() => setAppearanceOpen(true)}
          >
            <PaletteIcon className="h-4 w-4" />
          </button>
          <ReportIssueButton compact className="hidden sm:inline-flex" />
          <AuthButton />
          <InstallPrompt compact />
        </div>
      </header>

      <section className="mt-12">
        <p className="text-xs uppercase tracking-[0.28em] text-accent">Your library</p>
        <h1 className="mt-4 max-w-2xl text-4xl font-semibold leading-[1.05] tracking-tight sm:text-5xl">
          Read less.
          <br />
          Remember more.
        </h1>
        <p className="mt-5 max-w-xl text-sm leading-relaxed text-white/60">
          Bring books, notes, documents, and articles into one narrated library with
          lock-screen playback, offline chapters, and an AI companion that remembers
          your place.
        </p>
        <div className="mt-7 flex flex-wrap items-center gap-3">
          <button
            type="button"
            data-tour="add-content"
            className="btn-primary"
            onClick={() => setAddOpen(true)}
          >
            <PlusIcon className="h-4 w-4" />
            Add Content
          </button>
          <Link href="/statistics" className="btn-ghost">
            <ChartIcon className="h-4 w-4" />
            Statistics
          </Link>
          <span className="text-xs text-white/40">
            PDF · Word · text · article URL · pasted text
          </span>
        </div>
      </section>

      {(notice || error) && (
        <div className="mt-6 space-y-2">
          {notice && (
            <p className="rounded-xl border border-accent/30 bg-accent/5 px-4 py-3 text-xs text-accent">
              {notice}
            </p>
          )}
          {error && (
            <p className="rounded-xl border border-line px-4 py-3 text-xs text-white/70">
              {error}{" "}
              <button
                type="button"
                className="text-accent underline-offset-4 hover:underline disabled:opacity-50"
                onClick={() => void refresh()}
              >
                Retry
              </button>
            </p>
          )}
        </div>
      )}

      {usageError && (
        <p className="mt-8 rounded-xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-100/80">
          {usageError}
        </p>
      )}

      <section
        aria-label="Usage overview"
        className="mt-10 grid gap-3 sm:grid-cols-2"
      >
        <article className="rounded-2xl border border-line bg-white/[0.02] p-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">
                Today&apos;s Input vs. Previous Input
              </h2>
              <p className="mt-0.5 text-[11px] text-white/40">
                Documents and words added by day
              </p>
            </div>
            <ChartIcon className="h-4 w-4 shrink-0 text-accent" />
          </div>
          {usageDashboard ? (
            <div className="mt-4 grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 sm:mt-4 sm:grid-cols-2">
              <div className="rounded-xl border border-accent/25 bg-accent/10 px-3 py-2.5">
                <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-accent">
                  Today
                </p>
                <p className="mt-1.5 text-2xl font-semibold leading-none tracking-tight">
                  {usageDashboard.today_input.today.documents}
                </p>
                <p className="mt-1 text-[11px] text-white/50">
                  {usageDashboard.today_input.today.documents === 1
                    ? "document"
                    : "documents"}
                </p>
                <p className="mt-1 text-[11px] text-white/60">
                  {usageDashboard.today_input.today.words.toLocaleString()}{" "}
                  words
                </p>
              </div>
              <div className="rounded-xl border border-line bg-black/40 px-3 py-2.5">
                <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
                  Previous days
                </p>
                <p className="mt-1.5 text-2xl font-semibold leading-none tracking-tight">
                  {usageDashboard.today_input.previous.documents}
                </p>
                <p className="mt-1 text-[11px] text-white/50">
                  {usageDashboard.today_input.previous.documents === 1
                    ? "document"
                    : "documents"}
                </p>
                <p className="mt-1 text-[11px] text-white/60">
                  {usageDashboard.today_input.previous.words.toLocaleString()}{" "}
                  words
                </p>
              </div>
            </div>
          ) : (
            <p className="mt-4 text-xs text-white/40">
              {usageLoading ? "Loading input stats…" : "Input stats unavailable."}
            </p>
          )}
        </article>

        <article
          aria-label="Highlight of the Week"
          className="rounded-2xl border border-line bg-white/[0.02] p-4"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Highlight of the Week</h2>
              <p className="mt-0.5 text-[11px] text-white/40">
                Most listening and reading time over the last 7 days
              </p>
            </div>
            <HeadphonesIcon className="h-4 w-4 shrink-0 text-accent" />
          </div>
          {usageDashboard?.highlight_of_week ? (
            <Link
              href={`/read/${usageDashboard.highlight_of_week.document_id}`}
              className="mt-4 block rounded-xl border border-accent/30 bg-accent/10 px-3 py-3 transition hover:border-accent/60"
            >
              <div className="flex items-start justify-between gap-2">
                <p className="line-clamp-2 text-sm font-semibold leading-snug">
                  {usageDashboard.highlight_of_week.title}
                </p>
                <span className="shrink-0 text-sm font-semibold text-accent">
                  {formatUsageDuration(
                    usageDashboard.highlight_of_week.total_seconds,
                  )}
                </span>
              </div>
              <p className="mt-2 text-[11px] text-white/50">
                Active{" "}
                {formatUsageDuration(
                  usageDashboard.highlight_of_week.active_seconds,
                )}{" "}
                · Passive{" "}
                {formatUsageDuration(
                  usageDashboard.highlight_of_week.passive_seconds,
                )}
              </p>
            </Link>
          ) : (
            <p className="mt-4 rounded-xl border border-dashed border-line px-3 py-4 text-xs text-white/40">
              {usageLoading
                ? "Loading weekly highlight…"
                : usageDashboard
                  ? "No listening or reading time in the last 7 days yet."
                  : "Weekly highlight unavailable."}
            </p>
          )}
        </article>
      </section>

      {recent.length > 0 && (
        <section className="mt-10">
          <div className="flex items-end justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-[0.18em] text-white/50">
              Recently accessed
            </h2>
            <span className="text-xs text-white/30">Pick up where you left off</span>
          </div>
          <ul className="mt-3 flex gap-3 overflow-x-auto pb-2">
            {recent.map((document) => {
              const queued = player.queue.some(
                (entry) => entry.documentId === document.id,
              );
              return (
                <li key={document.id} className="relative shrink-0">
                  <Link
                    href={`/read/${document.id}`}
                    className="flex h-24 w-56 flex-col justify-between rounded-2xl border border-line px-4 py-3 pr-10 transition hover:border-accent/60 hover:bg-white/[0.02]"
                  >
                    <span className="line-clamp-2 text-sm font-medium leading-snug">
                      {document.title}
                    </span>
                    <span className="text-[10px] uppercase tracking-[0.18em] text-white/35">
                      {document.last_opened_at
                        ? new Date(document.last_opened_at).toLocaleDateString(undefined, {
                            month: "short",
                            day: "numeric",
                          })
                        : "Recently"}
                    </span>
                  </Link>
                  <button
                    type="button"
                    aria-label={
                      queued
                        ? `Open playback queue with ${document.title}`
                        : `Add ${document.title} to playback queue`
                    }
                    title={queued ? "In playback queue" : "Add to Queue"}
                    className={`absolute right-2.5 top-2.5 flex h-7 w-7 items-center justify-center rounded-lg border border-line bg-black/70 transition hover:border-accent/60 hover:text-accent ${
                      queued ? "text-accent" : "text-white/50"
                    }`}
                    onClick={() =>
                      queued
                        ? player.openQueue()
                        : player.addToQueue({
                            documentId: document.id,
                            title: document.title,
                            sourceType: document.source_type,
                          })
                    }
                  >
                    {queued ? (
                      <CheckIcon className="h-3.5 w-3.5" />
                    ) : (
                      <ListIcon className="h-3.5 w-3.5" />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section className="mt-10">
        <div className="flex items-end justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-[0.18em] text-white/50">
            Documents
          </h2>
          <span className="text-xs text-white/35">
            {documents.length} {documents.length === 1 ? "item" : "items"}
          </span>
        </div>

        {loading ? (
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {[0, 1, 2, 3].map((key) => (
              <div
                key={key}
                className="h-28 animate-pulse rounded-2xl border border-line bg-white/[0.02]"
              />
            ))}
          </div>
        ) : documents.length === 0 ? (
          <div className="mt-4 flex flex-col items-center justify-center rounded-2xl border border-line px-6 py-16 text-center">
            <BookIcon className="h-7 w-7 text-white/25" />
            <p className="mt-4 text-sm font-medium">Your library is quiet.</p>
            <p className="mt-1 max-w-xs text-xs text-white/40">
              Add a PDF, document, article, or a few pasted paragraphs to start listening.
            </p>
            <button
              type="button"
              data-tour="add-content"
              className="btn-primary mt-6"
              onClick={() => setAddOpen(true)}
            >
              <PlusIcon className="h-4 w-4" />
              Add your first item
            </button>
          </div>
        ) : (
          <ul className="mt-4 grid gap-3 sm:grid-cols-2">
            {documents.map((document) => (
              <li key={document.id}>
                <DocumentCard
                  document={document}
                  onRename={handleRename}
                  onDelete={handleDelete}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="mt-auto pt-16 text-center text-[11px] text-white/25">
        Shaberu · listen, read, remember. Works offline once chapters are downloaded.
      </footer>

      <AddContentModal open={addOpen} onClose={() => setAddOpen(false)} onAdded={handleAdded} />
      <AppearanceSettingsModal
        open={appearanceOpen}
        onClose={() => setAppearanceOpen(false)}
      />
    </main>
  );
}
