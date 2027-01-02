"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";

import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";

import { ChevronLeftIcon, ChevronRightIcon } from "@/components/icons";
import { useAppearance } from "@/components/appearance-provider";
import {
  MAX_PAGE_WIDTH,
  computeWindowRange,
  fitPageWidth,
  isManualScrollTimestamp,
  microScrollDelta,
  pageAtOffset,
  readPdfScrollOffset,
  readingBand,
  READING_BAND_TOP_FRACTION,
  resolveInitialScrollTop,
  shouldSuspendFollow,
  writePdfScrollOffset,
  type PageGeometry,
  type PdfViewMode,
} from "@/lib/pdf-view";
import { pdfThemeClass as resolvePdfThemeClass } from "@/lib/appearance";
import {
  FULL_RES_CACHE_LIMIT,
  PREVIEW_CACHE_LIMIT,
  PREVIEW_TARGET_WIDTH,
  buildPreRenderQueue,
  computeDirectionalWindow,
  createLruCache,
  effectiveCanvasDpr,
  slotBoxFor,
  swipeDirectionFor,
  type LruCache,
  type SwipeDirection,
} from "@/lib/pdf-prerender";
import {
  highlightColorMeta,
  highlightIntervalFromOffsets,
  highlightSentenceScope,
  normalizePageText,
  selectionPageRange,
} from "@/lib/annotations";
import {
  ApiError,
  errorMessage,
  fetchDocumentPdfBlob,
  restoreDocumentPdf,
} from "@/lib/api";
import { getPdfBlob, savePdfBlob } from "@/lib/pdf-blob-cache";
import {
  getActiveWord,
  subscribeActiveWord,
  type ActiveWordPosition,
} from "@/lib/word-highlight";
import {
  denormalizeBox,
  ocrWordBoxAt,
  type OcrPageBoxes,
} from "@/lib/ocr-engine";
import { OcrSentenceTint } from "@/components/ocr-overlay";
import type { Highlight, RestorePdfResponse } from "@/lib/types";

// The worker is bundled by Next so the reader renders real PDF pages without a
// CDN (which would break offline/PWA use and strict CSP deployments).
pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

interface PdfTextItem {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
}

interface PdfPageProxy {
  getViewport(params: { scale: number }): {
    width: number;
    height: number;
    transform: number[];
  };
  getTextContent(): Promise<{ items: PdfTextItem[] }>;
  /**
   * Batch 16 offscreen bitmap rendering: the pre-render scheduler paints
   * cached full-res/preview canvases for neighbors through the same pdfjs
   * page object react-pdf uses (no extra document parse, no network).
   */
  render(params: {
    canvasContext: CanvasRenderingContext2D | null;
    viewport: { width: number; height: number };
  }): { promise: Promise<void> };
}

interface PdfDocumentProxy {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageProxy>;
}

interface HighlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PageViewportSize {
  width: number;
  height: number;
}

/** Gap (px) between pages in Vertical Scroll / Horizontal Swipe modes. */
const PAGE_GAP = 8;
/** Pages mounted around the visible window (vertical + horizontal buffers). */
const PAGE_BUFFER = 1;
/** Cooldown before a gesture may suspend auto-follow (lib constant shared). */
const SCROLL_COOLDOWN_MS = 600;

const DEFAULT_WIDTH = 680;

const NO_PAGE_TEXT = (): string => "";

function requestPath(url: string): string {
  try {
    const parsed = new URL(
      url,
      typeof window !== "undefined" ? window.location.origin : "http://localhost",
    );
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

interface PdfLayout {
  haystack: string;
  owners: number[];
  boxes: HighlightRect[];
  /** Normalized box for each character in ``haystack`` for exact slicing. */
  charBoxes: HighlightRect[];
}

interface LocatedTextRange {
  start: number;
  end: number;
  rects: HighlightRect[];
}

function rectsForRange(
  layout: PdfLayout | null,
  start: number,
  end: number,
): HighlightRect[] {
  if (!layout) return [];
  const from = Math.max(0, Math.min(Math.trunc(start), layout.haystack.length));
  const to = Math.max(from, Math.min(Math.trunc(end), layout.haystack.length));
  const rects: HighlightRect[] = [];
  const addBox = (box: HighlightRect | undefined) => {
    if (!box || box.width <= 0 || box.height <= 0) return;
    const last = rects[rects.length - 1];
    if (last) {
      const tolerance = Math.max(last.height, box.height) * 0.6;
      const lastRight = last.left + last.width;
      const sameLine =
        Math.abs(last.top - box.top) <=
        Math.max(last.height, box.height) * 0.35;
      const gap = box.left - lastRight;
      if (sameLine && box.left >= last.left - tolerance && gap <= tolerance) {
        const top = Math.min(last.top, box.top);
        const right = Math.max(lastRight, box.left + box.width);
        const bottom = Math.max(
          last.top + last.height,
          box.top + box.height,
        );
        last.left = Math.min(last.left, box.left);
        last.top = top;
        last.width = right - last.left;
        last.height = bottom - top;
        return;
      }
    }
    rects.push({ ...box });
  };
  for (let offset = from; offset < to; offset += 1) {
    const charBox = layout.charBoxes[offset];
    if (charBox) {
      addBox(charBox);
      continue;
    }
    const owner = layout.owners[offset];
    if (owner === undefined) continue;
    addBox(layout.boxes[owner]);
  }
  return rects;
}

/**
 * Clamp a multi-line sentence's tint rects so adjacent lines never overlap.
 *
 * `rectsForRange` merges same-line boxes, but a sentence spanning several lines
 * yields one rect per line; when the PDF's leading is tighter than the glyph
 * box, neighbouring rects overlap and a translucent fill would show a darker
 * "seam" band where they cross. Each rect is therefore capped at the next
 * line's top (same column only), so the tint reads as one clean wash.
 */
function clampSentenceRects(rects: HighlightRect[]): HighlightRect[] {
  if (rects.length <= 1) return rects;
  const sorted = rects
    .map((rect) => ({ ...rect }))
    .sort((a, b) => a.top - b.top || a.left - b.left);
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const current = sorted[index];
    const next = sorted[index + 1];
    const sameColumn =
      next.left < current.left + current.width &&
      next.left + next.width > current.left;
    if (sameColumn && next.top < current.top + current.height) {
      const gap = next.top - current.top;
      if (gap > 0) current.height = gap;
    }
  }
  return sorted;
}

function storedRects(offsets: Record<string, unknown> | undefined): HighlightRect[] {
  const raw = offsets?.rects;
  if (!Array.isArray(raw)) return [];
  const rects: HighlightRect[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const left = Number(row.left);
    const top = Number(row.top);
    const width = Number(row.width);
    const height = Number(row.height);
    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      continue;
    }
    rects.push({ left, top, width, height });
  }
  return rects;
}

function rectsCenter(rects: HighlightRect[]): { x: number; y: number } {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const rect of rects) {
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.left + rect.width);
    bottom = Math.max(bottom, rect.top + rect.height);
  }
  if (!Number.isFinite(left)) return { x: 0, y: 0 };
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

function locateTextRange(
  layout: PdfLayout | null,
  rawText: string,
  target?: HighlightRect,
): LocatedTextRange | null {
  if (!layout) return null;
  const needle = String(rawText ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!needle) return null;
  let cursor = 0;
  let best: (LocatedTextRange & { score: number }) | null = null;
  while (cursor <= layout.haystack.length - needle.length) {
    const start = layout.haystack.indexOf(needle, cursor);
    if (start < 0) break;
    const end = start + needle.length;
    const rects = rectsForRange(layout, start, end);
    if (rects.length > 0) {
      if (!target) return { start, end, rects };
      const center = rectsCenter(rects);
      const dx = center.x - (target.left + target.width / 2);
      const dy = center.y - (target.top + target.height / 2);
      const score = dx * dx + dy * dy;
      if (!best || score < best.score) {
        best = { start, end, rects, score };
      }
    }
    cursor = start + 1;
  }
  return best
    ? { start: best.start, end: best.end, rects: best.rects }
    : null;
}

function normalizedRangeRects(range: Range, frame: DOMRect): HighlightRect[] {
  if (frame.width <= 0 || frame.height <= 0) return [];
  const rects: HighlightRect[] = [];
  const seen = new Set<string>();
  for (const raw of Array.from(range.getClientRects())) {
    if (!raw || raw.width <= 0.5 || raw.height <= 0.5) continue;
    const left = ((raw.left - frame.left) / frame.width) * 100;
    const top = ((raw.top - frame.top) / frame.height) * 100;
    const width = (raw.width / frame.width) * 100;
    const height = (raw.height / frame.height) * 100;
    if (left >= 100 || top >= 100 || left + width <= 0 || top + height <= 0) {
      continue;
    }
    const key = [
      left.toFixed(2),
      top.toFixed(2),
      width.toFixed(2),
      height.toFixed(2),
    ].join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    rects.push({ left, top, width, height });
  }
  return rects;
}

