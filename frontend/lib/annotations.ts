import { buildParagraphs, flattenParagraphs } from "./audio";
import type {
  AutoSkipOverrides,
  Bookmark,
  Highlight,
  HighlightColor,
  PageText,
} from "./types";
import type { PlaybackPageSentences, StringStorage } from "./playback";

export const HIGHLIGHT_COLORS: readonly HighlightColor[] = [
  "yellow",
  "blue",
  "green",
  "pink",
  "purple",
];

export interface HighlightColorMeta {
  id: HighlightColor;
  label: string;
  hex: string;
  soft: string;
}

export const HIGHLIGHT_COLOR_META: Record<HighlightColor, HighlightColorMeta> = {
  yellow: {
    id: "yellow",
    label: "Yellow",
    hex: "#facc15",
    soft: "rgba(250, 204, 21, 0.32)",
  },
  blue: {
    id: "blue",
    label: "Blue",
    hex: "#60a5fa",
    soft: "rgba(96, 165, 250, 0.32)",
  },
  green: {
    id: "green",
    label: "Green",
    hex: "#4ade80",
    soft: "rgba(74, 222, 128, 0.30)",
  },
  pink: {
    id: "pink",
    label: "Pink",
    hex: "#f472b6",
    soft: "rgba(244, 114, 182, 0.32)",
  },
  purple: {
    id: "purple",
    label: "Purple",
    hex: "#a78bfa",
    soft: "rgba(167, 139, 250, 0.32)",
  },
};

export function isHighlightColor(value: unknown): value is HighlightColor {
  return (
    typeof value === "string" &&
    (HIGHLIGHT_COLORS as readonly string[]).includes(value)
  );
}

export function highlightColorMeta(color: string | null | undefined): HighlightColorMeta {
  return isHighlightColor(color)
    ? HIGHLIGHT_COLOR_META[color]
    : HIGHLIGHT_COLOR_META.yellow;
}

export function filterHighlights(
  highlights: Highlight[],
  color: HighlightColor | "all",
): Highlight[] {
  if (color === "all") return highlights;
  return highlights.filter((highlight) => highlight.color === color);
}

export interface SearchMatch {
  page: number;
  /** 0-based index inside the page's sentence list. */
  sentence: number;
  text: string;
  query: string;
  occurrences: number;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let cursor = 0;
  while (cursor < haystack.length) {
    const found = haystack.indexOf(needle, cursor);
    if (found < 0) break;
    count += 1;
    cursor = found + needle.length;
  }
  return count;
}

/** Search every page of the active document, sentence by sentence. */
export function searchBook(pages: PageText[], rawQuery: string): SearchMatch[] {
  const query = rawQuery.replace(/\s+/g, " ").trim();
  if (!query) return [];
  const needle = query.toLowerCase();
  const matches: SearchMatch[] = [];

  for (const entry of pages) {
    const sentences = flattenParagraphs(buildParagraphs(entry.text));
    sentences.forEach((text, sentenceIndex) => {
      const occurrences = countOccurrences(text.toLowerCase(), needle);
      if (occurrences === 0) return;
      matches.push({
        page: entry.page,
        sentence: sentenceIndex,
        text,
        query,
        occurrences,
      });
    });
  }
  return matches;
}

export interface TextRange {
  start: number;
  end: number;
}

/** Locate every case-insensitive occurrence of ``query`` inside ``text``. */
export function findMatchRanges(text: string, query: string): TextRange[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const haystack = text.toLowerCase();
  const ranges: TextRange[] = [];
  let cursor = 0;
  while (cursor < haystack.length) {
    const found = haystack.indexOf(needle, cursor);
    if (found < 0) break;
    ranges.push({ start: found, end: found + needle.length });
    cursor = found + Math.max(needle.length, 1);
  }
  return ranges;
}

export function findSentenceForText(
  pages: PageText[],
  pageNumber: number,
  text: string,
): { page: number; sentence: number } | null {
  const needle = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!needle) return null;
  const entry = pages.find((page) => page.page === pageNumber);
  if (!entry) return null;
  const sentences = flattenParagraphs(buildParagraphs(entry.text));
  const exact = sentences.findIndex(
    (sentence) => sentence.replace(/\s+/g, " ").trim().toLowerCase() === needle,
  );
  if (exact >= 0) return { page: pageNumber, sentence: exact };
  const partial = sentences.findIndex((sentence) =>
    sentence.toLowerCase().includes(needle),
  );
  return partial >= 0 ? { page: pageNumber, sentence: partial } : null;
}

/** Return the first highlight whose saved text matches this sentence. */
export function highlightForSentence(
  highlights: Highlight[],
  pageNumber: number,
  sentence: string,
): Highlight | null {
  const normalized = sentence.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) return null;
  return (
    highlights.find((highlight) => {
      if (highlight.page_number !== pageNumber) return false;
      const needle = highlight.text.replace(/\s+/g, " ").trim().toLowerCase();
      if (!needle) return false;
      return normalized === needle || normalized.includes(needle);
    }) ?? null
  );
}

