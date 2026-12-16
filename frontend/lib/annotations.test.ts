import { describe, expect, it } from "vitest";

import {
  applyAutoSkip,
  autoSkipStorageKey,
  bookmarkForPage,
  bookmarksStorageKey,
  buildSentenceSegments,
  createLocalAnnotationId,
  DEFAULT_AUTO_SKIP_OVERRIDES,
  escapeRegExp,
  filterHighlights,
  findMatchRanges,
  findSentenceForText,
  highlightForSentence,
  highlightsForSentence,
  highlightsStorageKey,
  isLocalAnnotationId,
  normalizeAutoSkipOverrides,
  normalizeBookPages,
  pageTextOf,
  readAutoSkipOverrides,
  readLocalBookmarks,
  readLocalHighlights,
  resolveHighlightIntervals,
  searchBook,
  writeAutoSkipOverrides,
  writeLocalBookmarks,
  writeLocalHighlights,
} from "./annotations";
import type { StringStorage } from "./playback";
import type { Bookmark, Highlight, PageText } from "./types";

class MemoryStorage implements StringStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function highlight(overrides: Partial<Highlight> = {}): Highlight {
  return {
    id: "h1",
    document_id: "doc-1",
    page_number: 1,
    text: "First sentence.",
    color: "yellow",
    offsets: {},
    created_at: null,
    ...overrides,
  };
}

function bookmark(overrides: Partial<Bookmark> = {}): Bookmark {
  return {
    id: "b1",
    document_id: "doc-1",
    page_number: 2,
    label: "Page 2",
    created_at: null,
    ...overrides,
  };
}

const PAGES: PageText[] = [
  { page: 1, text: "The whale swims. A whale sings." },
  { page: 2, text: "Nothing here about ships." },
  { page: 3, text: "The WHALE returns." },
];

describe("searchBook", () => {
  it("returns sentence-level matches across every page", () => {
    const matches = searchBook(PAGES, "whale");

    expect(matches.map((match) => [match.page, match.sentence])).toEqual([
      [1, 0],
      [1, 1],
      [3, 0],
    ]);
    expect(matches[2].text).toBe("The WHALE returns.");
    expect(matches[0].occurrences).toBe(1);
  });

  it("counts repeated occurrences within one sentence", () => {
    const matches = searchBook(
      [{ page: 1, text: "Go go GO. Stop." }],
      "go",
    );

    expect(matches).toHaveLength(1);
    expect(matches[0].occurrences).toBe(3);
  });

  it("returns no matches for a blank query", () => {
    expect(searchBook(PAGES, "   ")).toEqual([]);
  });

  it("treats regex punctuation as literal text without throwing", () => {
    const query = "C++ (beta) [v1] * ^ $ \\ |";
    const matches = searchBook(
      [
        {
          page: 1,
          text: `Use ${query} here and ${query} again.`,
        },
      ],
      query,
    );

    expect(matches).toHaveLength(1);
    expect(matches[0].occurrences).toBe(2);
    expect(escapeRegExp("a.b*c")).toBe("a\\.b\\*c");
  });

  it("guards null page text and legacy content fields", () => {
    const legacyPages = [
      { page: 1, text: null, content: "Legacy whale text." },
      { page: 2, text: undefined },
      null,
    ] as unknown as PageText[];

    const pages = normalizeBookPages(legacyPages);

    expect(pages).toEqual([
      { page: 1, text: "Legacy whale text." },
      { page: 2, text: "" },
    ]);
    expect(pageTextOf(null)).toBe("");
    expect(searchBook(legacyPages, "whale")).toHaveLength(1);
  });
});

describe("findMatchRanges", () => {
  it("finds overlapping-safe case-insensitive ranges", () => {
    expect(findMatchRanges("The whale, the Whale.", "whale")).toEqual([
      { start: 4, end: 9 },
      { start: 15, end: 20 },
    ]);
    expect(findMatchRanges("text", "")).toEqual([]);
  });

  it("handles regex characters in the query literally", () => {
    expect(findMatchRanges("Price: $5.00 (USD)", "$5.00 (USD)")).toEqual([
      { start: 7, end: 18 },
    ]);
    expect(findMatchRanges("a+b", "a+b")).toEqual([{ start: 0, end: 3 }]);
  });
});

