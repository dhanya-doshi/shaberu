"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useAppearance } from "@/components/appearance-provider";
import {
  ArrowDownIcon,
  BookmarkIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FocusIcon,
  ListIcon,
  MoreIcon,
  NextSentenceIcon,
  NotesIcon,
  PauseIcon,
  PlayIcon,
  PreviousSentenceIcon,
  SlidersIcon,
  TimelineIcon,
  XIcon,
} from "@/components/icons";
import { usePlayback } from "@/components/playback-provider";
import {
  ReaderMoreSheet,
  type MoreTabId,
} from "@/components/mobile-more-sheet";
import { savePdfBlob } from "@/lib/pdf-blob-cache";
import {
  SelectionToolbar,
  type PendingSelection,
} from "@/components/selection-toolbar";
import { OdometerNumber } from "@/components/odometer-number";
import { SpeedPopover } from "@/components/speed-control";
import { CompanionChatPanel } from "@/components/companion-drawer";
import { PrepareChapterModal } from "@/components/prepare-chapter-modal";
import { RecapBody } from "@/components/recap-panel";
import { TextListeningView } from "@/components/text-listening-view";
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
  restoreDocumentPdf,
} from "@/lib/api";
import {
  preloadLocalTts,
  prefetchKittenSpeech,
  resolveSentenceEngine,
  synthesizeChapter,
} from "@/lib/local-tts";
import {
  prepareKittenPage,
  warmKittenEngine,
} from "@/lib/kitten-tts";
import { SHABERU_VOICE_CATALOG, findVoice } from "@/lib/voices";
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
  hasInlineEmphasisMarkdown,
  hasMarkdownSyntax,
  parseStructuredBlocks,
  stripMarkdownForSpeech,
  tokenizeFormattedSentence,
} from "@/lib/formatting";
import { readerFontFamily } from "@/lib/appearance";
import {
  DEFAULT_PDF_VIEW_MODE,
  PROGRAMMATIC_SCROLL_COOLDOWN_MS,
  isManualScrollTimestamp,
  readPdfViewMode,
  shouldSuspendFollow,
  writePdfViewMode,
  type PdfViewMode,
} from "@/lib/pdf-view";
import { getActiveWord, subscribeActiveWord } from "@/lib/word-highlight";
import { detectScript, preferredVoiceForScript } from "@/lib/language";
import { OcrBanner, OcrModal } from "@/components/ocr-banner";
import {
  classifyPageTextStatus,
  decodeOcrBoxes,
  type OcrPageBoxes,
} from "@/lib/ocr-engine";
import { getPageOcrBoxes } from "@/lib/ocr-store";
import { useOcrController } from "@/lib/use-ocr-controller";
import { usePageImageUrls } from "@/lib/use-page-images";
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
  computeReadingTimeline,
  elapsedSecondsForPosition,
  formatReadingClock,
  fractionForPosition,
  positionForFraction,
  type ReadingPosition,
} from "@/lib/reading-time";
import { type TimelineTocEntry } from "@/lib/timeline";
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
  ChatMessage,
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

// Batch 18: Document View for photo/screenshot (image) documents — the same
// full-height shell as the PDF viewer, with the OCR highlight overlay.
const ImageViewer = dynamic(
  () => import("@/components/image-viewer").then((module) => module.ImageViewer),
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

  // Batch 17: `*italic*` / `_italic_` sentences (single delimiters) join the
  // token path too, so the Clean Text viewer never shows literal `**` or `*`
  // markers — markers are stripped and <strong>/<em> applied instead.
  if (hasMarkdownSyntax(sentence) || hasInlineEmphasisMarkdown(sentence)) {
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
 * Live-reading phrase text. Word ticks update the span's textContent directly
 * through the active-word subscription, so playback never triggers a React
 * state update — not even in this small pill.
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
  const spanRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const sync = (
      position: { page: number; sentence: number; wordIndex: number } | null,
    ) => {
      const node = spanRef.current;
      if (!node) return;
      const wordIndex =
        position &&
        position.page === page &&
        position.sentence === sentenceIndex
          ? position.wordIndex
          : 0;
      const phrase = liveReadingPhrase(sentence, wordIndex);
      const next = `“${phrase || "…"}”`;
      if (node.textContent !== next) node.textContent = next;
    };
    sync(getActiveWord());
    return subscribeActiveWord(sync);
  }, [page, sentence, sentenceIndex]);
  return (
    <span ref={spanRef} className="text-white/90">
      “{liveReadingPhrase(sentence, 0) || "…"}”
    </span>
  );
}

/** Tiny tabular clock leaf so playback re-renders only swap the digits. */
const DockClock = memo(function DockClock({
  seconds,
  className = "",
}: {
  seconds: number;
  className?: string;
}) {
  return (
    <span className={`font-mono tabular-nums ${className}`}>
      {formatReadingClock(seconds)}
    </span>
  );
});

