"use client";

import { useRouter } from "next/navigation";
import { Component, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";

import { AppearanceSettingsPanel } from "@/components/appearance-settings";
import { AutoSkipSettingsPanel } from "@/components/auto-skip-settings";
import {
  BookmarkIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  HeadphonesIcon,
  HighlightIcon,
  ListIcon,
  MicIcon,
  MoreIcon,
  PencilIcon,
  SearchIcon,
  SparklesIcon,
  TrashIcon,
  XIcon,
} from "@/components/icons";
import { usePlayback } from "@/components/playback-provider";
import { SleepTimerPanel } from "@/components/sleep-timer-control";
import {
  HIGHLIGHT_COLORS,
  highlightColorMeta,
  filterHighlights,
  type SearchMatch,
} from "@/lib/annotations";
import {
  ApiError,
  deleteDocument,
  errorMessage,
  getBookUsageStats,
  renameDocument,
} from "@/lib/api";
import {
  formatUsageDuration,
  formatUsageWords,
} from "@/lib/usage-analytics";
import {
  removeCachedDocument,
  updateCachedDocument,
} from "@/lib/library-cache";
import type {
  AutoSkipOverrides,
  BookUsageStats,
  Bookmark,
  Highlight,
  HighlightColor,
  PageText,
} from "@/lib/types";

interface ReaderMoreDrawerProps {
  open: boolean;
  onClose: () => void;
  bookId: string;
  title: string;
  pages: PageText[];
  currentPage: number;
  highlights: Highlight[];
  bookmarks: Bookmark[];
  annotationsLoading: boolean;
  annotationError: string | null;
  onJumpToHighlight: (highlight: Highlight) => void;
  onDeleteHighlight: (highlightId: string) => void;
  onJumpToBookmark: (bookmark: Bookmark) => void;
  onDeleteBookmark: (bookmarkId: string) => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  searchMatches: SearchMatch[];
  activeMatchIndex: number;
  onSelectMatch: (index: number) => void;
  autoSkipOverrides: AutoSkipOverrides;
  onAutoSkipChange: (overrides: AutoSkipOverrides) => void;
  onAutoSkipReset?: () => void;
  onTitleChange: (title: string) => void;
  onOpenToc?: () => void;
  onOpenRecap?: () => void;
  onOpenVoice?: () => void;
  onOpenCompanion?: () => void;
}

function SectionHeading({
  icon,
  title,
  count,
}: {
  icon?: ReactNode;
  title: string;
  count?: number | string;
}) {
  return (
    <div className="mb-3 flex items-center justify-between gap-2">
      <h3 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-white/45">
        {icon}
        {title}
      </h3>
      {typeof count !== "undefined" && (
        <span className="text-[10px] text-white/35">{count}</span>
      )}
    </div>
  );
}

class SearchPanelBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    console.error("[shaberu] In-book search panel failed to render", error);
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <p className="rounded-xl border border-line px-3 py-4 text-center text-xs text-white/50">
          Search hit an error. Edit the query to try again.
        </p>
      );
    }
    return this.props.children;
  }
}

