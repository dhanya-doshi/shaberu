"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import { AddContentModal } from "@/components/add-content-modal";
import { AppearanceSettingsPanel } from "@/components/appearance-settings";
import { AuthButton } from "@/components/auth-button";
import { LIBRARY_CHANGED_EVENT } from "@/components/auth-provider";
import { DepthCarousel } from "@/components/depth-carousel";
import { DocumentCard } from "@/components/document-card";
import {
  BookIcon,
  ChartIcon,
  GitHubIcon,
  HeadphonesIcon,
  ListIcon,
  MoreIcon,
  PaletteIcon,
  PlusIcon,
} from "@/components/icons";
import { MobileMoreSheet } from "@/components/mobile-more-sheet";
import { LibraryTabs } from "@/components/library-tabs";
import { QueuePanel } from "@/components/queue-panel";
import { usePlayback } from "@/components/playback-provider";
import { ReportIssueButton } from "@/components/report-issue";
import { OdometerNumber } from "@/components/odometer-number";
import {
  ApiError,
  deleteDocument,
  errorMessage,
  getHealth,
  getUsageDashboard,
  listDocuments,
  renameDocument,
} from "@/lib/api";
import { deletePdfBlob } from "@/lib/pdf-blob-cache";
import {
  aggregateUsageDashboard,
  formatUsageDuration,
  getUsageTimezoneOffsetMinutes,
  readLocalUsageSessions,
} from "@/lib/usage-analytics";
import {
  clearReadingMode,
  listReadingModes,
  readingModeLabel,
  setReadingMode,
  type ModeRegistry,
  type ReadingMode,
} from "@/lib/reading-modes";
import { durationSecondsFromWords } from "@/lib/reading-time";
import { formatListeningDuration } from "@/lib/timeline";
import type { DocumentSummary, Progress, UsageDashboard } from "@/lib/types";
import {
  mergeCachedFirstHeadings,
  readDocumentProgress,
  readLibraryCache,
  removeCachedDocument,
  shouldPreserveCachedLibrary,
  updateCachedDocument,
  upsertCachedDocument,
  writeLibraryCache,
} from "@/lib/library-cache";

type TabId = "library" | "queue" | "stats" | "themes";
type ModeFilter = "all" | ReadingMode;

const MODE_FILTERS: Array<{ id: ModeFilter; label: string }> = [
  { id: "all", label: "All reading" },
  { id: "fiction", label: "Fiction" },
  { id: "nonfiction", label: "Non-fiction" },
];

function recentDocuments(documents: DocumentSummary[]): DocumentSummary[] {
  return documents
    .filter((document) => Boolean(document.last_opened_at))
    .sort(
      (left, right) =>
        new Date(right.last_opened_at ?? 0).getTime() -
        new Date(left.last_opened_at ?? 0).getTime(),
    )
    .slice(0, 11);
}

function sourceLabel(source: string): string {
  if (source === "pdf") return "PDF";
  if (source === "url") return "Article";
  if (source === "docx") return "Word";
  if (source === "txt") return "Text";
  return source.toUpperCase();
}

