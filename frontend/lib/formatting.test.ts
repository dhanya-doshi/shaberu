import { describe, expect, it } from "vitest";

import {
  hasMarkdownSyntax,
  parseInlineMarkdown,
  parseStructuredBlocks,
  stripMarkdownForSpeech,
  tokenizeFormattedSentence,
} from "./formatting";

describe("Markdown text formatting", () => {
  it("parses inline bold, italic and code tokens", () => {
    expect(parseInlineMarkdown("Plain **bold** and *italic* and `code`.")).toEqual([
      { text: "Plain ", bold: false, italic: false, code: false },
      { text: "bold", bold: true, italic: false, code: false },
      { text: " and ", bold: false, italic: false, code: false },
      { text: "italic", bold: false, italic: true, code: false },
      { text: " and ", bold: false, italic: false, code: false },
      { text: "code", bold: false, italic: false, code: true },
      { text: ".", bold: false, italic: false, code: false },
    ]);
    expect(parseInlineMarkdown("plain prose")).toEqual([
      { text: "plain prose", bold: false, italic: false, code: false },
    ]);
  });

  it("tokenizes formatted sentences with stable spoken word indexes", () => {
    const tokens = tokenizeFormattedSentence("A **bold** `word` here.");
    expect(tokens.filter((token) => token.type === "word")).toEqual([
      { type: "word", text: "A", wordIndex: 0, bold: false, italic: false, code: false },
      { type: "word", text: "bold", wordIndex: 1, bold: true, italic: false, code: false },
      { type: "word", text: "word", wordIndex: 2, bold: false, italic: false, code: true },
      { type: "word", text: "here.", wordIndex: 3, bold: false, italic: false, code: false },
    ]);
  });

  it("strips Markdown syntax while keeping spoken words in order", () => {
    const raw =
      "## Title\n\nA **bold** *italic* `code` paragraph.\n- First item\n1. Second item\n> quoted **line**\n| Name | Value |\n| --- | --- |\n| A | B |";
    expect(hasMarkdownSyntax(raw)).toBe(true);
    expect(stripMarkdownForSpeech(raw)).toBe(
      "Title A bold italic code paragraph. First item Second item quoted line Name Value A B",
    );
    expect(stripMarkdownForSpeech("plain prose.")).toBe("plain prose.");
  });

  it("parses structured blocks for headings, lists, quotes, tables and paragraphs", () => {
    const raw = [
      "# Chapter One",
      "",
      "Intro **text** here.",
      "",
      "- first item",
      "- second item",
      "",
      "1. ordered one",
      "2. ordered two",
      "",
      "> quoted line",
      "",
      "| Name | Value |",
      "| --- | --- |",
      "| A | B |",
    ].join("\n");
    const blocks = parseStructuredBlocks(raw);
    expect(blocks.map((block) => block.block_type)).toEqual([
      "heading",
      "paragraph",
      "unordered_list",
      "ordered_list",
      "blockquote",
      "table",
    ]);
    expect(blocks[0]).toMatchObject({ level: 1, text: "Chapter One" });
    expect(blocks[1]).toMatchObject({ text: "Intro **text** here." });
    expect(blocks[2].text.split(/\n+/)).toEqual(["first item", "second item"]);
    expect(blocks[3].text.split(/\n+/)).toEqual([
      "ordered one",
      "ordered two",
    ]);
    expect(blocks[4].text).toBe("quoted line");
    expect(blocks[5].rows).toEqual([
      ["Name", "Value"],
      ["A", "B"],
    ]);
  });
});
