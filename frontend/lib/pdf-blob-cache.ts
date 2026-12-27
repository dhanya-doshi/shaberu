/**
 * Offline PDF blob cache backed by IndexedDB.
 *
 * Original PDF bytes are stored raw (a `Blob`) keyed strictly by `document.id`
 * so Document View opens instantly from this device even while the Render
 * backend is asleep or the browser is offline. The cache is LRU-bounded to
 * ~250 MB (oldest-accessed entries are evicted first) and every operation is
 * quota-error safe: caching is best-effort and must never break reading.
 */

export const PDF_BLOB_CACHE_DB = "shaberu-pdf-cache";
export const PDF_BLOB_CACHE_STORE = "pdfs";
export const PDF_BLOB_CACHE_DB_VERSION = 1;
export const PDF_BLOB_CACHE_LIMIT_BYTES = 250 * 1024 * 1024;

export interface PdfBlobCacheEntry {
  documentId: string;
  blob: Blob;
  size: number;
  savedAt: number;
  lastAccessed: number;
}

export interface PdfBlobCacheStats {
  count: number;
  totalBytes: number;
  limitBytes: number;
  documentIds: string[];
}

export interface PdfBlobCacheStore {
  get(documentId: string): Promise<PdfBlobCacheEntry | null>;
  getAll(): Promise<PdfBlobCacheEntry[]>;
  put(entry: PdfBlobCacheEntry): Promise<void>;
  delete(documentId: string): Promise<void>;
  clear(): Promise<void>;
}

export interface PdfBlobCacheOptions {
  limitBytes?: number;
  now?: () => number;
}

export interface PdfBlobCache {
  get(documentId: string): Promise<Blob | null>;
  save(documentId: string, blob: Blob): Promise<boolean>;
  delete(documentId: string): Promise<void>;
  clear(): Promise<void>;
  stats(): Promise<PdfBlobCacheStats>;
}

function normalizeDocumentId(documentId: string | null | undefined): string {
  return typeof documentId === "string" ? documentId.trim() : "";
}

function entrySize(entry: { size?: number; blob?: Blob }): number {
  const declared = Number(entry.size);
  if (Number.isFinite(declared) && declared > 0) return declared;
  return entry.blob && typeof entry.blob.size === "number" ? entry.blob.size : 0;
}

function entryRecency(
  entry: Pick<PdfBlobCacheEntry, "lastAccessed" | "savedAt">,
): number {
  const last = Number(entry.lastAccessed);
  if (Number.isFinite(last) && last > 0) return last;
  const saved = Number(entry.savedAt);
  return Number.isFinite(saved) && saved > 0 ? saved : 0;
}

/**
 * Pure LRU eviction planner. Returns the ids (oldest access first) that must
 * be removed so that `incomingSize` fits under `limitBytes` when replacing
 * `incomingDocumentId` (an existing entry with that id is overwritten, not
 * double-counted).
 */
export function planPdfCacheEvictions(
  entries: Array<
    Pick<PdfBlobCacheEntry, "documentId" | "size" | "lastAccessed" | "savedAt"> & {
      blob?: Blob;
    }
  >,
  incomingDocumentId: string,
  incomingSize: number,
  limitBytes = PDF_BLOB_CACHE_LIMIT_BYTES,
): string[] {
  const incoming = normalizeDocumentId(incomingDocumentId);
  const total = entries.reduce(
    (sum, entry) => sum + Math.max(0, entrySize(entry)),
    0,
  );
  const existing = entries.find((entry) => entry.documentId === incoming);
  const existingSize = existing ? Math.max(0, entrySize(existing)) : 0;
  const incomingBytes = Math.max(0, Number(incomingSize) || 0);
  let remaining = total - existingSize + incomingBytes;
  if (remaining <= limitBytes) return [];

  const candidates = entries
    .filter((entry) => entry.documentId !== incoming)
    .map((entry) => ({
      id: entry.documentId,
      size: Math.max(0, entrySize(entry)),
      recency: entryRecency(entry),
    }))
    .sort((left, right) => {
      if (left.recency !== right.recency) return left.recency - right.recency;
      return left.id.localeCompare(right.id);
    });

  const evictions: string[] = [];
  for (const candidate of candidates) {
    if (remaining <= limitBytes) break;
    evictions.push(candidate.id);
    remaining -= candidate.size;
  }
  return evictions;
}

function isUsableEntry(entry: PdfBlobCacheEntry | null | undefined): entry is PdfBlobCacheEntry {
  return Boolean(
    entry &&
      entry.blob &&
      typeof entry.blob.size === "number" &&
      entry.blob.size > 0 &&
      typeof entry.blob.arrayBuffer === "function",
  );
}

/**
 * Build a cache backed by an arbitrary `PdfBlobCacheStore`. The default
 * singleton below uses IndexedDB; tests inject an in-memory store.
 */
