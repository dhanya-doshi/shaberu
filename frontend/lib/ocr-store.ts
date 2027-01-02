/**
 * OCR persistence helpers (Batch 18).
 *
 * - Original photo pages are cached on-device through the EXACT Batch 12
 *   IndexedDB blob cache (`pdf-blob-cache.ts`, same LRU + quota-safe store)
 *   under composite keys (`{documentId}:ocr-img:{page}`), so Document View
 *   shows crisp photos even after Render spin-downs / offline.
 * - Per-page "OCR committed" markers make runs resumable: canceling after
 *   Page 4 of 12 keeps Pages 1–4 permanently converted, and a resumed run
 *   starts at Page 5 (`nextPendingOcrPage` in `lib/ocr-engine.ts`).
 */

import {
  getPdfBlob,
  savePdfBlob,
} from "./pdf-blob-cache";
import {
  DEFAULT_OCR_LANGUAGE,
  OCR_LANGUAGES,
  decodeOcrBoxes,
  nextPendingOcrPage,
  type OcrPageBoxes,
} from "./ocr-engine";

/** Composite IndexedDB key for one page's original image bytes. */
export function pageImageCacheKey(
  documentId: string,
  page: number,
): string {
  return `${documentId}:ocr-img:${Math.max(Math.trunc(page) || 1, 1)}`;
}

/** Cache one page's original image on-device (LRU + quota-safe). */
export function cachePageImage(
  documentId: string,
  page: number,
  blob: Blob,
): Promise<boolean> {
  return savePdfBlob(pageImageCacheKey(documentId, page), blob);
}

/** Read one page's cached original image (null when not cached). */
export function getPageImage(
  documentId: string,
  page: number,
): Promise<Blob | null> {
  return getPdfBlob(pageImageCacheKey(documentId, page));
}

/** Drop every cached image page for a document (best effort). */
export async function deletePageImages(
  documentId: string,
  pageCount: number,
): Promise<void> {
  const { deletePdfBlob } = await import("./pdf-blob-cache");
  for (let page = 1; page <= Math.max(pageCount, 0); page += 1) {
    await deletePdfBlob(pageImageCacheKey(documentId, page)).catch(
      () => undefined,
    );
  }
}

// ---------------------------------------------------------------------------
// Local box mirror (graceful degradation when migration 014 is missing)
// ---------------------------------------------------------------------------

function boxesKey(documentId: string, page: number): string {
  return `${documentId}:ocr-boxes:${Math.max(Math.trunc(page) || 1, 1)}`;
}

/**
 * Mirror one page's normalized boxes in IndexedDB. Always written on commit:
 * it is the offline overlay source AND the fallback when the backend reports
 * ``columns_missing`` (014 migration not applied yet).
 */
export async function cachePageOcrBoxes(
  documentId: string,
  page: number,
  boxes: OcrPageBoxes,
): Promise<boolean> {
  const { savePdfBlob } = await import("./pdf-blob-cache");
  return savePdfBlob(
    boxesKey(documentId, page),
    new Blob([JSON.stringify(boxes)], { type: "application/json" }),
  );
}

/** Read one page's locally mirrored boxes (null when not mirrored). */
export async function getPageOcrBoxes(
  documentId: string,
  page: number,
): Promise<OcrPageBoxes | null> {
  const { getPdfBlob } = await import("./pdf-blob-cache");
  try {
    const blob = await getPdfBlob(boxesKey(documentId, page));
    if (!blob) return null;
    const parsed = decodeOcrBoxes(JSON.parse(await blob.text()));
    return parsed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Resumable commit markers (localStorage — tiny, synchronous, per-device)
// ---------------------------------------------------------------------------

function doneKey(documentId: string): string {
  return `shaberu_ocr_done.${documentId}`;
}

// ---------------------------------------------------------------------------
// Language preference (shared by the reader banner + the upload modal)
// ---------------------------------------------------------------------------

const LANGUAGE_KEY = "shaberu_ocr_language";

/** Last chosen OCR traineddata language (default ``eng``). */
export function readOcrLanguagePreference(): string {
  if (typeof window === "undefined") return DEFAULT_OCR_LANGUAGE;
  try {
    const stored = window.localStorage.getItem(LANGUAGE_KEY);
    if (stored && OCR_LANGUAGES.some((lang) => lang.code === stored)) {
      return stored;
    }
  } catch {
    // Storage can be unavailable in private modes; the default is fine.
  }
  return DEFAULT_OCR_LANGUAGE;
}

export function writeOcrLanguagePreference(language: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LANGUAGE_KEY, language);
  } catch {
    // Best effort.
  }
}

/** Pages whose OCR text is already committed (backend or local fallback). */
export function readOcrDonePages(documentId: string): number[] {
  if (typeof window === "undefined") return [];
  try {
    const stored = window.localStorage.getItem(doneKey(documentId));
    if (!stored) return [];
    return stored
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isFinite(value) && value > 0);
  } catch {
    return [];
  }
}

/** Mark one page as OCR-committed (called after EVERY page commit). */
export function markOcrDonePage(documentId: string, page: number): void {
  if (typeof window === "undefined") return;
  try {
    const done = new Set(readOcrDonePages(documentId));
    done.add(Math.max(Math.trunc(page) || 1, 1));
    window.localStorage.setItem(doneKey(documentId), [...done].join(","));
  } catch {
    // Storage can be unavailable in private modes; the backend remains the
    // source of truth for committed pages.
  }
}

/** Clear the resume markers (e.g. after a forced re-scan of every page). */
export function clearOcrDonePages(documentId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(doneKey(documentId));
  } catch {
    // Best effort.
  }
}

/**
 * The first page that still needs OCR — resume support. Derived from the
 * backend-truth page texts PLUS the local committed markers, so a resumed
 * run picks up at the first un-OCR'd page instead of restarting from Page 1.
 */
export function nextResumableOcrPage(
  documentId: string,
  pageNumbers: number[],
  needsOcr: (page: number) => boolean,
): number | null {
  const done = new Set(readOcrDonePages(documentId));
  const pending = (pageNumbers ?? []).filter((page) => needsOcr(page));
  return nextPendingOcrPage(pending, done);
}