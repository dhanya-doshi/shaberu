"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AppearanceSettingsModal } from "@/components/appearance-settings";
import { useAppearance } from "@/components/appearance-provider";
import { SleepTimerButton } from "@/components/sleep-timer-control";
import {
  ArrowDownIcon,
  BookIcon,
  BookmarkIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  HeadphonesIcon,
  ListIcon,
  MicIcon,
  MoreIcon,
  NotesIcon,
  PaletteIcon,
  PauseIcon,
  PlayIcon,
  Skip15Icon,
  TimelineIcon,
  XIcon,
} from "@/components/icons";
import { usePlayback } from "@/components/playback-provider";
import { ReaderMoreDrawer } from "@/components/reader-more-drawer";
import {
  SelectionToolbar,
  type PendingSelection,
} from "@/components/selection-toolbar";
import { OdometerNumber } from "@/components/odometer-number";
import { SpeedPopover } from "@/components/speed-control";
import { StudyDrawer, type StudyTab } from "@/components/study-drawer";
import { TimelineTree } from "@/components/timeline-tree";
import { TocDrawer } from "@/components/toc-drawer";
import { VoicePicker } from "@/components/voice-picker";
import { VoiceStudioModal } from "@/components/voice-studio-modal";
import {
  API_URL,
  createBookmark,
  createHighlight,
  deleteBookmark,
  deleteHighlight,
  eraseHighlight,
  errorMessage,
  getRecap,
  listBookmarks,
  listHighlights,
  recordUsageSession,
} from "@/lib/api";
import {
  runAdaptiveWarmup,
  synthesizeChapter,
} from "@/lib/local-tts";
import { SHABERU_VOICE_CATALOG } from "@/lib/voices";
import {
  applyAutoSkip,
  blockSentenceCount,
  buildSentenceSegments,
  DEFAULT_AUTO_SKIP_OVERRIDES,
  bookmarkForPage,
  eraseHighlightIntervals,
  findSentenceForText,
  highlightsForSentence,
  isLocalAnnotationId,
  locateSentenceRanges,
  normalizeBookPages,
  normalizePageText,
  pageTextOf,
  readAutoSkipOverrides,
  removeAutoSkipOverrides,
  resolveHighlightIntervals,
  searchBook,
  selectionPageRange,
  skippedBlockFlags,
  splitAutoSkipSpans,
  writeAutoSkipOverrides,
  type SentencePageContext,
  type TextRange,
} from "@/lib/annotations";
import { buildParagraphs, flattenParagraphs } from "@/lib/audio";
import {
  hasMarkdownSyntax,
  parseStructuredBlocks,
  stripMarkdownForSpeech,
  tokenizeFormattedSentence,
} from "@/lib/formatting";
import { readerFontFamily } from "@/lib/appearance";
import { getActiveWord, subscribeActiveWord } from "@/lib/word-highlight";
import { detectScript, preferredVoiceForScript } from "@/lib/language";
import {
  getOfflineChapter,
  listOfflinePages,
  saveOfflineChapter,
} from "@/lib/offline";
import {
  readResumePosition,
  type PlaybackPageSentences,
} from "@/lib/playback";
import {
  countPageWords,
  estimatePageSeconds,
  formatTimelineClock,
  type TimelineTocEntry,
} from "@/lib/timeline";
import { sliceSegmentsForWord, tokenizeSentence } from "@/lib/words";
import {
  USAGE_HEARTBEAT_INTERVAL_MS,
  USAGE_HEARTBEAT_SECONDS,
  appendLocalUsageSession,
  classifyUsageMode,
  estimateUsageWords,
  isActiveReadingSession,
} from "@/lib/usage-analytics";
import type {
  AutoSkipOverrides,
  Bookmark,
  DocumentDetail,
  Highlight,
  HighlightColor,
  Recap,
  SemanticBlock,
  VoicePreset,
} from "@/lib/types";

const PdfViewer = dynamic(
  () => import("@/components/pdf-viewer").then((module) => module.PdfViewer),
  {
    ssr: false,
    loading: () => (
      <div className="mx-auto flex h-96 w-full max-w-2xl items-center justify-center rounded-xl border border-line bg-white/[0.03]">
        <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/30 border-t-white" />
      </div>
    ),
  },
);

interface ParagraphBlock {
  sentences: string[];
  firstLocal: number;
  firstGlobal: number;
  highlights: Highlight[];
  highlightSignature: string;
}

interface ParagraphChunkProps {
  page: number;
  sentences: string[];
  /** Page-local sentence index of this paragraph's first sentence. */
  firstLocal: number;
  /** Whole-book sentence index of this paragraph's first sentence. */
  firstGlobal: number;
  /** Local sentence index currently spoken inside this paragraph, or -1. */
  activeSentenceLocal: number;
  highlights: Highlight[];
  highlightSignature: string;
  searchTerm: string;
  activeSearchSentence: number;
  pageText: string;
  sentenceRanges: TextRange[];
  fontFamily: string;
  fontSize: number;
  bold: boolean;
  autoSkipOverrides: AutoSkipOverrides;
  skippedSentences?: boolean[];
  onSelectSentence: (page: number, sentence: number, wordIndex?: number) => void;
}

interface SentenceSpansProps {
  page: number;
  sentence: string;
  localIndex: number;
  globalIndex: number;
  isActive: boolean;
  highlights: Highlight[];
  searchTerm: string;
  isActiveSearch: boolean;
  muted: boolean;
  pageContext?: SentencePageContext;
  autoSkipOverrides: AutoSkipOverrides;
  onSelectSentence: (page: number, sentence: number, wordIndex?: number) => void;
}

function SentenceSpans({
  page,
  sentence,
  localIndex,
  globalIndex,
  isActive,
  highlights,
  searchTerm,
  isActiveSearch,
  muted,
  pageContext,
  autoSkipOverrides,
  onSelectSentence,
}: SentenceSpansProps) {
  const sentenceHighlights = highlightsForSentence(
    highlights,
    page,
    sentence,
    localIndex,
    pageContext,
  );
  const primaryColor = sentenceHighlights[0]?.color;
  const segments = buildSentenceSegments(
    sentence,
    searchTerm,
    sentenceHighlights,
    localIndex,
    pageContext,
  );
  const spans = splitAutoSkipSpans(sentence, autoSkipOverrides);
  const className = `reader-sentence mr-1 inline align-baseline ${
    isActive ? "reader-sentence-active" : ""
  } ${isActiveSearch ? "ring-2 ring-yellow-300/70" : ""} ${
    muted ? "reader-sentence-skipped" : ""
  }`;

  if (muted) {
    return (
      <span
        data-page={page}
        data-sentence={localIndex}
        data-sentence-global={globalIndex}
        data-highlight-color={primaryColor}
        className={className}
      >
        {stripMarkdownForSpeech(sentence)}
      </span>
    );
  }

  if (hasMarkdownSyntax(sentence)) {
    const tokens = tokenizeFormattedSentence(sentence);
    const displayText = tokens.map((token) => token.text).join("");
    const formattedSegments = buildSentenceSegments(
      displayText,
      searchTerm,
      sentenceHighlights,
      localIndex,
      pageContext,
    );
    let displayCursor = 0;
    return (
      <span
        data-page={page}
        data-sentence={localIndex}
        data-sentence-global={globalIndex}
        data-highlight-color={primaryColor}
        aria-current={isActive ? "true" : undefined}
        onClick={() => {
          if (window.getSelection()?.toString().trim()) return;
          onSelectSentence(page, localIndex, 0);
        }}
        className={className}
      >
        {tokens.map((token, tokenIndex) => {
          const tokenStart = displayCursor;
          displayCursor += token.text.length;
          if (token.type === "space") {
            return <span key={`space-${tokenIndex}`}>{token.text}</span>;
          }
          const pieces = sliceSegmentsForWord(
            displayText,
            tokenStart,
            displayCursor,
            formattedSegments,
          );
          const word = (
            <span
              role="button"
              tabIndex={0}
              data-word-index={token.wordIndex}
              data-word-id={`${page}-${localIndex}-${token.wordIndex}`}
              aria-label={`Play from word ${token.text}`}
              onClick={(event) => {
                event.stopPropagation();
                if (window.getSelection()?.toString().trim()) return;
                onSelectSentence(page, localIndex, token.wordIndex);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                onSelectSentence(page, localIndex, token.wordIndex);
              }}
              className="reader-word"
            >
              {pieces.map((piece, pieceIndex) => {
                if (!piece.color && !piece.match) {
                  return <span key={pieceIndex}>{piece.text}</span>;
                }
                return (
                  <mark
                    key={`${pieceIndex}-${piece.text}`}
                    data-highlight-color={piece.color ?? undefined}
                    data-search-match={piece.match ? "true" : undefined}
                    className={`rounded-[2px] ${
                      piece.match ? "ring-1 ring-yellow-300/80" : ""
                    }`}
                  >
                    {piece.text}
                  </mark>
                );
              })}
            </span>
          );
          let content = word;
          if (token.code) {
            content = <code className="rounded bg-white/10 px-1">{content}</code>;
          }
          if (token.italic) content = <em>{content}</em>;
          if (token.bold) content = <strong>{content}</strong>;
          return <Fragment key={`token-${tokenIndex}`}>{content}</Fragment>;
        })}
      </span>
    );
  }

  let charOffset = 0;
  let spokenWordCursor = 0;

  return (
    <span
      data-page={page}
      data-sentence={localIndex}
      data-sentence-global={globalIndex}
      data-highlight-color={primaryColor}
      aria-current={isActive ? "true" : undefined}
      onClick={() => {
        if (window.getSelection()?.toString().trim()) return;
        onSelectSentence(page, localIndex, 0);
      }}
      className={className}
    >
      {spans.map((span, spanIndex) => {
        const spanStart = charOffset;
        charOffset += span.text.length;
        if (span.skipped) {
          return (
            <span
              key={`skip-${spanIndex}`}
              className="autoskip-inline"
              data-autoskip="true"
            >
              {span.text}
            </span>
          );
        }
        const parts = tokenizeSentence(span.text);
        return parts.map((part, partIndex) => {
          if (part.type === "space") {
            return (
              <span key={`space-${spanIndex}-${partIndex}`}>{part.text}</span>
            );
          }
          const wordIndex = spokenWordCursor;
          spokenWordCursor += 1;
          const absoluteStart = spanStart + part.start;
          const absoluteEnd = spanStart + part.end;
          const pieces = sliceSegmentsForWord(
            sentence,
            absoluteStart,
            absoluteEnd,
            segments,
          );
          return (
            <span
              key={`word-${spanIndex}-${partIndex}`}
              role="button"
              tabIndex={0}
              data-word-index={wordIndex}
              data-word-id={`${page}-${localIndex}-${wordIndex}`}
              aria-label={`Play from word ${part.text}`}
              onClick={(event) => {
                event.stopPropagation();
                if (window.getSelection()?.toString().trim()) return;
                onSelectSentence(page, localIndex, wordIndex);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                onSelectSentence(page, localIndex, wordIndex);
              }}
              className="reader-word"
            >
              {pieces.map((piece, pieceIndex) => {
                if (!piece.color && !piece.match) {
                  return <span key={pieceIndex}>{piece.text}</span>;
                }
                return (
                  <mark
                    key={`${pieceIndex}-${piece.text}`}
                    data-highlight-color={piece.color ?? undefined}
                    data-search-match={piece.match ? "true" : undefined}
                    className={`rounded-[2px] ${
                      piece.match ? "ring-1 ring-yellow-300/80" : ""
                    }`}
                  >
                    {piece.text}
                  </mark>
                );
              })}
            </span>
          );
        });
      })}
    </span>
  );
}