export function Reader({ book }: { book: DocumentDetail }) {
  const player = usePlayback();
  const playTrack = player.playTrack;
  // Batch 18: live OCR commits (page text + normalized boxes) applied without
  // a full reload mid-run; the server stays the source of truth after
  // ``router.refresh()``. Also carries the IndexedDB box mirror for documents
  // committed while migration 014 was missing.
  const [ocrOverrides, setOcrOverrides] = useState<
    Record<number, { text: string; boxes: OcrPageBoxes | null }>
  >({});
  const pages = useMemo(
    () =>
      normalizeBookPages(book.pages).map((entry) => {
        const override = ocrOverrides[entry.page];
        const source = override
          ? { ...entry, text: override.text }
          : entry;
        if (source.blocks && source.blocks.length > 0) return source;
        const parsed = parseStructuredBlocks(source.text);
        return parsed.length > 0 ? { ...source, blocks: parsed } : source;
      }),
    [book.pages, ocrOverrides],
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

  const [mode, setMode] = useState<"clean" | "page">(
    book.pdf_url || book.source_type === "pdf" || book.source_type === "image"
      ? "page"
      : "clean",
  );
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
  // Batch 16: ONE unified 80dvh/20dvh More sheet (six sticky tabs: Quick /
  // Look / Study / Skip / Audio / File) at every breakpoint. The separate
  // full-screen document-tools drawer / popup is retired — every
  // tool lives in this sheet.
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [sheetOpenTab, setSheetOpenTab] = useState<MoreTabId | undefined>(
    undefined,
  );
  const openMoreSheet = useCallback((tab?: MoreTabId) => {
    setSheetOpenTab(tab);
    setMobileMoreOpen(true);
  }, []);
  const openMore = useCallback(() => openMoreSheet(undefined), [openMoreSheet]);

  // Batch 16: floating quick-action pill strip above the dock (hidden in
  // Focus Mode; subtle hide setting persisted under `shaberu_quick_strip`).
  const [quickStripVisible, setQuickStripVisible] = useState(true);
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem("shaberu_quick_strip");
      if (stored !== null) setQuickStripVisible(stored !== "false");
    } catch {
      // Storage can be unavailable in private modes.
    }
  }, []);
  const changeQuickStripVisible = useCallback((next: boolean) => {
    setQuickStripVisible(next);
    try {
      window.localStorage.setItem("shaberu_quick_strip", String(next));
    } catch {
      // Best effort.
    }
  }, []);

  // Batch 16: hold Prev/Next for -10s/+10s (tap = sentence navigation).
  const holdSkipRef = useRef<{
    timer: number | null;
    fired: boolean;
  }>({ timer: null, fired: false });
  const suppressSkipClickRef = useRef(false);
  const beginHoldSkip = useCallback(
    (direction: -1 | 1) => {
      holdSkipRef.current.fired = false;
      if (holdSkipRef.current.timer !== null) {
        window.clearTimeout(holdSkipRef.current.timer);
      }
      holdSkipRef.current.timer = window.setTimeout(() => {
        holdSkipRef.current.timer = null;
        holdSkipRef.current.fired = true;
        suppressSkipClickRef.current = true;
        player.skip(direction * 10);
        navigator.vibrate?.(10);
      }, 450);
    },
    [player],
  );
  const endHoldSkip = useCallback(() => {
    if (holdSkipRef.current.timer !== null) {
      window.clearTimeout(holdSkipRef.current.timer);
      holdSkipRef.current.timer = null;
    }
  }, []);
  const cancelHoldSkip = useCallback(() => {
    holdSkipRef.current.fired = false;
    endHoldSkip();
  }, [endHoldSkip]);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  // Annotation load/error state (setters only: the unified More sheet owns
  // its own inline error/empty states now that the drawer is retired).
  const [, setAnnotationsLoading] = useState(true);
  const [, setAnnotationError] = useState<string | null>(null);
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
  // Batch 17: Recap + AI Companion open in their OWN dedicated full-screen
  // listening views (TextListeningView), not the cramped study drawer.
  const [listeningView, setListeningView] = useState<
    "recap" | "companion" | null
  >(null);
  /** The companion reply currently wired to the listening transport. */
  const [companionText, setCompanionText] = useState<string | null>(null);
  // Batch 17: glowing Quick Recap cue for returning users with prior
  // progress (replaces the giant resume-recap banner). Cleared for the
  // session once the glowing button is clicked.
  const [recapGlow, setRecapGlow] = useState(false);
  // Batch 17: phone-specific "Prepare chapter before opening" modal.
  const [prepareOpen, setPrepareOpen] = useState(false);
  const [dockSpeedOpen, setDockSpeedOpen] = useState(false);
  const [scrubPreview, setScrubPreview] = useState<
    (ReadingPosition & { fraction: number }) | null
  >(null);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const scrubTrackRef = useRef<HTMLDivElement | null>(null);
  // Batch 17: glitch-free scrubbing — during pointerdown/move ONLY these DOM
  // nodes are written (via requestAnimationFrame): the fill bar, thumb, and
  // floating preview tooltip. No React state, no pdfjs renders, no full
  // reader re-renders per pixel; the heavy page/sentence jump commits ONCE on
  // pointerup (or debounced ~120ms for keyboard/step clicks).
  const scrubFillRef = useRef<HTMLDivElement | null>(null);
  const scrubThumbRef = useRef<HTMLSpanElement | null>(null);
  const scrubTooltipRef = useRef<HTMLDivElement | null>(null);
  const scrubTipClockRef = useRef<HTMLSpanElement | null>(null);
  const scrubTipPageRef = useRef<HTMLSpanElement | null>(null);
  const scrubRafRef = useRef<number | null>(null);
  const isScrubbingRef = useRef(false);
  const scrubPreviewRef = useRef<
    (ReadingPosition & { fraction: number }) | null
  >(null);
  const scrubKeyTimerRef = useRef<number | null>(null);
  const scrubClearTimerRef = useRef<number | null>(null);
  // Document View chrome: layout mode (persisted per document), the slim
  // header's View-settings popover, Focus / full-reading mode, and the
  // temporary auto-hidden chrome.
  const [pdfViewMode, setPdfViewMode] = useState<PdfViewMode>(
    DEFAULT_PDF_VIEW_MODE,
  );
  const [viewSettingsOpen, setViewSettingsOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [chromeHidden, setChromeHidden] = useState(false);
  const toastTimerRef = useRef<number | null>(null);
  const selectionTimerRef = useRef<number | null>(null);
  const dockSpeedRef = useRef<HTMLDivElement | null>(null);
  const isUserBrowsingRef = useRef(false);
  const lastReadingActivityRef = useRef(Date.now());
  const lastProgrammaticScrollAtRef = useRef<number | null>(null);
  const viewSettingsRef = useRef<HTMLDivElement | null>(null);

  const setBrowsing = useCallback((next: boolean) => {
    isUserBrowsingRef.current = next;
    setIsUserBrowsing(next);
  }, []);

  /**
   * Stamp the moment the reader scrolls programmatically (auto-follow,
   * resume, jump). Manual-scroll detection ignores gestures inside the
   * cooldown window so the browser's own scroll events from a programmatic
   * scroll can never be misread as "the user scrolled away".
   */
  const markProgrammaticScroll = useCallback(() => {
    lastProgrammaticScrollAtRef.current = Date.now();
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

  const router = useRouter();

  // Batch 16 (File tab): restore a missing original PDF from the unified
  // sheet — upload to the existing document id, cache the bytes locally, and
  // revalidate so the viewer's source effect re-probes the cache.
  const handleRestoreFile = useCallback(
    async (file: File) => {
      try {
        await restoreDocumentPdf(book.id, file);
        await savePdfBlob(book.id, file);
        setMobileMoreOpen(false);
        showToast("Original PDF restored.");
        router.refresh();
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    [book.id, router, showToast],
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
    : // PDF documents with a missing/legacy original still open Document View:
      // the viewer checks IndexedDB first and otherwise shows the restore
      // banner while Clean Text View keeps working.
      book.source_type === "pdf"
      ? `${API_URL}/api/documents/${book.id}/file`
      : null;
  const pdfUsesAuth = !pdfUrl || pdfUrl.startsWith("/");
  /** Batch 18: photo/screenshot documents render photos, not PDF pages. */
  const isImageDocument = book.source_type === "image";
  /**
   * True when the reader is showing a real PDF page (or an image document's
   * photo page). Only this mode gets the app-like full-height shell (slim
   * header + internal scroll container + compact dock); Clean Text View and
   * text "document view" keep window scrolling.
   */
  const pdfDocumentView =
    mode === "page" && (Boolean(pdfSource) || isImageDocument);

  // --- Batch 18: on-device OCR (scanned PDFs + image documents) -----------
  const ocrPagesInput = useMemo(
    () => pages.map((entry) => ({ page: entry.page, text: entry.text })),
    [pages],
  );
  const pendingOcrPages = useMemo(
    () =>
      ocrPagesInput
        .filter((entry) => classifyPageTextStatus(entry.text) === "needs_ocr")
        .map((entry) => entry.page),
    [ocrPagesInput],
  );
  const ocrController = useOcrController({
    documentId: book.id,
    isImageDocument,
    pages: ocrPagesInput,
    onCommitted: (commit) => {
      setOcrOverrides((current) => ({
        ...current,
        [commit.page]: { text: commit.text, boxes: commit.boxes },
      }));
    },
    onRunComplete: ({ committed }) => {
      if (committed > 0) {
        showToast(
          committed === 1
            ? "1 page converted to text."
            : `${committed} pages converted to text.`,
        );
        // Revalidate so word count / reading time and persisted text come
        // back from the server (live overrides already cover this session).
        router.refresh();
      }
    },
  });
  const ocrBoxesByPage = useMemo(() => {
    const map = new Map<number, OcrPageBoxes>();
    for (const entry of pages) {
      if (!entry.ocr_boxes) continue;
      const decoded = decodeOcrBoxes(entry.ocr_boxes);
      if (decoded) map.set(entry.page, decoded);
    }
    return map;
  }, [pages]);
  // Graceful degradation: pages committed while migration 014 was missing
  // keep their boxes in IndexedDB — hydrate them into the overlay.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (const entry of pages) {
        if (ocrBoxesByPage.has(entry.page)) continue;
        const local = await getPageOcrBoxes(book.id, entry.page);
        if (cancelled || !local) continue;
        setOcrOverrides((current) => {
          const existing = current[entry.page];
          if (existing?.boxes) return current;
          return {
            ...current,
            [entry.page]: { text: existing?.text ?? entry.text, boxes: local },
          };
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [book.id, ocrBoxesByPage, pages]);
  const ocrBoxesFor = useCallback(
    (pageNumber: number): OcrPageBoxes | null =>
      ocrOverrides[pageNumber]?.boxes ?? ocrBoxesByPage.get(pageNumber) ?? null,
    [ocrBoxesByPage, ocrOverrides],
  );
  // Image documents: object URLs for the visible photo window (±1 page),
  // resolved cache-first (IndexedDB → API) by the Batch 12 blob pattern.
  const imagePageWindow = useMemo(() => {
    if (!isImageDocument) return [];
    const windowPages: number[] = [];
    for (const offset of [-1, 0, 1]) {
      const page = displayPage + offset;
      if (
        page >= 1 &&
        page <= maxPage &&
        !windowPages.includes(page)
      ) {
        windowPages.push(page);
      }
    }
    return windowPages;
  }, [displayPage, isImageDocument, maxPage]);
  const imageUrls = usePageImageUrls(
    book.id,
    isImageDocument,
    imagePageWindow,
  );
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
  // Dynamic, speed-adjusted reading timeline. Auto-Skip blanked sentences
  // contribute zero words, and changing speed recomputes every clock instantly.
  const readingTimeline = useMemo(
    () =>
      computeReadingTimeline(
        playbackPageLists.map((entry) => ({
          page: entry.page,
          sentences: entry.sentences,
        })),
        { speed: player.rate },
      ),
    [playbackPageLists, player.rate],
  );
  const timelinePageClocks = useMemo(
    () => readingTimeline.pages.map((entry) => entry.startSeconds),
    [readingTimeline],
  );
  const timelinePageClocksByPage = useMemo(() => {
    const clocks: Record<number, number> = {};
    for (const entry of readingTimeline.pages) {
      clocks[entry.page] = entry.startSeconds;
    }
    return clocks;
  }, [readingTimeline]);
  const timelineTotalSeconds = readingTimeline.totalSeconds;
  const timelineActivePage =
    providerActive && playbackPageIndex >= 0 && spokenSentence >= 0
      ? (pages[playbackPageIndex]?.page ?? -1)
      : -1;
  const resumeTimelinePageIndex = useMemo(() => {
    const target = resumePage > 0 ? resumePage : 1;
    const index = pages.findIndex((entry) => entry.page === target);
    if (index >= 0) return index;
    return Math.min(
      Math.max(target - 1, 0),
      Math.max(readingTimeline.pages.length - 1, 0),
    );
  }, [pages, readingTimeline.pages.length, resumePage]);
  const liveTimelinePageIndex =
    providerActive && playbackPageIndex >= 0 && spokenSentence >= 0
      ? playbackPageIndex
      : resumeTimelinePageIndex;
  const liveTimelineSentenceIndex =
    providerActive && playbackPageIndex >= 0 && spokenSentence >= 0
      ? spokenSentence
      : resume.sentence;
  const liveReadingFraction = fractionForPosition(
    readingTimeline,
    liveTimelinePageIndex,
    liveTimelineSentenceIndex,
  );
  const liveElapsedSeconds = elapsedSecondsForPosition(
    readingTimeline,
    liveTimelinePageIndex,
    liveTimelineSentenceIndex,
  );
  const displayedFraction = scrubPreview
    ? scrubPreview.fraction
    : liveReadingFraction;
  const displayedElapsedSeconds = scrubPreview
    ? scrubPreview.seconds
    : liveElapsedSeconds;
  const elapsedSeconds = Math.round(displayedElapsedSeconds);
  const displayedPreviewPage = scrubPreview
    ? scrubPreview.page
    : displayPage;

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

  // Per-document layout mode (Single Page | Vertical Scroll | Horizontal
  // Swipe), plus document-scoped reader state. Everything here is keyed
  // strictly by the unique book.id so switching documents can never carry
  // over a previous book's page, scroll-spy state, or chrome.
  useEffect(() => {
    setPdfViewMode(readPdfViewMode(book.id) ?? DEFAULT_PDF_VIEW_MODE);
    setViewSettingsOpen(false);
    setFocusMode(false);
    setChromeHidden(false);
    setTocOpen(false);
    setMobileMoreOpen(false);
    setPendingSelection(null);
    setBrowsing(false);
    setResume({ page: 0, sentence: 0 });
    setCurrentPage(1);
    setResumeReady(false);
    lastProgrammaticScrollAtRef.current = null;
  }, [book.id, setBrowsing]);

  // View-settings popover: dismiss on outside click / Escape.
  useEffect(() => {
    if (!viewSettingsOpen) return undefined;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      if (
        viewSettingsRef.current &&
        !viewSettingsRef.current.contains(event.target as Node)
      ) {
        setViewSettingsOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setViewSettingsOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [viewSettingsOpen]);

  // Focus / full-reading mode: Escape leaves it.
  useEffect(() => {
    if (!focusMode) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFocusMode(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [focusMode]);

  // Optional auto-hide: while following audio in Document View, scrolling down
  // tucks the chrome away; scrolling up reveals it again. Edge taps (rendered
  // while hidden) and any suspension gesture also reveal it.
  useEffect(() => {
    if (!pdfDocumentView || focusMode) return undefined;
    const handleWheel = (event: WheelEvent) => {
      if (!autoScroll || isUserBrowsing) return;
      if (event.deltaY > 6) setChromeHidden(true);
      else if (event.deltaY < -6) setChromeHidden(false);
    };
    window.addEventListener("wheel", handleWheel, { passive: true });
    return () => window.removeEventListener("wheel", handleWheel);
  }, [pdfDocumentView, focusMode, autoScroll, isUserBrowsing]);

  useEffect(() => {
    // Probe Cloud Neural TTS (bounded, non-blocking) the moment a document
    // opens. Local WASM is only preloaded after an explicit desktop-only
    // opt-in — phones never download the model automatically.
    preloadLocalTts();
    // Speculative KittenTTS warm-up on document open: initialize the engine
    // from the verified Cache API only (never a surprise download) and
    // pre-synthesize the first clauses of the active page so the first
    // neural chunk lands quickly when Play is pressed.
    const preset = findVoice(voiceId);
    if (preset && resolveSentenceEngine(preset) === "kitten") {
      warmKittenEngine();
      const pageEntry =
        playbackPageLists.find((entry) => entry.page === displayPage) ??
        playbackPageLists[0];
      const readable = (pageEntry?.sentences ?? []).filter((s) => s.trim());
      if (readable.length > 0) {
        prefetchKittenSpeech(
          readable.slice(0, 3).map((text) => ({ text, voiceId })),
        );
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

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
  // after hydration so the first render matches the server HTML. A fresh
  // upload has none of these and always resets to page 1, sentence 0.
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
    setResume({
      page: resolvedPage,
      sentence: resolvedPage > 0 ? Math.max(sentence, 0) : 0,
    });
    setCurrentPage(resolvedPage > 0 ? resolvedPage : 1);
    setBrowsing(false);
    markProgrammaticScroll();
    setResumeReady(true);
  }, [
    book.id,
    progressPage,
    progressSentence,
    totalPages,
    setBrowsing,
    markProgrammaticScroll,
  ]);

  // Follow the global player when it is speaking this book, unless the reader
  // is browsing a different page while audio keeps playing in the background.
  useEffect(() => {
    if (providerActive && !isUserBrowsing) {
      setCurrentPage(player.currentPage);
    }
  }, [player.currentPage, providerActive, isUserBrowsing]);

  // When the audio crosses a page boundary while the reader is paused NEAR
  // the spoken page, auto-follow re-arms and the view advances/flips to the
  // spoken page (Single Page / Horizontal Swipe flip; Vertical Scroll
  // micro-scrolls). A reader who jumped several pages away keeps the Live
  // Reading pill and stays put. Only a real audio-page change triggers this,
  // so a nearby pause is never yanked back mid-sentence.
  const lastAudioPageRef = useRef(activePlaybackPage);
  useEffect(() => {
    const previousAudioPage = lastAudioPageRef.current;
    lastAudioPageRef.current = activePlaybackPage;
    if (previousAudioPage === activePlaybackPage) return;
    if (mode !== "page" || !pdfSource || !providerActive || !autoScroll) return;
    if (!isUserBrowsing) return;
    if (Math.abs(currentPage - activePlaybackPage) <= 1) {
      setBrowsing(false);
    }
  }, [
    activePlaybackPage,
    mode,
    pdfSource,
    providerActive,
    autoScroll,
    isUserBrowsing,
    currentPage,
    setBrowsing,
  ]);

  // Leaving active playback hides the browsing pill and re-arms auto-scroll.
  useEffect(() => {
    if (!playbackActive && isUserBrowsingRef.current) {
      setBrowsing(false);
    }
  }, [playbackActive, setBrowsing]);

  // Manual scrolling (wheel, touch, scrollbar drag) suspends auto-follow
  // ONLY when it deliberately carries the spoken sentence out of view —
  // pointer noise (mousemove / pointermove / hover / clicks on empty space)
  // never disables auto-scroll. In PDF Document View the viewer owns this
  // decision on its own scroll containers, so this window-level rule covers
  // Clean Text View and the text document view.
  useEffect(() => {
    if (!playbackActive || pdfDocumentView) return;
    let timer = 0;
    const scheduleCheck = (kind: "wheel" | "touchmove" | "scrollbar-drag") => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (
          !isManualScrollTimestamp(
            Date.now(),
            lastProgrammaticScrollAtRef.current,
            PROGRAMMATIC_SCROLL_COOLDOWN_MS,
          )
        ) {
          return;
        }
        const spoken =
          globalSentence >= 0
            ? document.querySelector<HTMLElement>(
                `[data-sentence-global="${globalSentence}"]`,
              )
            : null;
        if (!spoken) return;
        const rect = spoken.getBoundingClientRect();
        const visible = rect.bottom > 8 && rect.top < window.innerHeight - 8;
        if (shouldSuspendFollow(kind, visible)) setBrowsing(true);
      }, 140);
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      if (Math.abs(event.deltaY) < 1 && Math.abs(event.deltaX) < 1) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[role="dialog"]')) return;
      scheduleCheck("wheel");
    };
    const handleTouchMove = () => scheduleCheck("touchmove");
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
      if (nearScrollbar) scheduleCheck("scrollbar-drag");
    };
    window.addEventListener("wheel", handleWheel, { passive: true });
    window.addEventListener("touchmove", handleTouchMove, { passive: true });
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("wheel", handleWheel);
      window.removeEventListener("touchmove", handleTouchMove);
      document.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [playbackActive, pdfDocumentView, globalSentence, setBrowsing]);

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
    if (element) {
      markProgrammaticScroll();
      element.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [autoScroll, globalSentence, isUserBrowsing, mode, markProgrammaticScroll]);

  const selectVoice = (next: string) => {
    player.setVoiceId(next);
  };

  const toggleAutoDetect = (next: boolean) => {
    setAutoDetect(next);
    window.localStorage.setItem("shaberu.autodetect", String(next));
  };

  const toggleAutoScroll = () => {
    const next = !autoScroll;
    setAutoScroll(next);
    window.localStorage.setItem("shaberu.autoscroll", String(next));
    if (next) {
      // Re-enabling auto-scroll immediately resumes tracking from the active
      // spoken word and page: the follow effects (viewer micro-scroll in PDF
      // modes, sentence centering in Clean Text View) do the actual scrolling.
      setBrowsing(false);
      markProgrammaticScroll();
    }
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
        markProgrammaticScroll();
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

  const seekToReadingPosition = useCallback(
    (position: ReadingPosition) => {
      setError(null);
      setCurrentPage(position.page);
      setBrowsing(false);
      const targetPageIndex = pages.findIndex(
        (entry) => entry.page === position.page,
      );
      const safeIndex =
        targetPageIndex >= 0 ? targetPageIndex : Math.max(position.pageIndex, 0);
      // Document View (text) and Clean Text View both scroll to the target;
      // the PDF viewer follows its own `pageNumber` prop.
      if (!(mode === "page" && pdfSource)) {
        const globalTarget =
          (sentenceOffsets[safeIndex] ?? 0) + position.sentenceIndex;
        window.setTimeout(() => {
          const element =
            mode === "clean"
              ? (document.querySelector<HTMLElement>(
                  `[data-sentence-global="${globalTarget}"]`,
                ) ?? document.getElementById(`page-${position.page}`))
              : document.getElementById(`page-${position.page}`);
          if (!element) return;
          markProgrammaticScroll();
          element.scrollIntoView({
            behavior: "smooth",
            block: mode === "clean" ? "center" : "start",
          });
        }, 60);
      }
      if (providerActive || player.playing) {
        // Resume only when already playing; otherwise prime the new sentence
        // while staying paused.
        void startBookPlayback(
          position.page,
          position.sentenceIndex,
          player.playing,
        ).catch((cause) => {
          setError(errorMessage(cause));
        });
        return;
      }
      reportPosition(book.id, position.page, position.sentenceIndex);
    },
    [
      book.id,
      markProgrammaticScroll,
      mode,
      pages,
      pdfSource,
      player.playing,
      providerActive,
      reportPosition,
      sentenceOffsets,
      setBrowsing,
      startBookPlayback,
    ],
  );

  // Batch 13: speculative neural warm-up + one-tap "Prepare this page"
  // pre-rendering. Only relevant while a KittenTTS voice is selected.
  const kittenModelVoiceId = useMemo(() => {
    const preset = findVoice(voiceId);
    return preset && resolveSentenceEngine(preset) === "kitten"
      ? preset.voice_id
      : null;
  }, [voiceId]);
  const kittenVoiceSelected = kittenModelVoiceId !== null;
  const [pagePrep, setPagePrep] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const pagePrepAbortRef = useRef<AbortController | null>(null);
  const scrubWarmTimerRef = useRef<number | null>(null);

  /**
   * Warm the KittenTTS worker from the verified cache and pre-synthesize the
   * clauses at/after a reading position (document open, or ~250 ms after a
   * scrub release). Bounded to a few clauses; the worker serializes them.
   */
  const warmNeuralForPosition = useCallback(
    (page: number, sentenceIndex: number) => {
      if (!kittenModelVoiceId) return;
      warmKittenEngine();
      const pageEntry = playbackPageLists.find(
        (entry) => entry.page === page,
      );
      const readable = (pageEntry?.sentences ?? []).filter((s) =>
        s.trim(),
      );
      if (readable.length === 0) return;
      const start = Math.min(Math.max(sentenceIndex, 0), readable.length - 1);
      const upcoming = readable.slice(start, start + 4);
      prefetchKittenSpeech(
        upcoming.map((text) => ({ text, voiceId })),
      );
    },
    [kittenModelVoiceId, playbackPageLists, voiceId],
  );

  /** One-tap: render every readable sentence of the active page to cache. */
  const prepareCurrentPage = useCallback(async () => {
    if (!kittenModelVoiceId || pagePrepAbortRef.current) return;
    const controller = new AbortController();
    pagePrepAbortRef.current = controller;
    setPagePrep({ done: 0, total: 0 });
    try {
      await prepareKittenPage(sentences, kittenModelVoiceId, {
        signal: controller.signal,
        onProgress: (done, total) => setPagePrep({ done, total }),
      });
    } catch {
      // Engine failures stay inside the KittenTTS status store.
    } finally {
      pagePrepAbortRef.current = null;
      setPagePrep(null);
    }
  }, [kittenModelVoiceId, sentences]);

  const cancelPagePreparation = useCallback(() => {
    pagePrepAbortRef.current?.abort();
  }, []);

  const clearScrubTimers = useCallback(() => {
    if (scrubKeyTimerRef.current !== null) {
      window.clearTimeout(scrubKeyTimerRef.current);
      scrubKeyTimerRef.current = null;
    }
    if (scrubClearTimerRef.current !== null) {
      window.clearTimeout(scrubClearTimerRef.current);
      scrubClearTimerRef.current = null;
    }
    if (scrubWarmTimerRef.current !== null) {
      window.clearTimeout(scrubWarmTimerRef.current);
      scrubWarmTimerRef.current = null;
    }
    if (scrubRafRef.current !== null) {
      window.cancelAnimationFrame(scrubRafRef.current);
      scrubRafRef.current = null;
    }
  }, []);

  useEffect(() => () => clearScrubTimers(), [clearScrubTimers]);

  /**
   * Batch 17: paint the scrubber visuals straight to the DOM (thumb, fill,
   * tooltip, aria) — zero React work per pixel. Called from a single
   * requestAnimationFrame so coalesced pointermove events paint once per
   * frame.
   */
  const paintScrubDOM = useCallback(
    (fraction: number) => {
      const position = positionForFraction(readingTimeline, fraction);
      const track = scrubTrackRef.current;
      if (track) {
        track.setAttribute("aria-valuenow", String(Math.round(fraction * 100)));
        track.setAttribute(
          "aria-valuetext",
          `${formatReadingClock(position.seconds)} · Page ${position.page}`,
        );
      }
      if (scrubFillRef.current) {
        scrubFillRef.current.style.transform = `scaleX(${fraction})`;
      }
      if (scrubThumbRef.current) {
        scrubThumbRef.current.style.left = `${fraction * 100}%`;
      }
      const tooltip = scrubTooltipRef.current;
      if (tooltip) {
        const clampedFraction =
          fraction < 0.15
            ? fraction * 0.15
            : fraction > 0.85
              ? 0.85 + (fraction - 0.85) * 0.15
              : fraction;
        tooltip.style.left = `${clampedFraction * 100}%`;
        tooltip.style.transform =
          fraction < 0.15
            ? "translateX(-15%)"
            : fraction > 0.85
              ? "translateX(-85%)"
              : "translateX(-50%)";
      }
      if (scrubTipClockRef.current) {
        scrubTipClockRef.current.textContent = formatReadingClock(
          position.seconds,
        );
      }
      if (scrubTipPageRef.current) {
        scrubTipPageRef.current.textContent = String(position.page);
      }
    },
    [readingTimeline],
  );

  /** rAF-batched paint: coalesces rapid pointermove events into one frame. */
  const queueScrubPaint = useCallback(
    (fraction: number) => {
      const position = positionForFraction(readingTimeline, fraction);
      scrubPreviewRef.current = { ...position, fraction };
      if (scrubRafRef.current !== null) return;
      scrubRafRef.current = window.requestAnimationFrame(() => {
        scrubRafRef.current = null;
        const pending = scrubPreviewRef.current;
        if (pending) paintScrubDOM(pending.fraction);
      });
    },
    [readingTimeline, paintScrubDOM],
  );

  /** State-backed preview (keyboard steps + post-commit pinning). */
  const storeScrubPreview = useCallback(
    (fraction: number) => {
      const position = positionForFraction(readingTimeline, fraction);
      const preview = { ...position, fraction };
      scrubPreviewRef.current = preview;
      setScrubPreview(preview);
    },
    [readingTimeline],
  );

  const scrubFromClientX = useCallback(
    (clientX: number) => {
      const rect = scrubTrackRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const fraction = Math.min(
        Math.max((clientX - rect.left) / rect.width, 0),
        1,
      );
      // Batch 17: pointer-driven scrubbing paints via rAF only — the heavy
      // commit happens once in endScrub (pointerup).
      queueScrubPaint(fraction);
    },
    [queueScrubPaint],
  );

  const endScrub = useCallback(
    (commit: boolean) => {
      if (!isScrubbingRef.current) return;
      isScrubbingRef.current = false;
      setIsScrubbing(false);
      // Batch 17: settle any pending rAF paint before the single commit.
      if (scrubRafRef.current !== null) {
        window.cancelAnimationFrame(scrubRafRef.current);
        scrubRafRef.current = null;
      }
      if (scrubKeyTimerRef.current !== null) {
        window.clearTimeout(scrubKeyTimerRef.current);
        scrubKeyTimerRef.current = null;
      }
      const preview = scrubPreviewRef.current;
      if (!commit || !preview) {
        scrubPreviewRef.current = null;
        setScrubPreview(null);
        return;
      }
      seekToReadingPosition({
        pageIndex: preview.pageIndex,
        sentenceIndex: preview.sentenceIndex,
        page: preview.page,
        seconds: preview.seconds,
      });
      // ~250 ms after scrub release: warm the neural worker and
      // pre-synthesize the clause at the landing position.
      if (scrubWarmTimerRef.current !== null) {
        window.clearTimeout(scrubWarmTimerRef.current);
      }
      scrubWarmTimerRef.current = window.setTimeout(() => {
        scrubWarmTimerRef.current = null;
        warmNeuralForPosition(preview.page, preview.sentenceIndex);
      }, 250);
      // Keep the preview pinned briefly so the bar doesn't snap backwards
      // before the provider publishes the seeked position.
      if (scrubClearTimerRef.current !== null) {
        window.clearTimeout(scrubClearTimerRef.current);
      }
      scrubClearTimerRef.current = window.setTimeout(() => {
        scrubPreviewRef.current = null;
        setScrubPreview(null);
        scrubClearTimerRef.current = null;
      }, 500);
    },
    [seekToReadingPosition, warmNeuralForPosition],
  );

  const handleScrubPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (readingTimeline.pages.length === 0) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture can be unavailable in older embedded webviews.
    }
    if (scrubKeyTimerRef.current !== null) {
      window.clearTimeout(scrubKeyTimerRef.current);
      scrubKeyTimerRef.current = null;
    }
    if (scrubClearTimerRef.current !== null) {
      window.clearTimeout(scrubClearTimerRef.current);
      scrubClearTimerRef.current = null;
    }
    isScrubbingRef.current = true;
    setIsScrubbing(true);
    scrubFromClientX(event.clientX);
  };

  const handleScrubPointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (!isScrubbingRef.current) return;
    scrubFromClientX(event.clientX);
  };

  const handleScrubPointerUp = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (!isScrubbingRef.current) return;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore capture release failures; endScrub still commits.
    }
    endScrub(true);
  };

  const handleScrubPointerCancel = () => {
    if (!isScrubbingRef.current) return;
    endScrub(false);
  };

  const handleScrubKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    if (readingTimeline.pages.length === 0) return;
    const current = scrubPreviewRef.current?.fraction ?? liveReadingFraction;
    const step = event.shiftKey ? 0.05 : 0.01;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowUp":
        next = current + step;
        break;
      case "ArrowLeft":
      case "ArrowDown":
        next = current - step;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    storeScrubPreview(Math.min(Math.max(next, 0), 1));
    // Batch 17: ~120ms debounce commits keyboard/step seeks once per burst
    // (a held key never rebuilds TTS per repeat).
    if (scrubKeyTimerRef.current !== null) {
      window.clearTimeout(scrubKeyTimerRef.current);
    }
    scrubKeyTimerRef.current = window.setTimeout(() => {
      scrubKeyTimerRef.current = null;
      const pending = scrubPreviewRef.current;
      if (!pending) return;
      seekToReadingPosition({
        pageIndex: pending.pageIndex,
        sentenceIndex: pending.sentenceIndex,
        page: pending.page,
        seconds: pending.seconds,
      });
      if (scrubClearTimerRef.current !== null) {
        window.clearTimeout(scrubClearTimerRef.current);
      }
      scrubClearTimerRef.current = window.setTimeout(() => {
        scrubPreviewRef.current = null;
        setScrubPreview(null);
        scrubClearTimerRef.current = null;
      }, 500);
    }, 120);
  };

  const scrollToActiveReading = useCallback(() => {
    setBrowsing(false);
    setChromeHidden(false);
    if (!providerActive) return;
    const targetPage = player.currentPage;
    const targetSentence = Math.max(player.currentSentenceIndex ?? 0, 0);
    setCurrentPage(targetPage);
    markProgrammaticScroll();
    if (mode === "page" && pdfSource) {
      // The viewer's own follow effect positions the spoken sentence (and the
      // page window) once auto-follow re-arms — no DOM scrolling from here.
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
        markProgrammaticScroll();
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
    markProgrammaticScroll,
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

  // Batch 17: Recap + AI Companion open their OWN dedicated full-screen
  // listening views (scrubber + voice + speed + read-along cursor, and zero
  // document-only controls). The recap view lazily loads the grounded summary
  // anchored to the current timeline position.
  const openListeningView = (
    tab: "recap" | "companion",
    autoplayRecap = false,
  ) => {
    setMobileMoreOpen(false);
    if (tab === "companion") {
      setListeningView("companion");
      return;
    }
    setListeningView("recap");
    if (recap) {
      if (autoplayRecap) void playNarration(recap);
      return;
    }
    if (recapLoading) return;
    void loadRecap().then((data) => {
      if (autoplayRecap && data) void playNarration(data);
    });
  };

  // Batch 17: the glowing Quick Recap cue lights up when a returning user
  // reopens a document with prior progress (a session recap is available),
  // and clears for the session once clicked.
  useEffect(() => {
    if (resumePage <= 0) {
      setRecapGlow(false);
      return;
    }
    try {
      if (window.sessionStorage.getItem(`shaberu_recap_glow.${book.id}`)) {
        setRecapGlow(false);
        return;
      }
    } catch {
      // Storage can be unavailable in private modes.
    }
    setRecapGlow(true);
  }, [resumePage, book.id]);

  const clearRecapGlow = useCallback(() => {
    setRecapGlow(false);
    try {
      window.sessionStorage.setItem(`shaberu_recap_glow.${book.id}`, "1");
    } catch {
      // Best effort.
    }
  }, [book.id]);

  // Batch 17: Pasted Text (and other page-less sources) is a temporary
  // surface — the More sheet hides Auto-Skip, Bookmarks, Highlights, TOC,
  // PDF theming, and offline PDF tools there.
  const isPastedText = book.source_type === "txt";

  // The narration sentence lists mirror `player.playText`'s own split so
  // `player.sentenceIndex` lines up with the read-along cursor + scrubber.
  const recapSentences = useMemo(
    () =>
      recap?.narration
        ? flattenParagraphs(buildParagraphs(recap.narration))
        : [],
    [recap],
  );
  const companionSentences = useMemo(
    () =>
      companionText ? flattenParagraphs(buildParagraphs(companionText)) : [],
    [companionText],
  );

  const speakCompanionMessage = useCallback(
    (message: ChatMessage) => {
      setCompanionText(message.content);
      void player.playText(message.content, {
        voiceId,
        meta: { title: "AI Companion", docTitle: title },
      });
    },
    [player, title, voiceId],
  );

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

  const handlePdfSelection = useCallback(
    (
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
    },
    [displayPage],
  );

  /** Canonical page text per page, for the viewer's exact selection offsets. */
  const pageTextFor = useCallback(
    (page: number) =>
      String(pages.find((entry) => entry.page === page)?.text ?? ""),
    [pages],
  );

  // Scroll-spy from the viewer: the VISIBLE page only. It never mutates the
  // audio page, never triggers TTS jumps, and never yanks the left rail —
  // browsing simply updates which page the viewport shows. Ignored until
  // resume hydration and the viewer's programmatic initial position settle.
  const handleVisiblePageChange = useCallback(
    (page: number) => {
      if (!resumeReady) return;
      setCurrentPage(
        Math.min(Math.max(page, 1), Math.max(totalPages, pdfPageCount, 1)),
      );
    },
    [resumeReady, totalPages, pdfPageCount],
  );

  // The viewer detected a deliberate scroll carrying the spoken line out of
  // view: suspend auto-follow (audio keeps playing) and reveal the chrome.
  const handleSuspensionChange = useCallback(
    (suspended: boolean) => {
      if (!suspended) return;
      setBrowsing(true);
      setChromeHidden(false);
    },
    [setBrowsing],
  );

  const changePdfViewMode = useCallback(
    (next: PdfViewMode) => {
      setPdfViewMode(next);
      writePdfViewMode(book.id, next);
      setViewSettingsOpen(false);
      // A fresh layout mode re-arms following from the spoken position.
      setBrowsing(false);
    },
    [book.id, setBrowsing],
  );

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
    setMobileMoreOpen(false);
  };

  const jumpToBookmark = (bookmark: Bookmark) => {
    goToLocation(bookmark.page_number);
    setMobileMoreOpen(false);
  };

  const selectSearchMatch = (index: number) => {
    const match = searchMatches[index];
    if (!match) return;
    setActiveMatchIndex(index);
    goToLocation(match.page, match.sentence);
    // Jumping from the unified sheet reveals the match: close the sheet.
    setMobileMoreOpen(false);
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

  // Clean Text View is windowed around the displayed page instead of mounting
  // every page's word spans. A 500+ page PDF therefore renders ~3 pages of DOM
  // while navigation, search, resume and auto-scroll still target real page /
  // sentence ids (the target page mounts as soon as currentPage changes).
  const cleanWindowStart = Math.max(
    0,
    Math.min(
      (displayPageIndex >= 0 ? displayPageIndex : 0) - 1,
      Math.max(pages.length - 3, 0),
    ),
  );
  const cleanWindowPages = pages.slice(cleanWindowStart, cleanWindowStart + 3);

  return (
    <div
      className={`reader bg-black ${
        pdfDocumentView
          ? ""
          : focusMode
            ? "min-h-[100dvh]"
            : "min-h-[100dvh] pb-28 sm:pb-24"
      } ${timelineOpen ? "lg:pl-[300px]" : ""} ${focusMode ? "reader-focus" : ""} ${
        chromeHidden ? "reader-chrome-hidden" : ""
      }`}
    >
      {/* ONE ultra-slim sticky header (~44px + safe-area-inset-top), Speechify
          anatomy (Batch 16): left [⌄] collapse/back · single-line truncated
          title (flex-1 min-w-0) · right icons ONLY [Clean/Document toggle]
          [Bookmark] [••• More → unified 80/20 sheet] on mobile. The redundant
          page/sentence sub-header is gone (its data lives in the dock's
          metadata strip). Desktop (sm:+) keeps the full h-11 bar with every
          inline control. */}
      {/* Batch 17: Focus Mode hides the entire top bar too — the document
          fills 100% of the viewport with only the tiny exit button. */}
      {!focusMode && (
      <header className="reader-header sticky top-0 z-30 border-b border-line bg-black/95">
        <div className="mx-auto flex h-11 max-w-3xl items-center gap-0.5 px-2 pt-[env(safe-area-inset-top)] sm:gap-1 sm:px-4 sm:pt-0">
          <Link
            href="/"
            className="icon-button h-9 w-9 shrink-0 sm:h-8 sm:w-8"
            aria-label="Back to library"
          >
            {/* [⌄] collapse on mobile, [←] back on desktop. */}
            <ChevronLeftIcon className="h-4 w-4 rotate-90 sm:rotate-0" />
          </Link>
          <div className="min-w-0 flex-1 px-1">
            <p className="truncate font-headline text-[12px] font-semibold sm:text-[13px]">
              {title}
            </p>
            <p className="hidden truncate font-mono text-[9px] tabular-nums text-white/40 sm:block sm:text-[10px]">
              {providerActive
                ? `Timeline · ${formatReadingClock(elapsedSeconds)} / ${formatReadingClock(timelineTotalSeconds)}`
                : `${maxPage} pages`}
              {" · "}
              {mode === "clean"
                ? "Clean Text View"
                : `Document View · Page ${displayPage}`}
            </p>
          </div>
          {offline && (
            <span className="hidden shrink-0 items-center gap-1 rounded-full border border-line bg-surface-low px-2 py-0.5 font-mono text-[9px] text-tertiary sm:inline-flex">
              <CheckIcon className="h-3 w-3" />
              Offline cached
            </span>
          )}
          {/* Mobile (<640px): timeline + bookmark live in the More sheet. */}
          <button
            type="button"
            className={`icon-button hidden h-9 w-9 shrink-0 sm:inline-flex sm:h-8 sm:w-8 ${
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
            data-tour="reader-bookmark"
            className={`icon-button hidden h-9 w-9 shrink-0 sm:inline-flex sm:h-8 sm:w-8 ${
              currentBookmark ? "text-accent" : ""
            }`}
            aria-label={
              currentBookmark
                ? `Remove bookmark from page ${displayPage}`
                : `Bookmark page ${displayPage}`
            }
            aria-pressed={Boolean(currentBookmark)}
            disabled={bookmarkBusy}
            onClick={() => void toggleBookmark()}
          >
            <BookmarkIcon
              filled={Boolean(currentBookmark)}
              className="h-4 w-4"
            />
          </button>
          <button
            type="button"
            className={`icon-button hidden h-9 w-9 shrink-0 sm:inline-flex sm:h-8 sm:w-8 ${
              listeningView === "recap" ? "border-accent/60 text-accent" : ""
            }`}
            aria-label="Study assistant: recap and companion"
            aria-expanded={listeningView === "recap"}
            onClick={() => openListeningView("recap")}
          >
            <NotesIcon className="h-4 w-4" />
          </button>
          {/* Mobile (<640px): auto-scroll lives in the More sheet. */}
          <button
            type="button"
            onClick={toggleAutoScroll}
            aria-pressed={autoScroll}
            aria-label="Auto-scroll"
            title="Auto-scroll"
            className={`icon-button hidden h-9 w-9 shrink-0 sm:inline-flex sm:h-8 sm:w-8 ${
              autoScroll ? "border-accent/60 text-accent" : "text-white/60"
            }`}
          >
            <ArrowDownIcon className="h-4 w-4" />
          </button>
          <div
            data-tour="reader-view-mode"
            className="hidden shrink-0 items-center rounded-xl border border-line p-0.5 sm:inline-flex"
            role="group"
            aria-label="Reading view"
          >
            {pdfSource && (
              <button
                type="button"
                onClick={() => setMode("page")}
                aria-label="Document View"
                title="Document View"
                className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                  mode === "page"
                    ? "bg-accent text-white"
                    : "text-white/60 hover:text-white"
                }`}
              >
                Doc
              </button>
            )}
            <button
              type="button"
              onClick={() => setMode("clean")}
              aria-label="Clean Text View"
              title="Clean Text View"
              className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                mode === "clean"
                  ? "bg-accent text-white"
                  : "text-white/60 hover:text-white"
              }`}
            >
              Text
            </button>
          </div>
          {/* View settings: page layout modes (persisted per document) plus,
              on mobile, the controls that are inline on desktop. Batch 14:
              mobile reaches layout/view/bookmark/study/more through the
              More sheet, so this popover is desktop-only now. */}
          <div
            className="hidden shrink-0 sm:relative"
            ref={viewSettingsRef}
          >
            <button
              type="button"
              className={`icon-button h-9 w-9 shrink-0 sm:h-8 sm:w-8 ${
                viewSettingsOpen ? "border-accent/60 text-accent" : ""
              }`}
              aria-label="View settings"
              aria-expanded={viewSettingsOpen}
              onClick={() => setViewSettingsOpen((open) => !open)}
            >
              <SlidersIcon className="h-4 w-4" />
            </button>
            {viewSettingsOpen && (
              <div className="absolute right-0 top-full z-50 mt-1 w-60 rounded-xl border border-line bg-black p-2 shadow-2xl">
                <p className="px-1.5 pb-1.5 font-mono text-[9px] uppercase tracking-[0.16em] text-white/40">
                  Page layout
                </p>
                <div
                  className="flex flex-col gap-1"
                  role="group"
                  aria-label="PDF layout mode"
                >
                  {(
                    [
                      {
                        id: "single",
                        label: "Single Page",
                        hint: "One page fitted to the screen",
                      },
                      {
                        id: "vertical",
                        label: "Vertical Scroll",
                        hint: "Continuous, windowed PDF",
                      },
                      {
                        id: "swipe",
                        label: "Horizontal Swipe",
                        hint: "Side-by-side page track",
                      },
                    ] as Array<{ id: PdfViewMode; label: string; hint: string }>
                  ).map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={pdfViewMode === option.id}
                      onClick={() => changePdfViewMode(option.id)}
                      className={`rounded-lg border px-2.5 py-1.5 text-left text-[11px] font-medium transition ${
                        pdfViewMode === option.id
                          ? "border-accent bg-accent/10 text-accent"
                          : "border-line text-white/70 hover:border-accent/50 hover:text-white"
                      }`}
                    >
                      {option.label}
                      <span className="mt-0.5 block text-[9px] font-normal text-white/40">
                        {option.hint}
                      </span>
                    </button>
                  ))}
                </div>
                <div className="sm:hidden">
                  <div className="mt-2 border-t border-line/60 pt-2">
                    <p className="px-1.5 pb-1.5 font-mono text-[9px] uppercase tracking-[0.16em] text-white/40">
                      View
                    </p>
                    <div className="flex items-center gap-1 px-1">
                      {pdfSource && (
                        <button
                          type="button"
                          onClick={() => {
                            setMode("page");
                            setViewSettingsOpen(false);
                          }}
                          aria-pressed={mode === "page"}
                          className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                            mode === "page"
                              ? "border-accent bg-accent/10 text-accent"
                              : "border-line text-white/70 hover:text-white"
                          }`}
                        >
                          Document
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setMode("clean");
                          setViewSettingsOpen(false);
                        }}
                        aria-pressed={mode === "clean"}
                        className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                          mode === "clean"
                            ? "border-accent bg-accent/10 text-accent"
                            : "border-line text-white/70 hover:text-white"
                        }`}
                      >
                        Clean text
                      </button>
                    </div>
                  </div>
                  <div className="mt-2 flex flex-col gap-1 border-t border-line/60 pt-2">
                    <button
                      type="button"
                      className="inline-flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] font-medium text-white/75 transition hover:bg-white/5 hover:text-white"
                      onClick={() => {
                        void toggleBookmark();
                        setViewSettingsOpen(false);
                      }}
                    >
                      <BookmarkIcon
                        filled={Boolean(currentBookmark)}
                        className="h-3.5 w-3.5"
                      />
                      {currentBookmark ? "Remove bookmark" : "Bookmark page"}
                    </button>
                    <button
                      type="button"
                      className="inline-flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] font-medium text-white/75 transition hover:bg-white/5 hover:text-white"
                      onClick={() => {
                        openListeningView("recap");
                        setViewSettingsOpen(false);
                      }}
                    >
                      <NotesIcon className="h-3.5 w-3.5" />
                      Study assistant
                    </button>
                    {/* Hand-off into the ONE unified 80/20 More sheet
                        (Batch 16): every tool lives there as a tab. */}
                    <button
                      type="button"
                      className="inline-flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] font-medium text-white/75 transition hover:bg-white/5 hover:text-white"
                      onClick={() => {
                        openMoreSheet();
                        setViewSettingsOpen(false);
                      }}
                    >
                      <MoreIcon className="h-3.5 w-3.5" />
                      More tools
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
          {/* Focus lives in the dock metadata strip on mobile (Batch 16). */}
          <button
            type="button"
            className={`icon-button hidden h-9 w-9 shrink-0 sm:inline-flex sm:h-8 sm:w-8 ${
              focusMode ? "border-accent/60 text-accent" : ""
            }`}
            aria-label={focusMode ? "Exit focus mode" : "Focus mode: full-reading view"}
            aria-pressed={focusMode}
            onClick={() => setFocusMode((on) => !on)}
          >
            <FocusIcon className="h-4 w-4" />
          </button>
          {/* Batch 16 mobile right cluster: [Clean/Document toggle]
              [Bookmark] [••• More → unified 80/20 sheet]. */}
          <div className="flex shrink-0 items-center gap-0.5 sm:hidden">
            {pdfSource && (
              <button
                type="button"
                className="icon-button h-9 w-9"
                aria-label={
                  mode === "page"
                    ? "Switch to Clean Text View"
                    : "Switch to Document View"
                }
                title={mode === "page" ? "Clean Text View" : "Document View"}
                onClick={() => setMode(mode === "page" ? "clean" : "page")}
              >
                <span className="font-mono text-[9px] font-semibold tracking-wide text-white/70">
                  {mode === "page" ? "Text" : "Doc"}
                </span>
              </button>
            )}
            <button
              type="button"
              className={`icon-button h-9 w-9 ${
                currentBookmark ? "text-accent" : ""
              }`}
              aria-label={
                currentBookmark
                  ? `Remove bookmark from page ${displayPage}`
                  : `Bookmark page ${displayPage}`
              }
              aria-pressed={Boolean(currentBookmark)}
              disabled={bookmarkBusy}
              onClick={() => void toggleBookmark()}
            >
              <BookmarkIcon
                filled={Boolean(currentBookmark)}
                className="h-4 w-4"
              />
            </button>
            <button
              type="button"
              data-header-more=""
              className="icon-button h-9 w-9"
              aria-label="More options"
              aria-haspopup="dialog"
              onClick={openMore}
            >
              <MoreIcon className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>
      )}

      <main
        className={`mx-auto max-w-3xl px-4 ${
          pdfDocumentView ? "reader-page-main" : ""
        }`}
        onMouseUp={captureCleanSelection}
        onTouchEnd={captureCleanSelection}
      >
        {/* Batch 17: the giant resume-recap banner is gone — a returning
            reader gets the full-height document plus a subtle pulsing glow +
            badge dot on the Quick Recap button in the action bar above the
            dock (see `recapGlow` below). */}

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

        {/* Batch 18: the calm inline OCR banner — rendered only while the
            document still has image-only pages (or a run is in flight). */}
        <OcrBanner
          controller={ocrController}
          pendingPages={pendingOcrPages}
          currentPage={displayPage}
        />

        {mode === "clean" ? (
          <div className="mx-auto w-full max-w-prose space-y-5 pb-8 pt-2">
            {cleanWindowPages.map((entry, windowIndex) => {
              const index = cleanWindowStart + windowIndex;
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
                  className="scroll-mt-36"
                >
                  <p className="page-eyebrow mb-2 font-mono text-[10px] uppercase tracking-[0.18em] text-white/30">
                    Page {entry.page} · Timeline{" "}
                    {formatReadingClock(timelinePageClocks[index] ?? 0)}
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
        ) : isImageDocument ? (
          /* Batch 18: photo/screenshot document — the original photo fills
             the same full-height shell as the PDF viewer, with the OCR
             highlight overlay (sentence tint + spoken-word pill) on top. */
          <article className="-mx-4 flex min-h-0 flex-1 flex-col pb-2 pt-1 sm:mx-0">
            <div className="flex min-h-0 flex-1 flex-col">
              <ImageViewer
                key={book.id}
                documentId={book.id}
                pageNumber={displayPage}
                src={imageUrls[displayPage] ?? null}
                ocrBoxes={ocrBoxesFor(displayPage)}
                activeSentence={activePdfSentence}
                onImageError={() =>
                  showToast("This photo could not be loaded.", "error")
                }
              />
            </div>
          </article>
        ) : pdfSource ? (
          /* Batch 16 (Speechify layout): edge-to-edge full-bleed PDF with the
             maximum vertical height — the redundant PAGE X OF Y · SENTENCE
             A / B sub-header bar is removed and its data lives cleanly in the
             dock's compact metadata strip below. */
          <article className="-mx-4 flex min-h-0 flex-1 flex-col pb-2 pt-1 sm:mx-0">
            <div className="flex min-h-0 flex-1 flex-col">
              <PdfViewer
                key={book.id}
                url={pdfSource}
                withAuth={pdfUsesAuth}
                pageNumber={displayPage}
                initialPage={resumePage > 0 ? resumePage : 1}
                initialReady={resumeReady}
                viewMode={pdfViewMode}
                documentId={book.id}
                activeSentence={activePdfSentence}
                autoScroll={autoScroll && !isUserBrowsing}
                onPageCount={setPdfPageCount}
                pageTextFor={pageTextFor}
                highlights={highlights}
                searchTerm={
                  activeMatch && activeMatch.page === displayPage
                    ? searchQuery
                    : null
                }
                onTextSelect={handlePdfSelection}
                onVisiblePageChange={handleVisiblePageChange}
                onSuspensionChange={handleSuspensionChange}
                fileAvailable={book.file_available}
                onRestored={() => showToast("Original PDF restored.")}
                ocrBoxesFor={ocrBoxesFor}
              />
            </div>
          </article>
        ) : (
          <article className="pb-8 pt-2">
            {/* Batch 16: the redundant PAGE X OF Y · SENTENCE A / B sub-header
                is gone here too — the dock's metadata strip carries the page
                + clock data for every layout. */}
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

      {/* Immersive single-row audio dock: 36px voice avatar, transport, inline
          timeline scrubber + page position, speed and More. Offline download
          and the sleep timer live in the More drawer. */}
      {/* Batch 16 floating quick-action pill strip (mobile): Quick Recap ·
          AI Companion · Search · Prepare Page — wired directly to the
          existing Shaberu tools. Sleek horizontally scrollable row right
          above the player dock; hidden in Focus Mode and via the subtle
          "Show quick actions" setting in the sheet's Quick tab. */}
      {!focusMode && quickStripVisible && !isUserBrowsing && (
        <div
          data-quick-action-strip=""
          className="fixed inset-x-0 z-30 bottom-[calc(8.25rem+env(safe-area-inset-bottom,0px))] sm:bottom-[calc(5.5rem+env(safe-area-inset-bottom,0px))]"
        >
          <div className="hide-scrollbar flex items-center gap-1.5 overflow-x-auto px-3 py-1">
            <button
              type="button"
              data-quick-recap=""
              onClick={() => {
                // Opening the dedicated Recap section clears the unread glow
                // for this session.
                clearRecapGlow();
                openListeningView("recap");
              }}
              className={`shrink-0 rounded-full border bg-black/85 px-3 py-1.5 font-label text-[10px] font-semibold text-white/75 shadow-dock transition hover:border-accent/60 hover:text-accent motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                recapGlow
                  ? "recap-glow border-accent/60 text-accent"
                  : "border-line"
              }`}
            >
              Quick Recap
              {recapGlow && (
                <span
                  data-recap-glow-dot=""
                  className="recap-glow-dot"
                  aria-hidden="true"
                />
              )}
            </button>
            <button
              type="button"
              onClick={() => openListeningView("companion")}
              className="shrink-0 rounded-full border border-line bg-black/85 px-3 py-1.5 font-label text-[10px] font-semibold text-white/75 shadow-dock transition hover:border-accent/60 hover:text-accent motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              AI Companion
            </button>
            <button
              type="button"
              onClick={() => openMoreSheet("study")}
              className="shrink-0 rounded-full border border-line bg-black/85 px-3 py-1.5 font-label text-[10px] font-semibold text-white/75 shadow-dock transition hover:border-accent/60 hover:text-accent motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              Search
            </button>
            <button
              type="button"
              onClick={() => {
                if (kittenVoiceSelected) void prepareCurrentPage();
                else openMoreSheet("audio");
              }}
              className="shrink-0 rounded-full border border-accent/40 bg-accent/15 px-3 py-1.5 font-label text-[10px] font-semibold text-accent shadow-dock transition hover:bg-accent/25 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {pagePrep
                ? `Preparing… ${pagePrep.done}/${pagePrep.total}`
                : "Prepare Page"}
            </button>
          </div>
        </div>
      )}

      {/* Bottom audio dock (Batch 16 Speechify anatomy). Mobile (<640px):
          1) full-width thin interactive timeline scrubber along the very top
          edge, 2) compact metadata strip (TOC · Page X · clocks · Focus),
          3) balanced five-control transport row (avatar · prev · play/pause ·
          next · speed) on generous 44px targets with zero overlapping
          badges. Desktop collapses to a single spacious row — avatar | TOC |
          transport | flex-1 scrubber + page | speed | more — via display:
          contents on the controls wrapper. */}
      {/* Batch 17: Focus Mode is 100% seamless — the ONLY chrome is this one
          very small, low-profile exit button (top-2 right-2, subtle theme
          border + translucent surface). Esc also exits on desktop. */}
      {focusMode && (
        <button
          type="button"
          data-focus-exit=""
          className="fixed right-2 top-2 z-50 flex h-8 w-8 items-center justify-center rounded-full border border-line bg-black/40 text-white/55 shadow-dock backdrop-blur transition hover:border-accent/60 hover:text-accent motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:right-3"
          aria-label="Exit focus mode"
          title="Exit focus mode (Esc)"
          onClick={() => setFocusMode(false)}
        >
          <FocusIcon className="h-3.5 w-3.5" />
        </button>
      )}
      {/* Auto-hidden chrome: tapping either edge strip reveals it again. */}
      {chromeHidden && !focusMode && (
        <>
          <button
            type="button"
            aria-label="Show reader controls"
            className="fixed inset-x-0 top-0 z-40 h-5 cursor-default"
            onClick={() => setChromeHidden(false)}
          />
          <button
            type="button"
            aria-label="Show reader controls"
            className="fixed inset-x-0 bottom-0 z-40 h-5 cursor-default"
            onClick={() => setChromeHidden(false)}
          />
        </>
      )}
      {/* Batch 17: the ENTIRE bottom dock + timeline scrubber unmounts in
          Focus Mode — no faint line, no reserved padding. */}
      {!focusMode && (
      <div className="reader-dock fixed inset-x-0 bottom-0 z-40 border-t border-line bg-black/95 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <div
          className={`w-full px-3 sm:px-6 ${
            timelineOpen ? "lg:pl-[300px]" : ""
          }`}
        >
          {/* Compact dock: ~52px single row on desktop, tight two-tier on
              mobile (focus mode collapses the mobile scrubber tier). */}
          <div className="flex flex-col gap-1 sm:h-[52px] sm:flex-row sm:flex-nowrap sm:items-center sm:gap-1.5">
            {/* Timeline scrubber + page position: edge-to-edge top tier on
                mobile, inline flex-1 region on desktop (order-5, between
                transport and speed). Pointer-captured drag + keyboard
                slider (Arrow/Home/End). */}
            <div
              className="reader-dock-scrubber order-1 -mx-3 flex min-w-0 items-center gap-1.5 px-2 pt-1 sm:order-5 sm:mx-0 sm:flex-1 sm:gap-2 sm:px-0 sm:pt-0"
              data-scrubbing={isScrubbing ? "true" : undefined}
            >
              <DockClock
                seconds={elapsedSeconds}
                className="shrink-0 text-[10px] text-white/45 sm:text-[11px]"
              />
              <div className="relative min-w-0 flex-1">
                <div
                  ref={scrubTrackRef}
                  role="slider"
                  tabIndex={readingTimeline.pages.length > 0 ? 0 : -1}
                  aria-label="Reading position"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(displayedFraction * 100)}
                  aria-valuetext={`${formatReadingClock(elapsedSeconds)} · Page ${displayedPreviewPage}`}
                  aria-disabled={readingTimeline.pages.length === 0}
                  onPointerDown={handleScrubPointerDown}
                  onPointerMove={handleScrubPointerMove}
                  onPointerUp={handleScrubPointerUp}
                  onPointerCancel={handleScrubPointerCancel}
                  onLostPointerCapture={handleScrubPointerCancel}
                  onKeyDown={handleScrubKeyDown}
                  className="group relative flex h-7 min-w-0 cursor-pointer touch-none select-none items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-variant/60">
                    <div
                      ref={scrubFillRef}
                      className={`h-full w-full rounded-full bg-accent ${
                        isScrubbing || scrubPreview
                          ? ""
                          : "transition-transform duration-500 motion-reduce:transition-none"
                      }`}
                      style={{
                        transform: `scaleX(${displayedFraction})`,
                        transformOrigin: "left",
                      }}
                    />
                  </div>
                  <span
                    ref={scrubThumbRef}
                    aria-hidden="true"
                    className={`scrub-thumb pointer-events-none absolute top-1/2 h-2.5 w-2.5 rounded-full border border-white/40 bg-accent shadow-glow ${
                      isScrubbing
                        ? "scale-125"
                        : "opacity-70 group-hover:opacity-100 group-focus-visible:opacity-100"
                    }`}
                    style={{
                      left: `${displayedFraction * 100}%`,
                      transform: "translate(-50%, -50%)",
                    }}
                  />
                </div>
                {/* Batch 17: lightweight floating preview tooltip — always
                    mounted, positioned + fed by direct DOM writes during the
                    drag (rAF), so scrubbing never re-renders the reader. */}
                <div
                  ref={scrubTooltipRef}
                  aria-hidden="true"
                  data-scrub-tooltip=""
                  className={`pointer-events-none absolute bottom-full z-50 mb-1 whitespace-nowrap rounded-full border border-accent/50 bg-black/95 px-2.5 py-1 font-mono text-[10px] tabular-nums text-white shadow-dock transition-opacity duration-150 motion-reduce:transition-none ${
                    isScrubbing || scrubPreview ? "opacity-100" : "opacity-0"
                  }`}
                  style={{
                    left: `${(scrubPreview?.fraction ?? displayedFraction) * 100}%`,
                    transform:
                      (scrubPreview?.fraction ?? displayedFraction) < 0.15
                        ? "translateX(-15%)"
                        : (scrubPreview?.fraction ?? displayedFraction) > 0.85
                          ? "translateX(-85%)"
                          : "translateX(-50%)",
                  }}
                >
                  <span ref={scrubTipClockRef} className="text-accent">
                    {formatReadingClock(scrubPreview?.seconds ?? elapsedSeconds)}
                  </span>{" "}
                  / {formatReadingClock(timelineTotalSeconds)} · Page{" "}
                  <span ref={scrubTipPageRef}>
                    {scrubPreview?.page ?? displayPage}
                  </span>
                </div>
              </div>
              <DockClock
                seconds={Math.round(timelineTotalSeconds)}
                className="shrink-0 text-[10px] text-white/45 sm:text-[11px]"
              />
              {/* Page position lives in the mobile title bar + sheet pill. */}
              <span className="hidden shrink-0 whitespace-nowrap font-mono text-[10px] tabular-nums text-white/45 sm:inline sm:text-[11px]">
                Page <OdometerNumber value={displayPage} />/<OdometerNumber value={maxPage} />
              </span>
            </div>

            {/* Batch 13: one-tap "Prepare this page" pre-renderer (KittenTTS
                voices only) with inline done/total progress + Cancel, and the
                neural-only buffering indicator ("Buffering neural audio…"). */}
            {/* Mobile (<640px): page preparation + neural buffering live in
                the More sheet (Book & Study section). */}
            {kittenVoiceSelected && (
              <div className="hidden items-center justify-center gap-2 pb-1 sm:flex">
                {pagePrep ? (
                  <>
                    <span
                      role="status"
                      aria-live="polite"
                      className="font-mono text-[10px] tabular-nums text-white/60"
                    >
                      Preparing page… {pagePrep.done} / {pagePrep.total}
                    </span>
                    <button
                      type="button"
                      data-cancel-page-prep
                      onClick={cancelPagePreparation}
                      className="inline-flex min-h-7 items-center rounded-full border border-line px-2.5 py-0.5 font-label text-[10px] text-white/60 transition hover:border-ochre/50 hover:text-ochre motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    data-prepare-page
                    onClick={() => void prepareCurrentPage()}
                    className="inline-flex min-h-7 items-center rounded-full border border-accent/40 bg-accent/10 px-2.5 py-0.5 font-label text-[10px] font-semibold text-accent transition hover:bg-accent/20 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    Prepare this page
                  </button>
                )}
              </div>
            )}
            {player.neuralBuffering && (
              <p
                role="status"
                aria-live="polite"
                data-neural-buffering
                className="hidden pb-1 text-center font-mono text-[10px] text-accent motion-safe:animate-pulse sm:block"
              >
                Buffering neural audio…
              </p>
            )}

            {/* Batch 16 metadata strip (mobile only): left [TOC] opens the
                TOC/Pages drawer · center `Page X · HH:MM:SS / HH:MM:SS`
                (dynamic speed-adjusted tabular-nums, click jumps/seek to the
                live reading position) · right [Focus / ×]. This is where the
                removed PAGE X OF Y · SENTENCE A / B sub-header data lives. */}
            <div
              data-dock-metadata-strip=""
              className="order-2 flex items-center justify-between gap-2 pb-0.5 sm:hidden"
            >
              <button
                type="button"
                data-dock-toc="meta"
                className={`icon-button h-9 w-9 shrink-0 ${
                  tocOpen ? "border-accent/60 text-accent" : ""
                }`}
                aria-label="Table of contents"
                aria-expanded={tocOpen}
                onClick={() => setTocOpen((open) => !open)}
              >
                <ListIcon className="h-4 w-4" />
              </button>
              <button
                type="button"
                data-dock-metadata=""
                onClick={scrollToActiveReading}
                aria-label={`Jump to live reading, page ${displayPage}`}
                title="Jump to live reading position"
                className="min-w-0 flex-1 truncate rounded-lg px-1 py-1 text-center font-mono text-[10px] tabular-nums text-white/60 transition hover:text-accent motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                Page {displayPage} · {formatReadingClock(elapsedSeconds)} /{" "}
                {formatReadingClock(timelineTotalSeconds)}
              </button>
              <button
                type="button"
                data-dock-focus=""
                className={`icon-button h-9 w-9 shrink-0 ${
                  focusMode ? "border-accent/60 text-accent" : ""
                }`}
                aria-label={focusMode ? "Exit focus mode" : "Focus mode"}
                aria-pressed={focusMode}
                onClick={() => setFocusMode((on) => !on)}
              >
                {focusMode ? (
                  <XIcon className="h-4 w-4" />
                ) : (
                  <FocusIcon className="h-4 w-4" />
                )}
              </button>
            </div>

            {/* Controls. Batch 16 mobile (<640px): a balanced five-control
                44px transport row — [Voice Avatar] [Prev / -10s] [Play/Pause]
                [Next / +10s] [Dedicated Speed button] — with ZERO overlapping
                badges. TOC + page clocks live in the metadata strip above;
                ••• More lives in the top-right header. Desktop (sm:+) keeps
                the spacious single row via sm:contents: avatar · TOC ·
                transport · scrubber · speed · More. */}
            <div className="order-3 flex items-center justify-between gap-1 pb-0.5 sm:contents">
              <VoicePicker
                selectedId={player.voiceId}
                onSelect={player.setVoiceId}
                className="order-1 shrink-0 sm:order-1"
              />

              {toc.length > 0 && (
                <button
                  type="button"
                  data-tour="reader-toc"
                  className={`reader-dock-toc icon-button order-3 hidden h-11 w-11 shrink-0 sm:order-2 sm:inline-flex sm:h-9 sm:w-9 ${
                    tocOpen ? "border-accent/60 text-accent" : ""
                  }`}
                  aria-label="Table of contents"
                  aria-expanded={tocOpen}
                  onClick={() => setTocOpen((open) => !open)}
                >
                  <ListIcon className="h-4 w-4" />
                </button>
              )}

              <span
                className="mx-0.5 hidden h-6 w-px shrink-0 bg-line sm:order-3 sm:block"
                aria-hidden="true"
              />

              <div className="order-2 flex shrink-0 items-center gap-0.5 sm:order-4">
                <button
                  type="button"
                  className="icon-button h-11 w-11 sm:h-9 sm:w-9"
                  aria-label="Previous sentence (hold for −10s)"
                  disabled={!player.hasQueue}
                  onPointerDown={() => beginHoldSkip(-1)}
                  onPointerUp={endHoldSkip}
                  onPointerCancel={cancelHoldSkip}
                  onPointerLeave={cancelHoldSkip}
                  onClick={() => {
                    if (suppressSkipClickRef.current) {
                      suppressSkipClickRef.current = false;
                      return;
                    }
                    player.previousSentence();
                  }}
                >
                  <PreviousSentenceIcon className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => void handlePlay()}
                  disabled={player.loading}
                  aria-label={
                    player.neuralBuffering
                      ? "Buffering neural audio — press Play to resume"
                      : player.playing
                        ? "Pause"
                        : "Play"
                  }
                  className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent transition hover:bg-accent-strong disabled:opacity-50 sm:h-10 sm:w-10 ${
                    player.neuralBuffering
                      ? "motion-safe:animate-pulse ring-2 ring-accent/50"
                      : ""
                  }`}
                >
                  {player.loading ? (
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                  ) : player.neuralBuffering && !player.playing ? (
                    // Gentle breathing pulse while neural-only playback waits
                    // for the next chunk (never a Browser TTS substitution).
                    <span
                      className="h-4 w-4 rounded-full bg-white/80 motion-safe:animate-pulse"
                      aria-hidden="true"
                    />
                  ) : player.playing ? (
                    <PauseIcon className="h-5 w-5" />
                  ) : (
                    <PlayIcon className="ml-0.5 h-5 w-5" />
                  )}
                </button>
                <button
                  type="button"
                  className="icon-button h-11 w-11 sm:h-9 sm:w-9"
                  aria-label="Next sentence (hold for +10s)"
                  disabled={!player.hasQueue}
                  onPointerDown={() => beginHoldSkip(1)}
                  onPointerUp={endHoldSkip}
                  onPointerCancel={cancelHoldSkip}
                  onPointerLeave={cancelHoldSkip}
                  onClick={() => {
                    if (suppressSkipClickRef.current) {
                      suppressSkipClickRef.current = false;
                      return;
                    }
                    player.nextSentence();
                  }}
                >
                  <NextSentenceIcon className="h-4 w-4" />
                </button>
              </div>

              {/* Dedicated Speed button (no badge overlaps anywhere): opens
                  the quick speed picker popover on every breakpoint. */}
              <div
                ref={dockSpeedRef}
                className="order-4 relative shrink-0 sm:order-6"
              >
                <button
                  type="button"
                  data-dock-speed=""
                  className="inline-flex h-11 items-center rounded-full border border-line bg-surface-low px-3 font-mono text-[11px] tabular-nums text-white/85 transition hover:border-accent/60 hover:text-accent sm:h-9 sm:px-2.5"
                  aria-label={`Playback speed ${player.rate.toFixed(2)} times`}
                  aria-expanded={dockSpeedOpen}
                  onClick={() => setDockSpeedOpen((open) => !open)}
                >
                  {player.rate.toFixed(2)}×
                </button>
                {dockSpeedOpen && (
                  <SpeedPopover
                    rate={player.rate}
                    onChange={player.setRate}
                    className="absolute bottom-full right-0 z-50 mb-3 w-64 max-w-[calc(100vw-1.5rem)]"
                  />
                )}
              </div>

              <button
                type="button"
                className="icon-button order-5 hidden h-11 w-11 shrink-0 sm:order-7 sm:inline-flex sm:h-9 sm:w-9"
                aria-label="More"
                aria-haspopup="dialog"
                onClick={openMore}
              >
                <MoreIcon className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      </div>
      )}

      {!focusMode && isUserBrowsing && playbackActive && (
        <div className="pointer-events-none fixed inset-x-0 z-50 flex justify-center px-4 bottom-[calc(8rem+env(safe-area-inset-bottom,0px))] sm:bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))]">
          <button
            type="button"
            onClick={scrollToActiveReading}
            aria-label={`Return to live reading, page ${player.currentPage}`}
            title="Back to live reading"
            className="live-reading-pill pointer-events-auto flex min-h-11 max-w-full items-center gap-2.5 rounded-full border border-accent/50 bg-black/95 px-3 py-2 text-left text-[11px] text-white shadow-2xl transition hover:border-accent hover:bg-black active:scale-[0.98] sm:gap-3 sm:px-4 sm:text-xs"
          >
            <span className="live-reading-dot" aria-hidden="true" />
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
            className={`animate-fade-in rounded-full border px-4 py-2 text-xs shadow-2xl ${
              toast.tone === "error"
                ? "border-red-400/40 bg-red-950/90 text-red-100"
                : "border-accent/40 bg-black/95 text-white"
            }`}
          >
            {toast.message}
          </div>
        </div>
      )}

      {pendingSelection && (
        <SelectionToolbar
          selection={pendingSelection}
          onPick={(color) => void saveHighlight(color)}
          onErase={() => void clearSelectedHighlight()}
          onDismiss={dismissSelection}
        />
      )}

      {/* Batch 16: the ONE unified 80/20 More sheet with six sticky tabs
          (Quick · Look · Study · Skip · Audio · File) at every breakpoint.
          The separate full-screen "Document tools" drawer is retired —
          rename, delete, offline/restore, search, annotations, queue,
          stats, auto-skip, appearance, and audio tools all live here as
          tabs with zero duplicated controls. */}
      <ReaderMoreSheet
        open={mobileMoreOpen}
        onClose={() => setMobileMoreOpen(false)}
        title={title}
        bookId={book.id}
        page={displayPage}
        pageCount={maxPage}
        openTab={sheetOpenTab}
        onOpenToc={() => {
          setMobileMoreOpen(false);
          setTocOpen(true);
        }}
        autoScroll={autoScroll}
        onToggleAutoScroll={toggleAutoScroll}
        focusMode={focusMode}
        onToggleFocus={() => setFocusMode((on) => !on)}
        mode={mode}
        onModeChange={setMode}
        hasPdf={Boolean(pdfSource)}
        pdfViewMode={pdfViewMode}
        onPdfViewModeChange={changePdfViewMode}
        quickStripVisible={quickStripVisible}
        onQuickStripChange={changeQuickStripVisible}
        searchQuery={searchQuery}
        onSearchQueryChange={changeSearchQuery}
        searchMatches={searchMatches}
        activeMatchIndex={activeMatchIndex}
        onSelectMatch={selectSearchMatch}
        bookmarks={bookmarks}
        currentBookmarkPage={currentBookmark?.page_number ?? null}
        onToggleBookmark={() => void toggleBookmark()}
        onJumpToBookmark={jumpToBookmark}
        onRemoveBookmark={(bookmark) => void removeBookmark(bookmark.id)}
        highlights={highlights}
        onJumpToHighlight={jumpToHighlight}
        onRemoveHighlight={removeHighlight}
        onOpenRecap={() => openListeningView("recap")}
        onOpenCompanion={() => openListeningView("companion")}
        onOpenVoiceStudio={() => {
          setMobileMoreOpen(false);
          setVoiceOpen(true);
        }}
        autoSkipOverrides={autoSkipOverrides}
        onAutoSkipChange={changeAutoSkipOverrides}
        onAutoSkipReset={resetAutoSkipOverrides}
        kittenVoiceSelected={kittenVoiceSelected}
        pagePrep={pagePrep}
        onPreparePage={() => void prepareCurrentPage()}
        onCancelPagePrep={cancelPagePreparation}
        onPrepareChapter={() => {
          setMobileMoreOpen(false);
          setPrepareOpen(true);
        }}
        onTitleChange={setTitle}
        offline={offline}
        downloading={downloading}
        onDownloadChapter={() => void downloadChapter()}
        fileAvailable={book.file_available !== false}
        onRestoreFile={(file) => void handleRestoreFile(file)}
        onDeleted={() => router.refresh()}
        /* Batch 18: the ONE OCR entry — File tab, opens the shared run
           panel (same controller as the inline banner; zero duplicates). */
        onOpenOcr={ocrController.openModal}
        ocrPendingPages={pendingOcrPages.length}
        /* Batch 17: Pasted Text is a temporary surface — the sheet hides
           Auto-Skip, Bookmarks, Highlights, TOC, PDF theming, and offline
           PDF tools there. */
        ephemeral={isPastedText}
      />

      {/* Batch 17: dedicated Speechify-style listening sections. Recap and
          AI Companion each open their OWN clean full-screen view with the
          same listening experience as the document reader (scrubber, voice,
          0.75x–2.00x speed, read-along cursor) and zero document-only
          controls. The back button returns to the exact page & sentence —
          the reader's position is never moved by these overlays. */}
      {/* Batch 18: the More sheet's "OCR / Re-scan image pages" entry opens
          this dialog — the SAME controller/state as the inline banner. */}
      <OcrModal
        controller={ocrController}
        pendingPages={pendingOcrPages}
        currentPage={displayPage}
      />

      <TextListeningView
        open={listeningView === "recap"}
        onClose={() => setListeningView(null)}
        title="Recap"
        subtitle={
          recap
            ? `Pages ${recap.from_page}–${recap.to_page}`
            : "Grounded recap"
        }
        sentences={recapSentences}
        onListen={() => {
          if (recap) void playNarration(recap);
        }}
        listenLabel="Listen to recap"
        onRefresh={() => void loadRecap()}
        refreshLabel={recapLoading ? "Refreshing…" : "Refresh"}
        refreshDisabled={recapLoading}
      >
        <RecapBody
          loading={recapLoading}
          recap={recap}
          error={recapError}
        />
      </TextListeningView>

      <TextListeningView
        open={listeningView === "companion"}
        onClose={() => setListeningView(null)}
        title="AI Companion"
        subtitle={`Grounded in ${title}`}
        sentences={companionSentences}
        onListen={
          companionText
            ? () => {
                setCompanionText((current) => {
                  if (current) {
                    void player.playText(current, {
                      voiceId,
                      meta: { title: "AI Companion", docTitle: title },
                    });
                  }
                  return current;
                });
              }
            : undefined
        }
        listenLabel="Listen"
      >
        <CompanionChatPanel
          documentId={book.id}
          title={title}
          voiceId={voiceId}
          onSpeak={speakCompanionMessage}
        />
      </TextListeningView>

      {/* Batch 17: phone-specific chapter preparation (mobile entry points:
          library cards + post-upload prompt; desktop keeps a subtle link in
          the sheet's Audio tab). */}
      <PrepareChapterModal
        open={prepareOpen}
        onClose={() => setPrepareOpen(false)}
        bookId={book.id}
        title={title}
        totalPages={maxPage}
      />

      <TocDrawer
        open={tocOpen}
        entries={toc}
        currentPage={currentPage}
        pageStartSeconds={timelinePageClocksByPage}
        totalSeconds={timelineTotalSeconds}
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
            timeline={readingTimeline}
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
            className="absolute inset-0 bg-black/80"
            onClick={() => setTimelineOpen(false)}
          />
          <section className="absolute inset-y-0 left-0 flex w-[85%] max-w-[320px] flex-col border-r border-line bg-black px-4 pb-6 pt-4">
            <TimelineTree
              toc={timelineToc}
              pages={timelinePages}
              timeline={readingTimeline}
              bookmarks={bookmarks}
              highlights={highlights}
              currentPage={displayPage}
              activePage={timelineActivePage}
              activeSentence={timelineActivePage >= 0 ? spokenSentence : -1}
              /* Batch 17: selecting a page/sentence in the TOC hands off —
                 the sheet closes so the viewport, header, sheet badge,
                 scrubber thumb, and `Page X` metadata all show the new
                 canonical position immediately. */
              onSelectPage={(page) => {
                goToPage(page);
                setTimelineOpen(false);
              }}
              onPlaySentence={(page, sentenceIndex) => {
                jumpToSentence(page, sentenceIndex);
                setTimelineOpen(false);
              }}
              onClose={() => setTimelineOpen(false)}
              variant="sheet"
            />
          </section>
        </div>
      )}

      {/* Batch 17: the tabbed Study drawer is retired — Recap and AI
          Companion now open their own dedicated full-screen listening views
          (TextListeningView, rendered above). */}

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