export function ReaderMoreDrawer({
  open,
  onClose,
  bookId,
  title,
  pages,
  currentPage,
  highlights,
  bookmarks,
  annotationsLoading,
  annotationError,
  onJumpToHighlight,
  onDeleteHighlight,
  onJumpToBookmark,
  onDeleteBookmark,
  searchQuery,
  onSearchQueryChange,
  searchMatches,
  activeMatchIndex,
  onSelectMatch,
  autoSkipOverrides,
  onAutoSkipChange,
  onAutoSkipReset,
  onTitleChange,
  onOpenToc,
  onOpenRecap,
  onOpenVoice,
  onOpenCompanion,
}: ReaderMoreDrawerProps) {
  const router = useRouter();
  const player = usePlayback();
  const [colorFilter, setColorFilter] = useState<HighlightColor | "all">("all");
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState(title);
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renameNotice, setRenameNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [bookStats, setBookStats] = useState<BookUsageStats | null>(null);
  const [bookStatsLoading, setBookStatsLoading] = useState(false);
  const [bookStatsError, setBookStatsError] = useState<string | null>(null);
  const [bookStatsReloadKey, setBookStatsReloadKey] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setBookStatsLoading(true);
    setBookStatsError(null);
    void getBookUsageStats(bookId)
      .then((stats) => {
        if (!cancelled) setBookStats(stats);
      })
      .catch((cause) => {
        if (cancelled) return;
        setBookStats(null);
        setBookStatsError(errorMessage(cause));
      })
      .finally(() => {
        if (!cancelled) setBookStatsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, bookStatsReloadKey, open]);

  useEffect(() => {
    setTitleDraft(title);
  }, [title, open]);

  useEffect(() => {
    if (!open) {
      setConfirmDelete(false);
      setDeleteError(null);
      setRenameError(null);
      setRenameNotice(null);
      setQueueNotice(null);
    }
  }, [open]);

  const visibleHighlights = useMemo(
    () => filterHighlights(highlights, colorFilter),
    [highlights, colorFilter],
  );

  const stepMatch = (delta: number) => {
    if (searchMatches.length === 0) return;
    const next =
      (activeMatchIndex + delta + searchMatches.length) % searchMatches.length;
    onSelectMatch(next);
  };

  const submitRename = async () => {
    const next = titleDraft.trim();
    if (!next || next === title || renaming) return;
    setRenaming(true);
    setRenameError(null);
    setRenameNotice(null);
    try {
      await renameDocument(bookId, next);
      updateCachedDocument(bookId, { title: next });
      onTitleChange(next);
      setRenameNotice("Book renamed.");
    } catch (cause) {
      setRenameError(errorMessage(cause));
    } finally {
      setRenaming(false);
    }
  };

  const confirmDeleteBook = async () => {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      try {
        await deleteDocument(bookId);
      } catch (cause) {
        if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
      }
      removeCachedDocument(bookId);
      setConfirmDelete(false);
      onClose();
      router.push("/");
    } catch (cause) {
      setDeleteError(errorMessage(cause));
    } finally {
      setDeleting(false);
    }
  };

  const query = searchQuery.trim();

  return (
    <div
      className={`fixed inset-0 z-50 ${open ? "pointer-events-auto" : "pointer-events-none"}`}
      aria-hidden={!open}
    >
      <button
        type="button"
        aria-label="Close more menu"
        onClick={onClose}
        className={`absolute inset-0 bg-black/70 backdrop-blur-sm transition-opacity ${
          open ? "opacity-100" : "opacity-0"
        }`}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="More"
        className={`absolute inset-y-0 right-0 flex w-full max-w-md flex-col border-l border-line bg-black shadow-2xl transition-transform duration-300 ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
      >
        <header className="flex items-center justify-between border-b border-line px-4 py-3">
          <div className="flex items-center gap-2">
            <MoreIcon className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-semibold">More</h2>
          </div>
          <button
            type="button"
            className="icon-button h-9 w-9"
            aria-label="Close more menu"
            onClick={onClose}
          >
            <XIcon className="h-4 w-4" />
          </button>
        </header>

        <div className="flex-1 space-y-7 overflow-y-auto px-4 py-5">
          {/* In-book search */}
          <SearchPanelBoundary key={searchQuery}>
            <section aria-label="Search in book">
              <SectionHeading
                icon={<SearchIcon className="h-3.5 w-3.5" />}
                title="Search in book"
                count={pages.length > 0 ? `${pages.length} pages` : undefined}
              />
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35" />
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => onSearchQueryChange(event.target.value)}
                placeholder="Search all pages…"
                aria-label="Search in book"
                className="w-full rounded-xl border border-line bg-white/[0.03] py-2.5 pl-9 pr-3 text-sm text-white outline-none transition placeholder:text-white/30 focus:border-accent/60"
              />
            </div>
            {query && (
              <div className="mt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-white/55">
                    {searchMatches.length === 0
                      ? "No matches"
                      : `${activeMatchIndex + 1} of ${searchMatches.length}`}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      className="icon-button h-8 w-8"
                      aria-label="Previous match"
                      disabled={searchMatches.length === 0}
                      onClick={() => stepMatch(-1)}
                    >
                      <ChevronLeftIcon className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="icon-button h-8 w-8"
                      aria-label="Next match"
                      disabled={searchMatches.length === 0}
                      onClick={() => stepMatch(1)}
                    >
                      <ChevronRightIcon className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                {searchMatches.length > 0 && (
                  <ul className="mt-2 max-h-52 space-y-1 overflow-y-auto pr-1">
                    {searchMatches.map((match, index) => (
                      <li key={`${match.page}-${match.sentence}-${index}`}>
                        <button
                          type="button"
                          onClick={() => {
                            onSelectMatch(index);
                            onClose();
                          }}
                          className={`w-full rounded-lg border px-3 py-2 text-left text-xs transition ${
                            index === activeMatchIndex
                              ? "border-accent/60 bg-accent/10 text-white"
                              : "border-transparent text-white/60 hover:border-line hover:bg-white/[0.03]"
                          }`}
                        >
                          <span className="mb-0.5 block text-[10px] uppercase tracking-[0.16em] text-white/35">
                            Page {match.page}
                          </span>
                          <span className="line-clamp-2">{match.text}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            </section>
          </SearchPanelBoundary>

          {/* Compact-header tools: secondary actions move here on mobile */}
          {(onOpenToc || onOpenRecap || onOpenVoice || onOpenCompanion) && (
            <section aria-label="Reader tools">
              <SectionHeading title="Reader Tools" />
              <div className="grid grid-cols-2 gap-2">
                {onOpenToc && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenToc();
                    }}
                    className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-left text-xs font-medium text-white/75 transition hover:border-accent/60 hover:text-accent"
                  >
                    <ListIcon className="h-4 w-4 shrink-0 text-accent" />
                    Table of Contents
                  </button>
                )}
                {onOpenRecap && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenRecap();
                    }}
                    className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-left text-xs font-medium text-white/75 transition hover:border-accent/60 hover:text-accent"
                  >
                    <HeadphonesIcon className="h-4 w-4 shrink-0 text-accent" />
                    Recap
                  </button>
                )}
                {onOpenVoice && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenVoice();
                    }}
                    className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-left text-xs font-medium text-white/75 transition hover:border-accent/60 hover:text-accent"
                  >
                    <MicIcon className="h-4 w-4 shrink-0 text-accent" />
                    Voice Studio
                  </button>
                )}
                {onOpenCompanion && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenCompanion();
                    }}
                    className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-left text-xs font-medium text-white/75 transition hover:border-accent/60 hover:text-accent"
                  >
                    <SparklesIcon className="h-4 w-4 shrink-0 text-accent" />
                    AI Companion
                  </button>
                )}
              </div>
            </section>
          )}

          {/* Playback queue */}
          <section aria-label="Playback Queue">
            <SectionHeading
              icon={<ListIcon className="h-3.5 w-3.5" />}
              title="Playback Queue"
              count={`${player.queue.length} queued`}
            />
            <div className="space-y-2.5 rounded-xl border border-line bg-white/[0.02] p-3">
              <p className="text-[11px] leading-relaxed text-white/40">
                Add this book to the queue and it will start automatically when
                the current item finishes.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const added = player.addToQueue({
                      documentId: bookId,
                      title,
                    });
                    setQueueNotice(
                      added ? "Added to playback queue." : "Already in the queue.",
                    );
                  }}
                  className="btn-primary flex-1 px-3 py-2 text-xs"
                >
                  Add to Queue
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    player.openQueue();
                  }}
                  className="btn-ghost px-3 py-2 text-xs"
                >
                  Open Queue ({player.queue.length})
                </button>
              </div>
              {queueNotice && (
                <p className="text-[10px] text-accent">{queueNotice}</p>
              )}
            </div>
          </section>

          {/* Book Stats */}
          <section aria-label="Book Stats">
            <SectionHeading
              icon={<HeadphonesIcon className="h-3.5 w-3.5" />}
              title="Book Stats"
              count={
                bookStats
                  ? `${formatUsageDuration(bookStats.total_seconds)} total`
                  : undefined
              }
            />
            {bookStatsLoading && !bookStats ? (
              <p className="rounded-xl border border-line bg-white/[0.02] px-3 py-4 text-xs text-white/45">
                Loading book stats…
              </p>
            ) : bookStatsError ? (
              <div className="rounded-xl border border-line bg-white/[0.02] px-3 py-3 text-xs text-white/55">
                <p>{bookStatsError}</p>
                <button
                  type="button"
                  className="mt-2 text-[11px] font-medium text-accent underline-offset-2 hover:underline"
                  onClick={() => setBookStatsReloadKey((key) => key + 1)}
                >
                  Retry
                </button>
              </div>
            ) : bookStats ? (
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-xl border border-accent/30 bg-accent/10 px-3 py-3">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-accent">
                    Active Time
                  </p>
                  <p className="mt-1.5 text-lg font-semibold tracking-tight">
                    {formatUsageDuration(bookStats.active_seconds)}
                  </p>
                  <p className="mt-0.5 text-[10px] text-white/40">
                    {formatUsageWords(bookStats.active_words)} words
                  </p>
                </div>
                <div className="rounded-xl border border-line bg-white/[0.02] px-3 py-3">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/50">
                    Passive Time
                  </p>
                  <p className="mt-1.5 text-lg font-semibold tracking-tight">
                    {formatUsageDuration(bookStats.passive_seconds)}
                  </p>
                  <p className="mt-0.5 text-[10px] text-white/40">
                    {formatUsageWords(bookStats.passive_words)} words
                  </p>
                </div>
              </div>
            ) : (
              <p className="rounded-xl border border-dashed border-line px-3 py-4 text-center text-xs text-white/35">
                Start listening or reading to build this book&apos;s stats.
              </p>
            )}
          </section>

          {/* Highlights */}
          <section aria-label="Highlights">
            <SectionHeading
              icon={<HighlightIcon className="h-3.5 w-3.5" />}
              title="Highlights"
              count={`${highlights.length}`}
            />
            <div className="mb-3 flex flex-wrap gap-1.5">
              <button
                type="button"
                aria-pressed={colorFilter === "all"}
                onClick={() => setColorFilter("all")}
                className={`rounded-full border px-2.5 py-1 text-[11px] transition ${
                  colorFilter === "all"
                    ? "border-accent/60 bg-accent/15 text-white"
                    : "border-line text-white/55 hover:text-white"
                }`}
              >
                All
              </button>
              {HIGHLIGHT_COLORS.map((color) => {
                const meta = highlightColorMeta(color);
                const active = colorFilter === color;
                return (
                  <button
                    key={color}
                    type="button"
                    aria-pressed={active}
                    data-highlight-filter={color}
                    onClick={() => setColorFilter(color)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition ${
                      active
                        ? "border-white/50 bg-white/10 text-white"
                        : "border-line text-white/55 hover:text-white"
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{ backgroundColor: meta.hex }}
                    />
                    {meta.label}
                  </button>
                );
              })}
            </div>
            {annotationsLoading ? (
              <p className="text-xs text-white/40">Loading highlights…</p>
            ) : visibleHighlights.length === 0 ? (
              <p className="rounded-xl border border-dashed border-line px-3 py-4 text-center text-xs text-white/35">
                {highlights.length === 0
                  ? "Select text in the reader to save a highlight."
                  : "No highlights in this color."}
              </p>
            ) : (
              <ul className="space-y-2">
                {visibleHighlights.map((highlight) => {
                  const meta = highlightColorMeta(highlight.color);
                  return (
                    <li key={highlight.id} className="flex items-stretch gap-1">
                      <button
                        type="button"
                        onClick={() => onJumpToHighlight(highlight)}
                        className="flex min-w-0 flex-1 items-start gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2 text-left transition hover:border-accent/50"
                      >
                        <span
                          className="mt-0.5 h-8 w-1 shrink-0 rounded-full"
                          style={{ backgroundColor: meta.hex }}
                        />
                        <span className="min-w-0">
                          <span className="mb-0.5 block text-[10px] uppercase tracking-[0.16em] text-white/35">
                            Page {highlight.page_number}
                          </span>
                          <span className="line-clamp-2 text-xs text-white/75">
                            {highlight.text}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="icon-button h-9 w-9 shrink-0 self-center"
                        aria-label={`Delete highlight on page ${highlight.page_number}`}
                        onClick={() => onDeleteHighlight(highlight.id)}
                      >
                        <TrashIcon className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Bookmarks */}
          <section aria-label="Bookmarks">
            <SectionHeading
              icon={<BookmarkIcon className="h-3.5 w-3.5" />}
              title="Bookmarks"
              count={`${bookmarks.length}`}
            />
            {bookmarks.length === 0 ? (
              <p className="rounded-xl border border-dashed border-line px-3 py-4 text-center text-xs text-white/35">
                Use the bookmark icon in the header to save your current page.
              </p>
            ) : (
              <ul className="space-y-2">
                {bookmarks.map((bookmark) => (
                  <li key={bookmark.id} className="flex items-stretch gap-1">
                    <button
                      type="button"
                      onClick={() => onJumpToBookmark(bookmark)}
                      className={`flex min-w-0 flex-1 items-center gap-2 rounded-xl border px-3 py-2 text-left transition hover:border-accent/50 ${
                        bookmark.page_number === currentPage
                          ? "border-accent/50 bg-accent/10"
                          : "border-line bg-white/[0.02]"
                      }`}
                    >
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/15 text-[11px] font-semibold text-accent">
                        {bookmark.page_number}
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate text-xs text-white/80">
                          {bookmark.label || `Page ${bookmark.page_number}`}
                        </span>
                        <span className="text-[10px] uppercase tracking-[0.14em] text-white/35">
                          Page {bookmark.page_number}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="icon-button h-9 w-9 shrink-0 self-center"
                      aria-label={`Delete bookmark for page ${bookmark.page_number}`}
                      onClick={() => onDeleteBookmark(bookmark.id)}
                    >
                      <TrashIcon className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Auto-skip overrides */}
          <section aria-label="Book Auto-Skip Overrides" data-tour="auto-skip-settings">
            <SectionHeading title="Book Auto-Skip Overrides" />
            <p className="mb-2 text-[11px] leading-relaxed text-white/40">
              Override global narration auto-skip rules for this book. Skipped
              blocks and spans stay visible in Clean Text View at reduced
              opacity.
            </p>
            <AutoSkipSettingsPanel
              overrides={autoSkipOverrides}
              onChange={onAutoSkipChange}
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <p className="text-[10px] text-white/30">
                Saved as overrides for this book.
              </p>
              {onAutoSkipReset && (
                <button
                  type="button"
                  onClick={onAutoSkipReset}
                  className="text-[11px] font-medium text-white/45 underline-offset-2 transition hover:text-accent hover:underline"
                >
                  Use global defaults
                </button>
              )}
            </div>
            {annotationError && (
              <p className="mt-2 rounded-lg border border-line px-3 py-2 text-[11px] text-white/55">
                {annotationError}
              </p>
            )}
          </section>

          {/* Sleep timer */}
          <section aria-label="Sleep Timer">
            <SectionHeading title="Sleep Timer" />
            <SleepTimerPanel />
          </section>

          {/* Appearance settings */}
          <section aria-label="Appearance Settings">
            <SectionHeading title="Appearance Settings" />
            <AppearanceSettingsPanel onReplayGuide={onClose} />
          </section>

          {/* Rename book */}
          <section aria-label="Rename Book">
            <SectionHeading
              icon={<PencilIcon className="h-3.5 w-3.5" />}
              title="Rename Book"
            />
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submitRename();
              }}
            >
              <input
                type="text"
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
                aria-label="Book title"
                maxLength={300}
                className="min-w-0 flex-1 rounded-xl border border-line bg-white/[0.03] px-3 py-2 text-sm text-white outline-none transition focus:border-accent/60"
              />
              <button
                type="submit"
                className="btn-primary px-3 py-2 text-xs"
                disabled={renaming || !titleDraft.trim() || titleDraft.trim() === title}
              >
                {renaming ? "Saving…" : "Save"}
              </button>
            </form>
            {renameNotice && (
              <p className="mt-2 flex items-center gap-1.5 text-[11px] text-accent">
                <CheckIcon className="h-3.5 w-3.5" />
                {renameNotice}
              </p>
            )}
            {renameError && (
              <p className="mt-2 text-[11px] text-red-300">{renameError}</p>
            )}
          </section>

          {/* Delete book */}
          <section aria-label="Delete Book">
            <SectionHeading title="Delete Book" />
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="inline-flex items-center gap-2 rounded-xl border border-red-400/30 px-3 py-2 text-xs font-medium text-red-300 transition hover:border-red-400/60 hover:bg-red-500/10"
            >
              <TrashIcon className="h-3.5 w-3.5" />
              Delete Book
            </button>
          </section>
        </div>
      </aside>

      {confirmDelete && (
        <div className="pointer-events-auto fixed inset-0 z-[60] flex items-center justify-center px-4">
          <button
            type="button"
            aria-label="Cancel delete"
            className="absolute inset-0 bg-black/80 backdrop-blur-sm"
            onClick={() => !deleting && setConfirmDelete(false)}
          />
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-book-title"
            className="relative w-full max-w-sm rounded-2xl border border-line bg-black p-5 shadow-2xl"
          >
            <h3 id="delete-book-title" className="text-sm font-semibold">
              Delete “{title}”?
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-white/55">
              This permanently deletes the book, its highlights, bookmarks, and
              reading progress. This cannot be undone.
            </p>
            {deleteError && (
              <p className="mt-2 text-[11px] text-red-300">{deleteError}</p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                className="rounded-xl border border-line px-3 py-2 text-xs text-white/70 transition hover:text-white"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="rounded-xl bg-red-500 px-3 py-2 text-xs font-semibold text-white transition hover:bg-red-400 disabled:opacity-60"
                disabled={deleting}
                onClick={() => void confirmDeleteBook()}
              >
                {deleting ? "Deleting…" : "Delete Book"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
