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
  /** Higher-contrast translucent fill used over pages and PDF overlays. */
  strong: string;
  /** Subtle bottom-edge accent that keeps highlights visible in both themes. */
  accent: string;
}

export const HIGHLIGHT_COLOR_META: Record<HighlightColor, HighlightColorMeta> = {
  yellow: {
    id: "yellow",
    label: "Yellow",
    hex: "#facc15",
    soft: "rgba(250, 204, 21, 0.32)",
    strong: "rgba(250, 204, 21, 0.46)",
    accent: "rgba(202, 138, 4, 0.95)",
  },
  blue: {
    id: "blue",
    label: "Blue",
    hex: "#60a5fa",
    soft: "rgba(96, 165, 250, 0.32)",
    strong: "rgba(96, 165, 250, 0.46)",
    accent: "rgba(37, 99, 235, 0.95)",
  },
  green: {
    id: "green",
    label: "Green",
    hex: "#4ade80",
    soft: "rgba(74, 222, 128, 0.30)",
    strong: "rgba(74, 222, 128, 0.44)",
    accent: "rgba(22, 163, 74, 0.95)",
  },
  pink: {
    id: "pink",
    label: "Pink",
    hex: "#f472b6",
    soft: "rgba(244, 114, 182, 0.32)",
    strong: "rgba(244, 114, 182, 0.46)",
    accent: "rgba(219, 39, 119, 0.95)",
  },
  purple: {
    id: "purple",
    label: "Purple",
    hex: "#a78bfa",
    soft: "rgba(167, 139, 250, 0.32)",
    strong: "rgba(167, 139, 250, 0.46)",
    accent: "rgba(124, 58, 237, 0.95)",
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

/** Read a page's text defensively across legacy ``text``/``content`` shapes. */
export function pageTextOf(
  page: { text?: unknown; content?: unknown } | null | undefined,
): string {
  if (!page) return "";
  return String(page.text || page.content || "");
}

/** Normalize a page list that may contain null entries or legacy fields. */
export function normalizeBookPages(input: unknown): PageText[] {
  if (!Array.isArray(input)) return [];
  const pages: PageText[] = [];
  input.forEach((entry, index) => {
    if (typeof entry === "string") {
      pages.push({ page: index + 1, text: entry });
      return;
    }
    if (!entry || typeof entry !== "object") return;
    const row = entry as { page?: unknown; page_number?: unknown };
    const rawPage = Number(row.page ?? row.page_number);
    const page =
      Number.isFinite(rawPage) && rawPage >= 1 ? Math.trunc(rawPage) : index + 1;
    pages.push({
      page,
      text: pageTextOf(entry as { text?: unknown; content?: unknown }),
    });
  });
  return pages.sort((left, right) => left.page - right.page);
}

/**
 * Escape a user query before it is placed in a RegExp. Without this, typing
 * characters such as ``(`` or ``*`` throws a SyntaxError while searching.
 */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface SearchMatch {
  page: number;
  /** 0-based index inside the page's sentence list. */
  sentence: number;
  text: string;
  query: string;
  occurrences: number;
}

function safeTextMatcher(needle: string): RegExp | null {
  if (!needle) return null;
  try {
    return new RegExp(escapeRegExp(needle), "gi");
  } catch {
    return null;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  const matcher = safeTextMatcher(needle);
  if (matcher) {
    try {
      return (haystack.match(matcher) ?? []).length;
    } catch {
      // Fall through to the literal indexOf scanner below.
    }
  }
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
  const query = String(rawQuery ?? "").replace(/\s+/g, " ").trim();
  if (!query) return [];
  const needle = query.toLowerCase();
  const matches: SearchMatch[] = [];
  const entries = Array.isArray(pages) ? pages : [];

  for (const entry of entries) {
    if (!entry) continue;
    const text = pageTextOf(entry);
    if (!text) continue;
    let sentences: string[] = [];
    try {
      sentences = flattenParagraphs(buildParagraphs(text));
    } catch {
      sentences = [text];
    }
    sentences.forEach((sentence, sentenceIndex) => {
      const safeSentence = String(sentence ?? "");
      const occurrences = countOccurrences(safeSentence.toLowerCase(), needle);
      if (occurrences === 0) return;
      matches.push({
        page: Number(entry.page) || 1,
        sentence: sentenceIndex,
        text: safeSentence,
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
  const haystack = String(text ?? "");
  const needle = String(query ?? "").replace(/\s+/g, " ").trim();
  if (!haystack || !needle) return [];
  const matcher = safeTextMatcher(needle);
  if (!matcher) return [];
  const ranges: TextRange[] = [];
  try {
    let found: RegExpExecArray | null;
    while ((found = matcher.exec(haystack)) !== null) {
      const matchText = found[0] ?? "";
      if (!matchText) {
        matcher.lastIndex += 1;
        continue;
      }
      ranges.push({
        start: found.index,
        end: found.index + matchText.length,
      });
    }
  } catch {
    return [];
  }
  return ranges;
}

export function findSentenceForText(
  pages: PageText[],
  pageNumber: number,
  text: string,
): { page: number; sentence: number } | null {
  const needle = String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!needle) return null;
  const entries = Array.isArray(pages) ? pages : [];
  const entry = entries.find(
    (page) => page && Number(page.page) === Number(pageNumber),
  );
  if (!entry) return null;
  const pageText = pageTextOf(entry);
  let sentences: string[] = [];
  try {
    sentences = flattenParagraphs(buildParagraphs(pageText));
  } catch {
    sentences = [pageText];
  }
  const exact = sentences.findIndex(
    (sentence) =>
      String(sentence).replace(/\s+/g, " ").trim().toLowerCase() === needle,
  );
  if (exact >= 0) return { page: pageNumber, sentence: exact };
  const partial = sentences.findIndex((sentence) =>
    String(sentence).toLowerCase().includes(needle),
  );
  return partial >= 0 ? { page: pageNumber, sentence: partial } : null;
}

/** Return every highlight on this page that overlaps the sentence. */
export function highlightsForSentence(
  highlights: Highlight[],
  pageNumber: number,
  sentence: string,
): Highlight[] {
  const normalized = String(sentence ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!normalized) return [];
  return (highlights ?? []).filter((highlight) => {
    if (!highlight || Number(highlight.page_number) !== Number(pageNumber)) {
      return false;
    }
    const needle = String(highlight.text ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (!needle) return false;
    return (
      normalized === needle ||
      normalized.includes(needle) ||
      needle.includes(normalized)
    );
  });
}

/** Return the first highlight whose saved text matches this sentence. */
export function highlightForSentence(
  highlights: Highlight[],
  pageNumber: number,
  sentence: string,
): Highlight | null {
  return highlightsForSentence(highlights, pageNumber, sentence)[0] ?? null;
}

export interface SentenceSegment {
  text: string;
  color: HighlightColor | null;
  highlightId: string | null;
  match: boolean;
}

interface ResolvedHighlightRange extends TextRange {
  color: HighlightColor;
  id: string;
}

function highlightRangesForSentence(
  highlight: Highlight,
  sentence: string,
  sentenceIndex?: number,
): TextRange[] {
  const offsets = highlight.offsets ?? {};
  const offsetSentence = Number(
    (offsets as { sentence?: unknown; sentenceIndex?: unknown }).sentence ??
      (offsets as { sentenceIndex?: unknown }).sentenceIndex,
  );
  const offsetStart = Number(offsets.start);
  const offsetEnd = Number(offsets.end);
  if (
    typeof sentenceIndex === "number" &&
    Number.isFinite(offsetSentence) &&
    offsetSentence === sentenceIndex &&
    Number.isFinite(offsetStart) &&
    Number.isFinite(offsetEnd) &&
    offsetStart >= 0 &&
    offsetEnd > offsetStart &&
    offsetEnd <= sentence.length
  ) {
    return [{ start: Math.trunc(offsetStart), end: Math.trunc(offsetEnd) }];
  }

  const text = String(highlight.text ?? "").replace(/\s+/g, " ").trim();
  if (!text) return [];
  const ranges = findMatchRanges(sentence, text);
  if (ranges.length > 0) return ranges;
  const normalizedSentence = sentence.replace(/\s+/g, " ").trim().toLowerCase();
  const normalizedText = text.toLowerCase();
  if (
    normalizedText &&
    (normalizedSentence === normalizedText ||
      normalizedText.includes(normalizedSentence))
  ) {
    return [{ start: 0, end: sentence.length }];
  }
  return [];
}

/**
 * Split a sentence into styled pieces so saved highlights are drawn directly on
 * the selected characters with the user's chosen color, while search matches
 * remain visible on top.
 */
export function buildSentenceSegments(
  sentence: string,
  query: string,
  highlights: Highlight[],
  sentenceIndex?: number,
): SentenceSegment[] {
  const text = String(sentence ?? "");
  if (!text) return [];
  const boundaries = new Set<number>([0, text.length]);
  const savedRanges: ResolvedHighlightRange[] = [];

  for (const highlight of highlights ?? []) {
    if (!highlight) continue;
    const color = isHighlightColor(highlight.color) ? highlight.color : "yellow";
    for (const range of highlightRangesForSentence(
      highlight,
      text,
      sentenceIndex,
    )) {
      const start = Math.max(0, Math.min(range.start, text.length));
      const end = Math.max(start, Math.min(range.end, text.length));
      if (end <= start) continue;
      savedRanges.push({
        start,
        end,
        color,
        id: highlight.id,
      });
      boundaries.add(start);
      boundaries.add(end);
    }
  }

  const searchRanges = findMatchRanges(text, query);
  for (const range of searchRanges) {
    boundaries.add(range.start);
    boundaries.add(range.end);
  }

  const points = Array.from(boundaries)
    .filter((point) => point >= 0 && point <= text.length)
    .sort((left, right) => left - right);
  const segments: SentenceSegment[] = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    if (end <= start) continue;
    const saved = savedRanges.find(
      (range) => range.start <= start && range.end >= end,
    );
    const match = searchRanges.some(
      (range) => range.start <= start && range.end >= end,
    );
    segments.push({
      text: text.slice(start, end),
      color: saved?.color ?? null,
      highlightId: saved?.id ?? null,
      match,
    });
  }
  return segments;
}

export function bookmarkForPage(
  bookmarks: Bookmark[],
  pageNumber: number,
): Bookmark | null {
  return (
    (bookmarks ?? []).find(
      (bookmark) => Number(bookmark.page_number) === Number(pageNumber),
    ) ?? null
  );
}

// ---------------------------------------------------------------------------
// localStorage annotation fallback
// ---------------------------------------------------------------------------

export const HIGHLIGHTS_STORAGE_PREFIX = "shaberu.highlights.";
export const BOOKMARKS_STORAGE_PREFIX = "shaberu.bookmarks.";
export const LOCAL_ANNOTATION_PREFIX = "local-";

export function isLocalAnnotationId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(LOCAL_ANNOTATION_PREFIX);
}

export function createLocalAnnotationId(kind: "highlight" | "bookmark"): string {
  let suffix = "";
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      suffix = crypto.randomUUID();
    }
  } catch {
    // Fall through to the timestamp-based id below.
  }
  if (!suffix) {
    suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  return `${LOCAL_ANNOTATION_PREFIX}${kind}-${suffix}`;
}

export function highlightsStorageKey(documentId: string): string {
  return `${HIGHLIGHTS_STORAGE_PREFIX}${documentId}`;
}

export function bookmarksStorageKey(documentId: string): string {
  return `${BOOKMARKS_STORAGE_PREFIX}${documentId}`;
}

function parseStoredArray(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function readLocalHighlights(
  documentId: string,
  storage: StringStorage | null = browserStorage(),
): Highlight[] {
  try {
    const rows = parseStoredArray(storage?.getItem(highlightsStorageKey(documentId)) ?? null);
    const highlights: Highlight[] = [];
    for (const value of rows) {
      if (!value || typeof value !== "object") continue;
      const row = value as Record<string, unknown>;
      const id = typeof row.id === "string" && row.id ? row.id : null;
      if (!id) continue;
      const page = Number(row.page_number);
      const color = isHighlightColor(row.color) ? row.color : "yellow";
      highlights.push({
        id,
        document_id:
          typeof row.document_id === "string" && row.document_id
            ? row.document_id
            : documentId,
        page_number: Number.isFinite(page) && page >= 1 ? Math.trunc(page) : 1,
        text: typeof row.text === "string" ? row.text : String(row.text ?? ""),
        color,
        offsets:
          row.offsets && typeof row.offsets === "object" && !Array.isArray(row.offsets)
            ? (row.offsets as Record<string, unknown>)
            : {},
        created_at: typeof row.created_at === "string" ? row.created_at : null,
      });
    }
    return highlights;
  } catch {
    return [];
  }
}

export function writeLocalHighlights(
  documentId: string,
  highlights: Highlight[],
  storage: StringStorage | null = browserStorage(),
): void {
  try {
    storage?.setItem(highlightsStorageKey(documentId), JSON.stringify(highlights));
  } catch {
    // Private mode/quota: the in-memory React state still keeps working.
  }
}

interface ParsedHighlightInterval {
  start: number;
  end: number;
  sentence: number | null;
}

function highlightInterval(
  highlight: Highlight,
): ParsedHighlightInterval | null {
  const offsets = highlight.offsets ?? {};
  const rawStart = offsets.start ?? offsets.start_offset;
  const rawEnd = offsets.end ?? offsets.end_offset;
  const start = Number(rawStart);
  const end = Number(rawEnd);
  if (
    rawStart === undefined ||
    rawEnd === undefined ||
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end <= start
  ) {
    return null;
  }
  const rawSentence =
    offsets.sentence ?? offsets.sentence_index ?? offsets.sentenceIndex;
  const sentenceNumber = Number(rawSentence);
  const sentence =
    rawSentence !== undefined &&
    rawSentence !== null &&
    Number.isFinite(sentenceNumber) &&
    sentenceNumber >= 0
      ? Math.trunc(sentenceNumber)
      : null;
  return { start: Math.trunc(start), end: Math.trunc(end), sentence };
}

function normalizedHighlightText(value: string): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function hasStoredRects(highlight: Highlight): boolean {
  const rects = highlight.offsets?.rects;
  return Array.isArray(rects) && rects.length > 0;
}

function cloneHighlight(highlight: Highlight): Highlight {
  return { ...highlight, offsets: { ...(highlight.offsets ?? {}) } };
}

function trimmedHighlightFragment(
  sourceText: string,
  baseStart: number,
  baseEnd: number,
  start: number,
  end: number,
): { text: string; start: number; end: number } | null {
  const source = String(sourceText ?? "");
  const raw = source.slice(
    Math.max(0, start - baseStart),
    Math.max(start - baseStart, end - baseStart),
  );
  if (!raw) return null;
  const leading = raw.length - raw.trimStart().length;
  const trailing = raw.length - raw.trimEnd().length;
  const text = raw.trim();
  if (!text) return null;
  const adjustedStart = start + leading;
  let adjustedEnd = end - trailing;
  if (adjustedEnd <= adjustedStart) {
    adjustedEnd = Math.min(baseEnd, adjustedStart + text.length);
  }
  if (adjustedEnd <= adjustedStart) return null;
  return { text, start: adjustedStart, end: adjustedEnd };
}

function fragmentHighlight(
  base: Highlight,
  id: string,
  start: number,
  end: number,
  text: string,
  sentence: number | null,
): Highlight {
  const offsets: Record<string, unknown> = { ...(base.offsets ?? {}) };
  if ("start_offset" in offsets || "end_offset" in offsets) {
    offsets.start_offset = start;
    offsets.end_offset = end;
  }
  offsets.start = start;
  offsets.end = end;
  // Stored rects described the full pre-split highlight; render fragments
  // from their exact offsets instead of reusing stale geometry.
  delete offsets.rects;
  if (sentence !== null) offsets.sentence = sentence;
  return { ...base, id, text, offsets };
}

export interface HighlightResolution {
  highlights: Highlight[];
  applied: Highlight;
}

/**
 * Apply an incoming highlight over existing rows.
 *
 * Exact overlaps update the existing row in place (same id, new color), while
 * partial overlaps split the older interval into surviving fragments. This
 * keeps each word in a single color and avoids duplicate entries in storage.
 */
export function resolveHighlightIntervals(
  existing: Highlight[],
  incoming: Highlight,
): HighlightResolution {
  const newRow = cloneHighlight(incoming);
  const incomingInterval = highlightInterval(newRow);
  const newText = normalizedHighlightText(newRow.text);
  const rows = (existing ?? [])
    .filter((row) => row && row.id !== newRow.id)
    .map((row) => cloneHighlight(row));

  const result: Highlight[] = [];
  const seenIds = new Set<string>();
  let placed = false;
  let applied: Highlight | null = null;

  const addRow = (row: Highlight) => {
    if (!row.id || seenIds.has(row.id)) return;
    seenIds.add(row.id);
    result.push(row);
  };

  const updateFromIncoming = (base: Highlight): Highlight => ({
    ...newRow,
    id: base.id,
    document_id: base.document_id || newRow.document_id,
    created_at: base.created_at ?? newRow.created_at,
  });

  for (const row of rows) {
    if (Number(row.page_number) !== Number(newRow.page_number)) {
      addRow(row);
      continue;
    }
    const oldInterval = highlightInterval(row);
    const oldText = normalizedHighlightText(row.text);
    const emitted: Highlight[] = [];
    let replaced = false;

    if (oldInterval && incomingInterval) {
      // Sentence-relative (Clean Text View) and page-relative (PDF) offsets
      // must never be compared with each other.
      const compatible = oldInterval.sentence === incomingInterval.sentence;
      if (compatible) {
        const overlapStart = Math.max(oldInterval.start, incomingInterval.start);
        const overlapEnd = Math.min(oldInterval.end, incomingInterval.end);
        if (overlapStart < overlapEnd) {
          if (
            oldInterval.start === incomingInterval.start &&
            oldInterval.end === incomingInterval.end
          ) {
            if (!placed) {
              const updated = updateFromIncoming(row);
              placed = true;
              applied = updated;
              emitted.push(updated);
            }
            replaced = true;
          } else {
            const left = trimmedHighlightFragment(
              row.text,
              oldInterval.start,
              oldInterval.end,
              oldInterval.start,
              Math.min(incomingInterval.start, oldInterval.end),
            );
            const right = trimmedHighlightFragment(
              row.text,
              oldInterval.start,
              oldInterval.end,
              Math.max(incomingInterval.end, oldInterval.start),
              oldInterval.end,
            );
            const fragments = [left, right].filter(
              (fragment): fragment is NonNullable<typeof fragment> =>
                fragment !== null,
            );
            fragments.forEach((fragment, index) => {
              emitted.push(
                fragmentHighlight(
                  row,
                  index === 0
                    ? row.id
                    : createLocalAnnotationId("highlight"),
                  fragment.start,
                  fragment.end,
                  fragment.text,
                  oldInterval.sentence,
                ),
              );
            });
            replaced = true;
          }
        }
      }
    } else if (newText && oldText) {
      if (oldText === newText) {
        if (!placed) {
          const updated = updateFromIncoming(row);
          placed = true;
          applied = updated;
          emitted.push(updated);
        }
        replaced = true;
      } else if (newText.includes(oldText) && !oldInterval) {
        // The incoming highlight fully covers the older text highlight.
        replaced = true;
      } else if (
        newText.length > 0 &&
        oldText.includes(newText) &&
        !newText.includes(oldText) &&
        !incomingInterval
      ) {
        replaced = true;
        if (!hasStoredRects(row)) {
          const index = oldText.indexOf(newText);
          const fragments: Array<{ text: string; keepId: boolean }> = [];
          if (index > 0) {
            const prefix = oldText.slice(0, index).trim();
            if (prefix) fragments.push({ text: prefix, keepId: true });
          }
          const tail = oldText.slice(index + newText.length).trim();
          if (tail) fragments.push({ text: tail, keepId: false });
          fragments.forEach((fragment) => {
            emitted.push({
              ...row,
              id: fragment.keepId
                ? row.id
                : createLocalAnnotationId("highlight"),
              text: fragment.text,
              offsets: { ...(row.offsets ?? {}) },
            });
          });
        }
      }
    }

    if (replaced) {
      emitted.forEach(addRow);
    } else {
      addRow(row);
    }
  }

  if (!placed) {
    if (!result.some((row) => row.id === newRow.id)) {
      result.push(newRow);
    }
    applied =
      result.find((row) => row.id === newRow.id) ?? newRow;
  }

  return { highlights: result, applied: applied ?? newRow };
}

export function readLocalBookmarks(
  documentId: string,
  storage: StringStorage | null = browserStorage(),
): Bookmark[] {
  try {
    const rows = parseStoredArray(storage?.getItem(bookmarksStorageKey(documentId)) ?? null);
    const bookmarks: Bookmark[] = [];
    for (const value of rows) {
      if (!value || typeof value !== "object") continue;
      const row = value as Record<string, unknown>;
      const id = typeof row.id === "string" && row.id ? row.id : null;
      if (!id) continue;
      const page = Number(row.page_number);
      const pageNumber = Number.isFinite(page) && page >= 1 ? Math.trunc(page) : 1;
      bookmarks.push({
        id,
        document_id:
          typeof row.document_id === "string" && row.document_id
            ? row.document_id
            : documentId,
        page_number: pageNumber,
        label:
          typeof row.label === "string" && row.label
            ? row.label
            : `Page ${pageNumber}`,
        created_at: typeof row.created_at === "string" ? row.created_at : null,
      });
    }
    return bookmarks;
  } catch {
    return [];
  }
}

export function writeLocalBookmarks(
  documentId: string,
  bookmarks: Bookmark[],
  storage: StringStorage | null = browserStorage(),
): void {
  try {
    storage?.setItem(bookmarksStorageKey(documentId), JSON.stringify(bookmarks));
  } catch {
    // Private mode/quota: the in-memory React state still keeps working.
  }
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
