/**
 * Timeline document structure helpers.
 *
 * Shaberu documents flow as a continuous vertical reading timeline. These
 * pure functions derive the three drill-down stages of the reader's timeline
 * carousel — chapters → pages → sentences — from the data the reader already
 * has (embedded PDF outline or heading blocks, page text, annotations), plus
 * the estimated clock readouts shown next to timeline nodes.
 */

export interface TimelineTocEntry {
  title: string;
  page: number;
  level?: number;
}

export interface TimelineChapter {
  id: string;
  title: string;
  startPage: number;
  endPage: number;
}

/** Default spoken pace used for timeline clock estimates (words/minute). */
export const TIMELINE_WORDS_PER_MINUTE = 200;

/**
 * Build the chapter stage of the timeline tree.
 *
 * Entries (PDF outline or heading blocks) are sorted by page; each chapter
 * spans from its own page up to the page before the next entry, and the last
 * chapter runs to the final page. Without any entries the whole document is a
 * single "Full document" chapter.
 */
export function buildTimelineChapters(
  entries: TimelineTocEntry[],
  pageCount: number,
): TimelineChapter[] {
  const total = Math.max(Math.trunc(pageCount) || 0, 0);
  const sorted = (entries ?? [])
    .map((entry) => ({
      title: String(entry?.title ?? "").trim(),
      page: Math.trunc(Number(entry?.page) || 0),
    }))
    .filter((entry) => entry.title && entry.page >= 1)
    .sort((left, right) => left.page - right.page);

  if (total <= 0) return [];
  if (sorted.length === 0) {
    return [{ id: "chapter-1", title: "Full document", startPage: 1, endPage: total }];
  }

  const chapters: TimelineChapter[] = [];
  sorted.forEach((entry, index) => {
    const startPage = Math.min(Math.max(entry.page, 1), total);
    const next = sorted[index + 1];
    const endPage = next
      ? Math.min(Math.max(next.page - 1, startPage), total)
      : total;
    if (endPage < startPage) return;
    chapters.push({
      id: `chapter-${index + 1}`,
      title: entry.title,
      startPage,
      endPage,
    });
  });

  if (chapters.length === 0) {
    return [{ id: "chapter-1", title: "Full document", startPage: 1, endPage: total }];
  }

  // Merge a leading gap (pages before the first outline entry) into chapter 1
  // so every page belongs to exactly one chapter.
  if (chapters[0].startPage > 1) {
    chapters[0] = {
      ...chapters[0],
      startPage: 1,
      title: chapters[0].title,
    };
  }
  return chapters;
}

/** Estimated listening seconds for a page based on its word count. */
export function estimatePageSeconds(
  wordCount: number,
  wordsPerMinute: number = TIMELINE_WORDS_PER_MINUTE,
): number {
  const words = Math.max(Number(wordCount) || 0, 0);
  const wpm = Number(wordsPerMinute) > 0 ? Number(wordsPerMinute) : TIMELINE_WORDS_PER_MINUTE;
  return Math.round((words / wpm) * 60);
}

/** Format seconds as a compact timeline clock: "12:50" or "1:02:30". */
export function formatTimelineClock(totalSeconds: number): string {
  const seconds = Math.max(Math.round(Number(totalSeconds) || 0), 0);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(remainder)}`;
  return `${minutes}:${pad(remainder)}`;
}

/** Format seconds as a listening-duration label: "3h 45m", "12m", "45s". */
export function formatListeningDuration(totalSeconds: number): string {
  const seconds = Math.max(Math.round(Number(totalSeconds) || 0), 0);
  if (seconds <= 0) return "0m";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

/** Count words in a page text snippet (timeline clock estimates). */
export function countPageWords(text: string): number {
  return String(text ?? "")
    .split(/\s+/)
    .filter(Boolean).length;
}
