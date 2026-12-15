import { describe, expect, it } from "vitest";

import {
  applyAutoSkip,
  autoSkipStorageKey,
  bookmarkForPage,
  DEFAULT_AUTO_SKIP_OVERRIDES,
  filterHighlights,
  findMatchRanges,
  findSentenceForText,
  highlightForSentence,
  normalizeAutoSkipOverrides,
  readAutoSkipOverrides,
  searchBook,
  writeAutoSkipOverrides,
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
});

describe("findMatchRanges", () => {
  it("finds overlapping-safe case-insensitive ranges", () => {
    expect(findMatchRanges("The whale, the Whale.", "whale")).toEqual([
      { start: 4, end: 9 },
      { start: 15, end: 20 },
    ]);
    expect(findMatchRanges("text", "")).toEqual([]);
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
