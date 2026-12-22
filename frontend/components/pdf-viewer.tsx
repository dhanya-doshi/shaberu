"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";

import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";

import { useAppearance } from "@/components/appearance-provider";
import { getRequestHeaders } from "@/lib/identity";
import { pdfThemeClass as resolvePdfThemeClass } from "@/lib/appearance";
import {
  highlightColorMeta,
  highlightIntervalFromOffsets,
  highlightSentenceScope,
  normalizePageText,
  selectionPageRange,
} from "@/lib/annotations";
import {
  getActiveWord,
  subscribeActiveWord,
  type ActiveWordPosition,
} from "@/lib/word-highlight";
import type { Highlight } from "@/lib/types";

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

interface PdfViewerProps {
  /** Absolute URL of the PDF (signed Supabase URL or the API proxy). */
  url: string;
  /** Send Shaberu identity headers; only needed for the API proxy URL. */
  withAuth: boolean;
  pageNumber: number;
  /** Sentence currently being spoken, or null when paused. */
  activeSentence: string | null;
  autoScroll: boolean;
  onPageCount?: (count: number) => void;
  /** Canonical page text from the document pages, for exact offsets. */
  pageText?: string | null;
  /** Saved highlights for the document; only this page's are rendered. */
  highlights?: Highlight[];
  /** Active in-book search term to highlight on the rendered page. */
  searchTerm?: string | null;
  /** Called when the reader selects text inside the PDF page. */
  onTextSelect?: (
    text: string,
    rect: DOMRect,
    offsets?: Record<string, unknown>,
  ) => void;
}

const DEFAULT_WIDTH = 680;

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