export function bookmarkForPage(
  bookmarks: Bookmark[],
  pageNumber: number,
): Bookmark | null {
  return bookmarks.find((bookmark) => bookmark.page_number === pageNumber) ?? null;
}

// ---------------------------------------------------------------------------
// Per-book auto-skip overrides
// ---------------------------------------------------------------------------

export const AUTO_SKIP_STORAGE_PREFIX = "shaberu.autoskip.";

export const DEFAULT_AUTO_SKIP_OVERRIDES: AutoSkipOverrides = {
  skipPageNumbers: true,
  skipRepeatedHeadersFooters: true,
  skipFrontMatter: false,
  frontMatterPages: 1,
};

export function autoSkipStorageKey(documentId: string): string {
  return `${AUTO_SKIP_STORAGE_PREFIX}${documentId}`;
}

export function normalizeAutoSkipOverrides(
  value: Partial<AutoSkipOverrides> | null | undefined,
): AutoSkipOverrides {
  const source = value ?? {};
  const pages = Number(source.frontMatterPages);
  return {
    skipPageNumbers:
      typeof source.skipPageNumbers === "boolean"
        ? source.skipPageNumbers
        : DEFAULT_AUTO_SKIP_OVERRIDES.skipPageNumbers,
    skipRepeatedHeadersFooters:
      typeof source.skipRepeatedHeadersFooters === "boolean"
        ? source.skipRepeatedHeadersFooters
        : DEFAULT_AUTO_SKIP_OVERRIDES.skipRepeatedHeadersFooters,
    skipFrontMatter:
      typeof source.skipFrontMatter === "boolean"
        ? source.skipFrontMatter
        : DEFAULT_AUTO_SKIP_OVERRIDES.skipFrontMatter,
    frontMatterPages: Number.isFinite(pages)
      ? Math.min(Math.max(Math.trunc(pages), 0), 50)
      : DEFAULT_AUTO_SKIP_OVERRIDES.frontMatterPages,
  };
}

function browserStorage(): StringStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readAutoSkipOverrides(
  documentId: string,
  storage: StringStorage | null = browserStorage(),
): AutoSkipOverrides {
  try {
    const raw = storage?.getItem(autoSkipStorageKey(documentId));
    if (!raw) return { ...DEFAULT_AUTO_SKIP_OVERRIDES };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return { ...DEFAULT_AUTO_SKIP_OVERRIDES };
    }
    return normalizeAutoSkipOverrides(parsed as Partial<AutoSkipOverrides>);
  } catch {
    return { ...DEFAULT_AUTO_SKIP_OVERRIDES };
  }
}

export function writeAutoSkipOverrides(
  documentId: string,
  overrides: AutoSkipOverrides,
  storage: StringStorage | null = browserStorage(),
): AutoSkipOverrides {
  const next = normalizeAutoSkipOverrides(overrides);
  try {
    storage?.setItem(autoSkipStorageKey(documentId), JSON.stringify(next));
  } catch {
    // Private modes can reject writes; the in-memory override still applies.
  }
  return next;
}

const PAGE_NUMBER_PATTERN =
  /^(?:(?:page|p\.?)\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?\.?$/i;

function normalizedSentence(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function repeatedSentences(pages: PlaybackPageSentences[]): Set<string> {
  const seenOnPages = new Map<string, Set<number>>();
  for (const page of pages) {
    for (const sentence of page.sentences) {
      const key = normalizedSentence(sentence);
      if (!key || key.length > 80 || key.split(" ").length > 12) continue;
      const pagesForSentence = seenOnPages.get(key) ?? new Set<number>();
      pagesForSentence.add(page.page);
      seenOnPages.set(key, pagesForSentence);
    }
  }
  const repeated = new Set<string>();
  for (const [key, pageSet] of seenOnPages) {
    if (pageSet.size >= 2) repeated.add(key);
  }
  return repeated;
}

/**
 * Blank out sentences that narration should auto-skip while preserving each
 * page's sentence positions. ``buildPlaybackQueue`` already drops empty
 * strings, so spoken sentence indices continue to match the reader UI.
 */
export function applyAutoSkip(
  pages: PlaybackPageSentences[],
  overrides: AutoSkipOverrides,
): PlaybackPageSentences[] {
  const effective = normalizeAutoSkipOverrides(overrides);
  const repeated = effective.skipRepeatedHeadersFooters
    ? repeatedSentences(pages)
    : new Set<string>();

  return pages.map((page) => ({
    page: page.page,
    sentences: page.sentences.map((sentence) => {
      const trimmed = sentence.trim();
      if (!trimmed) return "";
      if (
        effective.skipFrontMatter &&
        page.page <= effective.frontMatterPages
      ) {
        return "";
      }
      if (effective.skipPageNumbers && PAGE_NUMBER_PATTERN.test(trimmed)) {
        return "";
      }
      if (
        effective.skipRepeatedHeadersFooters &&
        repeated.has(normalizedSentence(trimmed))
      ) {
        return "";
      }
      return sentence;
    }),
  }));
}
