/**
 * Image preprocessing for on-device OCR (Batch 18).
 *
 * Every photo/screenshot/PDF-page render goes through one offscreen canvas
 * pass before it is handed to the OCR worker:
 * - orientation is respected (`createImageBitmap` EXIF handling),
 * - the max edge is capped (~2200px desktop / ~1600px mobile) so a 48 MP
 *   phone photo can never spike mobile RAM during recognition,
 * - an optional gentle grayscale + contrast boost rescues dim scans,
 * - the temporary canvas is cleared immediately after encoding
 *   (`canvas.width = 0; canvas.height = 0`).
 */

import { validateImageUpload, type OcrEngineResult } from "./ocr-engine";

export interface PreparedImage {
  /** Encoded PNG ready for the OCR worker (tesseract.js accepts Blobs). */
  blob: Blob;
  width: number;
  height: number;
}

export interface PreprocessOptions {
  /** Gentle contrast multiplier for dim scans (1 = off). */
  contrast?: number;
  /** Grayscale toggle for dim/color-noisy scans. */
  grayscale?: boolean;
  /** Max edge in CSS pixels (default: 2200 desktop / 1600 mobile). */
  maxEdge?: number;
}

/** Mobile-safe default cap; desktop keeps more detail for dense typography. */
export function defaultMaxEdge(isMobile: boolean): number {
  return isMobile ? 1600 : 2200;
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Could not encode the prepared image."));
      },
      "image/png",
    );
  });
}

/**
 * Preprocess one image file/blob for OCR. Validates first (corrupt/oversized
 * files fail cleanly here, before any decoding work), then draws through an
 * offscreen canvas and returns the encoded PNG + final pixel dimensions.
 */
export async function preprocessImage(
  file: File | Blob,
  options: PreprocessOptions = {},
): Promise<PreparedImage> {
  const validation = validateImageUpload({
    name: file instanceof File ? file.name : "image.png",
    type: file.type || "image/png",
    size: file.size,
  });
  if (!validation.ok) {
    throw new Error(validation.reason ?? "Unsupported image.");
  }

  const isMobile =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 767px)").matches;
  const maxEdge = Math.max(
    Number(options.maxEdge) || defaultMaxEdge(isMobile),
    320,
  );
  const contrast = Number.isFinite(options.contrast)
    ? Math.min(Math.max(Number(options.contrast), 0.5), 2)
    : 1;

  // createImageBitmap honours EXIF orientation ("from-image" is the default
  // in modern browsers; passing it explicitly keeps phone photos upright).
  const bitmap = await createImageBitmap(file, {
    imageOrientation: "from-image",
  }).catch(async () => {
    // Older Safari lacks the option object: fall back to a plain decode.
    return createImageBitmap(file);
  });

  const scale = Math.min(
    1,
    maxEdge / Math.max(bitmap.width, bitmap.height),
  );
  const width = Math.max(Math.round(bitmap.width * scale), 1);
  const height = Math.max(Math.round(bitmap.height * scale), 1);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) {
    bitmap.close?.();
    throw new Error("Canvas 2D context unavailable for OCR preprocessing.");
  }
  const filters: string[] = [];
  if (options.grayscale) filters.push("grayscale(1)");
  if (contrast !== 1) filters.push(`contrast(${contrast})`);
  if (filters.length > 0) context.filter = filters.join(" ");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();

  try {
    const blob = await canvasToBlob(canvas);
    return { blob, width, height };
  } finally {
    // Immediately free the full-resolution buffer (mobile RAM discipline).
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Build a one-page OCR result from an empty/unreadable image (the calm
 * "No readable text detected" path): zeroed boxes + empty text.
 */
export function emptyOcrResult(width: number, height: number): OcrEngineResult {
  return {
    text: "",
    blocks: 0,
    lines: 0,
    words: 0,
    avgConfidence: 0,
    durationMs: 0,
    width,
    height,
    boxes: { lines: [], words: [] },
  };
}