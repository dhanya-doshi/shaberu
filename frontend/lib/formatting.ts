/**
 * Markdown / structural text utilities shared by the reader and TTS layer.
 *
 * Extracted documents and pasted text may contain Markdown-style structure
 * (headings, lists, quotes, pipe tables, inline bold/italic/code). The reader
 * renders that structure while engines only speak the words, so this module
 * both parses blocks for display and strips syntax before speech synthesis.
 */

import type { SemanticBlock } from "./types";

export interface InlineToken {
  text: string;
  bold: boolean;
  italic: boolean;
  code: boolean;
}

const INLINE_PATTERN =
  /`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|(?<![*_])\*(?!\s)([^*]+?)(?<!\s)\*(?![*_])|(?<![\w_])_(?!\s)([^_]+?)(?<!\s)_(?![\w_])/;

/**
 * Parse inline Markdown (bold, italic, inline code) into styled runs.
 * Unmatched markers are kept as literal text so plain prose is unchanged.
 */
export function parseInlineMarkdown(text: string): InlineToken[] {
  const source = String(text ?? "");
  const tokens: InlineToken[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const match = INLINE_PATTERN.exec(source.slice(cursor));
    if (!match || match.index === undefined) break;
    const start = cursor + match.index;
    if (start > cursor) {
      tokens.push({
        text: source.slice(cursor, start),
        bold: false,
        italic: false,
        code: false,
      });
    }
    if (match[1] !== undefined) {
      tokens.push({ text: match[1], bold: false, italic: false, code: true });
    } else if (match[2] !== undefined || match[3] !== undefined) {
      tokens.push({
        text: match[2] ?? match[3] ?? "",
        bold: true,
        italic: false,
        code: false,
      });
    } else {
      tokens.push({
        text: match[4] ?? match[5] ?? "",
        bold: false,
        italic: true,
        code: false,
      });
    }
    cursor = start + match[0].length;
  }
  if (cursor < source.length) {
    tokens.push({
      text: source.slice(cursor),
      bold: false,
      italic: false,
      code: false,
    });
  }
  return tokens;
}

export interface FormattedSentenceToken {
  type: "word" | "space";
  text: string;
  wordIndex: number;
  bold: boolean;
  italic: boolean;
  code: boolean;
}

/**
 * Tokenize a sentence into display words preserving Markdown formatting while
 * keeping the exact word indexes used by playback word boundaries.
 */
export function tokenizeFormattedSentence(
  sentence: string,
): FormattedSentenceToken[] {
  const tokens = parseInlineMarkdown(sentence);
  const formatted: FormattedSentenceToken[] = [];
  let wordIndex = 0;
  for (const token of tokens) {
    const parts = token.text.match(/\s+|\S+/g) ?? [];
    for (const part of parts) {
      if (/^\s+$/.test(part)) {
        formatted.push({
          type: "space",
          text: part,
          wordIndex: -1,
          bold: false,
          italic: false,
          code: false,
        });
      } else {
        formatted.push({
          type: "word",
          text: part,
          wordIndex,
          bold: token.bold,
          italic: token.italic,
          code: token.code,
        });
        wordIndex += 1;
      }
    }
  }
  return formatted;
}

/** True when the text contains Markdown syntax tokens. */
export function hasMarkdownSyntax(text: string): boolean {
  return /(\*\*|__|`|^\s{0,3}#{1,6}\s|^\s{0,3}>\s?|^\s{0,3}[-*+]\s|\d+[.)]\s|\|)/m.test(
    String(text ?? ""),
  );
}

/**
 * True when the text contains single-delimiter inline emphasis (`*italic*`
 * or `_italic_`). `hasMarkdownSyntax` only fires on `**`/`__`, so a sentence
 * like "she *whispered* and left" would otherwise render its literal asterisks
 * in the Clean Text viewer — batch 17 routes those through the same token
 * formatter that strips the markers and applies <em>.
 */
export function hasInlineEmphasisMarkdown(text: string): boolean {
  const raw = String(text ?? "");
  if (!raw.includes("*") && !raw.includes("_")) return false;
  return (
    /\*[^*\s][^*\n]*\*/.test(raw) || /(?<![\w_])_[^_\s][^_\n]*_(?![\w_])/.test(raw)
  );
}

/**
 * Remove Markdown syntax tokens (headings, emphasis, code ticks, tables,
 * list/quote markers, links) while keeping every spoken word in order.
 */