function normalizedRangeRects(
  range: Range,
  frame: DOMRect,
): HighlightRect[] {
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

export function PdfViewer({
  url,
  withAuth,
  pageNumber,
  activeSentence,
  autoScroll,
  onPageCount,
  pageText,
  highlights = [],
  searchTerm = null,
  onTextSelect,
}: PdfViewerProps) {
  const { settings: appearance } = useAppearance();
  const pdfThemeClass = resolvePdfThemeClass(
    appearance.theme,
    appearance.applyThemeToPdf,
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const highlightRef = useRef<HTMLDivElement | null>(null);
  // Spoken-word pill driven by direct DOM writes from the word-highlight
  // pub/sub (zero React re-renders per word), plus a per-sentence map of the
  // active sentence's haystack offset and word character ranges.
  const wordPillRef = useRef<HTMLSpanElement | null>(null);
  const sentenceMapRef = useRef<{
    start: number;
    words: Array<[number, number]>;
  } | null>(null);
  const [source, setSource] = useState<ArrayBuffer | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [document, setDocument] = useState<PdfDocumentProxy | null>(null);
  const [pageSize, setPageSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const [textItems, setTextItems] = useState<PdfTextItem[]>([]);
  const [containerWidth, setContainerWidth] = useState(DEFAULT_WIDTH);

  // Clear the previous page's highlight data as soon as the page turns so a
  // stale highlight never flashes on the newly rendered page.
  useEffect(() => {
    setPageSize(null);
  }, [pageNumber]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && width > 0) setContainerWidth(width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setSource(null);
    setLoading(true);
    setError(null);
    setTextItems([]);
    setPageSize(null);

    const options: RequestInit = withAuth
      ? { headers: getRequestHeaders(), cache: "no-store" }
      : { cache: "force-cache" };

    const target = requestPath(url);
    fetch(url, options)
      .then((response) => {
        if (!response.ok) {
          throw new Error(
            response.status === 404
              ? `GET ${target} → HTTP 404: The original PDF is not stored for this document.`
              : `GET ${target} → HTTP ${response.status}: Could not load the PDF.`,
          );
        }
        return response.arrayBuffer();
      })
      .then((buffer) => {
        if (!cancelled) {
          setSource(buffer);
          setLoading(false);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          const message =
            cause instanceof Error ? cause.message : "Could not load the PDF.";
          setError(
            message.startsWith("GET ")
              ? message
              : `GET ${target} → network error: ${message}`,
          );
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [url, withAuth]);

  useEffect(() => {
    let cancelled = false;
    if (!document) {
      setTextItems([]);
      return;
    }
    setTextItems([]);
    document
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
  }, [document, pageNumber]);

  const layout = useMemo<PdfLayout | null>(() => {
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
  }, [pageSize, textItems]);

  const rects = useMemo(
    () => matchRects(layout, activeSentence),
    [activeSentence, layout],
  );

  // Seam-free sentence tint: clamp overlapping line boxes so a multi-line
  // highlight reads as one clean wash (see clampSentenceRects).
  const sentenceRects = useMemo(() => clampSentenceRects(rects), [rects]);

  // Map the active sentence onto the page layout: its haystack offset plus the
  // character range of every word. Recomputed per sentence (cheap), so the
  // per-word pill update below stays a pure direct-DOM write.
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

  // Drive the spoken-word pill straight from the word-highlight pub/sub — the
  // exact same contract Clean Text View uses for `.reader-word.is-speaking`:
  // direct DOM style writes on every word tick, zero React re-renders. The pill
  // lives in the unfiltered highlight layer, so it is never inverted by the PDF
  // canvas filter and stays legible in both light and dark PDF modes.
  useEffect(() => {
    const apply = (position: ActiveWordPosition | null) => {
      const pill = wordPillRef.current;
      if (!pill) return;
      const map = sentenceMapRef.current;
      let box: HighlightRect | null = null;
      if (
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
  }, [layout, pageNumber, activeSentence]);

  const savedRects = useMemo(() => {
    const result: Array<{ rect: HighlightRect; color: string; id: string }> = [];
    const canonicalHaystack = normalizePageText(pageText ?? "").toLowerCase();
    const layoutMatchesPage =
      !canonicalHaystack ||
      !layout ||
      canonicalHaystack === layout.haystack;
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
  }, [highlights, layout, pageNumber, pageText]);

  const searchRects = useMemo(
    () => matchRects(layout, searchTerm),
    [layout, searchTerm],
  );

  // Bring the matched search passage into view once the page's text layout is
  // ready and the highlight rectangles exist.
  useEffect(() => {
    if (searchRects.length === 0) return;
    const frame = window.requestAnimationFrame(() => {
      const target = containerRef.current?.querySelector<HTMLElement>(
        '[data-pdf-search-highlight="active"]',
      );
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [searchRects]);

  // Keep the spoken line centered on the rendered page.
  useEffect(() => {
    if (!autoScroll || rects.length === 0) return;
    const active = highlightRef.current?.querySelector<HTMLElement>(
      '[data-pdf-highlight="active"]',
    );
    active?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [rects, autoScroll]);

  // Auto-page-turn: when playback advances to a new PDF page, render that page
  // (the ``pageNumber`` prop drives react-pdf) and bring the viewport smoothly
  // to it. The active-sentence effect above then centers the highlight.
  useEffect(() => {
    if (!autoScroll) return;
    const frame = window.requestAnimationFrame(() => {
      containerRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pageNumber, autoScroll]);

  const pageWidth = Math.max(Math.min(containerWidth, 760) - 4, 280);
  const file = useMemo(() => (source ? { data: source } : null), [source]);

  const handleMouseUp = () => {
    if (!onTextSelect) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const text = selection.toString().replace(/\s+/g, " ").trim();
    if (!text) return;
    const container = containerRef.current;
    if (!container) return;
    const anchor = selection.anchorNode;
    const anchorElement =
      anchor?.nodeType === Node.TEXT_NODE
        ? anchor.parentElement
        : (anchor as Element | null);
    if (!anchorElement || !container.contains(anchorElement)) return;
    const range = selection.getRangeAt(0);
    const bounds = range.getBoundingClientRect();
    const frame =
      container.querySelector<HTMLElement>(".pdf-page-frame") ??
      container.firstElementChild;
    const frameRect = frame?.getBoundingClientRect();
    const offsets: Record<string, unknown> = {};
    let rects: HighlightRect[] = [];
    if (frameRect && frameRect.width > 0 && frameRect.height > 0) {
      rects = normalizedRangeRects(range, frameRect);
      const target: HighlightRect = {
        left: ((bounds.left - frameRect.left) / frameRect.width) * 100,
        top: ((bounds.top - frameRect.top) / frameRect.height) * 100,
        width: (bounds.width / frameRect.width) * 100,
        height: (bounds.height / frameRect.height) * 100,
      };
      const located = locateTextRange(layout, text, target);
      const canonical = pageText
        ? selectionPageRange(container, range, pageText)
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
      if (rects.length === 0 && located) rects = located.rects;
    }
    offsets.rects = rects;
    onTextSelect(text, bounds, offsets);
  };

  if (error) {
    return (
      <div className="rounded-2xl border border-line px-4 py-6 text-center text-xs text-white/60">
        {error}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-pdf-page={pageNumber}
      onMouseUp={handleMouseUp}
      onTouchEnd={handleMouseUp}
      className="mx-auto w-full max-w-3xl"
    >
      {loading || !source ? (
        <div
          className={`mx-auto flex items-center justify-center rounded-xl border border-line bg-white/[0.03] ${pdfThemeClass}`}
          style={{ width: pageWidth, height: Math.round(pageWidth * 1.3) }}
        >
          <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/30 border-t-white" />
        </div>
      ) : (
        <Document
          file={file}
          onLoadSuccess={(pdf) => {
            const loaded = pdf as unknown as PdfDocumentProxy;
            setDocument(loaded);
            onPageCount?.(loaded.numPages);
          }}
          onLoadError={() => setError("Could not render this PDF.")}
          loading={<span className="text-xs text-white/50">Loading PDF…</span>}
        >
          <div
            data-pdf-theme={
              appearance.applyThemeToPdf ? appearance.theme : "none"
            }
            className="pdf-page-frame relative mx-auto w-fit overflow-hidden rounded-xl border border-line shadow-2xl"
          >
            {/* Theme filters wrap only the rendered PDF page so the
                highlight overlay below is never inverted or washed out. */}
            <div className={`relative w-fit ${pdfThemeClass}`}>
              <Page
                pageNumber={pageNumber}
                width={pageWidth}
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
                    width: loaded.originalWidth ?? loaded.width,
                    height: loaded.originalHeight ?? loaded.height,
                  });
                }}
                loading={
                  <div
                    className="animate-pulse bg-white/10"
                    style={{ width: pageWidth, height: Math.round(pageWidth * 1.3) }}
                  />
                }
              />
            </div>
            <div
              ref={highlightRef}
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
              {/* Active sentence: a filled translucent tint in the user's
                  cursor color (same visual language as Clean Text View), with
                  overlapping line boxes clamped so there are no double seams.
                  No hollow wireframe border. */}
              {sentenceRects.map((rect, index) => (
                <span
                  key={index}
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
              ))}
              {/* Active spoken word: a brighter filled pill positioned over the
                  exact word by direct DOM writes from the word-highlight
                  subscription (zero React re-renders per word). */}
              <span
                ref={wordPillRef}
                className="pdf-cursor-word absolute"
                aria-hidden="true"
                style={{ left: 0, top: 0, width: 0, height: 0, opacity: 0 }}
              />
            </div>
          </div>
        </Document>
      )}
    </div>
  );
}