function matchRects(layout: PdfLayout | null, text: string | null | undefined): HighlightRect[] {
  if (!layout || !text) return [];
  const fullNeedle = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!fullNeedle) return [];
  const candidates = [fullNeedle];
  const words = fullNeedle.split(" ");
  if (words.length > 8) candidates.push(words.slice(0, 8).join(" "));
  if (words.length > 4) candidates.push(words.slice(0, 4).join(" "));

  for (const needle of candidates) {
    if (!needle) continue;
    const start = layout.haystack.indexOf(needle);
    if (start < 0) continue;
    return rectsForRange(layout, start, start + needle.length);
  }
  return [];
}

/** Build the character-box layout for one page from its text content. */
function buildLayout(
  pageSize: { width: number; height: number } | null,
  textItems: PdfTextItem[],
): PdfLayout | null {
  if (!pageSize || textItems.length === 0) return null;

  let normalized = "";
  const owners: number[] = [];
  const boxes: HighlightRect[] = [];
  const charBoxes: HighlightRect[] = [];
  const charBox = (
    box: HighlightRect,
    charIndex: number,
    charCount: number,
  ): HighlightRect => {
    const startFraction = charIndex / Math.max(charCount, 1);
    const endFraction = (charIndex + 1) / Math.max(charCount, 1);
    return {
      left: box.left + box.width * startFraction,
      top: box.top,
      width: box.width * (endFraction - startFraction),
      height: box.height,
    };
  };

  textItems.forEach((item, index) => {
    if (typeof item.str !== "string" || !item.str) return;
    const transform = item.transform ?? [];
    const x = transform[4] ?? 0;
    const y = transform[5] ?? 0;
    const fontHeight =
      Math.hypot(transform[2] ?? 0, transform[3] ?? 0) ||
      Math.abs(transform[3] ?? 10);
    const box: HighlightRect = {
      left: (x / pageSize.width) * 100,
      top: ((pageSize.height - y - fontHeight) / pageSize.height) * 100,
      width: ((item.width ?? 0) / pageSize.width) * 100,
      height: ((fontHeight * 1.25) / pageSize.height) * 100,
    };
    boxes[index] = box;

    const chars = item.str;
    for (let charIndex = 0; charIndex < chars.length; charIndex += 1) {
      const character = chars[charIndex];
      if (/\s/.test(character)) {
        if (normalized.endsWith(" ")) continue;
        normalized += " ";
      } else {
        normalized += character;
      }
      owners.push(index);
      charBoxes.push(charBox(box, charIndex, chars.length));
    }
    if (!normalized.endsWith(" ")) {
      normalized += " ";
      owners.push(index);
      const endWidth = Math.max(box.width / Math.max(chars.length, 1), 0.01);
      charBoxes.push({
        left: box.left + box.width,
        top: box.top,
        width: endWidth,
        height: box.height,
      });
    }
  });

  return {
    haystack: normalized.toLowerCase(),
    owners,
    boxes,
    charBoxes,
  };
}

// ---------------------------------------------------------------------------
// One PDF page: canvas + text layer + ITS OWN highlight overlay, wrapped in a
// position:relative frame keyed by `${documentId}-${pageNumber}`. Saved
// highlights, the search match, the sentence tint and the spoken-word pill all
// render strictly inside this wrapper, so a stale rect can never survive a
// page/scale change or stack onto a neighbouring page.
// ---------------------------------------------------------------------------

interface PdfPageSurfaceProps {
  documentProxy: PdfDocumentProxy | null;
  pageNumber: number;
  pageKey: string;
  width: number;
  /** Fixed rendered height (px); omitted lets the page size itself. */
  height?: number;
  pdfThemeClass: string;
  highlights: Highlight[];
  pageTextFor: (pageNumber: number) => string;
  searchTerm: string | null;
  /** Non-null only on the page being narrated — exactly ONE cursor at a time. */
  activeSentence: string | null;
  /**
   * Batch 16: cached full-res/preview bitmap for this page (object URL).
   * Painted as the `loading` underlay so the canvas has real content before
   * react-pdf finishes — zero grey spinner flashes on swipes/turns.
   */
  previewUrl?: string | null;
  onTextSelect?: (
    text: string,
    rect: DOMRect,
    offsets?: Record<string, unknown>,
  ) => void;
  /**
   * Batch 18: decoded normalized OCR boxes for a page (scanned pages have no
   * PDF text layer, so the active-reading cursor is driven by these instead).
   */
  ocrBoxesFor?: (pageNumber: number) => OcrPageBoxes | null;
}