export function stripMarkdownForSpeech(text: string): string {
  let plain = String(text ?? "");
  plain = plain.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  plain = plain.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  plain = plain.replace(/`{1,3}([^`]*)`{1,3}/g, "$1");
  plain = plain.replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_m, a, b) => a ?? b ?? "");
  plain = plain.replace(/(?<!\*)\*(?!\s)([^*]+?)(?<!\s)\*(?!\*)/g, "$1");
  plain = plain.replace(/(?<![\w_])_(?!\s)([^_]+?)(?<!\s)_(?![\w_])/g, "$1");
  plain = plain.replace(/~~(.+?)~~/g, "$1");
  plain = plain.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  plain = plain.replace(/^\s{0,3}>\s?/gm, "");
  plain = plain.replace(/^\s{0,3}(?:[-*+]|\d{1,4}[.)])\s+/gm, "");
  // Remove Markdown pipe-table separator rows before translating cell pipes
  // into spaces (otherwise ``---`` would be spoken as a word).
  plain = plain.replace(
    /^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)+\|?[ \t]*$/gm,
    " ",
  );
  plain = plain.replace(/\|/g, " ");
  plain = plain.replace(/[ \t]+/g, " ");
  plain = plain.replace(/\s+/g, " ");
  return plain.trim();
}

const MARKDOWN_HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const UNORDERED_LIST_LINE = /^\s{0,3}[-*+]\s+(.+)$/;
const ORDERED_LIST_LINE = /^\s{0,3}\d{1,4}[.)]\s+(.+)$/;
const BLOCKQUOTE_LINE = /^\s{0,3}>\s?(.*)$/;
const PIPE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;

function parsePipeRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isPipeTableStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (!line.includes("|")) return false;
  const next = lines[index + 1];
  if (next !== undefined && PIPE_SEPARATOR.test(next)) return true;
  if (next !== undefined && next.includes("|")) {
    return parsePipeRow(line).length >= 2 && parsePipeRow(next).length >= 2;
  }
  return false;
}

function consumePipeTable(
  lines: string[],
  start: number,
): { rows: string[][]; next: number } | null {
  if (!isPipeTableStart(lines, start)) return null;
  const rows: string[][] = [];
  let cursor = start;
  while (cursor < lines.length) {
    const line = lines[cursor];
    if (!line.trim()) break;
    if (PIPE_SEPARATOR.test(line)) {
      cursor += 1;
      continue;
    }
    if (!line.includes("|")) break;
    const cells = parsePipeRow(line);
    if (cells.length < 2) break;
    rows.push(cells);
    cursor += 1;
  }
  return rows.length > 0 ? { rows, next: cursor } : null;
}

function normalizeBlockRows(rows: string[][]): string[][] {
  const width = Math.max(...rows.map((row) => row.length), 0);
  return rows.map((row) => [
    ...row,
    ...Array.from({ length: width - row.length }, () => ""),
  ]);
}

/**
 * Client-side structural fallback: turn raw pasted/extracted Markdown into
 * semantic blocks (h1-h3, lists, quotes, tables, paragraphs). Inline emphasis
 * markers are intentionally preserved in ``text`` so the reader can style them.
 */
export function parseStructuredBlocks(raw: string): SemanticBlock[] {
  const lines = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const blocks: SemanticBlock[] = [];
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const text = paragraph
      .join("\n")
      .replace(/[ \t]+\n/g, "\n")
      .trim();
    paragraph = [];
    if (text) {
      blocks.push({ block_type: "paragraph", text, source: "client-markdown" });
    }
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const stripped = line.trim();
    if (!stripped) {
      flushParagraph();
      index += 1;
      continue;
    }

    const heading = MARKDOWN_HEADING.exec(stripped);
    if (heading) {
      flushParagraph();
      const level = Math.min(Math.max(heading[1].length, 1), 3);
      blocks.push({
        block_type: "heading",
        text: heading[2].trim(),
        level,
        source: "client-markdown",
      });
      index += 1;
      continue;
    }

    // Setext heading (Title\n==== / ----).
    if (
      index + 1 < lines.length &&
      /^\s*(=+|-+)\s*$/.test(lines[index + 1]) &&
      !/^\s*(?:\||\[|>|[-*+]\s)/.test(stripped)
    ) {
      flushParagraph();
      const underline = lines[index + 1].trim();
      blocks.push({
        block_type: "heading",
        text: stripped,
        level: underline.startsWith("=") ? 1 : 2,
        source: "client-markdown",
      });
      index += 2;
      continue;
    }

    if (BLOCKQUOTE_LINE.test(stripped)) {
      flushParagraph();
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const match = BLOCKQUOTE_LINE.exec(lines[index].trim());
        if (!match) break;
        if (match[1].trim()) quoteLines.push(match[1].trim());
        index += 1;
      }
      if (quoteLines.length > 0) {
        blocks.push({
          block_type: "blockquote",
          text: quoteLines.join("\n"),
          source: "client-markdown",
        });
      }
      continue;
    }

    if (UNORDERED_LIST_LINE.test(stripped)) {
      flushParagraph();
      const items: string[] = [];
      while (index < lines.length) {
        const match = UNORDERED_LIST_LINE.exec(lines[index].trim());
        if (!match) break;
        if (match[1].trim()) items.push(match[1].trim());
        index += 1;
      }
      if (items.length > 0) {
        blocks.push({
          block_type: "unordered_list",
          text: items.join("\n\n"),
          source: "client-markdown",
        });
      }
      continue;
    }

    if (ORDERED_LIST_LINE.test(stripped)) {
      flushParagraph();
      const items: string[] = [];
      while (index < lines.length) {
        const match = ORDERED_LIST_LINE.exec(lines[index].trim());
        if (!match) break;
        if (match[1].trim()) items.push(match[1].trim());
        index += 1;
      }
      if (items.length > 0) {
        blocks.push({
          block_type: "ordered_list",
          text: items.join("\n\n"),
          source: "client-markdown",
        });
      }
      continue;
    }

    const table = consumePipeTable(lines, index);
    if (table) {
      flushParagraph();
      const rows = normalizeBlockRows(table.rows);
      blocks.push({
        block_type: "table",
        text: rows.map((row) => row.join(" | ")).join("\n"),
        rows,
        source: "client-markdown",
      });
      index = table.next;
      continue;
    }

    paragraph.push(line);
    index += 1;
  }
  flushParagraph();
  return blocks;
}

/** True when a block should be rendered as a list/quote using markdown text. */
export function blockTypeOf(block: SemanticBlock | null | undefined): string {
  return String(block?.block_type || "paragraph");
}

/** Split a block's text into list items (marker removed). */
export function blockListItems(block: SemanticBlock): string[] {
  return String(block.text ?? "")
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^\s*(?:[-*+]\s+|\d{1,4}[.)]\s+)/, "")
        .trim(),
    )
    .filter(Boolean);
}
