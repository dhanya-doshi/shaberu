import type { DocumentSummary } from "./types";

/** localStorage key shared by the library page and mutation helpers. */
export const LIBRARY_CACHE_KEY = "shaberu_library_cache";
const CACHE_VERSION = 1;

interface LibraryCachePayload {
  version: number;
  documents: DocumentSummary[];
  cachedAt: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Accept both current ``{ id }`` rows and legacy ``{ document_id }`` rows.
 *
 * Older builds cached rows without ``id`` (or with only ``document_id``), so a
 * delete could be attempted on ``undefined``. Normalizing here gives every row
 * a usable id before it reaches the library grid or a mutation handler.
 */
function normalizeCachedDocument(value: unknown): DocumentSummary | null {
  const row = asRecord(value);
  if (!row) return null;
  const id = nonEmptyString(row.id) ?? nonEmptyString(row.document_id);
  const title = nonEmptyString(row.title);
  const sourceType = nonEmptyString(row.source_type);
  if (!id || !title || !sourceType) return null;
  return {
    ...(row as unknown as DocumentSummary),
    id,
    title,
    source_type: sourceType,
  };
}

/**
 * Read the last successfully fetched library. Returns ``null`` when the cache
 * is missing or corrupt so callers can show skeletons instead of an empty
 * library on a brand-new device.
 *
 * Legacy rows are repaired and written back, and the library page revalidates
 * with ``GET /api/documents`` on every mount, so an old cache never keeps an
 * unusable id around.
 */
export function readLibraryCache(): DocumentSummary[] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(LIBRARY_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const payload = asRecord(parsed);
    let documents: unknown = parsed;
    if (!Array.isArray(documents)) {
      const nested = payload?.documents;
      documents = Array.isArray(nested) ? nested : null;
    }
    if (!Array.isArray(documents)) return null;

    let repaired = false;
    const normalized: DocumentSummary[] = [];
    for (const value of documents) {
      const row = asRecord(value);
      const document = normalizeCachedDocument(value);
      if (document) {
        normalized.push(document);
        if (!row || typeof row.id !== "string" || !row.id.trim()) repaired = true;
      } else {
        repaired = true;
      }
    }

    if (normalized.length === 0) {
      // A cached, non-empty list with no usable ids must not paint stale rows;
      // returning null lets the library show skeletons until the refetch lands.
      return documents.length === 0 ? [] : null;
    }
    if (repaired) writeLibraryCache(normalized);
    return normalized;
  } catch {
    // Private mode, quota errors, or a half-written value: treat as cold.
    return null;
  }
}

/** Persist the newest list so the next app launch paints instantly. */
export function writeLibraryCache(documents: DocumentSummary[]): void {
  if (typeof window === "undefined") return;
  try {
    const payload: LibraryCachePayload = {
      version: CACHE_VERSION,
      documents,
      cachedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(LIBRARY_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Caching is best-effort; a full quota must never break the library.
  }
}

/** Drop the cache after a destructive change (delete, account switch, etc.). */
export function clearLibraryCache(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(LIBRARY_CACHE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

/** Patch one cached row after a rename without waiting for a refetch. */
export function updateCachedDocument(
  id: string,
  patch: Partial<DocumentSummary>,
): void {
  const documents = readLibraryCache();
  if (!documents) return;
  writeLibraryCache(
    documents.map((document) =>
      document.id === id ? { ...document, ...patch } : document,
    ),
  );
}

/** Insert or replace one cached row right after a successful create. */
export function upsertCachedDocument(document: DocumentSummary): void {
  const id = (document.id || document.document_id || "").trim();
  if (!id) return;
  const documents = readLibraryCache() ?? [];
  writeLibraryCache([
    { ...document, id },
    ...documents.filter((cached) => cached.id !== id),
  ]);
}

/** Remove one cached row after a delete so it never flashes back. */
export function removeCachedDocument(id: string): void {
  const documents = readLibraryCache();
  if (!documents) return;
  writeLibraryCache(documents.filter((document) => document.id !== id));
}
