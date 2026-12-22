"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import {
  BookmarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  HighlightIcon,
  XIcon,
} from "@/components/icons";
import { formatReadingClock, type ReadingTimeline } from "@/lib/reading-time";
import {
  buildTimelineChapters,
  type TimelineTocEntry,
} from "@/lib/timeline";
import type { Bookmark, Highlight } from "@/lib/types";

export interface TimelinePageEntry {
  page: number;
  sentences: string[];
}

type TimelineStage = "chapters" | "pages" | "sentences";

interface TimelineTreeProps {
  /** Embedded PDF outline or heading-block derived chapters. */
  toc: TimelineTocEntry[];
  /** Pages in document order with their sentence lists. */
  pages: TimelinePageEntry[];
  /** Speed-adjusted reading timeline (word counts, page/sentence clocks). */
  timeline: ReadingTimeline;
  bookmarks: Bookmark[];
  highlights: Highlight[];
  /** Page the reader is currently showing. */
  currentPage: number;
  /** Page currently being narrated (-1 when idle). */
  activePage: number;
  /** Sentence inside ``activePage`` currently being spoken (-1 when idle). */
  activeSentence: number;
  onSelectPage: (page: number) => void;
  onPlaySentence: (page: number, sentenceIndex: number) => void;
  onClose?: () => void;
  variant?: "sidebar" | "sheet";
}

/**
 * The immersive 3-stage reading timeline.
 *
 * Stage 1 lists chapters, Stage 2 is a vertical page depth carousel for the
 * chosen chapter (center page pops forward, neighbours recede), and Stage 3
 * drills into a single page's sentences with tap-to-read. Each drill-down is
 * exclusive: tapping deeper hides the parent list, and back pills climb up.
 */
