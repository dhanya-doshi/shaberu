"use client";

/**
 * Document View for image (photo/screenshot) documents — Batch 18.
 *
 * Renders ONE original photo page at full fidelity with the shared OCR
 * highlight overlay (``OcrSentenceTint`` + ``OcrWordPill``) on top. The
 * overlay sits in an ``absolute inset-0`` wrapper that shrink-wraps the
 * painted image, so normalized 0..1 boxes map onto the photo exactly at any
 * viewport size — the same contract as the PDF viewer's overlay.
 *
 * The `src` is an object URL from the reader's IndexedDB-backed cache (Batch
 * 12 pattern), so photos stay crisp across spin-downs and offline.
 */

import { useEffect, useState } from "react";

import { OcrSentenceTint, OcrWordPill } from "@/components/ocr-overlay";
import type { OcrPageBoxes } from "@/lib/ocr-engine";

export interface ImageViewerProps {
  documentId: string;
  pageNumber: number;
  /** Object URL of the page's original photo (null = still loading). */
  src: string | null;
  /** Decoded normalized OCR boxes for this page (null = not OCR'd yet). */
  ocrBoxes: OcrPageBoxes | null;
  /** Sentence currently being spoken on this page. */
  activeSentence: string | null;
  /** Called once when the photo fails to load (reader can retry/restore). */
  onImageError?: () => void;
}

export function ImageViewer({
  documentId,
  pageNumber,
  src,
  ocrBoxes,
  activeSentence,
  onImageError,
}: ImageViewerProps) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setLoaded(false);
    setFailed(false);
  }, [src]);

  return (
    <div
      data-image-viewer={documentId}
      className="flex h-full w-full items-center justify-center overflow-hidden px-1 py-1 sm:px-2"
    >
      {!src || failed ? (
        <div
          className="flex h-full w-full items-center justify-center rounded-xl border border-line bg-white/[0.03]"
          data-image-page={pageNumber}
        >
          <p className="px-6 text-center text-xs text-white/50">
            {failed
              ? "This photo could not be loaded from storage."
              : "Loading photo…"}
          </p>
        </div>
      ) : (
        /* The wrapper shrink-wraps the painted photo (inline-block + block
           img), so the overlay's inset-0 box IS the photo box — normalized
           OCR boxes land exactly on the text at any size. */
        <div
          data-image-page={pageNumber}
          className="relative max-h-full max-w-full"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={`Page ${pageNumber}`}
            draggable={false}
            className={`block max-h-full max-w-full select-none rounded-xl border border-line object-contain shadow-2xl transition-opacity duration-150 motion-reduce:transition-none ${
              loaded ? "opacity-100" : "opacity-0"
            }`}
            onLoad={() => setLoaded(true)}
            onError={() => {
              setFailed(true);
              onImageError?.();
            }}
          />
          {!loaded && (
            <div
              aria-hidden="true"
              className="absolute inset-0 animate-pulse rounded-xl border border-line bg-white/[0.03]"
              style={{ aspectRatio: "3 / 4" }}
            />
          )}
          <div
            className="pdf-highlight-layer pointer-events-none absolute inset-0"
            aria-hidden="true"
          >
            <OcrSentenceTint boxes={ocrBoxes} sentence={activeSentence} />
            <OcrWordPill
              boxes={ocrBoxes}
              sentence={activeSentence}
              pageNumber={pageNumber}
            />
          </div>
        </div>
      )}
    </div>
  );
}