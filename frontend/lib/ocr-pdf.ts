/**
 * Render scanned PDF pages to encoded PNG blobs for the OCR worker
 * (Batch 18).
 *
 * The bytes come from the Batch 12 cache-first chain (IndexedDB `pdf-blob-
 * cache` → `/api/documents/{id}/file`), so OCR never waits on a network range
 * request. Rendering is DPR-capped like the speech workers: the max edge is
 * ~2200px desktop / ~1600px mobile — enough for crisp typography, small
 * enough for mobile RAM. The temporary canvas is cleared after encoding.
 */

import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";

import { defaultMaxEdge } from "./ocr-image";

// Same bundled worker as pdf-viewer.tsx (no CDN, CSP-safe).
GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

export interface RenderedPdfPage {
  blob: Blob;
  width: number;
  height: number;
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Could not encode the rendered PDF page."));
      },
      "image/png",
    );
  });
}

/**
 * Render one PDF page (1-based) to a PNG blob. `maxEdge` caps the rendered
 * longest edge; `minScaleFloor` keeps small pages from rendering below a
 * usable size.
 */
export async function renderPdfPageToBlob(
  bytes: ArrayBuffer,
  pageNumber: number,
  options: { maxEdge?: number } = {},
): Promise<RenderedPdfPage> {
  const isMobile =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 767px)").matches;
  const maxEdge = Math.max(
    Number(options.maxEdge) || defaultMaxEdge(isMobile),
    320,
  );

  const loadingTask = getDocument({ data: bytes });
  const pdfDoc = await loadingTask.promise;
  try {
    const page = await pdfDoc.getPage(
      Math.min(Math.max(Math.trunc(pageNumber) || 1, 1), pdfDoc.numPages),
    );
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(
      Math.max(maxEdge / Math.max(base.width, base.height), 0.5),
      3,
    );
    const viewport = page.getViewport({ scale });
    const width = Math.max(Math.round(viewport.width), 1);
    const height = Math.max(Math.round(viewport.height), 1);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      throw new Error("Canvas 2D context unavailable for PDF OCR render.");
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    // Current pdfjs-dist requires the canvas handle alongside the context.
    await page.render({ canvas, canvasContext: context, viewport }).promise;
    try {
      const blob = await canvasToBlob(canvas);
      return { blob, width, height };
    } finally {
      // Immediately free the full-resolution buffer (mobile RAM discipline).
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}

/**
 * Fetch the document's PDF bytes cache-first (IndexedDB → API proxy), the
 * exact Batch 12 chain the Document View uses.
 */
export async function fetchPdfBytesForOcr(
  documentId: string,
  fetcher: () => Promise<Blob>,
): Promise<ArrayBuffer> {
  const { getPdfBlob } = await import("./pdf-blob-cache");
  const cached = await getPdfBlob(documentId).catch(() => null);
  if (cached) return cached.arrayBuffer();
  const blob = await fetcher();
  return blob.arrayBuffer();
}