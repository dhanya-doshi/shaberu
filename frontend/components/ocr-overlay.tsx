"use client";

/**
 * OCR highlight overlay (Batch 18) — the Document View's active-reading
 * cursor for pages whose text came from on-device OCR (scanned PDF pages and
 * uploaded photos).
 *
 * The overlay is driven ENTIRELY by the page's normalized 0..1 bounding boxes
 * (`ocr_boxes`), scaled to the live painted page/image box at render time, so
 * the highlight tracks exactly at any zoom / DPR / viewport. It reuses the
 * same visual language as the PDF text-layer cursor (`.pdf-cursor-sentence`
 * translucent tint + `.pdf-cursor-word` brighter spoken-word pill — no
 * wireframe borders), which keeps all 4 themes accurate automatically.
 *
 * `OcrSentenceTint` is a pure render; `OcrWordPill` positions itself through
 * direct DOM writes from the word-highlight subscription (zero React
 * re-renders per spoken word), exactly like the PDF viewer's own pill.
 */

import { memo, useEffect, useRef } from "react";

import {
  denormalizeBox,
  ocrSentenceLineBoxes,
  ocrWordBoxAt,
  type OcrPageBoxes,
} from "@/lib/ocr-engine";
import {
  getActiveWord,
  subscribeActiveWord,
  type ActiveWordPosition,
} from "@/lib/word-highlight";

interface OcrOverlayProps {
  boxes: OcrPageBoxes | null;
  sentence: string | null;
  pageNumber: number;
}

/**
 * Translucent sentence tint: every OCR line box whose text belongs to the
 * active sentence. Rendered inside a `pointer-events-none absolute inset-0`
 * layer, positioned in percentages of the painted page/image box.
 */
export const OcrSentenceTint = memo(function OcrSentenceTint({
  boxes,
  sentence,
}: {
  boxes: OcrPageBoxes | null;
  sentence: string | null;
}) {
  if (!boxes || !sentence) return null;
  const lines = ocrSentenceLineBoxes(boxes, sentence);
  if (lines.length === 0) return null;
  return (
    <>
      {lines.map((line, index) => {
        const rect = denormalizeBox(line, 100, 100);
        return (
          <span
            key={`ocr-sentence-${index}`}
            data-pdf-cursor-sentence="true"
            data-pdf-highlight={index === 0 ? "active" : undefined}
            data-ocr-sentence-line="true"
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
        );
      })}
    </>
  );
});

/**
 * The brighter spoken-word pill for OCR'd pages: positioned by direct DOM
 * writes from the word-highlight subscription. Mount only while a sentence is
 * active (the parent gates it), so an idle page renders nothing.
 */
export const OcrWordPill = memo(function OcrWordPill({
  boxes,
  sentence,
  pageNumber,
}: OcrOverlayProps) {
  const pillRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!boxes || !sentence) return;
    const apply = (position: ActiveWordPosition | null) => {
      const pill = pillRef.current;
      if (!pill) return;
      let box = ocrWordBoxAt(boxes, sentence, position?.wordIndex ?? -1);
      if (box && position && position.page !== pageNumber) box = null;
      if (!box) {
        pill.style.opacity = "0";
        return;
      }
      const rect = denormalizeBox(box, 100, 100);
      pill.style.left = `${rect.left}%`;
      pill.style.top = `${rect.top}%`;
      pill.style.width = `${rect.width}%`;
      pill.style.height = `${rect.height}%`;
      pill.style.opacity = "1";
    };
    apply(getActiveWord());
    return subscribeActiveWord(apply);
  }, [boxes, sentence, pageNumber]);

  if (!boxes || !sentence) return null;
  return (
    <span
      ref={pillRef}
      data-ocr-word-pill="true"
      className="pdf-cursor-word absolute"
      style={{ left: 0, top: 0, width: 0, height: 0, opacity: 0 }}
    />
  );
});

/**
 * The complete OCR overlay for one page: sentence tint + spoken-word pill.
 * Drop it inside the page's `pointer-events-none absolute inset-0` highlight
 * layer (see PdfPageSurface / ImageViewer).
 */
export function OcrOverlay({ boxes, sentence, pageNumber }: OcrOverlayProps) {
  if (!boxes || !sentence) return null;
  return (
    <>
      <OcrSentenceTint boxes={boxes} sentence={sentence} />
      <OcrWordPill boxes={boxes} sentence={sentence} pageNumber={pageNumber} />
    </>
  );
}