export default function LibraryPage() {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // True only while the library is waiting for Render's cold start to finish
  // (transient network/502/503 retries). Cached cards stay visible meanwhile.
  const [waking, setWaking] = useState(false);
  // Empty state is shown ONLY after a real 200 response returned an empty array.
  const [libraryConfirmedEmpty, setLibraryConfirmedEmpty] = useState(false);
  // Set when the backend reports it is running on ephemeral RAM (Supabase env
  // vars missing/unreachable) so the user knows documents won't survive a
  // container restart. Never faked: driven by GET /health storage_mode.
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  // Batch 14: mobile (<640px) More sheet for secondary header controls,
  // badges, and the reading-mode filter.
  const [homeMoreOpen, setHomeMoreOpen] = useState(false);
  const [tab, setTab] = useState<TabId>("library");
  const [modeFilter, setModeFilter] = useState<ModeFilter>("all");
  const [modes, setModes] = useState<ModeRegistry>({});
  const [progressById, setProgressById] = useState<Record<string, Progress | null>>({});
  const [usageDashboard, setUsageDashboard] = useState<UsageDashboard | null>(
    null,
  );
  const [usageLoading, setUsageLoading] = useState(true);
  const player = usePlayback();

  const refreshUsage = useCallback(async (docs: DocumentSummary[] = []) => {
    const offset = getUsageTimezoneOffsetMinutes();
    try {
      const dashboard = await getUsageDashboard(offset);
      setUsageDashboard(dashboard);
    } catch {
      setUsageDashboard(
        aggregateUsageDashboard(readLocalUsageSessions(), {
          documents: docs,
          tzOffsetMinutes: offset,
        }),
      );
    } finally {
      setUsageLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      // Re-attach upload-time first headings the list endpoint does not carry.
      // listDocuments retries transient cold-start failures (2/4/8/12s) while
      // reporting waking status so cached cards stay visible instead of an
      // empty library or "no documents" message.
      const data = mergeCachedFirstHeadings(
        await listDocuments({
          onWakingChange: (value) => setWaking(value),
        }),
      );
      setWaking(false);
      // A cold-starting free-tier container, a transient Supabase outage, or an
      // un-hydrated guest identity can all legitimately return `[]` while the
      // real library still exists. Never let an empty response wipe a populated
      // cache or blank the screen — keep showing this device's last saved copy
      // and reconcile on the next non-empty refresh. (Genuine deletes are
      // handled separately by handleDelete, which prunes the cache first, so a
      // legitimately empty library still persists as empty.)
      const cached = readLibraryCache();
      if (shouldPreserveCachedLibrary(data, cached)) {
        setLibraryConfirmedEmpty(false);
        setNotice(
          "The server returned an empty library just now (it may still be waking up). Showing this device's saved library — your books are safe and will sync automatically.",
        );
        void refreshUsage(cached ?? []);
        return;
      }
      setDocuments(data);
      writeLibraryCache(data);
      setLibraryConfirmedEmpty(data.length === 0);
      setError(null);
      void refreshUsage(data);
    } catch (cause) {
      // A failed/timeout refresh must never clear the cached library either;
      // the error banner surfaces the problem while the cache stays on screen.
      setWaking(false);
      setError(errorMessage(cause));
      void refreshUsage();
    } finally {
      setWaking(false);
      setLoading(false);
    }
  }, [refreshUsage]);

  useEffect(() => {
    const cached = readLibraryCache();
    if (cached !== null) {
      setDocuments(cached);
      setLoading(false);
    }
    void refresh();
  }, [refresh]);

  // Warn when the backend is running on ephemeral RAM (Supabase env vars
  // missing/unreachable) so the user knows documents will not survive a
  // container restart, instead of the library silently vanishing later. Best
  // effort: a cold-starting or offline API simply shows no banner.
  useEffect(() => {
    let cancelled = false;
    getHealth()
      .then((health) => {
        if (cancelled) return;
        if (health.storage_mode === "memory") {
          setStorageWarning(
            health.storage_error
              ? `Documents are being kept in temporary server memory (${health.storage_error}) and may disappear when the server restarts. Connect Supabase to persist your library.`
              : "Documents are being kept in temporary server memory and may disappear when the server restarts. Connect Supabase (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY) to persist your library.",
          );
        } else {
          setStorageWarning(null);
        }
      })
      .catch(() => {
        // Health probe failed (cold start / offline): show no misleading banner.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onLibraryChanged = () => void refresh();
    window.addEventListener(LIBRARY_CHANGED_EVENT, onLibraryChanged);
    return () => window.removeEventListener(LIBRARY_CHANGED_EVENT, onLibraryChanged);
  }, [refresh]);

  // Reading-mode badges and per-document progress live in localStorage; they
  // are loaded after mount so server render and hydration always agree.
  useEffect(() => {
    setModes(listReadingModes());
  }, []);

  useEffect(() => {
    const next: Record<string, Progress | null> = {};
    for (const document of documents) {
      const id = document.id || document.document_id;
      if (id) next[id] = readDocumentProgress(id);
    }
    setProgressById(next);
  }, [documents]);

  const handleSetMode = useCallback((id: string, mode: ReadingMode | null) => {
    if (mode) {
      setReadingMode(id, mode);
    } else {
      clearReadingMode(id);
    }
    setModes((current) => {
      const nextRegistry = { ...current };
      if (mode) {
        nextRegistry[id] = mode;
      } else {
        delete nextRegistry[id];
      }
      return nextRegistry;
    });
  }, []);

  const handleAdded = useCallback(
    (message: string, document?: DocumentSummary) => {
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
        if (cause instanceof ApiError && cause.status === 404) {
          alreadyGone = true;
        } else {
          throw cause;
        }
      }

      removeCachedDocument(documentId);
      void deletePdfBlob(documentId);
      setDocuments((current) =>
        current.filter((document) => document.id !== documentId),
      );
      setNotice(
        alreadyGone
          ? "Removed a stale document from this device."
          : "Document deleted.",
      );
      setError(null);
      if (!alreadyGone) {
        void refresh();
      }
    },
    [refresh],
  );

  // Memoized: recentDocuments filters + sorts + allocates Dates per compare,
  // so it must not re-run on unrelated LibraryPage renders (tab, notice, …).
  const recent = useMemo(() => recentDocuments(documents), [documents]);
  const featured = recent[0] ?? null;
  const featuredProgress = featured
    ? (progressById[featured.id || featured.document_id || ""] ?? null)
    : null;
  const featuredMode = featured
    ? (modes[featured.id || featured.document_id || ""] ?? null)
    : null;
  const featuredPages = Math.max(featured?.total_pages || 1, 1);
  const featuredPercent = featuredProgress
    ? Math.min(
        Math.max(
          Math.round((featuredProgress.current_page / featuredPages) * 100),
          0,
        ),
        100,
      )
    : 0;
  const featuredWords = featured?.word_count ?? 0;
  const featuredRemaining =
    featured && featuredWords > 0
      ? Math.round(
          durationSecondsFromWords(
            featuredWords *
              (1 -
                (featuredProgress
                  ? Math.min(featuredProgress.current_page / featuredPages, 1)
                  : 0)),
            player.rate,
          ),
        )
      : 0;

  const visibleDocuments = useMemo(
    () =>
      modeFilter === "all"
        ? documents
        : documents.filter(
            (document) =>
              modes[document.id || document.document_id || ""] === modeFilter,
          ),
    [documents, modeFilter, modes],
  );

  const hasUsage =
    Boolean(usageDashboard?.highlight_of_week) ||
    Boolean(usageDashboard?.today_input.today.documents) ||
    Boolean(usageDashboard?.today_input.today.words) ||
    Boolean(usageDashboard?.today_input.previous.documents) ||
    Boolean(usageDashboard?.today_input.previous.words);

  return (
    <main className="home-page mx-auto flex min-h-screen w-full max-w-6xl flex-col px-4 pb-28 pt-5 sm:px-8">
      <header className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-accent/40 bg-accent/10 text-lg font-semibold text-accent">
            喋
          </div>
          <p className="truncate font-headline text-base font-semibold tracking-tight">
            Shaberu
          </p>
          {/* Batch 14 (<640px): the waking badge tucks into the mobile More
              sheet; the library-loading copy already announces it. */}
          {waking && (
            <span
              data-waking-badge=""
              role="status"
              aria-live="polite"
              className="hidden shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface-low px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-white/55 sm:inline-flex"
            >
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent"
              />
              Waking server…
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {/* Batch 17: GitHub link — currentColor icon matches every theme's
              ink tokens; compact and aligned with the header buttons. */}
          <a
            href="https://github.com/dhanya-doshi/shaberu"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Shaberu on GitHub"
            title="Shaberu on GitHub"
            className="icon-button h-10 w-10 text-white/70 transition hover:text-white motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <GitHubIcon className="h-4 w-4" />
          </a>
          <ReportIssueButton compact className="hidden sm:inline-flex" />
          {/* Mobile More menu: secondary header controls, badges, and the
              reading-mode filter live in this calm 80dvh sheet. */}
          <button
            type="button"
            className="icon-button h-10 w-10 sm:hidden"
            aria-label="More options"
            aria-haspopup="dialog"
            onClick={() => setHomeMoreOpen(true)}
          >
            <MoreIcon className="h-4 w-4" />
          </button>
          <AuthButton />
          <button
            type="button"
            data-tour="add-content"
            className="icon-button h-10 w-10"
            aria-label="Add content"
            title="Add content"
            onClick={() => setAddOpen(true)}
          >
            <PlusIcon className="h-4 w-4" />
          </button>
        </div>
      </header>

      <MobileMoreSheet
        open={homeMoreOpen}
        onClose={() => setHomeMoreOpen(false)}
        title="Shaberu"
        label="Home more options"
      >
        <section className="mt-2" aria-label="Library filter">
          <h3 className="px-1 pb-1.5 font-mono text-[9px] uppercase tracking-[0.18em] text-white/40">
            Library filter
          </h3>
          <div className="flex flex-col gap-1.5">
            {MODE_FILTERS.map((filter) => {
              const active = modeFilter === filter.id;
              return (
                <button
                  key={filter.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setModeFilter(filter.id);
                    setHomeMoreOpen(false);
                  }}
                  className={`min-h-11 rounded-xl border px-3 text-left text-[11px] font-medium transition ${
                    active
                      ? "border-accent bg-accent/10 text-accent"
                      : "border-line text-white/75 hover:border-accent/50 hover:text-white"
                  } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
                >
                  {filter.label}
                </button>
              );
            })}
          </div>
        </section>
        {waking && (
          <p
            role="status"
            className="mt-4 rounded-xl border border-line bg-surface-low px-3 py-2 font-mono text-[10px] text-white/55"
          >
            Waking server… your library loads as soon as it is awake.
          </p>
        )}
        <section className="mt-4" aria-label="Support">
          <h3 className="px-1 pb-1.5 font-mono text-[9px] uppercase tracking-[0.18em] text-white/40">
            Support
          </h3>
          <ReportIssueButton compact className="w-full justify-start" />
        </section>
      </MobileMoreSheet>

      <LibraryTabs
        className="mt-5"
        active={tab}
        onChange={(id) => setTab(id as TabId)}
        items={[
          { id: "library", label: "Library", icon: <BookIcon className="h-3.5 w-3.5" /> },
          {
            id: "queue",
            label: "Queue",
            icon: <ListIcon className="h-3.5 w-3.5" />,
            badge: player.queue.length,
          },
          { id: "stats", label: "Stats", icon: <ChartIcon className="h-3.5 w-3.5" /> },
          { id: "themes", label: "Themes", icon: <PaletteIcon className="h-3.5 w-3.5" /> },
        ]}
      />

      {(notice || error || storageWarning) && (
        <div className="mt-4 space-y-2">
          {storageWarning && (
            <p
              role="status"
              className="rounded-xl border border-ochre/40 bg-ochre/10 px-4 py-3 text-xs text-ochre"
            >
              {storageWarning}
            </p>
          )}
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

      {tab === "library" && (
        <div key="library" className="tab-panel mt-6">
          {/* Featured currently-reading banner */}
          {featured && (
            <section aria-labelledby="continue-heading" className="mt-8">
              <h2
                id="continue-heading"
                className="font-headline text-lg font-semibold tracking-tight"
              >
                Continue listening
              </h2>
              <article className="mt-3 flex flex-col justify-between gap-4 rounded-xl border border-line bg-surface-low p-5 md:flex-row md:items-center">
                <div className="flex max-w-prose flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-surface-variant px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-white/65">
                      {featuredMode
                        ? `${readingModeLabel(featuredMode)} · Reading`
                        : "Reading now"}
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-white/45">
                      {sourceLabel(featured.source_type)} · {featuredPercent}%
                      {featuredRemaining > 0
                        ? ` · ${formatListeningDuration(featuredRemaining)} left`
                        : ""}
                    </span>
                  </div>
                  <h3 className="font-headline text-xl font-semibold tracking-tight">
                    {featured.title}
                  </h3>
                  <p className="text-xs leading-relaxed text-white/50">
                    {featuredProgress
                      ? `Page ${Math.min(featuredProgress.current_page, featuredPages)} of ${featuredPages} · position saved at ${player.rate.toFixed(2)}x`
                      : `${featuredWords > 0 ? `${featuredWords.toLocaleString()} words · ` : ""}${featuredPages} page${featuredPages === 1 ? "" : "s"}`}
                  </p>
                  <div className="mt-1 h-1.5 w-full max-w-md overflow-hidden rounded-full bg-surface-variant/60">
                    <div
                      className="h-full rounded-full bg-accent transition-[width] duration-500"
                      style={{ width: `${featuredPercent}%` }}
                    />
                  </div>
                </div>
                <Link
                  href={`/read/${featured.id || featured.document_id}`}
                  className="btn-primary shrink-0 rounded-full"
                >
                  <HeadphonesIcon className="h-4 w-4" />
                  Resume chapter
                </Link>
              </article>
            </section>
          )}

          <div className="mt-8">
            <DepthCarousel documents={recent} />
          </div>

          <section className="mt-8" aria-label="Library">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
              <h2 className="font-headline text-lg font-semibold tracking-tight">
                All documents
              </h2>
              {/* Batch 14 (<640px): the secondary mode filter tucks into the
                  header's mobile More sheet. */}
              <div
                role="tablist"
                aria-label="Filter library by reading mode"
                className="hidden inline-flex flex-wrap items-center gap-1 rounded-full border border-line bg-surface-low p-1 sm:flex"
              >
                {MODE_FILTERS.map((filter) => {
                  const active = modeFilter === filter.id;
                  return (
                    <button
                      key={filter.id}
                      role="tab"
                      aria-selected={active}
                      type="button"
                      className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors duration-state-change ${
                        active
                          ? "bg-accent"
                          : "text-white/55 hover:text-white"
                      }`}
                      onClick={() => setModeFilter(filter.id)}
                    >
                      {filter.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {loading ? (
              <div className="mt-4 grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-7">
                {[0, 1, 2, 3, 4, 5, 6].map((key) => (
                  <div
                    key={key}
                    className="aspect-[3/4] animate-pulse rounded-xl border border-line bg-white/[0.02]"
                  />
                ))}
              </div>
            ) : documents.length === 0 ? (
              libraryConfirmedEmpty ? (
                <div className="mt-4 flex flex-col items-center justify-center rounded-2xl border border-dashed border-line px-6 py-16 text-center">
                  <BookIcon className="h-7 w-7 text-white/25" />
                  <p className="mt-4 max-w-sm text-sm text-white/55">
                    Your library is empty. Import a PDF, a TXT file, or any article
                    URL to start a reading timeline.
                  </p>
                  <button
                    type="button"
                    data-tour="add-content"
                    className="btn-primary mt-6 rounded-full"
                    onClick={() => setAddOpen(true)}
                  >
                    <PlusIcon className="h-4 w-4" />
                    Import document
                  </button>
                </div>
              ) : (
                <div className="mt-4 flex flex-col items-center justify-center rounded-2xl border border-dashed border-line px-6 py-16 text-center">
                  <BookIcon className="h-7 w-7 text-white/25" />
                  <p className="mt-4 max-w-sm text-sm text-white/55">
                    {waking
                      ? "Waking the server and loading your library…"
                      : error
                        ? "Your library could not be loaded just now. Check your connection and try again."
                        : "Loading your library…"}
                  </p>
                  {(waking || error) && (
                    <button
                      type="button"
                      className="btn-ghost mt-5 rounded-full"
                      disabled={waking}
                      onClick={() => void refresh()}
                    >
                      {waking ? "Waking server…" : "Retry"}
                    </button>
                  )}
                </div>
              )
            ) : visibleDocuments.length === 0 ? (
              <div className="mt-4 flex flex-col items-center justify-center rounded-2xl border border-dashed border-line px-6 py-14 text-center">
                <BookIcon className="h-6 w-6 text-white/25" />
                <p className="mt-3 max-w-sm text-sm text-white/55">
                  No {modeFilter === "fiction" ? "fiction" : "non-fiction"} titles
                  yet. Tag documents from the card menu (⋮) to sort them into
                  modes.
                </p>
              </div>
            ) : (
              <ul className="mt-4 grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-7">
                {visibleDocuments.map((document) => (
                  <li key={document.id}>
                    <DocumentCard
                      document={document}
                      mode={modes[document.id || document.document_id || ""] ?? null}
                      onRename={handleRename}
                      onDelete={handleDelete}
                      onSetMode={handleSetMode}
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {tab === "queue" && (
        <section key="queue" className="tab-panel mt-6" aria-label="Playback queue">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-[0.18em] text-white/50">
              Queue
            </h2>
            {player.queue.length > 0 && (
              <button
                type="button"
                className="text-[11px] text-white/40 hover:text-white"
                onClick={() => player.clearQueue()}
              >
                Clear
              </button>
            )}
          </div>
          <QueuePanel />
        </section>
      )}

      {tab === "stats" && (
        <section key="stats" className="tab-panel mt-6" aria-label="Statistics">
          {!hasUsage && !usageLoading ? (
            <div className="rounded-2xl border border-dashed border-line px-6 py-14 text-center text-xs text-white/40">
              No usage data yet.
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <article className="rounded-2xl border border-line bg-white/[0.02] p-4">
                <h2 className="text-sm font-semibold">Today vs. previous</h2>
                <p className="mt-0.5 text-[11px] text-white/40">
                  Documents and words added by day
                </p>
                {usageDashboard && (
                  <div className="mt-4 grid grid-cols-2 gap-3">
                    <div className="rounded-xl border border-accent/25 bg-accent/10 px-3 py-2.5">
                      <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-accent">
                        Today
                      </p>
                      <p className="mt-1.5 text-2xl font-semibold leading-none">
                        <OdometerNumber value={usageDashboard.today_input.today.documents} />
                      </p>
                      <p className="mt-1 text-[11px] text-white/50">documents</p>
                      <p className="mt-1 text-[11px] text-white/60">
                        <OdometerNumber value={usageDashboard.today_input.today.words} />{" "}
                        words
                      </p>
                    </div>
                    <div className="rounded-xl border border-line bg-black/40 px-3 py-2.5">
                      <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
                        Previous
                      </p>
                      <p className="mt-1.5 text-2xl font-semibold leading-none">
                        <OdometerNumber value={usageDashboard.today_input.previous.documents} />
                      </p>
                      <p className="mt-1 text-[11px] text-white/50">documents</p>
                      <p className="mt-1 text-[11px] text-white/60">
                        <OdometerNumber value={usageDashboard.today_input.previous.words} />{" "}
                        words
                      </p>
                    </div>
                  </div>
                )}
              </article>

              <article className="rounded-2xl border border-line bg-white/[0.02] p-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold">Highlight of the Week</h2>
                    <p className="mt-0.5 text-[11px] text-white/40">
                      Last 7 days of listening and reading
                    </p>
                  </div>
                  <HeadphonesIcon className="h-4 w-4 shrink-0 text-accent" />
                </div>
                {usageDashboard?.highlight_of_week ? (
                  <Link
                    href={`/read/${usageDashboard.highlight_of_week.document_id}`}
                    className="mt-4 block rounded-xl border border-accent/30 bg-accent/10 px-3 py-3 transition hover:border-accent/60"
                  >
                    <p className="line-clamp-2 text-sm font-semibold leading-snug">
                      {usageDashboard.highlight_of_week.title}
                    </p>
                    <p className="mt-2 text-[11px] text-white/50">
                      {formatUsageDuration(usageDashboard.highlight_of_week.total_seconds)}{" "}
                      total
                    </p>
                  </Link>
                ) : (
                  <p className="mt-4 rounded-xl border border-dashed border-line px-3 py-4 text-xs text-white/40">
                    {usageLoading ? "Loading…" : "No time recorded yet."}
                  </p>
                )}
              </article>
            </div>
          )}
          <Link href="/statistics" className="btn-ghost mt-4 w-full sm:w-auto">
            <ChartIcon className="h-4 w-4" />
            Full statistics
          </Link>
        </section>
      )}

      {tab === "themes" && (
        <section key="themes" className="tab-panel mt-6" aria-label="Themes">
          <AppearanceSettingsPanel />
        </section>
      )}

      <AddContentModal open={addOpen} onClose={() => setAddOpen(false)} onAdded={handleAdded} />
    </main>
  );
}
