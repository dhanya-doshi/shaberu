import type {
  DocumentDetail,
  DocumentSummary,
  PageText,
  Progress,
  TocEntry,
} from "./types";

/** localStorage key shared by the library page and mutation helpers. */
export const LIBRARY_CACHE_KEY = "shaberu_library_cache";
const CACHE_VERSION = 1;

/** Per-document page cache so a temporary-memory 404 still opens offline. */
export const DOCUMENT_CACHE_PREFIX = "shaberu_document_cache.";
const DOCUMENT_CACHE_VERSION = 1;

interface LibraryCachePayload {
  version: number;
  documents: DocumentSummary[];
  cachedAt: string;
}

interface CachedDocumentRecord {
  version: number;
  id: string;
  title?: string;
  source_type?: string;
  source_url?: string | null;
  total_pages?: number;
  word_count?: number;
  created_at?: string | null;
  updated_at?: string | null;
  last_opened_at?: string | null;
  pages: PageText[];
  progress?: Progress | null;
  pdf_url?: string | null;
  storage_path?: string | null;
  file_available?: boolean | null;
  toc?: TocEntry[];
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

/**
 * True when an incoming library list must NOT overwrite the cached one.
 *
 * A cold-starting free-tier container, a transient Supabase outage, or an
 * un-hydrated guest identity can all legitimately return an empty list while
 * the real library still exists. In that case the library page keeps showing
 * (and caching) the last known-good documents instead of wiping the shelf to
 * empty — the "documents disappeared on reload" bug. A genuinely empty library
 * (no cache, or an empty cache) still persists as empty, and real deletes go
 * through ``removeCachedDocument`` first so they are never masked by this
 * guard.
 */
export function shouldPreserveCachedLibrary(
  incoming: DocumentSummary[],
  cached: DocumentSummary[] | null,
): boolean {
  return (
    incoming.length === 0 && Array.isArray(cached) && cached.length > 0
  );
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
  if (documents) {
    writeLibraryCache(documents.filter((document) => document.id !== id));
  }
  removeCachedDocumentPages(id);
}

/**
 * Re-attach the ``first_heading`` captured at upload time.
 *
 * The documents list endpoint does not carry it (there is no dedicated
 * column), so a fresh ``GET /api/documents`` would drop the heading the
 * compact .docx/.md tile displays. Merging from the previous cache keeps the
 * label stable across refetches without a schema migration.
 */
export function mergeCachedFirstHeadings(
  documents: DocumentSummary[],
): DocumentSummary[] {
  if (typeof window === "undefined" || documents.length === 0) return documents;
  const cached = readLibraryCache();
  if (!cached || cached.length === 0) return documents;
  const headings = new Map<string, string>();
  for (const row of cached) {
    const id = row.id || row.document_id;
    const heading = (row.first_heading ?? "").trim();
    if (id && heading) headings.set(id, heading);
  }
  if (headings.size === 0) return documents;
  let changed = false;
  const merged = documents.map((document) => {
    if (document.first_heading) return document;
    const id = document.id || document.document_id;
    const heading = id ? headings.get(id) : undefined;
    if (!heading) return document;
    changed = true;
    return { ...document, first_heading: heading };
  });
  return changed ? merged : documents;
}

// ---------------------------------------------------------------------------
// Per-document page snapshot cache (localStorage, keyed by document id)
// ---------------------------------------------------------------------------

function documentCacheKey(id: string): string {
  return `${DOCUMENT_CACHE_PREFIX}${id.trim()}`;
}

function normalizeCachedPages(value: unknown): PageText[] {
  if (!Array.isArray(value)) return [];
  const pages: PageText[] = [];
  value.forEach((entry, index) => {
    if (typeof entry === "string") {
      pages.push({ page: index + 1, text: entry });
      return;
    }
    const row = asRecord(entry);
    if (!row) return;
    const rawPage = Number(row.page ?? row.page_number ?? index + 1);
    const page =
      Number.isFinite(rawPage) && rawPage >= 1 ? Math.trunc(rawPage) : index + 1;
    const text =
      typeof row.text === "string"
        ? row.text
        : typeof row.content === "string"
          ? row.content
          : "";
    pages.push({ page, text });
  });
  return pages.sort((left, right) => left.page - right.page);
}

function readCachedDocumentRecord(id: string): CachedDocumentRecord | null {
  if (typeof window === "undefined") return null;
  const cleanId = (id ?? "").trim();
  if (!cleanId) return null;
  try {
    const raw = window.localStorage.getItem(documentCacheKey(cleanId));
    if (!raw) return null;
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return null;
    const nested = asRecord(parsed.document);
    const source = nested ?? parsed;
    const pages = normalizeCachedPages(
      source.pages ?? parsed.pages ?? nested?.pages,
    );
    if (pages.length === 0) return null;
    return {
      version: Number(source.version ?? parsed.version) || DOCUMENT_CACHE_VERSION,
      id: nonEmptyString(source.id) ?? nonEmptyString(parsed.id) ?? cleanId,
      title: nonEmptyString(source.title) ?? undefined,
      source_type: nonEmptyString(source.source_type) ?? undefined,
      source_url:
        typeof source.source_url === "string" ? source.source_url : null,
      total_pages:
        typeof source.total_pages === "number" ? source.total_pages : pages.length,
      word_count:
        typeof source.word_count === "number" ? source.word_count : undefined,
      created_at: typeof source.created_at === "string" ? source.created_at : null,
      updated_at: typeof source.updated_at === "string" ? source.updated_at : null,
      last_opened_at:
        typeof source.last_opened_at === "string"
          ? source.last_opened_at
          : null,
      pages,
      progress:
        source.progress && typeof source.progress === "object"
          ? (source.progress as Progress)
          : null,
      pdf_url: typeof source.pdf_url === "string" ? source.pdf_url : null,
      storage_path:
        typeof source.storage_path === "string" ? source.storage_path : null,
      file_available:
        typeof source.file_available === "boolean"
          ? source.file_available
          : null,
      toc: Array.isArray(source.toc) ? (source.toc as TocEntry[]) : [],
      cachedAt:
        typeof parsed.cachedAt === "string"
          ? parsed.cachedAt
          : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function writeCachedDocumentRecord(record: CachedDocumentRecord): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      documentCacheKey(record.id),
      JSON.stringify(record),
    );
  } catch {
    // Caching is best-effort; quota limits must never break reading.
  }
}

/** Read cached pages for one document (returns ``null`` when none exist). */
export function readCachedDocumentPages(id: string): PageText[] | null {
  const record = readCachedDocumentRecord(id);
  return record ? record.pages : null;
}

/**
 * Read only the saved reading progress for one document (page/sentence),
 * used by the library cards and the "Continue listening" banner without
 * paying the cost of parsing the cached page snapshots.
 */
export function readDocumentProgress(id: string): Progress | null {
  const record = readCachedDocumentRecord(id);
  return record?.progress ?? null;
}

/** Persist just the page text for a document while keeping its metadata. */
export function writeCachedDocumentPages(id: string, pages: PageText[]): void {
  const cleanId = (id ?? "").trim();
  if (!cleanId) return;
  const normalized = normalizeCachedPages(pages);
  if (normalized.length === 0) return;
  const existing = readCachedDocumentRecord(cleanId);
  writeCachedDocumentRecord({
    ...(existing ?? {
      version: DOCUMENT_CACHE_VERSION,
      id: cleanId,
      source_type: "txt",
      source_url: null,
      created_at: null,
      progress: null,
      pdf_url: null,
      toc: [],
    }),
    id: cleanId,
    pages: normalized,
    total_pages: normalized.length,
    cachedAt: new Date().toISOString(),
  });
}

/** Cache a fully loaded document so a later 404 can render its pages. */
export function writeCachedDocument(document: DocumentDetail): void {
  const id = (document.id || document.document_id || "").trim();
  if (!id) return;
  const pages = normalizeCachedPages(document.pages);
  if (pages.length === 0) return;
  writeCachedDocumentRecord({
    version: DOCUMENT_CACHE_VERSION,
    id,
    title: document.title,
    source_type: document.source_type,
    source_url: document.source_url ?? null,
    total_pages: document.total_pages || pages.length,
    word_count: document.word_count,
    created_at: document.created_at ?? null,
    updated_at: document.updated_at ?? null,
    last_opened_at: document.last_opened_at ?? null,
    pages,
    progress: document.progress ?? null,
    pdf_url: document.pdf_url ?? null,
    storage_path: document.storage_path ?? null,
    file_available: document.file_available ?? null,
    toc: document.toc ?? [],
    cachedAt: new Date().toISOString(),
  });
}

/** Rebuild a readable document from the local page cache + library summary. */
export function readCachedDocument(id: string): DocumentDetail | null {
  const cleanId = (id ?? "").trim();
  const record = readCachedDocumentRecord(cleanId);
  if (!record) return null;
  const summary = readLibraryCache()?.find((document) => document.id === cleanId);
  return {
    id: cleanId,
    document_id: cleanId,
    title: summary?.title ?? record.title ?? "Untitled document",
    source_type: summary?.source_type ?? record.source_type ?? "txt",
    source_url: summary?.source_url ?? record.source_url ?? null,
    total_pages: record.pages.length,
    word_count: record.word_count ?? summary?.word_count ?? 0,
    created_at: summary?.created_at ?? record.created_at ?? null,
    updated_at: summary?.updated_at ?? record.updated_at ?? null,
    last_opened_at: summary?.last_opened_at ?? record.last_opened_at ?? null,
    pages: record.pages,
    progress: record.progress ?? null,
    pdf_url: record.pdf_url ?? null,
    storage_path: record.storage_path ?? null,
    file_available:
      typeof record.file_available === "boolean"
        ? record.file_available
        : summary?.file_available,
    toc: record.toc ?? [],
  };
}

export function removeCachedDocumentPages(id: string): void {
  if (typeof window === "undefined") return;
  const cleanId = (id ?? "").trim();
  if (!cleanId) return;
  try {
    window.localStorage.removeItem(documentCacheKey(cleanId));
  } catch {
    // Ignore storage failures.
  }
}