describe("highlight and bookmark helpers", () => {
  it("filters highlights by color and keeps the full list for all", () => {
    const rows = [
      highlight({ id: "a", color: "yellow" }),
      highlight({ id: "b", color: "blue" }),
      highlight({ id: "c", color: "yellow" }),
    ];
    expect(filterHighlights(rows, "all")).toHaveLength(3);
    expect(filterHighlights(rows, "yellow").map((row) => row.id)).toEqual([
      "a",
      "c",
    ]);
  });

  it("matches sentence highlights on the same page", () => {
    const rows = [
      highlight({ page_number: 2, text: "Second sentence." }),
      highlight({ page_number: 1, text: "First sentence." }),
    ];
    expect(highlightForSentence(rows, 1, "First sentence.")?.id).toBe("h1");
    expect(
      highlightForSentence(rows, 1, "Before. First sentence. After."),
    ).toBe(rows[1]);
    expect(highlightForSentence(rows, 3, "First sentence.")).toBeNull();
  });

  it("finds a sentence for a highlight jump", () => {
    const pages = [
      { page: 1, text: "Alpha beta. Gamma delta." },
      { page: 2, text: "Epsilon zeta." },
    ];
    expect(findSentenceForText(pages, 1, "Gamma")).toEqual({
      page: 1,
      sentence: 1,
    });
    expect(findSentenceForText(pages, 2, "missing")).toBeNull();
  });

  it("finds a bookmark for a page", () => {
    const rows = [bookmark({ id: "a", page_number: 1 }), bookmark()];
    expect(bookmarkForPage(rows, 2)?.id).toBe("b1");
    expect(bookmarkForPage(rows, 9)).toBeNull();
  });

  it("returns every highlight overlapping a sentence", () => {
    const rows = [
      highlight({ id: "a", page_number: 1, text: "whale", color: "blue" }),
      highlight({ id: "b", page_number: 1, text: "swims", color: "pink" }),
      highlight({ id: "c", page_number: 2, text: "whale", color: "green" }),
    ];
    expect(
      highlightsForSentence(rows, 1, "The whale swims.").map((row) => row.id),
    ).toEqual(["a", "b"]);
  });

  it("splits sentence text into colored and search-matched segments", () => {
    const rows = [
      highlight({
        id: "a",
        page_number: 1,
        text: "whale",
        color: "blue",
        offsets: { start: 4, end: 9, sentence: 0 },
      }),
    ];
    const segments = buildSentenceSegments(
      "The whale swims.",
      "swims",
      rows,
      0,
    );

    expect(segments.map((segment) => segment.text).join("")).toBe(
      "The whale swims.",
    );
    const colored = segments.find((segment) => segment.color === "blue");
    expect(colored?.text).toBe("whale");
    expect(colored?.highlightId).toBe("a");
    const matched = segments.find((segment) => segment.match);
    expect(matched?.text).toBe("swims");
  });

  it("replaces overlapping highlight intervals and splits sub-ranges", () => {
    const original = highlight({
      id: "h1",
      page_number: 1,
      text: "because it is much easier",
      color: "yellow",
      offsets: { start: 0, end: 25, sentence: 0 },
    });
    const created = highlight({
      id: "h2",
      page_number: 1,
      text: "is much",
      color: "blue",
      offsets: { start: 11, end: 18, sentence: 0 },
    });

    const resolved = resolveHighlightIntervals([original], created);

    expect(resolved.highlights).toHaveLength(3);
    expect(
      resolved.highlights.map((row) => [
        row.text,
        row.color,
        row.offsets.start,
        row.offsets.end,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["is much", "blue", 11, 18],
        ["because it", "yellow", 0, 10],
        ["easier", "yellow", 19, 25],
      ]),
    );
    expect(new Set(resolved.highlights.map((row) => row.id)).size).toBe(3);

    const rightFragment = resolved.highlights.find(
      (row) =>
        row.offsets.start === 19 && row.offsets.end === 25,
    );
    expect(rightFragment).toBeDefined();
    const recolored = resolveHighlightIntervals(
      resolved.highlights,
      highlight({
        id: "h3",
        page_number: 1,
        text: "easier",
        color: "pink",
        offsets: { start: 19, end: 25, sentence: 0 },
      }),
    );
    const recoloredRows = recolored.highlights.filter(
      (row) => row.offsets.start === 19 && row.offsets.end === 25,
    );
    expect(recoloredRows).toHaveLength(1);
    expect(recoloredRows[0]).toMatchObject({
      id: rightFragment?.id,
      text: "easier",
      color: "pink",
    });
    expect(recolored.applied.id).toBe(rightFragment?.id);
    expect(recolored.highlights).toHaveLength(3);

    const overwritten = resolveHighlightIntervals(
      resolved.highlights,
      highlight({
        id: "h4",
        page_number: 1,
        text: "is much",
        color: "green",
        offsets: { start: 11, end: 18, sentence: 0 },
      }),
    );
    const overwrittenRows = overwritten.highlights.filter(
      (row) => row.offsets.start === 11 && row.offsets.end === 18,
    );
    expect(overwrittenRows).toHaveLength(1);
    expect(overwrittenRows[0]).toMatchObject({
      id: "h2",
      text: "is much",
      color: "green",
    });
    expect(overwritten.highlights).toHaveLength(3);
  });

  it("persists local highlight and bookmark fallbacks", () => {
    const storage = new MemoryStorage();
    const localHighlight = highlight({
      id: createLocalAnnotationId("highlight"),
      color: "purple",
    });
    const localBookmark = bookmark({
      id: createLocalAnnotationId("bookmark"),
    });

    writeLocalHighlights("doc-1", [localHighlight], storage);
    writeLocalBookmarks("doc-1", [localBookmark], storage);

    expect(isLocalAnnotationId(localHighlight.id)).toBe(true);
    expect(isLocalAnnotationId("server-id")).toBe(false);
    expect(highlightsStorageKey("doc-1")).toBe("shaberu.highlights.doc-1");
    expect(bookmarksStorageKey("doc-1")).toBe("shaberu.bookmarks.doc-1");
    expect(readLocalHighlights("doc-1", storage)).toEqual([localHighlight]);
    expect(readLocalBookmarks("doc-1", storage)).toEqual([localBookmark]);
  });
});