export function TimelineTree({
  toc,
  pages,
  timeline,
  bookmarks,
  highlights,
  currentPage,
  activePage,
  activeSentence,
  onSelectPage,
  onPlaySentence,
  onClose,
  variant = "sidebar",
}: TimelineTreeProps) {
  const chapters = useMemo(
    () => buildTimelineChapters(toc, pages.length),
    [toc, pages.length],
  );
  const timelineIndexByPage = useMemo(() => {
    const map = new Map<number, number>();
    pages.forEach((entry, index) => map.set(entry.page, index));
    return map;
  }, [pages]);
  const pageStartClock = (page: number) => {
    const index = timelineIndexByPage.get(page);
    return index !== undefined ? (timeline.pages[index]?.startSeconds ?? 0) : 0;
  };

  const initialChapter = useMemo(() => {
    const focus = activePage > 0 ? activePage : currentPage;
    return (
      chapters.find(
        (chapter) => focus >= chapter.startPage && focus <= chapter.endPage,
      ) ?? chapters[0]
    );
  }, [activePage, chapters, currentPage]);

  const [stage, setStage] = useState<TimelineStage>("pages");
  const [chapterId, setChapterId] = useState<string | null>(
    initialChapter?.id ?? null,
  );
  const [sentencePage, setSentencePage] = useState<number>(
    activePage > 0 ? activePage : currentPage,
  );
  const [entered, setEntered] = useState(false);
  const activePageRef = useRef(activePage);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setEntered(true));
    return () => window.cancelAnimationFrame(frame);
  }, []);

  // Follow the narration: when the spoken page moves, keep the tree focused
  // on the chapter and page carousel containing it.
  useEffect(() => {
    if (activePage === activePageRef.current) return;
    activePageRef.current = activePage;
    if (activePage <= 0) return;
    const chapter = chapters.find(
      (entry) => activePage >= entry.startPage && activePage <= entry.endPage,
    );
    if (chapter) setChapterId(chapter.id);
    setSentencePage(activePage);
    setStage((current) => (current === "chapters" ? current : "pages"));
  }, [activePage, chapters]);

  const chapter =
    chapters.find((entry) => entry.id === chapterId) ?? initialChapter ?? null;

  const chapterPages = useMemo(() => {
    if (!chapter) return pages;
    return pages.filter(
      (entry) =>
        entry.page >= chapter.startPage && entry.page <= chapter.endPage,
    );
  }, [chapter, pages]);

  const bookmarkedPages = useMemo(
    () => new Set(bookmarks.map((bookmark) => bookmark.page_number)),
    [bookmarks],
  );
  const highlightedPages = useMemo(() => {
    const set = new Set<number>();
    for (const highlight of highlights) set.add(highlight.page_number);
    return set;
  }, [highlights]);

  const stageTitle =
    stage === "chapters"
      ? "Chapters"
      : stage === "pages"
        ? chapter
          ? `${chapter.title} · Pages`
          : "Pages"
        : `Page ${sentencePage} · Sentences`;

  const stageBadge =
    stage === "chapters" ? "Stage 1" : stage === "pages" ? "Stage 2" : "Stage 3";

  const isSidebar = variant === "sidebar";

  return (
    <div
      className={`flex h-full flex-col gap-4 ${
        isSidebar ? "py-1" : "px-1 py-2"
      }`}
      data-timeline-stage={stage}
    >
      <div className="timeline-header flex items-center justify-between gap-2">
        <h2 className="min-w-0 truncate font-label text-label-lg text-white">
          {stageTitle}
        </h2>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="rounded-full border border-line bg-surface-low px-2 py-0.5 font-mono text-[10px] text-white/45">
            {stageBadge}
          </span>
          {onClose && (
            <button
              type="button"
              className="icon-button h-8 w-8"
              aria-label="Close timeline"
              onClick={onClose}
            >
              <XIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="hide-scrollbar flex-1 overflow-y-auto pr-0.5">
        {/* Stage 1 — chapters depth slider */}
        {stage === "chapters" && (
          <section
            aria-label="Chapters"
            className={`flex flex-col gap-2 transition-opacity duration-surface-enter ease-surface-enter ${
              entered ? "opacity-100" : "opacity-0"
            }`}
          >
            <p className="font-label text-label-sm text-white/45">
              Tap a chapter to unfold its pages
            </p>
            {chapters.map((entry) => {
              const isActive =
                currentPage >= entry.startPage && currentPage <= entry.endPage;
              return (
                <button
                  key={entry.id}
                  type="button"
                  aria-expanded={isActive}
                  className={`w-full rounded-lg border p-3 text-left transition-transform duration-surface-enter ease-surface-enter ${
                    isActive
                      ? "scale-100 border-accent/70 bg-accent/5 shadow-dock"
                      : "scale-[0.97] border-line bg-surface-low opacity-80 hover:scale-100 hover:opacity-100"
                  }`}
                  onClick={() => {
                    setChapterId(entry.id);
                    setStage("pages");
                  }}
                >
                  <span
                    className={`font-mono text-mono-sm tabular-nums ${
                      isActive ? "text-accent" : "text-white/45"
                    }`}
                  >
                    {formatReadingClock(pageStartClock(entry.startPage))} ·{" "}
                    Pages {entry.startPage}–{entry.endPage}
                  </span>
                  <p
                    className={`mt-1 font-body text-body-md ${
                      isActive ? "text-white" : "text-white/60"
                    }`}
                  >
                    {entry.title}
                  </p>
                </button>
              );
            })}
          </section>
        )}

        {/* Stage 2 — pages vertical depth carousel */}
        {stage === "pages" && (
          <section
            aria-label="Pages in chapter"
            className={`flex flex-col gap-2 transition-opacity duration-surface-enter ease-surface-enter ${
              entered ? "opacity-100" : "opacity-0"
            }`}
          >
            {chapters.length > 1 && (
              <button
                type="button"
                className="chip self-start px-2.5 py-1 text-[11px]"
                onClick={() => setStage("chapters")}
              >
                <ChevronLeftIcon className="h-3 w-3" />
                All chapters
              </button>
            )}
            <div className="flex flex-col gap-2 py-1">
              {chapterPages.map((entry) => {
                const index = timelineIndexByPage.get(entry.page) ?? entry.page - 1;
                const isFocus = entry.page === currentPage;
                const isSpoken = entry.page === activePage;
                const bookmarked = bookmarkedPages.has(entry.page);
                const highlighted = highlightedPages.has(entry.page);
                return (
                  <button
                    key={entry.page}
                    type="button"
                    aria-expanded={isFocus}
                    className={`relative w-full rounded-lg border p-3 text-left transition-transform duration-surface-enter ease-surface-enter ${
                      isFocus || isSpoken
                        ? "z-10 scale-100 border-2 border-accent/70 bg-accent/5 shadow-dock"
                        : "scale-[0.96] border-line bg-surface-low opacity-75 hover:scale-100 hover:opacity-100"
                    }`}
                    onClick={() => {
                      setSentencePage(entry.page);
                      setStage("sentences");
                      onSelectPage(entry.page);
                    }}
                  >
                    {bookmarked && (
                      <BookmarkIcon
                        filled
                        className="absolute right-2.5 top-2.5 h-4 w-4 text-ochre"
                        aria-label="Bookmarked"
                      />
                    )}
                    <span
                      className={`font-mono text-mono-sm tabular-nums ${
                        isFocus || isSpoken ? "text-accent" : "text-white/45"
                      }`}
                    >
                      {formatReadingClock(timeline.pages[index]?.startSeconds ?? 0)} · Page{" "}
                      {entry.page}
                      {isSpoken ? " · Playing" : ""}
                    </span>
                    <p className="mt-1 font-body text-body-md text-white/75">
                      {entry.sentences.length} sentence
                      {entry.sentences.length === 1 ? "" : "s"}
                    </p>
                    <p className="mt-0.5 font-label text-label-sm text-white/40">
                      Tap to unfold sentences
                    </p>
                    {highlighted && (
                      <HighlightIcon
                        className="absolute bottom-2.5 right-2.5 h-4 w-4 text-ochre"
                        aria-label="Contains highlights"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Stage 3 — sentences carousel with tap-to-read */}
        {stage === "sentences" && (
          <section
            aria-label="Sentences on page"
            className={`flex flex-col gap-2 transition-opacity duration-surface-enter ease-surface-enter ${
              entered ? "opacity-100" : "opacity-0"
            }`}
          >
            <button
              type="button"
              className="chip self-start px-2.5 py-1 text-[11px]"
              onClick={() => setStage("pages")}
            >
              <ChevronLeftIcon className="h-3 w-3" />
              Back to pages
            </button>
            <div className="flex flex-col gap-2 py-1">
              {(pages.find((entry) => entry.page === sentencePage)?.sentences ??
                []
              ).map((sentence, sentenceIndex) => {
                const isSpoken =
                  sentencePage === activePage && sentenceIndex === activeSentence;
                const isHighlighted = sentenceHighlighted(
                  highlights,
                  sentencePage,
                  sentence,
                );
                const sentenceTimelineIndex =
                  timelineIndexByPage.get(sentencePage);
                const sentenceClock =
                  sentenceTimelineIndex !== undefined
                    ? (timeline.pages[sentenceTimelineIndex]?.sentenceStarts[
                        sentenceIndex
                      ] ??
                      timeline.pages[sentenceTimelineIndex]?.startSeconds ??
                      0)
                    : 0;
                return (
                  <button
                    key={`${sentencePage}-${sentenceIndex}`}
                    type="button"
                    className={`w-full rounded-lg border p-3 text-left transition-transform duration-surface-enter ease-surface-enter ${
                      isSpoken
                        ? "scale-100 border-2 border-accent/70 bg-accent/5 shadow-dock"
                        : isHighlighted
                          ? "scale-100 border-2 border-ochre/70 bg-ochre/10"
                          : "scale-[0.97] border-line bg-surface-low opacity-80 hover:scale-100 hover:opacity-100"
                    }`}
                    onClick={() => onPlaySentence(sentencePage, sentenceIndex)}
                  >
                    <span
                      className={`font-mono text-mono-sm tabular-nums ${
                        isSpoken
                          ? "text-accent"
                          : isHighlighted
                            ? "text-ochre"
                            : "text-white/45"
                      }`}
                    >
                      {formatReadingClock(sentenceClock)} ·{" "}
                      {isSpoken ? "Now reading" : isHighlighted ? "Highlighted" : "Tap to read"}
                    </span>
                    <p
                      className={`mt-1 line-clamp-3 font-body text-body-md ${
                        isSpoken || isHighlighted ? "text-white" : "text-white/65"
                      }`}
                    >
                      “{sentence}”
                    </p>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>

      {stage !== "chapters" && chapters.length > 1 && (
        <button
          type="button"
          className="chip justify-center py-2 text-[11px]"
          onClick={() => setStage("chapters")}
        >
          Chapters
          <ChevronRightIcon className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}

/** True when any saved highlight on this page overlaps the sentence text. */
function sentenceHighlighted(
  highlights: Highlight[],
  page: number,
  sentence: string,
): boolean {
  const needle = sentence.trim().slice(0, 48);
  if (!needle) return false;
  return highlights.some((highlight) => {
    if (highlight.page_number !== page) return false;
    const text = String(highlight.text ?? "").trim();
    if (!text) return false;
    return text.includes(needle) || needle.includes(text.slice(0, 48));
  });
}