const PdfPageSurface = memo(function PdfPageSurface({
  documentProxy,
  pageNumber,
  pageKey,
  width,
  height,
  pdfThemeClass,
  highlights,
  pageTextFor,
  searchTerm,
  activeSentence,
  previewUrl,
  onTextSelect,
  ocrBoxesFor,
}: PdfPageSurfaceProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [textItems, setTextItems] = useState<PdfTextItem[]>([]);
  const [pageSize, setPageSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const wordPillRef = useRef<HTMLSpanElement | null>(null);
  const sentenceMapRef = useRef<{
    start: number;
    words: Array<[number, number]>;
  } | null>(null);

  useEffect(() => {
    if (!documentProxy) {
      setTextItems([]);
      return;
    }
    let cancelled = false;
    setTextItems([]);
    documentProxy
      .getPage(pageNumber)
      .then((page) => page.getTextContent())
      .then((content) => {
        if (!cancelled) setTextItems(content.items ?? []);
      })
      .catch(() => {
        if (!cancelled) setTextItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [documentProxy, pageNumber]);

  const layout = useMemo(
    () => buildLayout(pageSize, textItems),
    [pageSize, textItems],
  );
  const rects = useMemo(
    () => matchRects(layout, activeSentence),
    [activeSentence, layout],
  );
  const sentenceRects = useMemo(() => clampSentenceRects(rects), [rects]);

  const savedRects = useMemo(() => {
    const result: Array<{ rect: HighlightRect; color: string; id: string }> = [];
    const canonicalHaystack = normalizePageText(
      pageTextFor(pageNumber) ?? "",
    ).toLowerCase();
    const layoutMatchesPage =
      !canonicalHaystack || !layout || canonicalHaystack === layout.haystack;
    for (const highlight of highlights) {
      if (highlight.page_number !== pageNumber) continue;
      const offsets = highlight.offsets ?? {};
      // Prefer the exact DOM Range rectangles captured when the reader saved
      // the phrase; fall back to offset-derived item boxes and then legacy
      // text matching for rows saved before exact geometry was stored.
      let boxes: HighlightRect[] = storedRects(offsets);
      if (boxes.length === 0) {
        const sentenceScoped = highlightSentenceScope(offsets) !== null;
        const interval = highlightIntervalFromOffsets(offsets);
        if (
          !sentenceScoped &&
          layout &&
          interval &&
          layoutMatchesPage &&
          interval.end <= layout.haystack.length
        ) {
          boxes = rectsForRange(layout, interval.start, interval.end);
        }
      }
      if (boxes.length === 0) {
        boxes = matchRects(layout, highlight.text);
      }
      for (const rect of boxes) {
        result.push({ rect, color: highlight.color, id: highlight.id });
      }
    }
    return result;
  }, [highlights, layout, pageNumber, pageTextFor]);

  const searchRects = useMemo(
    () => matchRects(layout, searchTerm),
    [layout, searchTerm],
  );

  // Batch 18: normalized OCR boxes for this page (null for native-text pages).
  const ocrBoxes = ocrBoxesFor ? ocrBoxesFor(pageNumber) : null;

  // Map the active sentence onto this page's layout so the word pill can be
  // positioned by direct DOM writes (zero React re-renders per word).
  useEffect(() => {
    if (layout && activeSentence) {
      const needle = activeSentence.replace(/\s+/g, " ").trim().toLowerCase();
      const start = needle ? layout.haystack.indexOf(needle) : -1;
      if (start >= 0) {
        const words: Array<[number, number]> = [];
        const wordRe = /\S+/g;
        let match: RegExpExecArray | null;
        while ((match = wordRe.exec(needle)) !== null) {
          words.push([match.index, match.index + match[0].length]);
        }
        sentenceMapRef.current = { start, words };
        return;
      }
    }
    sentenceMapRef.current = null;
  }, [layout, activeSentence]);

  useEffect(() => {
    if (!activeSentence) return;
    const apply = (position: ActiveWordPosition | null) => {
      const pill = wordPillRef.current;
      if (!pill) return;
      const map = sentenceMapRef.current;
      let box: HighlightRect | null = null;
      if (
        position &&
        ocrBoxes &&
        position.page === pageNumber &&
        position.wordIndex >= 0
      ) {
        // Scanned pages have no PDF text layer: position the spoken-word pill
        // from the page's normalized OCR boxes (0..1 → percentages).
        const ocrBox = ocrWordBoxAt(ocrBoxes, activeSentence, position.wordIndex);
        if (ocrBox) {
          const rect = denormalizeBox(ocrBox, 100, 100);
          box = {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          };
        }
      }
      if (
        !box &&
        position &&
        map &&
        layout &&
        position.page === pageNumber &&
        position.wordIndex >= 0 &&
        position.wordIndex < map.words.length
      ) {
        const [wordStart, wordEnd] = map.words[position.wordIndex];
        const wordRects = rectsForRange(
          layout,
          map.start + wordStart,
          map.start + wordEnd,
        );
        if (wordRects.length > 0) box = wordRects[0];
      }
      if (!box) {
        pill.style.opacity = "0";
        return;
      }
      pill.style.left = `${box.left}%`;
      pill.style.top = `${box.top}%`;
      pill.style.width = `${box.width}%`;
      pill.style.height = `${box.height}%`;
      pill.style.opacity = "1";
    };
    apply(getActiveWord());
    return subscribeActiveWord(apply);
  }, [layout, ocrBoxes, pageNumber, activeSentence]);

  const handleMouseUp = useCallback(() => {
    if (!onTextSelect) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const text = selection.toString().replace(/\s+/g, " ").trim();
    if (!text) return;
    const frame = frameRef.current;
    if (!frame) return;
    const anchor = selection.anchorNode;
    const anchorElement =
      anchor?.nodeType === Node.TEXT_NODE
        ? anchor.parentElement
        : (anchor as Element | null);
    if (!anchorElement || !frame.contains(anchorElement)) return;
    const range = selection.getRangeAt(0);
    const bounds = range.getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    const offsets: Record<string, unknown> = {};
    let selectionRects: HighlightRect[] = [];
    if (frameRect.width > 0 && frameRect.height > 0) {
      selectionRects = normalizedRangeRects(range, frameRect);
      const target: HighlightRect = {
        left: ((bounds.left - frameRect.left) / frameRect.width) * 100,
        top: ((bounds.top - frameRect.top) / frameRect.height) * 100,
        width: (bounds.width / frameRect.width) * 100,
        height: (bounds.height / frameRect.height) * 100,
      };
      const located = locateTextRange(layout, text, target);
      const pageText = pageTextFor(pageNumber);
      const canonical = pageText
        ? selectionPageRange(frame, range, pageText)
        : null;
      if (canonical) {
        offsets.start = canonical.start;
        offsets.end = canonical.end;
        offsets.start_offset = canonical.start;
        offsets.end_offset = canonical.end;
      } else if (located) {
        offsets.start = located.start;
        offsets.end = located.end;
        offsets.start_offset = located.start;
        offsets.end_offset = located.end;
      }
      if (selectionRects.length === 0 && located) selectionRects = located.rects;
    }
    offsets.rects = selectionRects;
    onTextSelect(text, bounds, offsets);
  }, [onTextSelect, layout, pageTextFor, pageNumber]);

  const surfaceStyle = useMemo(
    () =>
      ({
        width,
        ...(height ? { height } : null),
      }) as React.CSSProperties,
    [width, height],
  );

  return (
    <div
      ref={frameRef}
      data-pdf-page={pageNumber}
      data-pdf-page-key={pageKey}
      className="pdf-page-frame relative overflow-hidden rounded-xl border border-line shadow-2xl"
      style={surfaceStyle}
      onMouseUp={handleMouseUp}
      onTouchEnd={handleMouseUp}
    >
      {/* Theme filters wrap only the rendered PDF page so the highlight
          overlay below is never inverted or washed out. */}
      <div className={`relative w-fit ${pdfThemeClass}`}>
        <Page
          pageNumber={pageNumber}
          width={width}
          renderTextLayer={true}
          renderAnnotationLayer={false}
          onLoadSuccess={(page) => {
            const loaded = page as unknown as {
              originalWidth?: number;
              originalHeight?: number;
              width: number;
              height: number;
            };
            setPageSize({
              width: loaded.originalWidth ?? loaded.width ?? width,
              height: loaded.originalHeight ?? loaded.height ?? height ?? width,
            });
          }}
          loading={
            previewUrl ? (
              // Cached bitmap underlay: real page content is painted while
              // react-pdf renders the interactive canvas on top of it.
              // Runtime canvas object URLs — next/image cannot optimize these.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={previewUrl}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="select-none object-contain"
                style={{ width, height: height ?? undefined }}
              />
            ) : (
              <div
                className="animate-pulse bg-white/10"
                style={{
                  width,
                  height: height ?? Math.round(width * 1.3),
                }}
              />
            )
          }
        />
      </div>
      <div
        className="pdf-highlight-layer pointer-events-none absolute inset-0"
        aria-hidden="true"
      >
        {savedRects.map((entry, index) => {
          const meta = highlightColorMeta(entry.color);
          return (
            <span
              key={`${entry.id}-${index}`}
              data-pdf-saved-highlight={entry.id}
              className="pdf-highlight-rect absolute"
              style={{
                left: `${entry.rect.left}%`,
                top: `${entry.rect.top}%`,
                width: `${entry.rect.width}%`,
                height: `${entry.rect.height}%`,
                minWidth: "0.4%",
                minHeight: "0.6%",
                backgroundColor: meta.strong,
                boxShadow: `inset 0 -2px 0 ${meta.accent}`,
              }}
            />
          );
        })}
        {searchRects.map((rect, index) => (
          <span
            key={`search-${index}`}
            data-pdf-search-highlight={index === 0 ? "active" : undefined}
            className="pdf-highlight-rect absolute"
            style={{
              left: `${rect.left}%`,
              top: `${rect.top}%`,
              width: `${rect.width}%`,
              height: `${rect.height}%`,
              minWidth: "0.4%",
              minHeight: "0.6%",
              backgroundColor: "rgba(250, 204, 21, 0.46)",
              boxShadow: "inset 0 -2px 0 rgba(202, 138, 4, 0.95)",
            }}
          />
        ))}
        {/* Active sentence: a filled translucent tint in the user's cursor
            color (the Clean-Text-view visual language), with overlapping line
            boxes clamped so adjacent lines never create double seams. No
            hollow wireframe borders. OCR'd pages (no text layer) are tinted
            from their normalized OCR line boxes instead. */}
        {activeSentence && ocrBoxes ? (
          <OcrSentenceTint boxes={ocrBoxes} sentence={activeSentence} />
        ) : (
          activeSentence &&
          sentenceRects.map((rect, index) => (
            <span
              key={`sentence-${index}`}
              data-pdf-cursor-sentence="true"
              data-pdf-highlight={index === 0 ? "active" : undefined}
              className="pdf-cursor-sentence absolute"
              style={{
                left: `${rect.left}%`,
                top: `${rect.top}%`,
                width: `${rect.width}%`,
                height: `${rect.height}%`,
                minWidth: "0.4%",
                minHeight: "0.6%",
              }}
            />
          ))
        )}
        {/* Active spoken word: a brighter filled pill positioned by direct
            DOM writes from the word-highlight subscription. */}
        {activeSentence && (
          <span
            ref={wordPillRef}
            className="pdf-cursor-word absolute"
            style={{ left: 0, top: 0, width: 0, height: 0, opacity: 0 }}
          />
        )}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// PdfViewer: the three Document View layout modes sharing one document load.
//
//   single   — exactly one page fitted to the viewport, Prev/Next + arrows;
//   vertical — the default true continuous PDF: pre-sized placeholder divs
//              from measured page dimensions, real canvases mounted only for
//              the visible window ± buffer (windowed virtualization);
//   swipe    — horizontal snap track (snap-x snap-mandatory), current ± 1
//              mounted, edge < / > buttons + ArrowLeft / ArrowRight.
//
// Scrolling only ever reports the VISIBLE page (onVisiblePageChange); the
// audio page (activeSentence / pageNumber) is owned by the reader and is
// never mutated by scrolling. Every programmatic scroll stamps
// lastProgrammaticAtRef so the browser's own scroll events from auto-follow
// can't be misread as "the user scrolled away".
// ---------------------------------------------------------------------------

export interface PdfViewerProps {
  /** Absolute URL of the PDF (signed Supabase URL or the API proxy). */
  url: string;
  /** Send Shaberu identity headers; only needed for the API proxy URL. */
  withAuth: boolean;
  /** Target page: the spoken page while following, the reader's page while browsing. */
  pageNumber: number;
  /** Intended page on first open (resume target, or 1 for a fresh upload). */
  initialPage?: number;
  /** False until resume hydration settles; gates initial scroll + scroll-spy. */
  initialReady?: boolean;
  /** Layout mode (persisted per document by the reader). */
  viewMode: PdfViewMode;
  /** Document id — page wrappers are keyed `${documentId}-${pageNumber}`. */
  documentId: string;
  /** Sentence currently being spoken on ``pageNumber``, else null. */
  activeSentence: string | null;
  autoScroll: boolean;
  onPageCount?: (count: number) => void;
  /** Canonical page text per page, for exact selection offsets. */
  pageTextFor?: (pageNumber: number) => string;
  /** Saved highlights for the document; each surface renders its own page's. */
  highlights?: Highlight[];
  /** Active in-book search term to highlight on the rendered page. */
  searchTerm?: string | null;
  /** Called when the reader selects text inside a PDF page. */
  onTextSelect?: (
    text: string,
    rect: DOMRect,
    offsets?: Record<string, unknown>,
  ) => void;
  /** Scroll-spy: the page currently scrolled into view (never the audio page). */
  onVisiblePageChange?: (page: number) => void;
  /** The user deliberately scrolled the spoken line out of view. */
  onSuspensionChange?: (suspended: boolean) => void;
  /** Server-reported availability of the original PDF (false = legacy missing). */
  fileAvailable?: boolean;
  /** Called after a missing PDF was re-uploaded onto the existing document id. */
  onRestored?: (result: RestorePdfResponse) => void;
  /**
   * Batch 18: decoded normalized OCR boxes per page, for the Document View
   * highlight overlay on scanned/image-only pages.
   */
  ocrBoxesFor?: (pageNumber: number) => OcrPageBoxes | null;
}

export function PdfViewer({
  url,
  withAuth,
  pageNumber,
  initialPage,
  initialReady = true,
  viewMode,
  documentId,
  activeSentence,
  autoScroll,
  onPageCount,
  pageTextFor = NO_PAGE_TEXT,
  highlights = [],
  searchTerm = null,
  onTextSelect,
  onVisiblePageChange,
  onSuspensionChange,
  fileAvailable = true,
  onRestored,
  ocrBoxesFor,
}: PdfViewerProps) {
  const { settings: appearance } = useAppearance();
  const pdfThemeClass = resolvePdfThemeClass(
    appearance.theme,
    appearance.applyThemeToPdf,
  );
  const dataPdfTheme = appearance.applyThemeToPdf ? appearance.theme : "none";

  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const lastProgrammaticAtRef = useRef<number | null>(null);
  const visiblePageRef = useRef(pageNumber);
  const docKey = `${documentId}\u0000${url}`;
  /** Document for which first positioning has completed (blocks stale targets). */
  const initialSettledDocRef = useRef<string | null>(null);
  /** Last persisted scroll offset, to avoid redundant storage writes. */
  const lastSavedOffsetRef = useRef<{
    documentId: string;
    page: number;
    top: number;
  } | null>(null);
  /** Doc key whose fetch/reset effect has started; blocks stale geometry. */
  const sourceDocKeyRef = useRef<string | null>(null);

  const [source, setSource] = useState<ArrayBuffer | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [missingFile, setMissingFile] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);
  const [documentProxy, setDocumentProxy] = useState<PdfDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  /**
   * Which document + layout mode has completed its programmatic initial
   * positioning. Scroll-spy and auto-follow stay dormant until this matches,
   * so a fresh mount can never report or persist a phantom page.
   */
  const [positioned, setPositioned] = useState<{
    docKey: string;
    mode: PdfViewMode;
  } | null>(null);
  const verticalPositioned =
    positioned?.docKey === docKey && positioned.mode === "vertical";
  const swipePositioned =
    positioned?.docKey === docKey && positioned.mode === "swipe";
  const singlePositioned =
    positioned?.docKey === docKey && positioned.mode === "single";
  const [box, setBox] = useState<{ width: number; height: number }>({
    width: DEFAULT_WIDTH,
    height: 640,
  });
  /** Measured viewport sizes for EVERY page (vertical/swipe) — null until ready. */
  const [pageSizes, setPageSizes] = useState<PageViewportSize[] | null>(null);
  /** Target page's size for Single Page mode. */
  const [singleSize, setSingleSize] = useState<PageViewportSize | null>(null);
  const [verticalWindow, setVerticalWindow] = useState<{
    start: number;
    end: number;
  } | null>(null);
  const [swipeWindow, setSwipeWindow] = useState<{
    start: number;
    end: number;
  } | null>(null);

  // ---- Batch 16: directional pre-render + bitmap LRU cache --------------------
  // The active page renders first; neighbors pre-render in the current swipe
  // direction (5 ahead / 3 behind, flipping on backward moves). Full-res
  // bitmaps (~14, DPR capped at 1.75) + lightweight previews (~36 nearby /
  // recently visited pages) paint instantly instead of grey spinner boxes.
  const directionRef = useRef<SwipeDirection>(1);
  const lastDirectionPageRef = useRef<number | null>(null);
  /** MRU list of recently visited pages (preview targets, capped at 40). */
  const recentPagesRef = useRef<number[]>([]);
  const fullResCacheRef = useRef<LruCache<string> | null>(null);
  const previewCacheRef = useRef<LruCache<string> | null>(null);
  const [fullResUrls, setFullResUrls] = useState<Record<number, string>>({});
  const [previewUrls, setPreviewUrls] = useState<Record<number, string>>({});

  const ensureBitmapCaches = useCallback(() => {
    if (!fullResCacheRef.current) {
      fullResCacheRef.current = createLruCache<string>(
        FULL_RES_CACHE_LIMIT,
        (key, url) => {
          URL.revokeObjectURL(url);
          setFullResUrls((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        },
      );
    }
    if (!previewCacheRef.current) {
      previewCacheRef.current = createLruCache<string>(
        PREVIEW_CACHE_LIMIT,
        (key, url) => {
          URL.revokeObjectURL(url);
          setPreviewUrls((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        },
      );
    }
  }, []);

  /**
   * Render one page offscreen into the LRU bitmap cache. Sequential callers
   * keep the main thread smooth; a failed bitmap is never fatal (the
   * on-demand react-pdf canvas still paints the page).
   */
  const renderBitmapFor = useCallback(
    async (
      pageNumber: number,
      tier: "full" | "preview",
      targetWidth: number,
    ): Promise<void> => {
      const proxy = documentProxy;
      if (!proxy || !(pageNumber >= 1)) return;
      ensureBitmapCaches();
      const cache =
        tier === "full" ? fullResCacheRef.current : previewCacheRef.current;
      if (!cache || cache.has(pageNumber)) return;
      try {
        const page = await proxy.getPage(pageNumber);
        const base = page.getViewport({ scale: 1 });
        if (!(base.width > 0) || !(base.height > 0)) return;
        const scale = Math.max(Number(targetWidth) || 1, 1) / base.width;
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const context = canvas.getContext("2d");
        if (!context) return;
        await page.render({ canvasContext: context, viewport }).promise;
        const blob = await new Promise<Blob | null>((resolve) => {
          canvas.toBlob((value) => resolve(value), "image/png");
        });
        if (!blob || blob.size <= 0) return;
        const url = URL.createObjectURL(blob);
        cache.set(pageNumber, url);
        if (tier === "full") {
          setFullResUrls((prev) => ({ ...prev, [pageNumber]: url }));
        } else {
          setPreviewUrls((prev) => ({ ...prev, [pageNumber]: url }));
        }
      } catch {
        // Bitmap layer miss only: the interactive canvas path is unaffected.
      }
    },
    [documentProxy, ensureBitmapCaches],
  );

  // Track recent pages (MRU) + infer swipe direction from spoken-page moves.
  useEffect(() => {
    const page = Math.trunc(pageNumber) || 1;
    directionRef.current = swipeDirectionFor(
      directionRef.current,
      lastDirectionPageRef.current,
      page,
    );
    lastDirectionPageRef.current = page;
    const recent = recentPagesRef.current.filter((entry) => entry !== page);
    recent.unshift(page);
    recentPagesRef.current = recent.slice(0, 40);
  }, [pageNumber]);

  // Document change/unmount: drop (and revoke) every cached bitmap for the
  // old document — the LRU's evict hook prunes the state maps too.
  useEffect(() => {
    return () => {
      fullResCacheRef.current?.clear();
      previewCacheRef.current?.clear();
    };
  }, [docKey]);

  const file = useMemo(() => (source ? { data: source } : null), [source]);

  const pageKeyFor = useCallback(
    (page: number) => `${documentId}-${page}`,
    [documentId],
  );
  const markProgrammatic = useCallback(() => {
    lastProgrammaticAtRef.current = Date.now();
  }, []);

  const handleDocLoad = useCallback(
    (pdf: unknown) => {
      const loaded = pdf as PdfDocumentProxy;
      setDocumentProxy(loaded);
      setNumPages(loaded.numPages);
      onPageCount?.(loaded.numPages);
    },
    [onPageCount],
  );

  // ---- Source fetch ---------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    sourceDocKeyRef.current = docKey;
    setSource(null);
    setLoading(true);
    setError(null);
    setMissingFile(false);
    setRestoreError(null);
    setDocumentProxy(null);
    setNumPages(0);
    setPageSizes(null);
    setSingleSize(null);
    setVerticalWindow(null);
    setSwipeWindow(null);
    setPositioned(null);
    initialSettledDocRef.current = null;
    lastSavedOffsetRef.current = null;
    lastProgrammaticAtRef.current = null;
    visiblePageRef.current = 1;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
    if (trackRef.current) {
      trackRef.current.scrollLeft = 0;
    }

    const target = requestPath(url);
    const applyBuffer = (buffer: ArrayBuffer) => {
      if (cancelled) return;
      setSource(buffer);
      setError(null);
      setMissingFile(false);
      setLoading(false);
    };
    const load = async () => {
      // Cache-first: raw PDF bytes live in IndexedDB keyed by document.id, so
      // Document View opens instantly even offline or while Render wakes.
      try {
        const cached = await getPdfBlob(documentId);
        if (cached) {
          const buffer = await cached.arrayBuffer();
          applyBuffer(buffer);
          return;
        }
      } catch {
        // Cache unavailable/corrupt: fall through to the network.
      }
      if (cancelled) return;
      // The server already told us the original PDF is gone and there is no
      // cached copy on this device: show the restore banner right away.
      if (fileAvailable === false) {
        setMissingFile(true);
        setLoading(false);
        return;
      }
      try {
        const blob = await fetchDocumentPdfBlob(documentId, {
          url,
          withAuth,
        });
        if (cancelled) return;
        // Cache on first successful download for instant offline reopening.
        void savePdfBlob(documentId, blob);
        const buffer = await blob.arrayBuffer();
        applyBuffer(buffer);
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof ApiError && cause.status === 404) {
          setMissingFile(true);
          setError(null);
          setLoading(false);
          return;
        }
        const message =
          cause instanceof Error ? cause.message : "Could not load the PDF.";
        setError(
          message.startsWith("GET ")
            ? message
            : `GET ${target} → network error: ${message}`,
        );
        setLoading(false);
      }
    };
    void load();

    return () => {
      cancelled = true;
    };
  }, [url, withAuth, documentId, docKey, fileAvailable]);

  // ---- Restore missing original PDF ------------------------------------------
  const handleRestoreFile = useCallback(
    async (file: File) => {
      setRestoreBusy(true);
      setRestoreError(null);
      try {
        const result = await restoreDocumentPdf(documentId, file);
        await savePdfBlob(documentId, file);
        const buffer = await file.arrayBuffer();
        setMissingFile(false);
        setRestoreError(null);
        setError(null);
        setLoading(false);
        setDocumentProxy(null);
        setNumPages(0);
        setPageSizes(null);
        setSingleSize(null);
        setVerticalWindow(null);
        setSwipeWindow(null);
        setSource(buffer);
        onRestored?.(result);
      } catch (cause) {
        setRestoreError(errorMessage(cause));
      } finally {
        setRestoreBusy(false);
      }
    },
    [documentId, onRestored],
  );

  // ---- Shell measurement -----------------------------------------------------
  useEffect(() => {
    const element = rootRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0) {
        setBox({ width: rect.width, height: Math.max(rect.height, 320) });
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // ---- Page geometry ----------------------------------------------------------
  // Vertical/Swipe need EVERY page's dimensions up front so placeholders are
  // pre-sized exactly and the scrollbar never jumps; they are fetched in small
  // batches to stay inside the worker's memory. Single Page only needs the
  // target page.
  const needsAllSizes = viewMode === "vertical" || viewMode === "swipe";
  useEffect(() => {
    if (!documentProxy || numPages <= 0) return undefined;
    if (needsAllSizes) {
      if (pageSizes) return undefined;
      let cancelled = false;
      const sizes: PageViewportSize[] = new Array(numPages);
      const CHUNK = 24;
      // US Letter at scale 1 — the placeholder fallback if one page's
      // viewport cannot be measured, so a single odd page can never wedge
      // the whole continuous view on its loading state.
      const FALLBACK_SIZE = { width: 612, height: 792 };
      const run = async () => {
        for (let start = 1; start <= numPages; start += CHUNK) {
          const batch: number[] = [];
          for (
            let n = start;
            n < Math.min(start + CHUNK, numPages + 1);
            n += 1
          ) {
            batch.push(n);
          }
          const results = await Promise.all(
            batch.map(async (n) => {
              try {
                const page = await documentProxy.getPage(n);
                const viewport = page.getViewport({ scale: 1 });
                if (viewport.width > 0 && viewport.height > 0) {
                  return { width: viewport.width, height: viewport.height };
                }
              } catch {
                // Fall through to the placeholder size for this page.
              }
              // Batch 16: default to page 1's measured aspect ratio (the
              // first chunk always resolves it) before the US Letter
              // fallback, so an odd page can never collapse to half height.
              const primary = sizes[0];
              if (primary && primary.width > 0 && primary.height > 0) {
                return { width: primary.width, height: primary.height };
              }
              return FALLBACK_SIZE;
            }),
          );
          if (cancelled) return;
          results.forEach((size, index) => {
            sizes[batch[index] - 1] = size;
          });
        }
        if (!cancelled) setPageSizes(sizes);
      };
      void run().catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }
    if (viewMode === "single") {
      let cancelled = false;
      // Keep the previous page's size until the new one lands so page turns
      // never flash the skeleton (only the first load does).
      documentProxy
        .getPage(Math.min(Math.max(pageNumber, 1), numPages))
        .then((page) => {
          if (cancelled) return;
          const viewport = page.getViewport({ scale: 1 });
          setSingleSize({ width: viewport.width, height: viewport.height });
        })
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }
    return undefined;
  }, [documentProxy, numPages, needsAllSizes, viewMode, pageSizes, pageNumber]);

  // Vertical geometry: cumulative tops (with the small page gap) and rendered
  // heights at the current column width.
  const verticalPageWidth = useMemo(() => {
    if (!needsAllSizes || !pageSizes) return DEFAULT_WIDTH;
    // Batch 16: edge-to-edge full-bleed pages on mobile (px-1 gutter).
    return Math.max(Math.min(box.width - 8, MAX_PAGE_WIDTH), 200);
  }, [needsAllSizes, pageSizes, box.width]);

  const verticalGeometry = useMemo<PageGeometry[] | null>(() => {
    if (!needsAllSizes || !pageSizes || pageSizes.length === 0) return null;
    let top = 0;
    return pageSizes.map((size) => {
      const safeWidth = Number(size?.width) || 1;
      const height = Math.max(
        Math.round((Number(size?.height) || safeWidth) * (verticalPageWidth / safeWidth)),
        40,
      );
      const entry = { top, height };
      top += height + PAGE_GAP;
      return entry;
    });
  }, [needsAllSizes, pageSizes, verticalPageWidth]);

  const verticalTotalHeight = useMemo(() => {
    if (!verticalGeometry || verticalGeometry.length === 0) return 0;
    const last = verticalGeometry[verticalGeometry.length - 1];
    return last.top + last.height + PAGE_GAP;
  }, [verticalGeometry]);

  // Swipe geometry: per-page fitted widths + cumulative offsets.
  const swipeLayout = useMemo(() => {
    if (viewMode !== "swipe" || !pageSizes || pageSizes.length === 0) return null;
    // Batch 16: near-zero gutter (px-1) so pages fill the phone edge-to-edge.
    const availableWidth = Math.max(box.width - 8, 200);
    const availableHeight = Math.max(box.height - 24, 240);
    const widths = pageSizes.map((size) =>
      fitPageWidth(size, availableWidth, availableHeight),
    );
    const offsets: number[] = [];
    let offset = 0;
    for (const width of widths) {
      offsets.push(offset);
      offset += width + PAGE_GAP;
    }
    return { widths, offsets };
  }, [viewMode, pageSizes, box.width, box.height]);

  /** Layout width of a page slot in the current mode (for DPR-capped renders). */
  const slotWidthForPage = useCallback(
    (page: number): number => {
      if (viewMode === "swipe" && swipeLayout) {
        const index = Math.min(
          Math.max(page, 1),
          swipeLayout.widths.length,
        ) - 1;
        return swipeLayout.widths[index] ?? DEFAULT_WIDTH;
      }
      const size =
        viewMode === "single"
          ? (singleSize ??
            pageSizes?.[Math.min(Math.max(page, 1), numPages) - 1])
          : pageSizes?.[page - 1];
      const availableWidth = Math.max(box.width - 16, 200);
      const availableHeight = Math.max(box.height - 16, 240);
      if (size && size.width > 0 && size.height > 0) {
        return fitPageWidth(size, availableWidth, availableHeight);
      }
      return Math.max(Math.min(availableWidth, MAX_PAGE_WIDTH), 240);
    },
    [viewMode, swipeLayout, singleSize, pageSizes, numPages, box.width, box.height],
  );

  // Pre-render scheduler: full-res directional window first (active page at
  // the head of the queue, never behind prefetch work), then lightweight
  // previews for the extended window + recently visited pages.
  useEffect(() => {
    if (!documentProxy || numPages <= 0) return undefined;
    if (viewMode !== "swipe" && viewMode !== "single") return undefined;
    let cancelled = false;
    const dpr = effectiveCanvasDpr(
      typeof window !== "undefined" ? window.devicePixelRatio : 1,
    );
    const run = async () => {
      ensureBitmapCaches();
      const windowRange = computeDirectionalWindow(
        pageNumber,
        numPages,
        directionRef.current,
      );
      const queue = buildPreRenderQueue(windowRange);
      for (const page of queue) {
        if (cancelled) return;
        await renderBitmapFor(page, "full", slotWidthForPage(page) * dpr);
      }
      const previewPages = new Set<number>();
      for (
        let page = windowRange.start - 6;
        page <= windowRange.end + 6;
        page += 1
      ) {
        if (page >= 1 && page <= numPages) previewPages.add(page);
      }
      for (const page of recentPagesRef.current.slice(0, 40)) {
        if (page >= 1 && page <= numPages) previewPages.add(page);
      }
      const ordered = [...previewPages].sort((left, right) => left - right);
      for (const page of ordered) {
        if (cancelled) return;
        await renderBitmapFor(page, "preview", PREVIEW_TARGET_WIDTH);
      }
    };
    void run().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    documentProxy,
    numPages,
    viewMode,
    pageNumber,
    slotWidthForPage,
    renderBitmapFor,
    ensureBitmapCaches,
  ]);

  // ---- Initial positioning per document / layout mode -------------------------
  // Runs once geometry exists and resume hydration has settled. For a fresh
  // document this lands on page 1 with scrollTop = 0; for a resumed document it
  // restores the exact saved offset (or the target page's top edge). While this
  // is pending both scroll-spy and auto-follow stay completely dormant.
  useEffect(() => {
    if (viewMode !== "vertical" || !initialReady || !verticalGeometry) return;
    if (sourceDocKeyRef.current !== docKey) return;
    if (verticalPositioned) return;
    const container = scrollRef.current;
    if (!container) return;
    const firstForDocument = initialSettledDocRef.current !== docKey;
    const targetPage = firstForDocument
      ? (initialPage ?? pageNumber)
      : pageNumber;
    const saved = firstForDocument
      ? readPdfScrollOffset(documentId)
      : null;
    const top = resolveInitialScrollTop(verticalGeometry, targetPage, saved);
    markProgrammatic();
    container.scrollTop = top;
    const range = computeWindowRange(
      top,
      container.clientHeight,
      verticalGeometry,
      PAGE_BUFFER,
    );
    if (range) setVerticalWindow(range);
    const clamped = Math.min(
      Math.max(Math.trunc(targetPage) || 1, 1),
      verticalGeometry.length,
    );
    visiblePageRef.current = clamped;
    initialSettledDocRef.current = docKey;
    setPositioned({ docKey, mode: "vertical" });
  }, [
    viewMode,
    initialReady,
    verticalGeometry,
    verticalPositioned,
    docKey,
    documentId,
    initialPage,
    pageNumber,
    markProgrammatic,
  ]);

  useEffect(() => {
    if (viewMode !== "swipe" || !initialReady || !swipeLayout) return;
    if (sourceDocKeyRef.current !== docKey) return;
    if (swipePositioned) return;
    const track = trackRef.current;
    if (!track) return;
    const firstForDocument = initialSettledDocRef.current !== docKey;
    const targetPage = firstForDocument
      ? (initialPage ?? pageNumber)
      : pageNumber;
    const index = Math.min(
      Math.max(Math.trunc(targetPage) || 1, 1) - 1,
      swipeLayout.offsets.length - 1,
    );
    const left = swipeLayout.offsets[index] ?? 0;
    markProgrammatic();
    track.scrollLeft = left;
    visiblePageRef.current = index + 1;
    initialSettledDocRef.current = docKey;
    setPositioned({ docKey, mode: "swipe" });
  }, [
    viewMode,
    initialReady,
    swipeLayout,
    swipePositioned,
    docKey,
    initialPage,
    pageNumber,
    markProgrammatic,
  ]);

  useEffect(() => {
    if (viewMode !== "single" || !initialReady) return;
    if (sourceDocKeyRef.current !== docKey) return;
    if (singlePositioned) return;
    if (initialSettledDocRef.current !== docKey) {
      visiblePageRef.current = Math.max(
        Math.trunc(initialPage ?? pageNumber) || 1,
        1,
      );
      initialSettledDocRef.current = docKey;
    }
    setPositioned({ docKey, mode: "single" });
  }, [
    viewMode,
    initialReady,
    singlePositioned,
    docKey,
    initialPage,
    pageNumber,
  ]);

  // ---- Visible-page reporting (scroll-spy) ------------------------------------
  const reportVisiblePage = useCallback(
    (page: number | null) => {
      if (page === null || page <= 0) return;
      // Batch 16: scroll-driven direction inference — the pre-render window
      // flips asymmetry the moment the user starts swiping backward.
      directionRef.current = swipeDirectionFor(
        directionRef.current,
        lastDirectionPageRef.current,
        page,
      );
      lastDirectionPageRef.current = page;
      if (visiblePageRef.current === page) return;
      visiblePageRef.current = page;
      onVisiblePageChange?.(page);
    },
    [onVisiblePageChange],
  );

  // ---- Vertical mode: scroll-spy + mount window -------------------------------
  useEffect(() => {
    if (viewMode !== "vertical" || !verticalPositioned) return;
    const container = scrollRef.current;
    if (!container || !verticalGeometry) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const geometry = verticalGeometry;
      const range = computeWindowRange(
        container.scrollTop,
        container.clientHeight,
        geometry,
        PAGE_BUFFER,
      );
      setVerticalWindow((current) =>
        range &&
        (!current || current.start !== range.start || current.end !== range.end)
          ? range
          : current,
      );
      const probe =
        container.scrollTop +
        container.clientHeight * (READING_BAND_TOP_FRACTION + 0.15);
      const visible = pageAtOffset(geometry, probe);
      if (visible !== null) {
        const last = lastSavedOffsetRef.current;
        if (
          !last ||
          last.documentId !== documentId ||
          last.page !== visible ||
          Math.abs(last.top - container.scrollTop) > 2
        ) {
          lastSavedOffsetRef.current = {
            documentId,
            page: visible,
            top: container.scrollTop,
          };
          writePdfScrollOffset(documentId, {
            page: visible,
            top: container.scrollTop,
          });
        }
      }
      reportVisiblePage(visible);
    };
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(update);
    };
    update();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      container.removeEventListener("scroll", onScroll);
    };
  }, [
    viewMode,
    verticalGeometry,
    verticalPositioned,
    reportVisiblePage,
    documentId,
  ]);

  const isSpokenAreaVisible = useCallback(
    (container: HTMLDivElement) => {
      const frame = container.querySelector(
        `[data-pdf-page-key="${pageKeyFor(pageNumber)}"]`,
      );
      const spans = frame?.querySelectorAll("[data-pdf-cursor-sentence]");
      if (spans && spans.length > 0) {
        const containerRect = container.getBoundingClientRect();
        let top = Number.POSITIVE_INFINITY;
        let bottom = Number.NEGATIVE_INFINITY;
        spans.forEach((element) => {
          const rect = (element as HTMLElement).getBoundingClientRect();
          top = Math.min(top, rect.top);
          bottom = Math.max(bottom, rect.bottom);
        });
        return bottom > containerRect.top + 4 && top < containerRect.bottom - 4;
      }
      // Sentence not painted (page unmounted / still mounting): fall back to
      // the target page's own visibility so a deliberate scroll away still
      // suspends follow without false positives mid-load.
      const geometry = verticalGeometry?.[pageNumber - 1];
      if (!geometry) return true;
      return (
        geometry.top + geometry.height > container.scrollTop &&
        geometry.top < container.scrollTop + container.clientHeight
      );
    },
    [pageNumber, pageKeyFor, verticalGeometry],
  );

  // ---- Vertical mode: gesture suspension (deliberate scrolls only) -----------
  useEffect(() => {
    if (viewMode !== "vertical" || !verticalPositioned || !autoScroll) return;
    const container = scrollRef.current;
    if (!container) return;
    let timer = 0;
    const scheduleCheck = (kind: "wheel" | "touchmove" | "scrollbar-drag") => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (
          !isManualScrollTimestamp(
            Date.now(),
            lastProgrammaticAtRef.current,
            SCROLL_COOLDOWN_MS,
          )
        ) {
          return;
        }
        const visible = isSpokenAreaVisible(container);
        if (shouldSuspendFollow(kind, visible)) onSuspensionChange?.(true);
      }, 140);
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      if (Math.abs(event.deltaY) < 1 && Math.abs(event.deltaX) < 1) return;
      scheduleCheck("wheel");
    };
    const handleTouchMove = () => scheduleCheck("touchmove");
    const handlePointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const rect = container.getBoundingClientRect();
      if (event.clientX >= rect.right - 18) scheduleCheck("scrollbar-drag");
    };
    container.addEventListener("wheel", handleWheel, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: true });
    container.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      window.clearTimeout(timer);
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [
    viewMode,
    verticalPositioned,
    autoScroll,
    isSpokenAreaVisible,
    onSuspensionChange,
  ]);

  // ---- Vertical mode: auto-follow (page jump + minimal micro-scroll) ----------
  useEffect(() => {
    if (viewMode !== "vertical" || !verticalPositioned || !autoScroll || !verticalGeometry) return;
    const container = scrollRef.current;
    if (!container) return;
    let cancelled = false;
    let timer = 0;
    let attempts = 0;
    const targetIndex = Math.min(
      Math.max(pageNumber - 1, 0),
      verticalGeometry.length - 1,
    );

    const tryPosition = () => {
      if (cancelled) return;
      const geometry = verticalGeometry;
      const target = geometry[targetIndex];
      if (!target) return;
      const range = computeWindowRange(
        container.scrollTop,
        container.clientHeight,
        geometry,
        PAGE_BUFFER,
      );
      const far =
        !range || targetIndex < range.start - 1 || targetIndex > range.end + 1;
      if (far) {
        const band = readingBand(container.clientHeight);
        const top = Math.max(target.top - band.top, 0);
        if (Math.abs(container.scrollTop - top) > 2) {
          markProgrammatic();
          container.scrollTo({ top, behavior: "smooth" });
          attempts = 0;
          timer = window.setTimeout(tryPosition, 420);
          return;
        }
      }
      const frame = container.querySelector(
        `[data-pdf-page-key="${pageKeyFor(pageNumber)}"]`,
      );
      const spans = frame?.querySelectorAll("[data-pdf-cursor-sentence]");
      if (spans && spans.length > 0) {
        const containerRect = container.getBoundingClientRect();
        let lineTop = Number.POSITIVE_INFINITY;
        let lineBottom = Number.NEGATIVE_INFINITY;
        spans.forEach((element) => {
          const rect = (element as HTMLElement).getBoundingClientRect();
          lineTop = Math.min(lineTop, rect.top);
          lineBottom = Math.max(lineBottom, rect.bottom);
        });
        const delta = microScrollDelta(
          {
            top: lineTop - containerRect.top,
            bottom: lineBottom - containerRect.top,
          },
          container.clientHeight,
        );
        if (Math.abs(delta) > 2) {
          markProgrammatic();
          container.scrollBy({ top: delta, behavior: "smooth" });
          attempts = 0;
          timer = window.setTimeout(tryPosition, 380);
          return;
        }
        return; // Comfortably inside the reading band: zero scrolling.
      }
      // Line not painted yet (page mounting): retry a few times, then give up.
      if (attempts < 16) {
        attempts += 1;
        timer = window.setTimeout(tryPosition, 160);
      }
    };

    timer = window.setTimeout(tryPosition, 60);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    viewMode,
    verticalPositioned,
    autoScroll,
    pageNumber,
    activeSentence,
    verticalGeometry,
    pageKeyFor,
    markProgrammatic,
  ]);

  // ---- Swipe mode: scroll-spy + suspension -------------------------------------
  useEffect(() => {
    if (viewMode !== "swipe" || !swipePositioned) return;
    const track = trackRef.current;
    if (!track || !swipeLayout) return;
    const { offsets, widths } = swipeLayout;
    let frame = 0;
    const update = () => {
      frame = 0;
      const left = Math.max(track.scrollLeft, 0);
      const right = left + track.clientWidth;
      let start = -1;
      let end = -1;
      let visible = 0;
      const probe = left + track.clientWidth * 0.35;
      for (let index = 0; index < offsets.length; index += 1) {
        const itemRight = offsets[index] + widths[index];
        if (itemRight > left && offsets[index] < right) {
          if (start === -1) start = index;
          end = index;
        }
        // The page under the probe is the first whose right edge passes it.
        if (itemRight > probe) {
          visible = index;
          break;
        }
      }
      if (start === -1) return;
      setSwipeWindow((current) =>
        current &&
        current.start === Math.max(start - PAGE_BUFFER, 0) &&
        current.end === Math.min(end + PAGE_BUFFER, offsets.length - 1)
          ? current
          : {
              start: Math.max(start - PAGE_BUFFER, 0),
              end: Math.min(end + PAGE_BUFFER, offsets.length - 1),
            },
      );
      reportVisiblePage(visible + 1);
      if (
        autoScroll &&
        visible + 1 !== pageNumber &&
        isManualScrollTimestamp(
          Date.now(),
          lastProgrammaticAtRef.current,
          SCROLL_COOLDOWN_MS,
        )
      ) {
        onSuspensionChange?.(true);
      }
    };
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(update);
    };
    update();
    track.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      track.removeEventListener("scroll", onScroll);
    };
  }, [
    viewMode,
    swipePositioned,
    swipeLayout,
    autoScroll,
    pageNumber,
    reportVisiblePage,
    onSuspensionChange,
  ]);

  // ---- Swipe mode: follow the spoken page --------------------------------------
  useEffect(() => {
    if (viewMode !== "swipe" || !swipePositioned || !autoScroll || !swipeLayout) return;
    const track = trackRef.current;
    if (!track) return;
    const index = Math.min(
      Math.max(pageNumber - 1, 0),
      swipeLayout.offsets.length - 1,
    );
    const targetLeft = swipeLayout.offsets[index];
    if (targetLeft === undefined) return;
    if (Math.abs(track.scrollLeft - targetLeft) > 4) {
      markProgrammatic();
      track.scrollTo({ left: targetLeft, behavior: "smooth" });
    }
  }, [
    viewMode,
    swipePositioned,
    autoScroll,
    pageNumber,
    swipeLayout,
    markProgrammatic,
  ]);

  // ---- Navigation (Single Page + Swipe edge buttons / arrow keys) --------------
  const navigateToPage = useCallback(
    (next: number) => {
      const clamped = Math.min(Math.max(next, 1), Math.max(numPages, 1));
      markProgrammatic();
      if (viewMode === "swipe" && swipeLayout && trackRef.current) {
        const targetLeft = swipeLayout.offsets[clamped - 1];
        if (targetLeft !== undefined) {
          trackRef.current.scrollTo({ left: targetLeft, behavior: "smooth" });
        }
      }
      reportVisiblePage(clamped);
      onSuspensionChange?.(true);
    },
    [
      numPages,
      viewMode,
      swipeLayout,
      markProgrammatic,
      reportVisiblePage,
      onSuspensionChange,
    ],
  );

  const handleNavKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      navigateToPage(pageNumber + (event.key === "ArrowRight" ? 1 : -1));
    },
    [navigateToPage, pageNumber],
  );

  // ---- Search match into view ---------------------------------------------------
  useEffect(() => {
    if (!searchTerm) return;
    const frame = window.requestAnimationFrame(() => {
      const target = rootRef.current?.querySelector<HTMLElement>(
        '[data-pdf-search-highlight="active"]',
      );
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [searchTerm, pageNumber, viewMode]);

  const missingPdfBanner = (
    <div
      data-pdf-missing-banner=""
      role="status"
      className="mx-auto my-6 w-full max-w-md rounded-2xl border border-ochre/40 bg-ochre/10 px-4 py-5 text-center"
    >
      <p className="text-sm font-medium text-ochre">
        Original PDF missing from server — re-upload to restore Document View
      </p>
      <p className="mt-1.5 text-xs leading-relaxed text-white/50">
        Highlights, bookmarks and reading progress are safe. Clean Text View
        stays available while the file is missing.
      </p>
      {restoreBusy && (
        <p className="mt-2 font-mono text-[10px] uppercase tracking-[0.16em] text-white/45">
          Restoring original PDF…
        </p>
      )}
      {restoreError && (
        <p role="alert" className="mt-2 text-xs text-red-300">
          {restoreError}
        </p>
      )}
      <input
        ref={restoreInputRef}
        type="file"
        accept=".pdf,application/pdf"
        className="sr-only"
        aria-label="Choose PDF to restore"
        disabled={restoreBusy}
        onChange={(event) => {
          const file = event.target.files?.[0] ?? null;
          event.target.value = "";
          if (file) void handleRestoreFile(file);
        }}
      />
      <button
        type="button"
        className="btn-primary mt-3 rounded-full"
        disabled={restoreBusy}
        aria-busy={restoreBusy}
        onClick={() => restoreInputRef.current?.click()}
      >
        Restore PDF
      </button>
    </div>
  );

  if (error && viewMode !== "vertical") {
    return (
      <div className="rounded-2xl border border-line px-4 py-6 text-center text-xs text-white/60">
        {error}
      </div>
    );
  }

  const renderLoading = (message: string) => (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3">
      <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/30 border-t-white" />
      <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-white/40">
        {message}
      </p>
    </div>
  );

  // ---- Batch 16: gutter-aware desktop nav arrows -----------------------------
  // Touch/mobile swipes natively (arrows hidden via the md media query in
  // globals.css); desktop (md:+) keeps subtle < / > buttons parked OUTSIDE
  // the page margin in the gutter whenever one exists. Plain computation (no
  // hooks): this region renders after the error early-return, so hooks here
  // would be conditional.
  let currentSlotWidth = box.width;
  if (viewMode === "swipe" && swipeLayout) {
    const index = Math.min(
      Math.max(pageNumber, 1),
      swipeLayout.widths.length,
    ) - 1;
    currentSlotWidth = swipeLayout.widths[index] ?? box.width;
  } else if (viewMode === "single") {
    const size = singleSize;
    if (size && size.width > 0 && size.height > 0) {
      currentSlotWidth = fitPageWidth(
        size,
        Math.max(box.width - 16, 200),
        Math.max(box.height - 16, 240),
      );
    } else {
      currentSlotWidth = Math.max(Math.min(box.width - 16, MAX_PAGE_WIDTH), 240);
    }
  }
  const arrowGutter = (box.width - currentSlotWidth) / 2;
  const arrowInset = arrowGutter >= 44 ? Math.max(4, (arrowGutter - 32) / 2) : 4;

  const edgeButtons =
    numPages > 1 && viewMode !== "vertical" ? (
      <>
        <button
          type="button"
          className="pdf-mode-nav absolute top-1/2 z-10 -translate-y-1/2"
          style={{ left: arrowInset }}
          aria-label="Previous page"
          disabled={pageNumber <= 1}
          onClick={() => navigateToPage(pageNumber - 1)}
        >
          <ChevronLeftIcon className="h-4 w-4" />
        </button>
        <button
          type="button"
          className="pdf-mode-nav absolute top-1/2 z-10 -translate-y-1/2"
          style={{ right: arrowInset }}
          aria-label="Next page"
          disabled={pageNumber >= numPages}
          onClick={() => navigateToPage(pageNumber + 1)}
        >
          <ChevronRightIcon className="h-4 w-4" />
        </button>
      </>
    ) : null;

  // ---- Batch 16: one hoisted <Document> across all three layout modes --------
  // The pdfjs instance (and the in-memory PDF bytes) survives Single <->
  // Vertical <-> Horizontal switches: toggling the view mode never re-fetches
  // and never resets to a blank screen.
  const singlePage = Math.min(Math.max(pageNumber, 1), Math.max(numPages, 1));
  const singleSizeResolved =
    singleSize ?? pageSizes?.[singlePage - 1] ?? null;
  const singleWidth = singleSizeResolved
    ? fitPageWidth(
        singleSizeResolved,
        Math.max(box.width - 16, 200),
        Math.max(box.height - 16, 240),
      )
    : Math.max(Math.min(box.width - 16, MAX_PAGE_WIDTH), 240);
  // Locked aspect box: consistent full-width slot height BEFORE the canvas
  // render completes (page 1's ratio until this page's dimensions resolve).
  const singleBox = slotBoxFor(
    singleWidth,
    singleSizeResolved ? [singleSizeResolved] : null,
    singlePage,
  );

  const singleInner = (
    <div className="flex h-full w-full items-center justify-center px-1 sm:px-2">
      {documentProxy ? (
        <div
          style={{
            width: singleBox.width,
            height: singleBox.height,
            aspectRatio: singleBox.aspectRatio,
          }}
        >
          <PdfPageSurface
            documentProxy={documentProxy}
            pageNumber={singlePage}
            pageKey={pageKeyFor(singlePage)}
            width={singleBox.width}
            height={singleBox.height}
            pdfThemeClass={pdfThemeClass}
            highlights={highlights}
            pageTextFor={pageTextFor}
            searchTerm={searchTerm}
            activeSentence={activeSentence}
            previewUrl={fullResUrls[singlePage] ?? previewUrls[singlePage] ?? null}
            onTextSelect={onTextSelect}
            ocrBoxesFor={ocrBoxesFor}
          />
        </div>
      ) : (
        <span
          className="animate-pulse rounded-xl border border-line bg-white/[0.03]"
          style={{
            width: Math.min(singleBox.width, box.width - 32),
            height: Math.min(singleBox.height, box.height - 32),
          }}
        />
      )}
    </div>
  );

  // ---- Vertical Scroll mode content (windowed continuous PDF) -------------------
  const verticalInner = verticalGeometry ? (
    <div
      className="relative mx-auto w-full"
      style={{
        height: verticalTotalHeight,
        maxWidth: MAX_PAGE_WIDTH,
      }}
    >
      {verticalGeometry.map((geometry, index) => {
        const page = index + 1;
        const mounted =
          verticalWindow !== null &&
          index >= verticalWindow.start &&
          index <= verticalWindow.end;
        const cached = fullResUrls[page] ?? previewUrls[page] ?? null;
        return (
          <div
            key={pageKeyFor(page)}
            aria-hidden={mounted ? undefined : "true"}
            className="absolute left-1/2 -translate-x-1/2"
            style={{
              top: geometry.top,
              width: verticalPageWidth,
              // Locked aspect slot: geometry.height comes from the page's own
              // measured dimensions (page 1's ratio until it resolves), so
              // no slot ever collapses to half height while rendering.
              height: geometry.height,
            }}
          >
            {mounted && documentProxy ? (
              <PdfPageSurface
                documentProxy={documentProxy}
                pageNumber={page}
                pageKey={pageKeyFor(page)}
                width={verticalPageWidth}
                height={geometry.height}
                pdfThemeClass={pdfThemeClass}
                highlights={highlights}
                pageTextFor={pageTextFor}
                searchTerm={searchTerm}
                activeSentence={
                  activeSentence && page === pageNumber ? activeSentence : null
                }
                previewUrl={cached}
                onTextSelect={onTextSelect}
                ocrBoxesFor={ocrBoxesFor}
              />
            ) : cached ? (
              // Lightweight preview bitmap: real page content during fast
              // scrolls instead of an empty placeholder.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={cached}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="h-full w-full select-none rounded-xl border border-line object-contain shadow-2xl"
              />
            ) : null}
          </div>
        );
      })}
    </div>
  ) : (
    renderLoading("Preparing continuous view…")
  );

  // ---- Horizontal Swipe mode content -------------------------------------------
  const swipeInner = swipeLayout ? (
    <div
      ref={trackRef}
      className="reader-pdf-track flex h-full w-full snap-x snap-mandatory items-center overflow-x-auto overflow-y-hidden overscroll-x-contain"
      style={{ WebkitOverflowScrolling: "touch" }}
    >
      {swipeLayout.widths.map((width, index) => {
        const page = index + 1;
        const mounted =
          swipeWindow !== null &&
          index >= swipeWindow.start &&
          index <= swipeWindow.end;
        // Batch 16: locked aspect slot — the exact page height is known
        // BEFORE the canvas renders (page 1's ratio until it resolves), so
        // slots never collapse or jump while loading.
        const box = slotBoxFor(width, pageSizes, page);
        const cached = fullResUrls[page] ?? previewUrls[page] ?? null;
        return (
          <div
            key={pageKeyFor(page)}
            className="flex h-full shrink-0 snap-start items-center justify-center"
            style={{
              width,
              marginRight:
                index < swipeLayout.widths.length - 1 ? PAGE_GAP : 0,
            }}
          >
            {mounted && documentProxy ? (
              <PdfPageSurface
                documentProxy={documentProxy}
                pageNumber={page}
                pageKey={pageKeyFor(page)}
                width={width}
                height={box.height}
                pdfThemeClass={pdfThemeClass}
                highlights={highlights}
                pageTextFor={pageTextFor}
                searchTerm={searchTerm}
                activeSentence={
                  activeSentence && page === pageNumber ? activeSentence : null
                }
                // Cached bitmap painted under the canvas: content is already
                // there before the CSS snap settles — zero grey spinners.
                previewUrl={cached}
                onTextSelect={onTextSelect}
                ocrBoxesFor={ocrBoxesFor}
              />
            ) : cached ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={cached}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="select-none rounded-xl border border-line object-contain shadow-2xl"
                style={{
                  width: box.width,
                  height: box.height,
                  aspectRatio: box.aspectRatio,
                }}
              />
            ) : (
              <div
                aria-hidden="true"
                className="animate-pulse rounded-xl border border-line bg-white/[0.03]"
                style={{
                  width: box.width,
                  height: box.height,
                  aspectRatio: box.aspectRatio,
                }}
              />
            )}
          </div>
        );
      })}
    </div>
  ) : (
    renderLoading("Preparing pages…")
  );

  // ---- Unified root -------------------------------------------------------------
  // ONE <Document> at a stable position for every layout mode: the pdfjs
  // instance and the in-memory PDF bytes survive Single <-> Vertical <->
  // Horizontal switches (never re-fetched, never a blank reset). The scroll
  // container mounts from the very first frame even while the PDF downloads
  // or dimensions are measured, so touch/wheel panning works immediately and
  // loading/error states render inside the surface — never swapping out from
  // under the user's finger.
  const rootNavProps =
    viewMode === "vertical"
      ? {}
      : {
          onKeyDown: handleNavKeyDown,
          tabIndex: 0,
          role: "group" as const,
          "aria-label": `PDF page ${pageNumber}${
            numPages ? ` of ${numPages}` : ""
          }`,
        };

  return (
    <div
      ref={rootRef}
      data-pdf-theme={dataPdfTheme}
      className={
        viewMode === "vertical"
          ? "relative flex h-full min-h-0 w-full flex-col"
          : "relative h-full w-full outline-none"
      }
      {...rootNavProps}
    >
      {missingFile ? (
        <div className="flex h-full w-full items-center justify-center px-2">
          {missingPdfBanner}
        </div>
      ) : (
        <div
          ref={scrollRef}
          data-reader-pdf-scroll={
            viewMode === "vertical" ? "vertical" : undefined
          }
          className={
            viewMode === "vertical"
              ? "reader-pdf-scroll min-h-0 h-full w-full flex-1 overflow-y-auto overflow-x-hidden overscroll-contain touch-pan-y px-1 pt-2 sm:px-2"
              : "h-full w-full"
          }
          style={
            viewMode === "vertical"
              ? { WebkitOverflowScrolling: "touch" }
              : undefined
          }
        >
          {error && viewMode === "vertical" ? (
            <div className="rounded-2xl border border-line px-4 py-6 text-center text-xs text-white/60">
              {error}
            </div>
          ) : loading || !source ? (
            renderLoading("Loading PDF…")
          ) : (
            <Document
              file={file}
              onLoadSuccess={handleDocLoad}
              onLoadError={() => setError("Could not render this PDF.")}
              loading={null}
            >
              {viewMode === "single"
                ? singleInner
                : viewMode === "vertical"
                  ? verticalInner
                  : swipeInner}
            </Document>
          )}
        </div>
      )}
      {edgeButtons}
    </div>
  );
}