/**
 * One paragraph in Clean Text View. Memoized so word-by-word playback only
 * re-renders the paragraph containing the active sentence/word instead of the
 * whole book.
 */
const ParagraphChunk = memo(
  function ParagraphChunk({
    page,
    sentences,
    firstLocal,
    firstGlobal,
    activeSentenceLocal,
    highlights,
    searchTerm,
    activeSearchSentence,
    pageText,
    sentenceRanges,
    fontFamily,
    fontSize,
    bold,
    autoSkipOverrides,
    skippedSentences,
    onSelectSentence,
  }: ParagraphChunkProps) {
    const lineHeight = Math.round(fontSize * 1.75);
    return (
      <p
        className="reader-paragraph scroll-mt-24"
        style={{
          fontFamily,
          fontSize: `${fontSize}px`,
          fontWeight: bold ? 700 : 400,
          lineHeight: `${lineHeight}px`,
        }}
      >
        {sentences.map((sentence, sentenceIndex) => {
          const localIndex = firstLocal + sentenceIndex;
          const located = sentenceRanges[localIndex];
          const pageContext: SentencePageContext | undefined =
            located && located.start >= 0
              ? {
                  page,
                  pageText,
                  sentenceStart: located.start,
                  sentenceEnd: located.end,
                }
              : undefined;
          return (
            <SentenceSpans
              key={sentenceIndex}
              page={page}
              sentence={sentence}
              localIndex={localIndex}
              globalIndex={firstGlobal + sentenceIndex}
              isActive={activeSentenceLocal === sentenceIndex}
              highlights={highlights}
              searchTerm={searchTerm}
              isActiveSearch={activeSearchSentence === localIndex}
              muted={Boolean(skippedSentences?.[localIndex])}
              pageContext={pageContext}
              autoSkipOverrides={autoSkipOverrides}
              onSelectSentence={onSelectSentence}
            />
          );
        })}
      </p>
    );
  },
  function areParagraphPropsEqual(
    previous: ParagraphChunkProps,
    next: ParagraphChunkProps,
  ) {
    if (previous.page !== next.page) return false;
    if (previous.sentences !== next.sentences) return false;
    if (
      previous.firstLocal !== next.firstLocal ||
      previous.firstGlobal !== next.firstGlobal
    ) {
      return false;
    }
    if (previous.activeSentenceLocal !== next.activeSentenceLocal) return false;
    if (previous.highlightSignature !== next.highlightSignature) return false;
    if (previous.searchTerm !== next.searchTerm) return false;
    if (previous.pageText !== next.pageText) return false;
    if (previous.sentenceRanges !== next.sentenceRanges) return false;
    if (previous.activeSearchSentence !== next.activeSearchSentence) {
      return false;
    }
    if (
      previous.fontFamily !== next.fontFamily ||
      previous.fontSize !== next.fontSize ||
      previous.bold !== next.bold
    ) {
      return false;
    }
    if (previous.autoSkipOverrides !== next.autoSkipOverrides) return false;
    if (previous.skippedSentences !== next.skippedSentences) return false;
    return true;
  },
);

interface SemanticBlockChunkProps {
  block: SemanticBlock;
  page: number;
  firstLocal: number;
  firstGlobal: number;
  count: number;
  pageSentences: string[];
  activeSentenceLocal: number;
  muted: boolean;
  skippedSentenceFlags?: boolean[];
  highlights: Highlight[];
  searchTerm: string;
  activeSearchSentence: number;
  pageText: string;
  sentenceRanges: TextRange[];
  fontFamily: string;
  fontSize: number;
  bold: boolean;
  autoSkipOverrides: AutoSkipOverrides;
  onSelectSentence: (page: number, sentence: number, wordIndex?: number) => void;
}