export function createPdfBlobCache(
  store: PdfBlobCacheStore,
  options: PdfBlobCacheOptions = {},
): PdfBlobCache {
  const limitBytes =
    Number.isFinite(options.limitBytes) && Number(options.limitBytes) > 0
      ? Number(options.limitBytes)
      : PDF_BLOB_CACHE_LIMIT_BYTES;
  const now = options.now ?? (() => Date.now());

  async function get(documentId: string): Promise<Blob | null> {
    const clean = normalizeDocumentId(documentId);
    if (!clean) return null;
    try {
      const entry = await store.get(clean);
      if (!isUsableEntry(entry)) return null;
      // Refresh LRU recency; a failure here must not hide the cached bytes.
      try {
        await store.put({
          ...entry,
          size: entry.blob.size,
          lastAccessed: now(),
        });
      } catch {
        // Ignore metadata refresh failures (e.g. quota is suddenly full).
      }
      return entry.blob;
    } catch {
      return null;
    }
  }

  async function save(documentId: string, blob: Blob): Promise<boolean> {
    const clean = normalizeDocumentId(documentId);
    if (!clean || !blob) return false;
    const size = Number(blob.size) || 0;
    if (size <= 0 || size > limitBytes) return false;

    const writeEntry = async (): Promise<void> => {
      const stamp = now();
      await store.put({
        documentId: clean,
        blob,
        size,
        savedAt: stamp,
        lastAccessed: stamp,
      });
    };

    try {
      const entries = await store.getAll();
      const evictions = planPdfCacheEvictions(entries, clean, size, limitBytes);
      for (const victim of evictions) {
        try {
          await store.delete(victim);
        } catch {
          // Keep trying the remaining victims / the write itself.
        }
      }
      await writeEntry();
      return true;
    } catch {
      // Likely a quota error: drop the oldest other entries and retry once.
      try {
        const entries = await store.getAll();
        const others = entries
          .filter((entry) => entry.documentId !== clean)
          .sort((left, right) => entryRecency(left) - entryRecency(right));
        for (const entry of others) {
          try {
            await store.delete(entry.documentId);
          } catch {
            // Best effort.
          }
        }
        await writeEntry();
        return true;
      } catch {
        // Quota/storage errors are swallowed: the reader still streams from the
        // network and caching simply stays unavailable.
        return false;
      }
    }
  }

  async function remove(documentId: string): Promise<void> {
    const clean = normalizeDocumentId(documentId);
    if (!clean) return;
    try {
      await store.delete(clean);
    } catch {
      // Best effort.
    }
  }

  async function clear(): Promise<void> {
    try {
      await store.clear();
    } catch {
      // Best effort.
    }
  }

  async function stats(): Promise<PdfBlobCacheStats> {
    try {
      const entries = await store.getAll();
      let totalBytes = 0;
      const documentIds: string[] = [];
      for (const entry of entries) {
        if (!entry || !entry.documentId) continue;
        totalBytes += Math.max(0, entrySize(entry));
        documentIds.push(entry.documentId);
      }
      return {
        count: documentIds.length,
        totalBytes,
        limitBytes,
        documentIds,
      };
    } catch {
      return { count: 0, totalBytes: 0, limitBytes, documentIds: [] };
    }
  }

  return { get, save, delete: remove, clear, stats };
}

// ---------------------------------------------------------------------------
// IndexedDB store
// ---------------------------------------------------------------------------

function openDatabase(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(PDF_BLOB_CACHE_DB, PDF_BLOB_CACHE_DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(PDF_BLOB_CACHE_STORE)) {
        database.createObjectStore(PDF_BLOB_CACHE_STORE, {
          keyPath: "documentId",
        });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => Promise<T> | T,
): Promise<T> {
  const database = await openDatabase();
  if (!database) throw new Error("IndexedDB is not available.");
  try {
    const transaction = database.transaction(PDF_BLOB_CACHE_STORE, mode);
    const done = transactionComplete(transaction);
    const store = transaction.objectStore(PDF_BLOB_CACHE_STORE);
    const result = await run(store);
    await done;
    return result;
  } finally {
    try {
      database.close();
    } catch {
      // Ignore close errors.
    }
  }
}

/** Standard browser IndexedDB store used by the default cache singleton. */
export function createIndexedDbPdfBlobStore(): PdfBlobCacheStore {
  return {
    async get(documentId: string): Promise<PdfBlobCacheEntry | null> {
      return withStore("readonly", async (store) => {
        const request = store.get(documentId) as IDBRequest<
          PdfBlobCacheEntry | undefined
        >;
        const entry = await requestResult(request);
        return entry ?? null;
      });
    },
    async getAll(): Promise<PdfBlobCacheEntry[]> {
      return withStore("readonly", async (store) => {
        const request = store.getAll() as IDBRequest<PdfBlobCacheEntry[]>;
        const entries = await requestResult(request);
        return Array.isArray(entries) ? entries : [];
      });
    },
    async put(entry: PdfBlobCacheEntry): Promise<void> {
      await withStore("readwrite", async (store) => {
        store.put(entry);
      });
    },
    async delete(documentId: string): Promise<void> {
      await withStore("readwrite", async (store) => {
        store.delete(documentId);
      });
    },
    async clear(): Promise<void> {
      await withStore("readwrite", async (store) => {
        store.clear();
      });
    },
  };
}

const defaultCache = createPdfBlobCache(createIndexedDbPdfBlobStore());

/** Read the raw cached PDF blob for `document.id`, or null when not cached. */
export function getPdfBlob(documentId: string): Promise<Blob | null> {
  return defaultCache.get(documentId);
}

/** Cache the raw PDF blob keyed strictly by `document.id` (LRU, quota-safe). */
export function savePdfBlob(documentId: string, blob: Blob): Promise<boolean> {
  return defaultCache.save(documentId, blob);
}

export function deletePdfBlob(documentId: string): Promise<void> {
  return defaultCache.delete(documentId);
}

export async function clearPdfBlobCache(): Promise<void> {
  await defaultCache.clear();
}

export function getPdfBlobCacheStats(): Promise<PdfBlobCacheStats> {
  return defaultCache.stats();
}

export async function getPdfBlobCacheSize(): Promise<number> {
  const stats = await defaultCache.stats();
  return stats.totalBytes;
}