describe("auto-skip overrides", () => {
  it("normalizes partial and out-of-range values", () => {
    expect(
      normalizeAutoSkipOverrides({ skipFrontMatter: true, frontMatterPages: 99 }),
    ).toEqual({
      ...DEFAULT_AUTO_SKIP_OVERRIDES,
      skipFrontMatter: true,
      frontMatterPages: 50,
    });
  });

  it("reads and writes per-book overrides", () => {
    const storage = new MemoryStorage();
    const saved = writeAutoSkipOverrides(
      "doc-1",
      {
        skipPageNumbers: false,
        skipRepeatedHeadersFooters: false,
        skipFrontMatter: true,
        frontMatterPages: 2,
      },
      storage,
    );

    expect(storage.getItem(autoSkipStorageKey("doc-1"))).toContain(
      '"frontMatterPages":2',
    );
    expect(readAutoSkipOverrides("doc-1", storage)).toEqual(saved);
    expect(readAutoSkipOverrides("unknown-doc", storage)).toEqual(
      DEFAULT_AUTO_SKIP_OVERRIDES,
    );
  });

  it("blanks skipped sentences while preserving sentence indices", () => {
    const pages = [
      { page: 1, sentences: ["Chapter One", "Real first sentence."] },
      { page: 2, sentences: ["12", "Running Header", "Body sentence."] },
      { page: 3, sentences: ["Running Header", "Page 3"] },
    ];

    const result = applyAutoSkip(pages, {
      skipPageNumbers: true,
      skipRepeatedHeadersFooters: true,
      skipFrontMatter: true,
      frontMatterPages: 1,
    });

    expect(result[0].sentences).toEqual(["", ""]);
    expect(result[1].sentences).toEqual(["", "", "Body sentence."]);
    expect(result[2].sentences).toEqual(["", ""]);
  });

  it("respects disabled toggles", () => {
    const pages = [{ page: 1, sentences: ["12", "Body."] }];
    const result = applyAutoSkip(pages, {
      skipPageNumbers: false,
      skipRepeatedHeadersFooters: false,
      skipFrontMatter: false,
      frontMatterPages: 1,
    });
    expect(result).toEqual(pages);
  });
});
