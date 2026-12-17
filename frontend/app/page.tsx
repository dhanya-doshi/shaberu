"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { AddContentModal } from "@/components/add-content-modal";
import { AppearanceSettingsPanel } from "@/components/appearance-settings";
import { AuthButton } from "@/components/auth-button";
import { LIBRARY_CHANGED_EVENT } from "@/components/auth-provider";
import { DepthCarousel } from "@/components/depth-carousel";
import { DocumentCard } from "@/components/document-card";
import {
  BookIcon,
  ChartIcon,
  HeadphonesIcon,
  ListIcon,
  PaletteIcon,
  PlusIcon,
} from "@/components/icons";
import { LibraryTabs } from "@/components/library-tabs";
import { QueuePanel } from "@/components/queue-panel";
import { usePlayback } from "@/components/playback-provider";
import { ReportIssueButton } from "@/components/report-issue";
import { OdometerNumber } from "@/components/odometer-number";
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

type TabId = "library" | "queue" | "stats" | "themes";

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

export default function LibraryPage() {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [tab, setTab] = useState<TabId>("library");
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
    const cached = readLibraryCache();
    if (cached !== null) {
      setDocuments(cached);
      setLoading(false);
    }
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onLibraryChanged = () => void refresh();
    window.addEventListener(LIBRARY_CHANGED_EVENT, onLibraryChanged);
    return () => window.removeEventListener(LIBRARY_CHANGED_EVENT, onLibraryChanged);
  }, [refresh]);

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
          <p className="truncate text-base font-semibold tracking-tight">Shaberu</p>
        </div>
        <div className="flex items-center gap-2">
          <ReportIssueButton compact className="hidden sm:inline-flex" />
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

      {(notice || error) && (
        <div className="mt-4 space-y-2">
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
          <DepthCarousel documents={recent} />

          <section className="mt-8" aria-label="Library">
            {loading ? (
              <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-4">
                {[0, 1, 2, 3].map((key) => (
                  <div
                    key={key}
                    className="aspect-[3/4] animate-pulse rounded-2xl border border-line bg-white/[0.02]"
                  />
                ))}
              </div>
            ) : documents.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line px-6 py-16 text-center">
                <BookIcon className="h-7 w-7 text-white/25" />
                <button
                  type="button"
                  data-tour="add-content"
                  className="btn-primary mt-6"
                  onClick={() => setAddOpen(true)}
                >
                  <PlusIcon className="h-4 w-4" />
                  Add content
                </button>
              </div>
            ) : (
              <ul className="grid gap-4 sm:grid-cols-3 lg:grid-cols-4">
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