const SemanticBlockChunk = memo(
  function SemanticBlockChunk({
    block,
    page,
    firstLocal,
    firstGlobal,
    count,
    pageSentences,
    activeSentenceLocal,
    muted,
    skippedSentenceFlags,
    highlights,
    searchTerm,
    activeSearchSentence,
    pageText,
    sentenceRanges,
    fontFamily,
    fontSize,
    bold,
    autoSkipOverrides,
    onSelectSentence,
  }: SemanticBlockChunkProps) {
    const blockType = String(block.block_type || "paragraph");

    if (blockType === "table" && block.rows && block.rows.length > 0) {
      const [head, ...body] = block.rows;
      return (
        <div
          className={`semantic-table-wrap ${muted ? "autoskip-block" : ""}`}
          data-block-type="table"
          data-page={page}
          data-sentence-global={firstGlobal}
        >
          <table className="semantic-table">
            <thead>
              <tr>
                {head.map((cell, cellIndex) => (
                  <th key={cellIndex}>{cell}</th>
                ))}
              </tr>
            </thead>
            {body.length > 0 && (
              <tbody>
                {body.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex}>{cell || "\u00a0"}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      );
    }

    if (
      (blockType === "unordered_list" || blockType === "ordered_list") &&
      block.text
    ) {
      const items = String(block.text)
        .split(/\n+/)
        .map((item) =>
          item
            .trim()
            .replace(/^\s*(?:[-*+]\s+|\d{1,4}[.)]\s+)/, "")
            .trim(),
        )
        .filter(Boolean);
      const ListTag = blockType === "ordered_list" ? "ol" : "ul";
      let itemCursor = 0;
      return (
        <ListTag
          className={`semantic-block semantic-list ${
            blockType === "ordered_list"
              ? "semantic-ordered-list list-decimal"
              : "semantic-unordered-list list-disc"
          } list-inside space-y-1 pl-1 ${muted ? "autoskip-block" : ""}`}
          style={{ fontFamily, fontSize: `${fontSize}px`, lineHeight: `${Math.round(fontSize * 1.68)}px` }}
          data-block-type={blockType}
          data-page={page}
          data-sentence-global={firstGlobal}
        >
          {items.map((item, itemIndex) => {
            const itemSentences = flattenParagraphs(buildParagraphs(item));
            const itemStart = itemCursor;
            itemCursor += itemSentences.length;
            return (
              <li key={itemIndex}>
                {itemSentences.map((sentence, sentenceIndex) => {
                  const localIndex = firstLocal + itemStart + sentenceIndex;
                  const located = sentenceRanges[localIndex];
                  const pageContext: SentencePageContext | undefined =
                    located && located.start >= 0
                      ? {
                          page,
                          pageText,
                          sentenceStart: located.start,
                          sentenceEnd: located.end,
                        }
                      : undefined;
                  return (
                    <SentenceSpans
                      key={sentenceIndex}
                      page={page}
                      sentence={sentence}
                      localIndex={localIndex}
                      globalIndex={firstGlobal + itemStart + sentenceIndex}
                      isActive={
                        activeSentenceLocal === itemStart + sentenceIndex
                      }
                      highlights={highlights}
                      searchTerm={searchTerm}
                      isActiveSearch={activeSearchSentence === localIndex}
                      muted={muted}
                      pageContext={pageContext}
                      autoSkipOverrides={autoSkipOverrides}
                      onSelectSentence={onSelectSentence}
                    />
                  );
                })}
              </li>
            );
          })}
        </ListTag>
      );
    }

    const sentences = pageSentences.slice(firstLocal, firstLocal + count);
    const level = Math.min(Math.max(block.level || 1, 1), 3);
    const headingScale = [1.45, 1.25, 1.1][level - 1] ?? 1.1;
    const scale =
      blockType === "heading"
        ? headingScale
        : blockType === "header" ||
            blockType === "footer" ||
            blockType === "footnote" ||
            blockType === "citation" ||
            blockType === "formula"
          ? 0.9
          : 1;
    const computedSize = Math.max(Math.round(fontSize * scale), 11);
    const style = {
      fontFamily:
        blockType === "formula"
          ? "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
          : fontFamily,
      fontSize: `${computedSize}px`,
      lineHeight: `${Math.round(computedSize * 1.68)}px`,
      fontWeight:
        blockType === "heading"
          ? 700
          : blockType === "formula"
            ? 500
            : bold
              ? 700
              : 400,
    };
    const className = `semantic-block semantic-block-${blockType} ${
      blockType === "heading"
        ? `semantic-heading semantic-heading-${level}`
        : ""
    } ${muted ? "autoskip-block" : ""}`;
    const content = sentences.map((sentence, sentenceIndex) => {
      const localIndex = firstLocal + sentenceIndex;
      const located = sentenceRanges[localIndex];
      const pageContext: SentencePageContext | undefined =
        located && located.start >= 0
          ? {
              page,
              pageText,
              sentenceStart: located.start,
              sentenceEnd: located.end,
            }
          : undefined;
      return (
        <SentenceSpans
          key={localIndex}
          page={page}
          sentence={sentence}
          localIndex={localIndex}
          globalIndex={firstGlobal + sentenceIndex}
          isActive={activeSentenceLocal === sentenceIndex}
          highlights={highlights}
          searchTerm={searchTerm}
          isActiveSearch={activeSearchSentence === localIndex}
          muted={muted || Boolean(skippedSentenceFlags?.[localIndex])}
          pageContext={pageContext}
          autoSkipOverrides={autoSkipOverrides}
          onSelectSentence={onSelectSentence}
        />
      );
    });

    if (blockType === "heading") {
      const HeadingTag = `h${level}` as "h1" | "h2" | "h3";
      return (
        <HeadingTag
          className={className}
          style={style}
          data-block-type="heading"
          data-page={page}
          data-sentence-global={firstGlobal}
        >
          {content}
        </HeadingTag>
      );
    }
    if (blockType === "header") {
      return (
        <header
          className={className}
          style={style}
          data-block-type="header"
          data-page={page}
          data-sentence-global={firstGlobal}
        >
          {content}
        </header>
      );
    }
    if (blockType === "footer") {
      return (
        <footer
          className={className}
          style={style}
          data-block-type="footer"
          data-page={page}
          data-sentence-global={firstGlobal}
        >
          {content}
        </footer>
      );
    }
    if (blockType === "footnote") {
      return (
        <aside
          className={className}
          style={style}
          data-block-type="footnote"
          data-page={page}
          data-sentence-global={firstGlobal}
        >
          {content}
        </aside>
      );
    }
    if (blockType === "formula") {
      return (
        <div
          className={className}
          style={style}
          data-block-type="formula"
          data-page={page}
          data-sentence-global={firstGlobal}
        >
          <code>{content}</code>
        </div>
      );
    }
    if (blockType === "citation") {
      return (
        <blockquote
          className={className}
          style={style}
          data-block-type="citation"
          data-page={page}
          data-sentence-global={firstGlobal}
        >
          {content}
        </blockquote>
      );
    }
    if (blockType === "blockquote") {
      return (
        <blockquote
          className={className}
          style={style}
          data-block-type="blockquote"
          data-page={page}
          data-sentence-global={firstGlobal}
        >
          {content}
        </blockquote>
      );
    }
    return (
      <p
        className={`${className} reader-paragraph`}
        style={style}
        data-block-type={blockType}
        data-page={page}
        data-sentence-global={firstGlobal}
      >
        {content}
      </p>
    );
  },
  function areSemanticBlockPropsEqual(
    previous: SemanticBlockChunkProps,
    next: SemanticBlockChunkProps,
  ) {
    if (previous.block !== next.block) return false;
    if (
      previous.page !== next.page ||
      previous.firstLocal !== next.firstLocal ||
      previous.firstGlobal !== next.firstGlobal ||
      previous.count !== next.count
    ) {
      return false;
    }
    if (previous.activeSentenceLocal !== next.activeSentenceLocal) return false;
    if (previous.muted !== next.muted) return false;
    if (previous.pageSentences !== next.pageSentences) return false;
    if (previous.skippedSentenceFlags !== next.skippedSentenceFlags) {
      return false;
    }
    if (previous.highlights !== next.highlights) return false;
    if (previous.searchTerm !== next.searchTerm) return false;
    if (previous.pageText !== next.pageText) return false;
    if (previous.sentenceRanges !== next.sentenceRanges) return false;
    if (previous.activeSearchSentence !== next.activeSearchSentence) {
      return false;
    }
    if (
      previous.fontFamily !== next.fontFamily ||
      previous.fontSize !== next.fontSize ||
      previous.bold !== next.bold
    ) {
      return false;
    }
    if (previous.autoSkipOverrides !== next.autoSkipOverrides) return false;
    return true;
  },
);

interface PageParagraphsProps {
  /** 1-based page number this paragraph belongs to. */
  page: number;
  text: string;
  /** Index of this page's first sentence in the whole-book sentence list. */
  offset: number;
  /** Whole-book active sentence index when it belongs to this page, else -1. */
  activeGlobal: number;
  highlights: Highlight[];
  searchTerm: string;
  activeSearchPage: number;
  activeSearchSentence: number;
  blocks?: SemanticBlock[];
  pageSentences: string[];
  blockSkips?: boolean[];
  skippedSentenceFlags?: boolean[];
  autoSkipOverrides: AutoSkipOverrides;
  onSelectSentence: (page: number, sentence: number, wordIndex?: number) => void;
}

const PageParagraphs = memo(function PageParagraphs({
  page,
  text,
  offset,
  activeGlobal,
  highlights,
  searchTerm,
  activeSearchPage,
  activeSearchSentence,
  blocks: semanticBlocks,
  pageSentences,
  blockSkips,
  skippedSentenceFlags,
  autoSkipOverrides,
  onSelectSentence,
}: PageParagraphsProps) {
  const { settings: appearance } = useAppearance();
  const fontFamily = readerFontFamily(appearance.font);
  const fontSize = appearance.fontSize;
  const bold = appearance.bold;
  const normalizedPageText = useMemo(() => normalizePageText(text), [text]);
  const sentenceRanges = useMemo(
    () => locateSentenceRanges(normalizedPageText, pageSentences),
    [normalizedPageText, pageSentences],
  );

  const structured = useMemo(() => {
    if (!semanticBlocks || semanticBlocks.length === 0) return null;
    let cursor = 0;
    const units = semanticBlocks.map((block, blockIndex) => {
      const count = blockSentenceCount(block);
      const firstLocal = cursor;
      cursor += count;
      return {
        block,
        blockIndex,
        firstLocal,
        count,
        muted: Boolean(blockSkips?.[blockIndex]),
      };
    });
    return { units, consumed: cursor };
  }, [blockSkips, semanticBlocks]);

  const baseBlocks = useMemo(() => {
    let paragraphs: ReturnType<typeof buildParagraphs> = [];
    try {
      paragraphs = buildParagraphs(String(text ?? ""));
    } catch {
      paragraphs = [];
    }
    let running = 0;
    return paragraphs.map((paragraph) => {
      const block = {
        sentences: paragraph.sentences,
        firstLocal: running,
        firstGlobal: offset + running,
      };
      running += paragraph.sentences.length;
      return block;
    });
  }, [offset, text]);

  const blocks = useMemo<ParagraphBlock[]>(() => {
    const pageHighlights = (highlights ?? []).filter(
      (highlight) =>
        highlight && Number(highlight.page_number) === Number(page),
    );
    return baseBlocks.map((block) => {
      const relevant = pageHighlights.filter((highlight) =>
        block.sentences.some((sentence, sentenceOffset) => {
          const localIndex = block.firstLocal + sentenceOffset;
          const located = sentenceRanges[localIndex];
          const context: SentencePageContext | undefined =
            located && located.start >= 0
              ? {
                  page,
                  pageText: normalizedPageText,
                  sentenceStart: located.start,
                  sentenceEnd: located.end,
                }
              : undefined;
          return (
            highlightsForSentence(
              [highlight],
              page,
              sentence,
              localIndex,
              context,
            ).length > 0
          );
        }),
      );
      const highlightSignature = relevant
        .map(
          (highlight) =>
            `${highlight.id}:${highlight.color}:${JSON.stringify(
              highlight.offsets ?? {},
            )}:${highlight.text}`,
        )
        .join("|");
      return { ...block, highlights: relevant, highlightSignature };
    });
  }, [baseBlocks, highlights, page, normalizedPageText, sentenceRanges]);

  if (structured) {
    const { units, consumed } = structured;
    const leftoverSentences = pageSentences.slice(consumed);
    const leftoverFirstGlobal = offset + consumed;
    const leftoverActiveLocal =
      activeGlobal >= leftoverFirstGlobal
        ? activeGlobal - leftoverFirstGlobal
        : -1;
    const activeSearchLocal =
      activeSearchPage === page ? activeSearchSentence : -1;
    return (
      <div className="space-y-5">
        {units.map((unit) => {
          const firstGlobal = offset + unit.firstLocal;
          const blockEnd = firstGlobal + unit.count;
          const activeSentenceLocal =
            activeGlobal >= firstGlobal && activeGlobal < blockEnd
              ? activeGlobal - firstGlobal
              : -1;
          return (
            <SemanticBlockChunk
              key={`${page}-block-${unit.blockIndex}-${unit.firstLocal}`}
              block={unit.block}
              page={page}
              firstLocal={unit.firstLocal}
              firstGlobal={firstGlobal}
              count={unit.count}
              pageSentences={pageSentences}
              activeSentenceLocal={activeSentenceLocal}
              muted={unit.muted}
              skippedSentenceFlags={skippedSentenceFlags}
              highlights={highlights}
              searchTerm={searchTerm}
              activeSearchSentence={activeSearchLocal}
              pageText={normalizedPageText}
              sentenceRanges={sentenceRanges}
              fontFamily={fontFamily}
              fontSize={fontSize}
              bold={bold}
              autoSkipOverrides={autoSkipOverrides}
              onSelectSentence={onSelectSentence}
            />
          );
        })}
        {leftoverSentences.length > 0 && (
          <ParagraphChunk
            page={page}
            sentences={leftoverSentences}
            firstLocal={consumed}
            firstGlobal={leftoverFirstGlobal}
            activeSentenceLocal={leftoverActiveLocal}
            highlights={highlights}
            highlightSignature={highlights
              .map(
                (highlight) =>
                  `${highlight.id}:${highlight.color}:${highlight.text}`,
              )
              .join("|")}
            searchTerm={searchTerm}
            activeSearchSentence={activeSearchLocal}
            pageText={normalizedPageText}
            sentenceRanges={sentenceRanges}
            fontFamily={fontFamily}
            fontSize={fontSize}
            bold={bold}
            autoSkipOverrides={autoSkipOverrides}
            skippedSentences={skippedSentenceFlags}
            onSelectSentence={onSelectSentence}
          />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {blocks.map((block) => {
        const blockEnd = block.firstGlobal + block.sentences.length;
        const activeSentenceLocal =
          activeGlobal >= block.firstGlobal && activeGlobal < blockEnd
            ? activeGlobal - block.firstGlobal
            : -1;
        return (
          <ParagraphChunk
            key={`${page}-${block.firstLocal}`}
            page={page}
            sentences={block.sentences}
            firstLocal={block.firstLocal}
            firstGlobal={block.firstGlobal}
            activeSentenceLocal={activeSentenceLocal}
            highlights={block.highlights}
            highlightSignature={block.highlightSignature}
            searchTerm={searchTerm}
            activeSearchSentence={
              activeSearchPage === page ? activeSearchSentence : -1
            }
            pageText={normalizedPageText}
            sentenceRanges={sentenceRanges}
            fontFamily={fontFamily}
            fontSize={fontSize}
            bold={bold}
            autoSkipOverrides={autoSkipOverrides}
            skippedSentences={skippedSentenceFlags}
            onSelectSentence={onSelectSentence}
          />
        );
      })}
    </div>
  );
});

function liveReadingPhrase(sentence: string, wordIndex: number): string {
  const source = String(sentence ?? "").replace(/\s+/g, " ").trim();
  if (!source) return "";
  const words = tokenizeSentence(source)
    .filter((part) => part.type === "word")
    .map((part) => part.text);
  if (words.length === 0) return source;
  const safeIndex = Number.isFinite(wordIndex)
    ? Math.max(0, Math.min(Math.trunc(wordIndex), words.length - 1))
    : 0;
  const start = Math.max(0, safeIndex - 1);
  const end = Math.min(words.length, start + 6);
  const phrase = words.slice(start, end).join(" ");
  const prefix = start > 0 ? "… " : "";
  const suffix = end < words.length ? "…" : "";
  return `${prefix}${phrase}${suffix}`;
}

/**
 * Live-reading phrase text. Subscribes to active-word DOM updates on its own,
 * so word ticks only re-render this small pill span rather than the book.
 */
function LiveReadingPhrase({
  sentence,
  page,
  sentenceIndex,
}: {
  sentence: string;
  page: number;
  sentenceIndex: number;
}) {
  const [wordIndex, setWordIndex] = useState(0);
  useEffect(() => {
    const sync = (
      position: { page: number; sentence: number; wordIndex: number } | null,
    ) => {
      if (
        position &&
        position.page === page &&
        position.sentence === sentenceIndex
      ) {
        setWordIndex(position.wordIndex);
      } else {
        setWordIndex(0);
      }
    };
    sync(getActiveWord());
    return subscribeActiveWord(sync);
  }, [page, sentenceIndex]);
  const phrase = liveReadingPhrase(sentence, wordIndex);
  return <span className="text-white/90">“{phrase || "…"}”</span>;
}

export function Reader({ book }: { book: DocumentDetail }) {
  const player = usePlayback();
  const playTrack = player.playTrack;
  const pages = useMemo(
    () =>
      normalizeBookPages(book.pages).map((entry) => {
        if (entry.blocks && entry.blocks.length > 0) return entry;
        const parsed = parseStructuredBlocks(entry.text);
        return parsed.length > 0 ? { ...entry, blocks: parsed } : entry;
      }),
    [book.pages],
  );
  const pagesRef = useRef(pages);
  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);
  const totalPages = pages.length;
  const progressPage = book.progress?.current_page ?? 0;
  const progressSentence = Math.max(book.progress?.sentence_index ?? 0, 0);
  // Server render only knows the API progress; localStorage and the
  // ``?page=&sentence=`` deep link are applied after hydration below.
  const [resume, setResume] = useState(() => ({
    page: progressPage > 0 ? Math.min(progressPage, Math.max(totalPages, 1)) : 0,
    sentence: progressSentence,
  }));
  const resumePage = resume.page;

  const [mode, setMode] = useState<"clean" | "page">(book.pdf_url ? "page" : "clean");
  const [currentPage, setCurrentPage] = useState(resumePage > 0 ? resumePage : 1);
  // The curated catalog ships with the app, so the voice picker is instant
  // and works offline; /api/voices mirrors the same copyright-clean list.
  const [voices] = useState<VoicePreset[]>(SHABERU_VOICE_CATALOG);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [autoDetect, setAutoDetect] = useState(true);
  const [recap, setRecap] = useState<Recap | null>(null);
  const [recapLoading, setRecapLoading] = useState(false);
  const [recapError, setRecapError] = useState<string | null>(null);
  const [offlinePages, setOfflinePages] = useState<number[]>([]);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [isUserBrowsing, setIsUserBrowsing] = useState(false);
  const [tocOpen, setTocOpen] = useState(false);
  const [pdfPageCount, setPdfPageCount] = useState(0);
  const [resumeReady, setResumeReady] = useState(false);
  const [title, setTitle] = useState(book.title);
  const [moreOpen, setMoreOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [annotationsLoading, setAnnotationsLoading] = useState(true);
  const [annotationError, setAnnotationError] = useState<string | null>(null);
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const [pendingSelection, setPendingSelection] =
    useState<PendingSelection | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [autoSkipOverrides, setAutoSkipOverrides] = useState<AutoSkipOverrides>(
    () => ({ ...DEFAULT_AUTO_SKIP_OVERRIDES }),
  );
  const [toast, setToast] = useState<{
    message: string;
    tone: "success" | "error";
  } | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [studyOpen, setStudyOpen] = useState(false);
  const [studyTab, setStudyTab] = useState<StudyTab>("recap");
  const [dockSpeedOpen, setDockSpeedOpen] = useState(false);
  const toastTimerRef = useRef<number | null>(null);
  const selectionTimerRef = useRef<number | null>(null);
  const dockSpeedRef = useRef<HTMLDivElement | null>(null);
  const isUserBrowsingRef = useRef(false);
  const lastReadingActivityRef = useRef(Date.now());

  const setBrowsing = useCallback((next: boolean) => {
    isUserBrowsingRef.current = next;
    setIsUserBrowsing(next);
  }, []);

  const dismissSelection = useCallback(() => {
    setPendingSelection(null);
  }, []);

  const showToast = useCallback(
    (message: string, tone: "success" | "error" = "success") => {
      if (typeof window === "undefined") return;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToast({ message, tone });
      toastTimerRef.current = window.setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, 2800);
    },
    [],
  );

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (selectionTimerRef.current !== null) {
        window.clearTimeout(selectionTimerRef.current);
      }
    },
    [],
  );

  // Dismiss the dock speed popover on outside click or Escape.
  useEffect(() => {
    if (!dockSpeedOpen) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      if (
        dockSpeedRef.current &&
        event.target instanceof Node &&
        !dockSpeedRef.current.contains(event.target)
      ) {
        setDockSpeedOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDockSpeedOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [dockSpeedOpen]);

  // The three-zone studio renders the timeline/study panels once — as fixed
  // sidebars on desktop and as sheets on mobile — so exactly one instance is
  // mounted at a time and neither double-fetches its data.
  const [isDesktop, setIsDesktop] = useState(false);
  useEffect(() => {
    const mql = window.matchMedia("(min-width: 1024px)");
    const update = () => setIsDesktop(mql.matches);
    update();
    mql.addEventListener("change", update);
    return () => mql.removeEventListener("change", update);
  }, []);

  const captureCleanSelection = useCallback(() => {
    if (mode !== "clean") return;
    if (typeof window === "undefined") return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setPendingSelection(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const rawSelected = range.toString();
    const selectedDisplayText = rawSelected.replace(/\s+/g, " ").trim();
    if (!selectedDisplayText) {
      setPendingSelection(null);
      return;
    }
    const startContainer = range.startContainer;
    const startElement =
      startContainer.nodeType === Node.TEXT_NODE
        ? startContainer.parentElement
        : (startContainer as Element | null);
    const pageContainer =
      startElement?.closest<HTMLElement>("[data-page-container]");
    if (!pageContainer) {
      setPendingSelection(null);
      return;
    }
    const pageNumber = Number(pageContainer.dataset.pageContainer);
    if (!Number.isFinite(pageNumber) || pageNumber < 1) {
      setPendingSelection(null);
      return;
    }
    const entry = pages.find((row) => Number(row.page) === pageNumber);
    const sourceText = entry ? pageTextOf(entry) : "";
    const mapped = selectionPageRange(pageContainer, range, sourceText);
    if (!mapped) {
      setPendingSelection(null);
      return;
    }
    const normalizedPage = normalizePageText(sourceText);
    const text = normalizedPage.slice(mapped.start, mapped.end) || selectedDisplayText;
    const offsets: Record<string, unknown> = {
      start: mapped.start,
      end: mapped.end,
      start_offset: mapped.start,
      end_offset: mapped.end,
    };
    const rect = range.getBoundingClientRect();
    setPendingSelection({
      page: pageNumber,
      text,
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        bottom: rect.bottom,
      },
      offsets,
    });
  }, [mode, pages]);

  const pageSentenceLists = useMemo<PlaybackPageSentences[]>(
    () =>
      pages.map((entry) => {
        const blocks = entry.blocks ?? [];
        const sentences =
          blocks.length > 0
            ? blocks.flatMap((block) =>
                flattenParagraphs(buildParagraphs(String(block?.text ?? ""))),
              )
            : flattenParagraphs(buildParagraphs(entry.text));
        return { page: entry.page, sentences };
      }),
    [pages],
  );
  const sentenceOffsets = useMemo(() => {
    const offsets: number[] = [];
    let running = 0;
    for (const entry of pageSentenceLists) {
      offsets.push(running);
      running += entry.sentences.length;
    }
    return offsets;
  }, [pageSentenceLists]);

  const playbackPageLists = useMemo(
    () => applyAutoSkip(pageSentenceLists, autoSkipOverrides),
    [pageSentenceLists, autoSkipOverrides],
  );

  const structuredPageLists = useMemo(
    () =>
      pageSentenceLists.map((entry, index) => ({
        ...entry,
        blocks: pages[index]?.blocks,
      })),
    [pageSentenceLists, pages],
  );
  const blockSkipFlags = useMemo(
    () => skippedBlockFlags(structuredPageLists, autoSkipOverrides),
    [structuredPageLists, autoSkipOverrides],
  );
  const skippedSentenceFlags = useMemo(
    () =>
      playbackPageLists.map((entry, index) => {
        const source = pageSentenceLists[index]?.sentences ?? [];
        return source.map(
          (sentence, sentenceIndex) =>
            Boolean(sentence.trim()) &&
            !String(entry.sentences[sentenceIndex] ?? "").trim(),
        );
      }),
    [pageSentenceLists, playbackPageLists],
  );

  const searchMatches = useMemo(() => {
    try {
      return searchBook(pages, searchQuery);
    } catch (cause) {
      console.error("[shaberu] In-book search failed", cause);
      return [];
    }
  }, [pages, searchQuery]);
  const activeMatch =
    activeMatchIndex >= 0 && activeMatchIndex < searchMatches.length
      ? searchMatches[activeMatchIndex]
      : null;

  const providerActive = player.activeDocument?.id === book.id;
  const playbackActive = providerActive && player.playing;
  const activePlaybackPage = providerActive ? player.currentPage : currentPage;
  // While the reader browses away from the spoken page during playback we
  // keep the audio going and only swap the rendered PDF page; tapping the
  // Live Reading pill clears this override.
  const displayPage =
    providerActive && isUserBrowsing ? currentPage : activePlaybackPage;
  const playbackPageIndex = pages.findIndex(
    (entry) => entry.page === activePlaybackPage,
  );
  const displayPageIndex = pages.findIndex(
    (entry) => entry.page === displayPage,
  );
  const page = pages[displayPageIndex] ?? pages[0];
  const pageText = String(page?.text ?? "");
  const sentences = useMemo(() => {
    try {
      return flattenParagraphs(buildParagraphs(pageText));
    } catch {
      return [];
    }
  }, [pageText]);
  const offline = offlinePages.includes(displayPage);
  const currentBookmark = bookmarkForPage(bookmarks, displayPage);

  const spokenSentence =
    providerActive && player.sentenceIndex >= 0 ? player.currentSentenceIndex : -1;
  const globalSentence =
    spokenSentence >= 0 && playbackPageIndex >= 0
      ? (sentenceOffsets[playbackPageIndex] ?? 0) + spokenSentence
      : -1;

  const startSentenceFor = useCallback(
    (targetPage: number) => (targetPage === resume.page ? resume.sentence : 0),
    [resume.page, resume.sentence],
  );

  const pageOffset =
    sentenceOffsets[Math.max(displayPageIndex, 0)] ?? 0;
  const pageEndOffset =
    sentenceOffsets[Math.max(displayPageIndex, 0) + 1] ?? Infinity;
  const pageOwnsActive =
    globalSentence >= pageOffset && globalSentence < pageEndOffset;
  const activePdfSentence =
    providerActive &&
    spokenSentence >= 0 &&
    displayPage === activePlaybackPage &&
    playbackPageIndex >= 0
      ? (pageSentenceLists[playbackPageIndex]?.sentences[spokenSentence] ?? null)
      : null;
  const liveSentenceText =
    providerActive && spokenSentence >= 0 && playbackPageIndex >= 0
      ? (pageSentenceLists[playbackPageIndex]?.sentences[spokenSentence] ?? "")
      : "";

  const maxPage = Math.max(totalPages, pdfPageCount, 1);
  const pdfUrl = book.pdf_url ?? null;
  const pdfSource = pdfUrl
    ? pdfUrl.startsWith("/")
      ? `${API_URL}${pdfUrl}`
      : pdfUrl
    : null;
  const toc = useMemo(() => book.toc ?? [], [book.toc]);
  const voiceId = player.voiceId;

  // --- OpenFolio timeline studio derived values --------------------------
  const timelinePages = useMemo(
    () =>
      pages.map((entry, index) => ({
        page: entry.page,
        sentences: pageSentenceLists[index]?.sentences ?? [],
      })),
    [pages, pageSentenceLists],
  );
  // Chapters come from the embedded PDF outline; text documents fall back to
  // their top-level heading blocks, and anything else is one full chapter.
  const timelineToc = useMemo(() => {
    if (toc.length > 0) return toc;
    const entries: TimelineTocEntry[] = [];
    for (const entry of pages) {
      const heading = (entry.blocks ?? []).find(
        (block) => block.block_type === "heading" && (block.level ?? 1) <= 2,
      );
      const title = String(heading?.text ?? "").trim();
      if (title) entries.push({ title, page: entry.page });
    }
    return entries;
  }, [toc, pages]);
  // Estimated clock at the start of each page, from word counts at the
  // default listening pace; feeds timeline nodes and the dock scrubber.
  const timelinePageClocks = useMemo(() => {
    const clocks: number[] = [];
    let running = 0;
    for (const entry of pageSentenceLists) {
      clocks.push(running);
      const words = entry.sentences.reduce(
        (sum, sentence) => sum + countPageWords(sentence),
        0,
      );
      running += estimatePageSeconds(words);
    }
    return clocks;
  }, [pageSentenceLists]);
  const timelineTotalSeconds = useMemo(() => {
    const lastPage = pageSentenceLists[pageSentenceLists.length - 1];
    const lastClock = timelinePageClocks[timelinePageClocks.length - 1] ?? 0;
    if (!lastPage) return 0;
    const words = lastPage.sentences.reduce(
      (sum, sentence) => sum + countPageWords(sentence),
      0,
    );
    return lastClock + estimatePageSeconds(words);
  }, [pageSentenceLists, timelinePageClocks]);
  const totalSentences = useMemo(
    () => pageSentenceLists.reduce((sum, entry) => sum + entry.sentences.length, 0),
    [pageSentenceLists],
  );
  const timelineActivePage =
    providerActive && playbackPageIndex >= 0 && spokenSentence >= 0
      ? (pages[playbackPageIndex]?.page ?? -1)
      : -1;
  const readingFraction =
    totalSentences > 0
      ? Math.min(
          Math.max(
            providerActive && globalSentence >= 0
              ? globalSentence / totalSentences
              : resumePage > 0
                ? ((sentenceOffsets[
                    Math.min(Math.max(resumePage, 1), Math.max(totalPages, 1)) - 1
                  ] ?? 0) +
                    resume.sentence) /
                  totalSentences
                : 0,
            0,
          ),
          1,
        )
      : 0;
  const elapsedSeconds = Math.round(timelineTotalSeconds * readingFraction);

  const refreshOffline = useCallback(async () => {
    try {
      setOfflinePages(await listOfflinePages(book.id));
    } catch {
      setOfflinePages([]);
    }
  }, [book.id]);

  useEffect(() => {
    void refreshOffline();
    // Kokoro loads lazily on the first user playback request (with the
    // instant Web Speech engine narrating while it downloads).
    const savedAutoDetect = window.localStorage.getItem("shaberu.autodetect");
    if (savedAutoDetect !== null) setAutoDetect(savedAutoDetect === "true");
    const savedAutoScroll = window.localStorage.getItem("shaberu.autoscroll");
    if (savedAutoScroll !== null) setAutoScroll(savedAutoScroll !== "false");
  }, [refreshOffline]);

  // Warm the singleton Kokoro worker the moment a document opens (not only
  // after pressing Play), and time one phrase to decide whether this device is
  // fast enough for neural speech or should prefer instant Web Speech.
  useEffect(() => {
    void runAdaptiveWarmup();
  }, []);

  useEffect(() => {
    lastReadingActivityRef.current = Date.now();
    const markActive = () => {
      lastReadingActivityRef.current = Date.now();
    };
    const events = [
      "pointerdown",
      "pointermove",
      "keydown",
      "wheel",
      "touchstart",
      "scroll",
    ] as const;
    for (const event of events) {
      window.addEventListener(event, markActive, {
        passive: true,
        capture: true,
      });
    }
    return () => {
      for (const event of events) {
        window.removeEventListener(event, markActive, true);
      }
    };
  }, [book.id]);

  // Heartbeat the open book while it is being actively read (visible, focused,
  // and recently interacted with). Audio playback heartbeats are emitted by
  // PlaybackProvider so the two sources never double-count the same interval.
  useEffect(() => {
    if (!resumeReady || player.playing) return;
    const sendReadingHeartbeat = () => {
      const focus = {
        visibilityState: document.visibilityState,
        hasFocus:
          typeof document.hasFocus === "function"
            ? document.hasFocus()
            : document.visibilityState === "visible",
      };
      const now = Date.now();
      if (
        !isActiveReadingSession({
          ...focus,
          lastActivityAt: lastReadingActivityRef.current,
          now,
        })
      ) {
        return;
      }
      const session = {
        document_id: book.id,
        mode: classifyUsageMode(focus),
        seconds: USAGE_HEARTBEAT_SECONDS,
        words_processed: estimateUsageWords(USAGE_HEARTBEAT_SECONDS),
        recorded_at: new Date(now).toISOString(),
      };
      appendLocalUsageSession(session, { documentTitle: title || book.title });
      void recordUsageSession(session).catch(() => undefined);
    };
    const timer = window.setInterval(
      sendReadingHeartbeat,
      USAGE_HEARTBEAT_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [book.id, player.playing, resumeReady]);

  useEffect(() => {
    setTitle(book.title);
  }, [book.title]);

  useEffect(() => {
    setAutoSkipOverrides(readAutoSkipOverrides(book.id));
  }, [book.id]);

  useEffect(() => {
    if (mode !== "clean") {
      setPendingSelection(null);
      return;
    }
    const handleSelectionChange = () => {
      if (selectionTimerRef.current !== null) {
        window.clearTimeout(selectionTimerRef.current);
      }
      selectionTimerRef.current = window.setTimeout(() => {
        selectionTimerRef.current = null;
        captureCleanSelection();
      }, 0);
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      if (selectionTimerRef.current !== null) {
        window.clearTimeout(selectionTimerRef.current);
        selectionTimerRef.current = null;
      }
    };
  }, [captureCleanSelection, mode]);

  const refreshAnnotations = useCallback(async () => {
    setAnnotationsLoading(true);
    setAnnotationError(null);
    try {
      const [nextHighlights, nextBookmarks] = await Promise.all([
        listHighlights(book.id, pagesRef.current),
        listBookmarks(book.id),
      ]);
      setHighlights(nextHighlights);
      setBookmarks(nextBookmarks);
    } catch (cause) {
      setAnnotationError(errorMessage(cause));
    } finally {
      setAnnotationsLoading(false);
    }
  }, [book.id]);

  useEffect(() => {
    setHighlights([]);
    setBookmarks([]);
    void refreshAnnotations();
  }, [refreshAnnotations]);

  useEffect(() => {
    if (activeMatchIndex >= searchMatches.length && searchMatches.length > 0) {
      setActiveMatchIndex(0);
    }
  }, [activeMatchIndex, searchMatches.length]);

  // Merge server progress, the local sentence cache, and ?page=&sentence= links
  // after hydration so the first render matches the server HTML.
  useEffect(() => {
    let page = progressPage;
    let sentence = progressSentence;
    const stored = readResumePosition(book.id);
    if (stored) {
      page = stored.page;
      sentence = stored.sentence;
    }
    const params = new URLSearchParams(window.location.search);
    const queryPage = Number(params.get("page"));
    const querySentence = Number(params.get("sentence"));
    if (Number.isFinite(queryPage) && queryPage >= 1) {
      page = queryPage;
      sentence =
        Number.isFinite(querySentence) && querySentence >= 0 ? querySentence : 0;
    }
    const resolvedPage = page > 0 ? Math.min(page, Math.max(totalPages, 1)) : 0;
    setResume({ page: resolvedPage, sentence: Math.max(sentence, 0) });
    if (resolvedPage > 0) setCurrentPage(resolvedPage);
    setResumeReady(true);
  }, [book.id, progressPage, progressSentence, totalPages]);

  // Follow the global player when it is speaking this book, unless the reader
  // is browsing a different page while audio keeps playing in the background.
  useEffect(() => {
    if (providerActive && !isUserBrowsing) {
      setCurrentPage(player.currentPage);
    }
  }, [player.currentPage, providerActive, isUserBrowsing]);

  // Leaving active playback hides the browsing pill and re-arms auto-scroll.
  useEffect(() => {
    if (!playbackActive && isUserBrowsingRef.current) {
      setBrowsing(false);
    }
  }, [playbackActive, setBrowsing]);

  // Manual scrolling (wheel, touch, scrollbar drag) during playback suspends
  // auto-scroll without interrupting the audio.
  useEffect(() => {
    if (!playbackActive) return;
    const markBrowsing = () => {
      if (!isUserBrowsingRef.current) setBrowsing(true);
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      if (Math.abs(event.deltaY) < 1 && Math.abs(event.deltaX) < 1) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[role="dialog"]')) return;
      markBrowsing();
    };
    const handleTouchMove = () => {
      markBrowsing();
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          'button, a, input, textarea, select, [role="dialog"], [data-selection-toolbar="true"]',
        )
      ) {
        return;
      }
      const root = document.documentElement;
      const scrollbarWidth = window.innerWidth - root.clientWidth;
      const nearScrollbar =
        scrollbarWidth > 0
          ? event.clientX >= root.clientWidth
          : event.clientX >= window.innerWidth - 16 &&
            (target === root ||
              target === document.body ||
              target === document.documentElement);
      if (nearScrollbar) markBrowsing();
    };
    window.addEventListener("wheel", handleWheel, { passive: true });
    window.addEventListener("touchmove", handleTouchMove, { passive: true });
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      window.removeEventListener("wheel", handleWheel);
      window.removeEventListener("touchmove", handleTouchMove);
      document.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [playbackActive, setBrowsing]);

  // Manual navigation while idle still writes sentence-level progress.
  const reportPosition = player.reportPosition;
  useEffect(() => {
    if (providerActive || !resumeReady) return;
    reportPosition(book.id, currentPage, startSentenceFor(currentPage));
  }, [
    book.id,
    currentPage,
    providerActive,
    reportPosition,
    resumeReady,
    startSentenceFor,
  ]);

  // Keep the spoken sentence centered in Clean Text View unless the reader is
  // browsing away from the live position.
  useEffect(() => {
    if (
      !autoScroll ||
      isUserBrowsing ||
      mode !== "clean" ||
      globalSentence < 0
    ) {
      return;
    }
    const element = document.querySelector<HTMLElement>(
      `[data-sentence-global="${globalSentence}"]`,
    );
    element?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [autoScroll, globalSentence, isUserBrowsing, mode]);

  const selectVoice = (next: string) => {
    player.setVoiceId(next);
  };

  const toggleAutoDetect = (next: boolean) => {
    setAutoDetect(next);
    window.localStorage.setItem("shaberu.autodetect", String(next));
  };

  const toggleAutoScroll = () => {
    setAutoScroll((previous) => {
      window.localStorage.setItem("shaberu.autoscroll", String(!previous));
      return !previous;
    });
  };

  const autoVoiceFor = useCallback(
    (sentence: string) => {
      if (!autoDetect) return undefined;
      const script = detectScript(sentence);
      if (script === "latin") return undefined;
      return preferredVoiceForScript(voices, script);
    },
    [autoDetect, voices],
  );

  const startBookPlayback = useCallback(
    async (
      startPage: number,
      startSentence: number,
      autoplay = true,
      startWordIndex?: number,
    ) => {
      if (
        playbackPageLists.every((entry) => entry.sentences.every((s) => !s.trim()))
      ) {
        return;
      }

      setCurrentPage(startPage);
      await playTrack(
        {
          document: { id: book.id, title },
          pages: playbackPageLists,
          startPage,
          startSentence,
          startWordIndex,
          voiceId,
          resolveVoice: autoVoiceFor,
        },
        { autoplay },
      );
    },
    [autoVoiceFor, book.id, playbackPageLists, playTrack, title, voiceId],
  );

  const jumpToSentence = useCallback(
    (targetPage: number, sentenceIndex: number, wordIndex?: number) => {
      setError(null);
      setCurrentPage(targetPage);
      setBrowsing(false);
      void startBookPlayback(targetPage, sentenceIndex, true, wordIndex).catch(
        (cause) => {
          setError(errorMessage(cause));
        },
      );
    },
    [setBrowsing, startBookPlayback],
  );

  const goToPage = (
    next: number,
    options?: { browsing?: boolean },
  ) => {
    const clamped = Math.min(Math.max(next, 1), maxPage);
    setCurrentPage(clamped);
    if (mode === "clean") {
      window.setTimeout(() => {
        document.getElementById(`page-${clamped}`)?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      }, 50);
    }

    if (options?.browsing && providerActive && playbackActive) {
      // Manual page turn while audio is playing: keep playback uninterrupted
      // and show the requested page with auto-scroll suspended.
      setBrowsing(true);
      return;
    }

    if (providerActive) {
      setBrowsing(false);
      // Jump within the same book: keep playing if it was playing, otherwise
      // prime the new page and stay paused at its first sentence.
      void startBookPlayback(clamped, 0, player.playing);
      return;
    }
    if (player.playing) {
      void startBookPlayback(clamped, 0, true);
      return;
    }
    reportPosition(book.id, clamped, startSentenceFor(clamped));
  };

  const scrollToActiveReading = useCallback(() => {
    setBrowsing(false);
    if (!providerActive) return;
    const targetPage = player.currentPage;
    const targetSentence = Math.max(player.currentSentenceIndex ?? 0, 0);
    setCurrentPage(targetPage);
    const prefersPdf = mode === "page" && Boolean(pdfSource);
    if (prefersPdf) {
      let attempts = 0;
      const scrollToPdf = () => {
        const element = document.querySelector<HTMLElement>(
          `[data-pdf-page="${targetPage}"]`,
        );
        if (element) {
          element.scrollIntoView({ behavior: "smooth", block: "center" });
          return;
        }
        if (attempts < 24) {
          attempts += 1;
          window.setTimeout(scrollToPdf, 60);
        }
      };
      window.setTimeout(scrollToPdf, 100);
      return;
    }
    const targetIndex = pages.findIndex((entry) => entry.page === targetPage);
    const globalSentenceTarget =
      (sentenceOffsets[Math.max(targetIndex, 0)] ?? 0) + targetSentence;
    let attempts = 0;
    const scrollToSentence = () => {
      const element =
        mode === "clean"
          ? (document.querySelector<HTMLElement>(
              `[data-sentence-global="${globalSentenceTarget}"]`,
            ) ?? document.getElementById(`page-${targetPage}`))
          : document.getElementById(`page-${targetPage}`);
      if (element) {
        element.scrollIntoView({
          behavior: "smooth",
          block: mode === "clean" ? "center" : "start",
        });
        return;
      }
      if (attempts < 24) {
        attempts += 1;
        window.setTimeout(scrollToSentence, 60);
      }
    };
    window.setTimeout(scrollToSentence, 60);
  }, [
    mode,
    pages,
    pdfSource,
    player.currentPage,
    player.currentSentenceIndex,
    providerActive,
    sentenceOffsets,
    setBrowsing,
  ]);

  const handlePlay = async () => {
    if (player.loading) return;
    if (providerActive) {
      // Pause keeps both the sentence index and audio.currentTime, so Play
      // resumes exactly where the user stopped instead of line 0.
      player.toggle();
      return;
    }
    if (!pageText.trim()) return;
    setError(null);
    try {
      const cached = offline ? await getOfflineChapter(book.id, displayPage) : null;
      if (cached) {
        await player.playBlob(cached.blob, {
          meta: {
            title: `${title} — Page ${displayPage}`,
            docTitle: title,
          },
          sentences,
          document: { id: book.id, title },
          page: displayPage,
          startSentence: startSentenceFor(displayPage),
        });
        return;
      }
      await startBookPlayback(displayPage, startSentenceFor(displayPage), true);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  const downloadChapter = async () => {
    if (!pageText.trim() || downloading) return;
    setDownloading(true);
    setError(null);
    try {
      const blob = await synthesizeChapter(sentences, voiceId);
      await saveOfflineChapter(book.id, displayPage, blob, title);
      await refreshOffline();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setDownloading(false);
    }
  };

  const playNarration = async (data: Recap) => {
    try {
      await player.playText(data.narration, {
        voiceId,
        autoVoice: autoVoiceFor,
        meta: { title: `Recap — ${title}`, docTitle: title },
      });
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  const loadRecap = async (): Promise<Recap | null> => {
    setRecapError(null);
    setRecapLoading(true);
    try {
      const data = await getRecap(book.id);
      setRecap(data);
      return data;
    } catch (cause) {
      setRecapError(errorMessage(cause));
      return null;
    } finally {
      setRecapLoading(false);
    }
  };

  // Unified study assistant: opens the tabbed Recap/Companion drawer and,
  // for the recap tab, lazily loads (and optionally narrates) the grounded
  // summary anchored to the current timeline position.
  const openStudy = (tab: StudyTab, autoplayRecap = false) => {
    setStudyTab(tab);
    setStudyOpen(true);
    if (tab !== "recap") return;
    if (recap) {
      if (autoplayRecap) void playNarration(recap);
      return;
    }
    if (recapLoading) return;
    void loadRecap().then((data) => {
      if (autoplayRecap && data) void playNarration(data);
    });
  };

  const openTimeline = () => setTimelineOpen((current) => !current);

  const handleCloned = () => {
    // Cloned voices are preview-only for now: narration runs on the
    // copyright-clean Kokoro catalog and on-device voices.
  };

  const goToLocation = (targetPage: number, sentenceIndex?: number) => {
    goToPage(targetPage);
    const prefersPdf = mode === "page" && Boolean(pdfSource);
    let attempts = 0;
    const scrollToTarget = () => {
      let element: HTMLElement | null = null;
      if (prefersPdf) {
        element = document.querySelector<HTMLElement>(
          `[data-pdf-page="${targetPage}"]`,
        );
      } else {
        const selector =
          typeof sentenceIndex === "number"
            ? `[data-page="${targetPage}"][data-sentence="${sentenceIndex}"]`
            : `#page-${targetPage}`;
        element =
          document.querySelector<HTMLElement>(selector) ??
          document.getElementById(`page-${targetPage}`);
      }
      if (element) {
        element.scrollIntoView({
          behavior: "smooth",
          block: prefersPdf ? "start" : "center",
        });
        return;
      }
      if (attempts < 24) {
        attempts += 1;
        window.setTimeout(scrollToTarget, 60);
      }
    };
    window.setTimeout(scrollToTarget, 80);
  };

  const toggleBookmark = async () => {
    if (bookmarkBusy) return;
    setBookmarkBusy(true);
    setAnnotationError(null);
    const pageNumber = displayPage;
    try {
      if (currentBookmark) {
        await deleteBookmark(book.id, currentBookmark.id);
        setBookmarks((current) =>
          current.filter((bookmark) => bookmark.id !== currentBookmark.id),
        );
        showToast(`Removed bookmark from page ${pageNumber}`);
      } else {
        const snippet = pageText.replace(/\s+/g, " ").trim().slice(0, 80);
        const created = await createBookmark(book.id, {
          page_number: pageNumber,
          label: snippet || `Page ${pageNumber}`,
        });
        setBookmarks((current) =>
          [
            ...current.filter(
              (bookmark) => bookmark.page_number !== pageNumber,
            ),
            created,
          ].sort((left, right) => left.page_number - right.page_number),
        );
        showToast(
          isLocalAnnotationId(created.id)
            ? `Bookmarked page ${pageNumber} on this device`
            : `Bookmarked page ${pageNumber}`,
        );
      }
    } catch (cause) {
      const message = errorMessage(cause);
      setAnnotationError(message);
      showToast(message, "error");
    } finally {
      setBookmarkBusy(false);
    }
  };

  const sourcePageText = useCallback(
    (pageNumber: number): string => {
      const entry = pages.find((row) => Number(row.page) === Number(pageNumber));
      return entry ? pageTextOf(entry) : "";
    },
    [pages],
  );

  const saveHighlight = async (color: HighlightColor) => {
    const selection = pendingSelection;
    if (!selection) return;
    setPendingSelection(null);
    setAnnotationError(null);
    const pageSourceText = sourcePageText(selection.page);
    try {
      const created = await createHighlight(
        book.id,
        {
          page_number: selection.page,
          text: selection.text,
          color,
          offsets: selection.offsets ?? {},
        },
        pageSourceText,
      );
      setHighlights(
        (current) =>
          resolveHighlightIntervals(current, created, pageSourceText)
            .highlights,
      );
      window.getSelection()?.removeAllRanges();
      showToast(
        isLocalAnnotationId(created.id)
          ? "Highlight saved on this device"
          : "Highlight saved",
      );
      if (!isLocalAnnotationId(created.id)) {
        // Reconcile split-fragment IDs returned by the server without
        // re-showing a loading state or blocking the UI.
        void listHighlights(book.id, pages)
          .then((rows) => setHighlights(rows))
          .catch(() => {});
      }
    } catch (cause) {
      const message = errorMessage(cause);
      setAnnotationError(message);
      showToast(message, "error");
    }
  };

  const clearSelectedHighlight = async () => {
    const selection = pendingSelection;
    if (!selection) return;
    setPendingSelection(null);
    setAnnotationError(null);
    const offsets = selection.offsets ?? {};
    const rawStart =
      offsets.start_offset !== undefined
        ? offsets.start_offset
        : offsets.start;
    const rawEnd =
      offsets.end_offset !== undefined ? offsets.end_offset : offsets.end;
    const start = Math.max(0, Math.trunc(Number(rawStart)));
    const end = Math.max(start, Math.trunc(Number(rawEnd)));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      showToast("Select highlighted text to clear", "error");
      return;
    }
    const pageSourceText = sourcePageText(selection.page);
    setHighlights((current) =>
      eraseHighlightIntervals(current, {
        pageNumber: selection.page,
        start,
        end,
        pageText: pageSourceText,
      }),
    );
    try {
      const rows = await eraseHighlight(
        book.id,
        {
          page_number: selection.page,
          start_offset: start,
          end_offset: end,
        },
        pageSourceText,
      );
      setHighlights(rows);
      window.getSelection()?.removeAllRanges();
      showToast("Highlight cleared");
    } catch (cause) {
      const message = errorMessage(cause);
      setAnnotationError(message);
      showToast(message, "error");
    }
  };

  const handlePdfSelection = (
    text: string,
    rect: DOMRect,
    offsets?: Record<string, unknown>,
  ) => {
    setPendingSelection({
      page: displayPage,
      text,
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        bottom: rect.bottom,
      },
      offsets: offsets ?? {},
    });
  };

  const removeHighlight = async (highlightId: string) => {
    setAnnotationError(null);
    try {
      await deleteHighlight(book.id, highlightId);
      setHighlights((current) =>
        current.filter((highlight) => highlight.id !== highlightId),
      );
      showToast("Highlight removed");
    } catch (cause) {
      const message = errorMessage(cause);
      setAnnotationError(message);
      showToast(message, "error");
    }
  };

  const removeBookmark = async (bookmarkId: string) => {
    const target = bookmarks.find((bookmark) => bookmark.id === bookmarkId);
    setAnnotationError(null);
    try {
      await deleteBookmark(book.id, bookmarkId);
      setBookmarks((current) =>
        current.filter((bookmark) => bookmark.id !== bookmarkId),
      );
      showToast(
        target
          ? `Removed bookmark from page ${target.page_number}`
          : "Removed bookmark",
      );
    } catch (cause) {
      const message = errorMessage(cause);
      setAnnotationError(message);
      showToast(message, "error");
    }
  };

  const jumpToHighlight = (highlight: Highlight) => {
    const match = findSentenceForText(
      pages,
      highlight.page_number,
      highlight.text,
    );
    goToLocation(highlight.page_number, match?.sentence);
    setMoreOpen(false);
  };

  const jumpToBookmark = (bookmark: Bookmark) => {
    goToLocation(bookmark.page_number);
    setMoreOpen(false);
  };

  const selectSearchMatch = (index: number) => {
    const match = searchMatches[index];
    if (!match) return;
    setActiveMatchIndex(index);
    goToLocation(match.page, match.sentence);
  };

  const stepSearchMatch = (delta: number) => {
    if (searchMatches.length === 0) return;
    const next =
      (activeMatchIndex + delta + searchMatches.length) % searchMatches.length;
    selectSearchMatch(next);
  };

  const changeSearchQuery = (query: string) => {
    setSearchQuery(query);
    setActiveMatchIndex(0);
  };

  const changeAutoSkipOverrides = (next: AutoSkipOverrides) => {
    setAutoSkipOverrides(writeAutoSkipOverrides(book.id, next));
  };

  const resetAutoSkipOverrides = () => {
    setAutoSkipOverrides(removeAutoSkipOverrides(book.id));
  };

  return (
    <div
      className={`reader min-h-screen bg-black pb-48 ${
        timelineOpen ? "lg:pl-[300px]" : ""
      } ${studyOpen ? "lg:pr-[340px]" : ""}`}
    >
      <header className="sticky top-0 z-30 border-b border-line bg-black/95">
        <div className="mx-auto flex max-w-3xl items-center gap-1.5 px-3 py-2.5 sm:gap-2 sm:px-4 sm:py-3">
          <Link href="/" className="icon-button h-11 w-11 shrink-0 sm:h-10 sm:w-10" aria-label="Back to library">
            <ChevronLeftIcon className="h-4 w-4" />
          </Link>
          <div className="min-w-0 flex-1 px-1">
            <p className="truncate font-headline text-[13px] font-semibold sm:text-sm">{title}</p>
            <p className="truncate font-mono text-[10px] tabular-nums text-white/40 sm:text-[11px]">
              {providerActive
                ? `Timeline · ${formatTimelineClock(elapsedSeconds)} / ${formatTimelineClock(timelineTotalSeconds)}`
                : `${maxPage} pages`}
              {" · "}
              {mode === "clean"
                ? "Clean Text View"
                : `Document View · Page ${displayPage}`}
            </p>
          </div>
          {offline && (
            <span className="hidden shrink-0 items-center gap-1 rounded-full border border-line bg-surface-low px-2.5 py-1 font-mono text-[10px] text-tertiary sm:inline-flex">
              <CheckIcon className="h-3 w-3" />
              Offline cached
            </span>
          )}
          <button
            type="button"
            className={`icon-button h-11 w-11 shrink-0 sm:h-10 sm:w-10 ${
              timelineOpen ? "border-accent/60 text-accent" : ""
            }`}
            aria-label="Reading timeline"
            aria-expanded={timelineOpen}
            onClick={openTimeline}
          >
            <TimelineIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="icon-button hidden shrink-0 sm:inline-flex"
            aria-label="Appearance settings"
            onClick={() => setAppearanceOpen(true)}
          >
            <PaletteIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            data-tour="reader-bookmark"
            className={`icon-button h-11 w-11 shrink-0 sm:h-10 sm:w-10 ${currentBookmark ? "text-accent" : ""}`}
            aria-label={
              currentBookmark
                ? `Remove bookmark from page ${displayPage}`
                : `Bookmark page ${displayPage}`
            }
            aria-pressed={Boolean(currentBookmark)}
            disabled={bookmarkBusy}
            onClick={() => void toggleBookmark()}
          >
            <BookmarkIcon filled={Boolean(currentBookmark)} className="h-4 w-4" />
          </button>
          <button
            type="button"
            className={`icon-button h-11 w-11 shrink-0 sm:h-10 sm:w-10 ${
              studyOpen ? "border-accent/60 text-accent" : ""
            }`}
            aria-label="Study assistant: recap and companion"
            aria-expanded={studyOpen}
            onClick={() => {
              if (studyOpen) setStudyOpen(false);
              else openStudy("recap");
            }}
          >
            <NotesIcon className="h-4 w-4" />
          </button>
          {toc.length > 0 && (
            <button
              type="button"
              className="icon-button hidden shrink-0 sm:inline-flex"
              aria-label="Table of contents"
              onClick={() => setTocOpen(true)}
            >
              <ListIcon className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            data-tour="reader-voice"
            className="icon-button hidden shrink-0 sm:inline-flex"
            aria-label="Voice studio"
            onClick={() => setVoiceOpen(true)}
          >
            <MicIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="icon-button h-11 w-11 shrink-0 sm:h-10 sm:w-10"
            aria-label="More"
            aria-haspopup="dialog"
            onClick={() => setMoreOpen(true)}
          >
            <MoreIcon className="h-4 w-4" />
          </button>
        </div>
      </header>

      <main
        className="mx-auto max-w-3xl px-4"
        onMouseUp={captureCleanSelection}
        onTouchEnd={captureCleanSelection}
      >
        {resumePage > 0 && (
          <section className="mt-5 overflow-hidden rounded-2xl border border-accent/40 bg-gradient-to-r from-accent/15 via-black to-black p-5">
            <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-accent">
              Welcome back
            </p>
            <h1 className="mt-2 text-lg font-semibold tracking-tight">
              Recap Pages 1–{resumePage}
            </h1>
            <p className="mt-1 text-xs leading-relaxed text-white/55">
              You stopped on page {resumePage}. Catch up with key events, lessons, and
              exactly where you left off.
            </p>
            <button
              type="button"
              className="btn-primary mt-4 rounded-full px-4 py-2.5 text-xs"
              onClick={() => openStudy("recap", true)}
            >
              <HeadphonesIcon className="h-4 w-4" />
              Listen to Recap
            </button>
          </section>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 py-4 sm:gap-3 sm:py-5">
          <div
            data-tour="reader-view-mode"
            className="inline-flex max-w-full rounded-xl border border-line p-1"
          >
            {pdfSource && (
              <button
                type="button"
                onClick={() => setMode("page")}
                className={`min-h-10 rounded-lg px-3 py-2 text-xs font-medium transition sm:min-h-0 sm:py-1.5 ${
                  mode === "page" ? "bg-accent text-white" : "text-white/60 hover:text-white"
                }`}
              >
                Document View
              </button>
            )}
            <button
              type="button"
              onClick={() => setMode("clean")}
              className={`inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition sm:min-h-0 sm:gap-2 sm:py-1.5 ${
                mode === "clean" ? "bg-accent text-white" : "text-white/60 hover:text-white"
              }`}
            >
              <BookIcon className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap">Clean Text View</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            {toc.length > 0 && (
              <button
                type="button"
                onClick={() => setTocOpen(true)}
                className="chip hidden sm:inline-flex"
                aria-label="Open table of contents"
              >
                <ListIcon className="h-3.5 w-3.5" />
                TOC
              </button>
            )}
            <button
              type="button"
              onClick={toggleAutoScroll}
              aria-pressed={autoScroll}
              className={`chip min-h-11 sm:min-h-0 ${
                autoScroll ? "border-accent/60 text-accent" : "text-white/60"
              }`}
            >
              <ArrowDownIcon className="h-3.5 w-3.5" />
              Auto-scroll
            </button>
          </div>
        </div>

        {searchQuery.trim() && (
          <div className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent/5 px-3 py-2 text-xs text-white/70">
            <span className="min-w-0 truncate">
              Search “{searchQuery.trim()}” ·{" "}
              {searchMatches.length === 0
                ? "No matches"
                : `${activeMatchIndex + 1} of ${searchMatches.length}`}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                className="icon-button h-7 w-7"
                aria-label="Previous search match"
                disabled={searchMatches.length === 0}
                onClick={() => stepSearchMatch(-1)}
              >
                <ChevronLeftIcon className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                className="icon-button h-7 w-7"
                aria-label="Next search match"
                disabled={searchMatches.length === 0}
                onClick={() => stepSearchMatch(1)}
              >
                <ChevronRightIcon className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                className="icon-button h-7 w-7"
                aria-label="Clear search"
                onClick={() => changeSearchQuery("")}
              >
                <XIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {error && (
          <p className="mb-4 rounded-xl border border-line px-4 py-3 text-xs text-white/70">
            {error}
          </p>
        )}

        {mode === "clean" ? (
          <div className="mx-auto w-full max-w-prose space-y-5 pb-8 pt-2">
            {pages.map((entry, index) => {
              const pageStart = sentenceOffsets[index] ?? 0;
              const pageEnd = sentenceOffsets[index + 1] ?? Infinity;
              const ownsActive =
                globalSentence >= pageStart && globalSentence < pageEnd;
              const ownsSearch = activeMatch?.page === entry.page;
              return (
                <div
                  key={entry.page}
                  id={`page-${entry.page}`}
                  data-page-container={entry.page}
                >
                  <p className="mb-2 font-mono text-[10px] uppercase tracking-[0.18em] text-white/30">
                    Page {entry.page} · Timeline{" "}
                    {formatTimelineClock(timelinePageClocks[index] ?? 0)}
                  </p>
                  <PageParagraphs
                    page={entry.page}
                    text={entry.text}
                    offset={pageStart}
                    activeGlobal={ownsActive ? globalSentence : -1}
                    highlights={highlights}
                    searchTerm={searchQuery}
                    activeSearchPage={activeMatch?.page ?? -1}
                    activeSearchSentence={
                      ownsSearch ? activeMatch.sentence : -1
                    }
                    blocks={entry.blocks}
                    pageSentences={pageSentenceLists[index]?.sentences ?? []}
                    blockSkips={blockSkipFlags[index]}
                    skippedSentenceFlags={skippedSentenceFlags[index]}
                    autoSkipOverrides={autoSkipOverrides}
                    onSelectSentence={jumpToSentence}
                  />
                </div>
              );
            })}
          </div>
        ) : pdfSource ? (
          <article className="pb-8 pt-2">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/30">
                Page <OdometerNumber value={displayPage} /> of{" "}
                <OdometerNumber value={maxPage} />
              </span>
              <span className="text-[10px] uppercase tracking-[0.16em] text-accent">
                {player.sentenceCount > 0 ? (
                  <>
                    Sentence <OdometerNumber value={Math.max(player.sentenceIndex + 1, 1)} /> /{" "}
                    <OdometerNumber value={player.sentenceCount} />
                  </>
                ) : (
                  "Ready to play"
                )}
              </span>
            </div>
            <PdfViewer
              url={pdfSource}
              withAuth={pdfUrl?.startsWith("/") ?? false}
              pageNumber={displayPage}
              activeSentence={activePdfSentence}
              autoScroll={autoScroll && !isUserBrowsing}
              onPageCount={setPdfPageCount}
              pageText={pageText}
              highlights={highlights}
              searchTerm={
                activeMatch && activeMatch.page === displayPage
                  ? searchQuery
                  : null
              }
              onTextSelect={handlePdfSelection}
            />
          </article>
        ) : (
          <article className="pb-8 pt-2">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/30">
                Page <OdometerNumber value={displayPage} /> of{" "}
                <OdometerNumber value={maxPage} />
              </span>
              <span className="text-[10px] uppercase tracking-[0.16em] text-accent">
                {player.sentenceCount > 0 ? (
                  <>
                    Sentence <OdometerNumber value={Math.max(player.sentenceIndex + 1, 1)} /> /{" "}
                    <OdometerNumber value={player.sentenceCount} />
                  </>
                ) : (
                  "Ready to play"
                )}
              </span>
            </div>
            <div className="space-y-5">
              <PageParagraphs
                page={page?.page ?? displayPage}
                text={pageText}
                offset={pageOffset}
                activeGlobal={pageOwnsActive ? globalSentence : -1}
                highlights={highlights}
                searchTerm={searchQuery}
                activeSearchPage={activeMatch?.page ?? -1}
                activeSearchSentence={
                  activeMatch?.page === page?.page
                    ? activeMatch.sentence
                    : -1
                }
                blocks={page?.blocks}
                pageSentences={
                  pageSentenceLists[Math.max(displayPageIndex, 0)]
                    ?.sentences ?? sentences
                }
                blockSkips={
                  displayPageIndex >= 0
                    ? blockSkipFlags[displayPageIndex]
                    : undefined
                }
                skippedSentenceFlags={
                  displayPageIndex >= 0
                    ? skippedSentenceFlags[displayPageIndex]
                    : undefined
                }
                autoSkipOverrides={autoSkipOverrides}
                onSelectSentence={jumpToSentence}
              />
            </div>
          </article>
        )}
      </main>

      <div className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-black/95 safe-bottom">
        <div
          className={`mx-auto max-w-3xl px-4 pb-3 pt-3 ${
            timelineOpen ? "lg:pl-[300px]" : ""
          } ${studyOpen ? "lg:pr-[340px]" : ""}`}
        >
          {/* Voice avatar · progress scrubber with tabular elapsed / total */}
          <div className="flex items-center gap-2.5">
            <VoicePicker
              selectedId={player.voiceId}
              onSelect={player.setVoiceId}
              showName
              className="shrink-0"
            />
            <span className="shrink-0 font-mono text-mono-sm tabular-nums text-white/45">
              {formatTimelineClock(elapsedSeconds)}
            </span>
            <div
              className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-variant/60"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(readingFraction * 100)}
              aria-label="Reading progress"
            >
              <div
                className="h-full w-full rounded-full bg-accent transition-transform duration-500"
                style={{
                  transform: `scaleX(${readingFraction})`,
                  transformOrigin: "left",
                }}
              />
            </div>
            <span className="shrink-0 font-mono text-mono-sm tabular-nums text-white/45">
              {formatTimelineClock(timelineTotalSeconds)}
            </span>
          </div>

          {/* Speed pill · transport · voice selector */}
          <div ref={dockSpeedRef} className="relative mt-2.5 grid grid-cols-3 items-center gap-2">
            <div className="justify-self-start">
              <button
                type="button"
                className="inline-flex min-h-11 items-center rounded-full border border-line bg-surface-low px-3.5 py-2 font-mono text-mono-sm tabular-nums text-white/85 transition hover:border-accent/60 hover:text-accent"
                aria-label={`Playback speed ${player.rate.toFixed(2)} times`}
                aria-expanded={dockSpeedOpen}
                onClick={() => setDockSpeedOpen((open) => !open)}
              >
                {player.rate.toFixed(2)}x
              </button>
              {dockSpeedOpen && (
                <SpeedPopover
                  rate={player.rate}
                  onChange={player.setRate}
                  className="absolute bottom-full left-0 z-50 mb-3 w-64 max-w-[calc(100vw-1.5rem)]"
                />
              )}
            </div>

            <div className="flex items-center justify-self-center">
              <button
                type="button"
                className="icon-button h-11 w-11"
                aria-label="Skip back 15 seconds"
                onClick={() => player.skip(-15)}
              >
                <Skip15Icon back className="h-6 w-6" />
              </button>

              <button
                type="button"
                onClick={() => void handlePlay()}
                disabled={player.loading}
                aria-label={player.playing ? "Pause" : "Play"}
                className="mx-1 flex h-14 w-14 items-center justify-center rounded-full bg-accent shadow-glow transition hover:bg-accent-strong disabled:opacity-50"
              >
                {player.loading ? (
                  <span className="h-5 w-5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                ) : player.playing ? (
                  <PauseIcon className="h-6 w-6" />
                ) : (
                  <PlayIcon className="ml-0.5 h-6 w-6" />
                )}
              </button>

              <button
                type="button"
                className="icon-button h-11 w-11"
                aria-label="Skip forward 15 seconds"
                onClick={() => player.skip(15)}
              >
                <Skip15Icon className="h-6 w-6" />
              </button>
            </div>

            {/* The voice picker lives beside the scrubber above; this slot stays
                empty so the transport remains centered at every width. */}
            <div aria-hidden="true" />
          </div>

          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => void downloadChapter()}
                disabled={downloading || offline}
                className="inline-flex min-h-11 min-w-0 items-center gap-2 rounded-lg border border-line px-2.5 py-2 text-[11px] font-medium text-white/75 transition hover:border-accent/60 hover:text-accent disabled:opacity-60 sm:min-h-0"
              >
                {offline ? (
                  <CheckIcon className="h-3.5 w-3.5 shrink-0 text-accent" />
                ) : (
                  <DownloadIcon className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="truncate">
                  {downloading ? "Saving…" : offline ? "Chapter saved offline" : "Download Chapter for Offline"}
                </span>
              </button>
              <SleepTimerButton className="shrink-0" />
            </div>

            <div className="flex shrink-0 items-center justify-between gap-1 sm:justify-end">
              <button
                type="button"
                className="icon-button h-9 w-9"
                aria-label="Previous page"
                disabled={displayPage <= 1}
                onClick={() => goToPage(displayPage - 1, { browsing: true })}
              >
                <ChevronLeftIcon className="h-4 w-4" />
              </button>
              <span className="w-14 text-center text-[11px] text-white/50">
                <OdometerNumber value={displayPage} /> / <OdometerNumber value={maxPage} />
              </span>
              <button
                type="button"
                className="icon-button h-9 w-9"
                aria-label="Next page"
                disabled={displayPage >= maxPage}
                onClick={() => goToPage(displayPage + 1, { browsing: true })}
              >
                <ChevronRightIcon className="h-4 w-4" />
              </button>
            </div>
          </div>

          {player.label && (
            <p className="mt-2 truncate text-center text-[10px] text-white/30">
              {player.label}
            </p>
          )}
        </div>
      </div>

      {isUserBrowsing && playbackActive && (
        <div
          className="pointer-events-none fixed inset-x-0 z-50 flex justify-center px-4"
          style={{
            bottom: "calc(10.75rem + env(safe-area-inset-bottom, 0px))",
          }}
        >
          <button
            type="button"
            onClick={scrollToActiveReading}
            aria-label={`Return to live reading, page ${player.currentPage}`}
            title="Back to live reading"
            className="live-reading-pill pointer-events-auto flex min-h-11 max-w-full items-center gap-2.5 rounded-full border border-accent/50 bg-black/90 px-3 py-2 text-left text-[11px] text-white shadow-2xl backdrop-blur transition hover:border-accent hover:bg-black active:scale-[0.98] sm:gap-3 sm:px-4 sm:text-xs"
          >
            <span
              className="live-reading-pulse flex h-4 shrink-0 items-end gap-[2px]"
              aria-hidden="true"
            >
              <span />
              <span />
              <span />
            </span>
            <span className="min-w-0 truncate">
              <span className="font-medium text-accent">Reading:</span>{" "}
              <LiveReadingPhrase
                sentence={liveSentenceText}
                page={activePlaybackPage}
                sentenceIndex={spokenSentence}
              />
              <span className="text-white/45">
                {" "}
                · Page {player.currentPage}
              </span>
            </span>
          </button>
        </div>
      )}

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed inset-x-0 bottom-32 z-[70] flex justify-center px-4"
        >
          <div
            className={`animate-fade-in rounded-full border px-4 py-2 text-xs shadow-2xl backdrop-blur ${
              toast.tone === "error"
                ? "border-red-400/40 bg-red-950/90 text-red-100"
                : "border-accent/40 bg-black/95 text-white"
            }`}
          >
            {toast.message}
          </div>
        </div>
      )}

      <AppearanceSettingsModal
        open={appearanceOpen}
        onClose={() => setAppearanceOpen(false)}
      />

      {pendingSelection && (
        <SelectionToolbar
          selection={pendingSelection}
          onPick={(color) => void saveHighlight(color)}
          onErase={() => void clearSelectedHighlight()}
          onDismiss={dismissSelection}
        />
      )}

      <ReaderMoreDrawer
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        bookId={book.id}
        title={title}
        pages={pages}
        currentPage={displayPage}
        highlights={highlights}
        bookmarks={bookmarks}
        annotationsLoading={annotationsLoading}
        annotationError={annotationError}
        onJumpToHighlight={jumpToHighlight}
        onDeleteHighlight={(highlightId) => void removeHighlight(highlightId)}
        onJumpToBookmark={jumpToBookmark}
        onDeleteBookmark={(bookmarkId) => void removeBookmark(bookmarkId)}
        searchQuery={searchQuery}
        onSearchQueryChange={changeSearchQuery}
        searchMatches={searchMatches}
        activeMatchIndex={activeMatchIndex}
        onSelectMatch={selectSearchMatch}
        autoSkipOverrides={autoSkipOverrides}
        onAutoSkipChange={changeAutoSkipOverrides}
        onAutoSkipReset={resetAutoSkipOverrides}
        onTitleChange={setTitle}
        onOpenToc={toc.length > 0 ? () => setTocOpen(true) : undefined}
        onOpenRecap={() => openStudy("recap")}
        onOpenVoice={() => setVoiceOpen(true)}
        onOpenCompanion={() => openStudy("companion")}
      />

      <TocDrawer
        open={tocOpen}
        entries={toc}
        currentPage={currentPage}
        onClose={() => setTocOpen(false)}
        onSelect={(target) => goToPage(target)}
      />

      {/* Immersive 3-stage reading timeline: fixed sidebar on desktop,
          sheet on mobile; exclusive chapters → pages → sentences drill-down. */}
      {timelineOpen && isDesktop && (
        <aside
          aria-label="Document reading timeline"
          className="fixed bottom-0 left-0 top-0 z-40 hidden w-[300px] flex-col border-r border-line bg-black/95 px-4 pb-44 pt-4 lg:flex"
        >
          <TimelineTree
            toc={timelineToc}
            pages={timelinePages}
            pageClocks={timelinePageClocks}
            bookmarks={bookmarks}
            highlights={highlights}
            currentPage={displayPage}
            activePage={timelineActivePage}
            activeSentence={timelineActivePage >= 0 ? spokenSentence : -1}
            onSelectPage={(page) => goToPage(page)}
            onPlaySentence={(page, sentenceIndex) =>
              jumpToSentence(page, sentenceIndex)
            }
            onClose={() => setTimelineOpen(false)}
            variant="sidebar"
          />
        </aside>
      )}
      {timelineOpen && !isDesktop && (
        <div
          className="fixed inset-0 z-50 lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Reading timeline"
        >
          <button
            type="button"
            aria-label="Close timeline"
            className="absolute inset-0 bg-black/80 backdrop-blur-sm"
            onClick={() => setTimelineOpen(false)}
          />
          <section className="absolute inset-y-0 left-0 flex w-[85%] max-w-[320px] flex-col border-r border-line bg-black px-4 pb-6 pt-4">
            <TimelineTree
              toc={timelineToc}
              pages={timelinePages}
              pageClocks={timelinePageClocks}
              bookmarks={bookmarks}
              highlights={highlights}
              currentPage={displayPage}
              activePage={timelineActivePage}
              activeSentence={timelineActivePage >= 0 ? spokenSentence : -1}
              onSelectPage={(page) => goToPage(page)}
              onPlaySentence={(page, sentenceIndex) =>
                jumpToSentence(page, sentenceIndex)
              }
              onClose={() => setTimelineOpen(false)}
              variant="sheet"
            />
          </section>
        </div>
      )}

      {/* Unified tabbed study assistant: Recap + Companion chat. */}
      {studyOpen && (
        <StudyDrawer
          open={studyOpen}
          variant={isDesktop ? "sidebar" : "sheet"}
          tab={studyTab}
          onTabChange={setStudyTab}
          onClose={() => setStudyOpen(false)}
          recap={recap}
          recapLoading={recapLoading}
          recapError={recapError}
          onRefreshRecap={() => void loadRecap()}
          onPlayRecap={() => {
            if (recap) void playNarration(recap);
          }}
          documentId={book.id}
          title={title}
          voiceId={voiceId}
        />
      )}

      <VoiceStudioModal
        open={voiceOpen}
        voices={voices}
        selectedId={voiceId}
        autoDetect={autoDetect}
        onToggleAutoDetect={toggleAutoDetect}
        onClose={() => {
          setVoiceOpen(false);
          void refreshOffline();
        }}
        onSelect={selectVoice}
        onCloned={handleCloned}
      />
    </div>
  );
}
