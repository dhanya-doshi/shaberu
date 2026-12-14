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

function isDocumentSummary(value: unknown): value is DocumentSummary {
  const row = asRecord(value);
  return Boolean(
    row &&
      typeof row.id === "string" &&
      typeof row.title === "string" &&
      typeof row.source_type === "string",
  );
}

/**
 * Read the last successfully fetched library. Returns ``null`` when the cache
 * is missing or corrupt so callers can show skeletons instead of an empty
 * library on a brand-new device.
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
    return documents.filter(isDocumentSummary);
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

/** Remove one cached row after a delete so it never flashes back. */
export function removeCachedDocument(id: string): void {
  const documents = readLibraryCache();
  if (!documents) return;
  writeLibraryCache(documents.filter((document) => document.id !== id));
}
