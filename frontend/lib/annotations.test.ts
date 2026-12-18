import { describe, expect, it } from "vitest";

import {
  applyAutoSkip,
  autoSkipStorageKey,
  bookmarkForPage,
  bookmarksStorageKey,
  buildSentenceSegments,
  createLocalAnnotationId,
  DEFAULT_AUTO_SKIP_OVERRIDES,
  eraseHighlightIntervals,
  escapeRegExp,
  filterHighlights,
  findMatchRanges,
  findSentenceForText,
  highlightForSentence,
  highlightsForSentence,
  highlightsStorageKey,
  isLocalAnnotationId,
  locateSentenceRanges,
  mapSelectionTextRange,
  normalizeAutoSkipOverrides,
  normalizeBookPages,
  normalizePageText,
  pageTextOf,
  readAutoSkipOverrides,
  readGlobalAutoSkipOverrides,
  readLocalBookmarks,
  readLocalHighlights,
  removeAutoSkipOverrides,
  resolveHighlightIntervals,
  searchBook,
  skippedBlockFlags,
  splitAutoSkipSpans,
  writeAutoSkipOverrides,
  writeGlobalAutoSkipOverrides,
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

describe("page-relative highlight intervals", () => {
  const PAGE_TEXT = "because it is much easier";

  function pageHighlight(
    id: string,
    color: Highlight["color"],
    start: number,
    end: number,
    text = PAGE_TEXT.slice(start, end),
  ): Highlight {
    return highlight({
      id,
      page_number: 1,
      text,
      color,
      offsets: { start, end, start_offset: start, end_offset: end },
    });
  }

  function signature(rows: Highlight[]) {
    return rows
      .map((row) => [
        row.text,
        row.color,
        row.offsets.start,
        row.offsets.end,
      ])
      .sort((left, right) => Number(left[2]) - Number(right[2]));
  }

  it("normalizes page text whitespace", () => {
    expect(normalizePageText("  a\n\tb   c  ")).toBe("a b c");
  });

  it("fully overwrites an exact interval in place and slices page text", () => {
    const original = pageHighlight("h1", "yellow", 0, 25);
    const replaced = pageHighlight("h2", "green", 0, 25, "stale");
    const resolved = resolveHighlightIntervals(
      [original],
      replaced,
      PAGE_TEXT,
    );

    expect(resolved.highlights).toHaveLength(1);
    expect(resolved.applied.id).toBe("h1");
    expect(resolved.highlights[0]).toMatchObject({
      id: "h1",
      color: "green",
      text: PAGE_TEXT,
    });
  });

  it("trims a left overlap and removes swallowed whitespace", () => {
    const rows = resolveHighlightIntervals(
      [pageHighlight("h1", "yellow", 0, 25)],
      pageHighlight("h2", "blue", 0, 10),
      PAGE_TEXT,
    ).highlights;

    expect(signature(rows)).toEqual([
      ["because it", "blue", 0, 10],
      ["is much easier", "yellow", 11, 25],
    ]);
  });

  it("trims a right overlap and removes swallowed whitespace", () => {
    const rows = resolveHighlightIntervals(
      [pageHighlight("h1", "yellow", 0, 25)],
      pageHighlight("h2", "pink", 19, 25),
      PAGE_TEXT,
    ).highlights;

    expect(signature(rows)).toEqual([
      ["because it is much", "yellow", 0, 18],
      ["easier", "pink", 19, 25],
    ]);
  });

  it("splits a middle overlap into two surviving fragments", () => {
    const rows = resolveHighlightIntervals(
      [pageHighlight("h1", "yellow", 0, 25)],
      pageHighlight("h2", "blue", 11, 18),
      PAGE_TEXT,
    ).highlights;

    expect(signature(rows)).toEqual([
      ["because it", "yellow", 0, 10],
      ["is much", "blue", 11, 18],
      ["easier", "yellow", 19, 25],
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
  });

  it("merges adjacent same-color intervals", () => {
    const mergeText = "alpha beta gamma";
    const first = pageHighlight("h1", "yellow", 0, 6, "alpha");
    const second = pageHighlight("h2", "yellow", 6, 10, "beta");
    const rows = resolveHighlightIntervals(
      [first],
      second,
      mergeText,
    ).highlights;

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "h1",
      color: "yellow",
      text: "alpha beta",
    });
    expect(rows[0].offsets).toMatchObject({ start: 0, end: 10 });
  });

  it("partially erases a highlighted range without adding color", () => {
    const existing = [pageHighlight("h1", "yellow", 0, 25)];
    const remaining = eraseHighlightIntervals(existing, {
      pageNumber: 1,
      start: 11,
      end: 18,
      pageText: PAGE_TEXT,
    });

    expect(signature(remaining)).toEqual([
      ["because it", "yellow", 0, 10],
      ["easier", "yellow", 19, 25],
    ]);

    const afterLeftErase = eraseHighlightIntervals(remaining, {
      pageNumber: 1,
      start: 0,
      end: 10,
      pageText: PAGE_TEXT,
    });
    expect(signature(afterLeftErase)).toEqual([["easier", "yellow", 19, 25]]);
  });

  it("renders non-overlapping page-relative highlights and legacy rows", () => {
    const context = {
      page: 1,
      pageText: PAGE_TEXT,
      sentenceStart: 0,
      sentenceEnd: 25,
    };
    const rows = resolveHighlightIntervals(
      [pageHighlight("h1", "yellow", 0, 25)],
      pageHighlight("h2", "blue", 11, 18),
      PAGE_TEXT,
    ).highlights;
    const segments = buildSentenceSegments(
      PAGE_TEXT,
      "",
      rows,
      0,
      context,
    );

    expect(segments.map((segment) => segment.text).join("")).toBe(PAGE_TEXT);
    expect(
      segments
        .filter((segment) => segment.color)
        .map((segment) => [segment.text, segment.color]),
    ).toEqual([
      ["because it", "yellow"],
      ["is much", "blue"],
      ["easier", "yellow"],
    ]);
    // Every segment carries at most one color and one owning highlight id.
    expect(
      segments.every(
        (segment) =>
          segment.color === null ||
          typeof segment.highlightId === "string",
      ),
    ).toBe(true);
  });

  it("renders a cross-sentence interval inside both touched sentences", () => {
    const pageText = "Alpha beta. Gamma delta.";
    const sentences = ["Alpha beta.", "Gamma delta."];
    const ranges = locateSentenceRanges(pageText, sentences);
    expect(ranges).toEqual([
      { start: 0, end: 11 },
      { start: 12, end: 24 },
    ]);
    const row = highlight({
      id: "cross",
      page_number: 1,
      text: pageText.slice(6, 17),
      color: "green",
      offsets: { start: 6, end: 17, start_offset: 6, end_offset: 17 },
    });

    const first = buildSentenceSegments(sentences[0], "", [row], 0, {
      page: 1,
      pageText,
      sentenceStart: ranges[0].start,
      sentenceEnd: ranges[0].end,
    });
    const second = buildSentenceSegments(sentences[1], "", [row], 1, {
      page: 1,
      pageText,
      sentenceStart: ranges[1].start,
      sentenceEnd: ranges[1].end,
    });

    expect(
      first
        .filter((segment) => segment.color)
        .map((segment) => segment.text),
    ).toEqual(["beta."]);
    expect(
      second
        .filter((segment) => segment.color)
        .map((segment) => segment.text),
    ).toEqual(["Gamma"]);
  });

  it("maps DOM selections to normalized page offsets without sentence snapping", () => {
    const pageText = "Alpha beta. Gamma delta.";
    const domText = "Alpha beta.Gamma delta.";

    expect(mapSelectionTextRange(pageText, domText, 6, 10)).toEqual({
      start: 6,
      end: 10,
    });
    expect(mapSelectionTextRange(pageText, domText, 5, 10)).toEqual({
      start: 6,
      end: 10,
    });
    expect(mapSelectionTextRange(pageText, domText, 6, 14)).toEqual({
      start: 6,
      end: 15,
    });
    expect(
      mapSelectionTextRange("The whale swims.", "The whale swims.", 4, 7),
    ).toEqual({ start: 4, end: 7 });
    expect(
      mapSelectionTextRange("## Heading text", "Heading text", 0, 4),
    ).toEqual({ start: 3, end: 7 });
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

  it("filters every classic category and keeps sentence positions", () => {
    const pages = [
      {
        page: 1,
        sentences: [
          "Running Header",
          "Body sentence.",
          "$x^2 + y^2 = z^2$",
          "| A | B |\n| --- | --- |\n| 1 | 2 |",
          "* A footnote.",
          "doi:10.1000/xyz",
        ],
      },
      {
        page: 2,
        sentences: ["Running Header", "12", "Second body."],
      },
    ];
    const result = applyAutoSkip(pages, {
      mode: "classic",
      skipHeaders: true,
      skipFooters: true,
      skipFootnotes: true,
      skipTables: true,
      skipFormulas: true,
      skipCitations: true,
      skipPageNumbers: true,
      skipRepeatedHeadersFooters: true,
      skipFrontMatter: false,
      frontMatterPages: 1,
    });
    expect(result[0].sentences).toEqual([
      "",
      "Body sentence.",
      "",
      "",
      "",
      "",
    ]);
    expect(result[1].sentences).toEqual(["", "", "Second body."]);
  });

  it("honors each category toggle independently", () => {
    const pages = [
      {
        page: 1,
        sentences: ["E = mc^2", "doi:10.1000/xyz", "* Note."],
      },
    ];
    const result = applyAutoSkip(pages, {
      mode: "classic",
      skipFormulas: false,
      skipCitations: false,
      skipFootnotes: true,
      skipTables: false,
      skipHeaders: false,
      skipFooters: false,
      skipUrls: false,
      skipParentheses: false,
      skipBrackets: false,
      skipBraces: false,
      skipPageNumbers: false,
      skipRepeatedHeadersFooters: false,
      skipFrontMatter: false,
    });
    expect(result[0].sentences).toEqual([
      "E = mc^2",
      "doi:10.1000/xyz",
      "",
    ]);
  });

  it("skips inline spans while keeping them visible in split spans", () => {
    const sentence =
      "Read this (aside) [ref] {note} https://example.com/x now.";
    const spans = splitAutoSkipSpans(sentence, DEFAULT_AUTO_SKIP_OVERRIDES);
    expect(spans.filter((span) => span.skipped).map((span) => span.text)).toEqual([
      "(aside)",
      "[ref]",
      "{note}",
      "https://example.com/x",
    ]);
    const result = applyAutoSkip(
      [{ page: 1, sentences: [sentence] }],
      DEFAULT_AUTO_SKIP_OVERRIDES,
    );
    expect(result[0].sentences).toEqual(["Read this now."]);
  });

  it("uses semantic blocks in AI mode and respects muted block flags", () => {
    const blocks = [
      { block_type: "header", text: "Running Header" },
      { block_type: "paragraph", text: "Body sentence." },
      {
        block_type: "table",
        text: "A | B\n1 | 2",
        rows: [
          ["A", "B"],
          ["1", "2"],
        ],
      },
      { block_type: "footnote", text: "* Footnote text." },
      { block_type: "formula", text: "E = mc^2" },
      { block_type: "citation", text: "[1] Smith." },
    ];
    const pages = [
      {
        page: 1,
        blocks,
        sentences: [
          "Running Header",
          "Body sentence.",
          "A | B 1 | 2",
          "* Footnote text.",
          "E = mc^2",
          "[1] Smith.",
        ],
      },
    ];
    const overrides = { ...DEFAULT_AUTO_SKIP_OVERRIDES, mode: "ai" as const };
    const flags = skippedBlockFlags(pages, overrides);
    expect(flags).toEqual([[true, false, true, true, true, true]]);
    const result = applyAutoSkip(pages, overrides);
    expect(result[0].sentences).toEqual([
      "",
      "Body sentence.",
      "",
      "",
      "",
      "",
    ]);
  });

  it("AI mode ignores untagged classic pattern matches", () => {
    const pages = [
      { page: 1, sentences: ["* Footnote-like sentence.", "Body."] },
    ];
    const result = applyAutoSkip(pages, {
      ...DEFAULT_AUTO_SKIP_OVERRIDES,
      mode: "ai",
    });
    expect(result[0].sentences).toEqual(["* Footnote-like sentence.", "Body."]);
  });

  it("persists global defaults and falls back for books without overrides", () => {
    const storage = new MemoryStorage();
    const global = writeGlobalAutoSkipOverrides(
      { mode: "ai", skipTables: false },
      storage,
    );
    expect(global.mode).toBe("ai");
    expect(global.skipTables).toBe(false);
    expect(readGlobalAutoSkipOverrides(storage)).toEqual(global);
    expect(readAutoSkipOverrides("book-a", storage)).toEqual(global);

    writeAutoSkipOverrides(
      "book-a",
      { ...DEFAULT_AUTO_SKIP_OVERRIDES, mode: "classic", skipTables: true },
      storage,
    );
    expect(readAutoSkipOverrides("book-a", storage)).toMatchObject({
      mode: "classic",
      skipTables: true,
    });
    removeAutoSkipOverrides("book-a", storage);
    expect(readAutoSkipOverrides("book-a", storage)).toEqual(global);
  });

  it("keeps structured blocks, clean HTML and Markdown on normalized pages", () => {
    const pages = normalizeBookPages([
      {
        page: 1,
        text: "Heading\n\nBody.",
        blocks: [
          {
            block_type: "heading",
            text: "Heading",
            level: 2,
            html: "<h2>Heading</h2>",
            markdown: "## Heading",
          },
          { block_type: "paragraph", text: "Body." },
        ],
        clean_html: "<h2>Heading</h2><p>Body.</p>",
        markdown: "## Heading\n\nBody.",
      },
    ]);
    expect(pages[0].blocks).toHaveLength(2);
    expect(pages[0].blocks?.[0]).toMatchObject({
      block_type: "heading",
      level: 2,
      html: "<h2>Heading</h2>",
    });
    expect(pages[0].clean_html).toContain("<h2>Heading</h2>");
    expect(pages[0].markdown).toBe("## Heading\n\nBody.");
  });
});
