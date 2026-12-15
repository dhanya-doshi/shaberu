"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";

import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";

import { getRequestHeaders } from "@/lib/identity";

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
}

const DEFAULT_WIDTH = 680;

export function PdfViewer({
  url,
  withAuth,
  pageNumber,
  activeSentence,
  autoScroll,
  onPageCount,
}: PdfViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const highlightRef = useRef<HTMLDivElement | null>(null);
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

    fetch(url, options)
      .then((response) => {
        if (!response.ok) {
          throw new Error(
            response.status === 404
              ? "The original PDF is not stored for this document."
              : `Could not load the PDF (HTTP ${response.status}).`,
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
          setError(
            cause instanceof Error ? cause.message : "Could not load the PDF.",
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

  const rects = useMemo<HighlightRect[]>(() => {
    if (!activeSentence || !pageSize || textItems.length === 0) return [];

    let normalized = "";
    const owners: number[] = [];
    const boxes: HighlightRect[] = [];

    textItems.forEach((item, index) => {
      if (typeof item.str !== "string" || !item.str) return;
      const transform = item.transform ?? [];
      const x = transform[4] ?? 0;
      const y = transform[5] ?? 0;
      const fontHeight =
        Math.hypot(transform[2] ?? 0, transform[3] ?? 0) ||
        Math.abs(transform[3] ?? 10);
      boxes[index] = {
        left: (x / pageSize.width) * 100,
        top: ((pageSize.height - y - fontHeight) / pageSize.height) * 100,
        width: ((item.width ?? 0) / pageSize.width) * 100,
        height: ((fontHeight * 1.25) / pageSize.height) * 100,
      };

      for (const character of item.str) {
        if (/\s/.test(character)) {
          if (normalized.endsWith(" ")) continue;
          normalized += " ";
        } else {
          normalized += character;
        }
        owners.push(index);
      }
      if (!normalized.endsWith(" ")) {
        normalized += " ";
        owners.push(index);
      }
    });

    const haystack = normalized.toLowerCase();
    const fullNeedle = activeSentence.replace(/\s+/g, " ").trim().toLowerCase();
    if (!fullNeedle) return [];

    const candidates = [fullNeedle];
    const words = fullNeedle.split(" ");
    if (words.length > 8) candidates.push(words.slice(0, 8).join(" "));
    if (words.length > 4) candidates.push(words.slice(0, 4).join(" "));

    for (const needle of candidates) {
      const start = haystack.indexOf(needle);
      if (start < 0) continue;
      const end = start + needle.length;
      const matched = new Set<number>();
      for (let offset = start; offset < end; offset += 1) {
        matched.add(owners[offset]);
      }
      return Array.from(matched)
        .map((index) => boxes[index])
        .filter((box): box is HighlightRect => Boolean(box));
    }
    return [];
  }, [activeSentence, pageSize, textItems]);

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
      className="mx-auto w-full max-w-3xl"
    >
      {loading || !source ? (
        <div
          className="mx-auto flex items-center justify-center rounded-xl border border-line bg-white/[0.03]"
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
          <div className="relative mx-auto w-fit overflow-hidden rounded-xl border border-line bg-white shadow-2xl">
            <Page
              pageNumber={pageNumber}
              width={pageWidth}
              renderTextLayer={false}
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
            <div ref={highlightRef} className="pointer-events-none absolute inset-0">
              {rects.map((rect, index) => (
                <span
                  key={index}
                  data-pdf-highlight={index === 0 ? "active" : undefined}
                  className="absolute rounded-[2px] bg-accent/35 mix-blend-multiply"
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
            </div>
          </div>
        </Document>
      )}
    </div>
  );
}
