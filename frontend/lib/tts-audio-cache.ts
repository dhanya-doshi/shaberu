/**
 * Speed-agnostic IndexedDB cache for rendered neural audio (Batch 13).
 *
 * KittenTTS clauses/sentences are rendered once at 24 kHz and stored as WAV
 * blobs keyed by `(voiceId, modelVersion, normalizedTextHash)`. The key
 * deliberately contains NO `playbackSpeed`: speed is applied exactly once at
 * playback time by the pitch-preserving `HTMLAudioElement.playbackRate`, so
 * one cached render serves every speed setting forever.
 *
 * The cache is LRU-bounded to ~60 MB (oldest-accessed entries evicted first)
 * and every operation is quota-error safe: caching is best-effort and must
 * never break reading. Mirrors `pdf-blob-cache.ts`'s injectable-store pattern
 * so tests run without IndexedDB.
 */

export const TTS_AUDIO_CACHE_DB = "shaberu-tts-audio";
export const TTS_AUDIO_CACHE_STORE = "clauses";
export const TTS_AUDIO_CACHE_DB_VERSION = 1;
/** ~60 MB LRU ceiling (a 24 kHz mono WAV is ~48 KB/second of speech). */
export const TTS_AUDIO_CACHE_LIMIT_BYTES = 60 * 1024 * 1024;

export interface TtsAudioCacheEntry {
  /** `(voiceId, modelVersion, normalizedTextHash)` composite key. */
  key: string;
  /** Rendered 24 kHz mono WAV blob (speed never applied). */
  blob: Blob;
  size: number;
  savedAt: number;
  lastAccessed: number;
  /** Diagnostics only — never part of the cache key. */
  meta?: { voiceId?: string; modelVersion?: string; sampleRate?: number };
}

export interface TtsAudioCacheStats {
  count: number;
  totalBytes: number;
  limitBytes: number;
  keys: string[];
}

export interface TtsAudioCacheStore {
  get(key: string): Promise<TtsAudioCacheEntry | null>;
  getAll(): Promise<TtsAudioCacheEntry[]>;
  put(entry: TtsAudioCacheEntry): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

export interface TtsAudioCacheOptions {
  limitBytes?: number;
  now?: () => number;
}

export interface TtsAudioCache {
  get(input: TtsAudioCacheKeyInput): Promise<Blob | null>;
  save(input: TtsAudioCacheKeyInput, blob: Blob): Promise<boolean>;
  delete(input: TtsAudioCacheKeyInput): Promise<void>;
  clear(): Promise<void>;
  stats(): Promise<TtsAudioCacheStats>;
}

/**
 * The cache key input. NOTE: there is intentionally no `playbackSpeed`
 * field — a render cached at one speed is reused at every other speed.
 */
export interface TtsAudioCacheKeyInput {
  voiceId: string;
  modelVersion: string;
  /** Raw sentence/clause text; normalized + hashed internally. */
  text: string;
}

function normalizeTextKeyPart(value: string): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Stable 32-bit FNV-1a hash of the normalized text, rendered as 8 hex
 * characters. Two texts that differ only in punctuation/whitespace/case
 * share one cache entry; the hash keeps IndexedDB keys compact.
 */
export function hashNormalizedTtsText(text: string): string {
  const normalized = normalizeTextKeyPart(text);
  let hash = 0x811c9dc5;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Build the composite cache key `(voiceId, modelVersion, normalizedTextHash)`.
 * Speed is never an input: changing the playback rate must never invalidate
 * (or bypass) a cached render.
 */
export function buildTtsAudioKey(input: TtsAudioCacheKeyInput): string {
  const voiceId = String(input?.voiceId ?? "").trim();
  const modelVersion = String(input?.modelVersion ?? "").trim();
  const textHash = hashNormalizedTtsText(String(input?.text ?? ""));
  return `${voiceId}\u0000${modelVersion}\u0000${textHash}`;
}

function entrySize(entry: { size?: number; blob?: Blob }): number {
  const declared = Number(entry.size);
  if (Number.isFinite(declared) && declared > 0) return declared;
  return entry.blob && typeof entry.blob.size === "number" ? entry.blob.size : 0;
}

function entryRecency(
  entry: Pick<TtsAudioCacheEntry, "lastAccessed" | "savedAt">,
): number {
  const last = Number(entry.lastAccessed);
  if (Number.isFinite(last) && last > 0) return last;
  const saved = Number(entry.savedAt);
  return Number.isFinite(saved) && saved > 0 ? saved : 0;
}

/**
 * Pure LRU eviction planner. Returns the keys (oldest access first) that must
 * be removed so `incomingSize` fits under `limitBytes` when replacing
 * `incomingKey` (an existing entry with that key is overwritten, not
 * double-counted).
 */
export function planTtsCacheEvictions(
  entries: Array<
    Pick<TtsAudioCacheEntry, "key" | "size" | "lastAccessed" | "savedAt"> & {
      blob?: Blob;
    }
  >,
  incomingKey: string,
  incomingSize: number,
  limitBytes = TTS_AUDIO_CACHE_LIMIT_BYTES,
): string[] {
  const total = entries.reduce(
    (sum, entry) => sum + Math.max(0, entrySize(entry)),
    0,
  );
  const existing = entries.find((entry) => entry.key === incomingKey);
  const existingSize = existing ? Math.max(0, entrySize(existing)) : 0;
  const incomingBytes = Math.max(0, Number(incomingSize) || 0);
  let remaining = total - existingSize + incomingBytes;
  if (remaining <= limitBytes) return [];

  const candidates = entries
    .filter((entry) => entry.key !== incomingKey)
    .map((entry) => ({
      key: entry.key,
      size: Math.max(0, entrySize(entry)),
      recency: entryRecency(entry),
    }))
    .sort((left, right) => {
      if (left.recency !== right.recency) return left.recency - right.recency;
      return left.key.localeCompare(right.key);
    });

  const evictions: string[] = [];
  for (const candidate of candidates) {
    if (remaining <= limitBytes) break;
    evictions.push(candidate.key);
    remaining -= candidate.size;
  }
  return evictions;
}

function isUsableEntry(
  entry: TtsAudioCacheEntry | null | undefined,
): entry is TtsAudioCacheEntry {
  return Boolean(
    entry &&
      entry.blob &&
      typeof entry.blob.size === "number" &&
      entry.blob.size > 0 &&
      typeof entry.blob.arrayBuffer === "function",
  );
}

/**
 * Build a cache backed by an arbitrary `TtsAudioCacheStore`. The default
 * singleton below uses IndexedDB; tests inject an in-memory store.
 */
export function createTtsAudioCache(
  store: TtsAudioCacheStore,
  options: TtsAudioCacheOptions = {},
): TtsAudioCache {
  const limitBytes =
    Number.isFinite(options.limitBytes) && Number(options.limitBytes) > 0
      ? Number(options.limitBytes)
      : TTS_AUDIO_CACHE_LIMIT_BYTES;
  const now = options.now ?? (() => Date.now());

  async function get(input: TtsAudioCacheKeyInput): Promise<Blob | null> {
    const key = buildTtsAudioKey(input);
    if (!key) return null;
    try {
      const entry = await store.get(key);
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

  async function save(
    input: TtsAudioCacheKeyInput,
    blob: Blob,
  ): Promise<boolean> {
    const key = buildTtsAudioKey(input);
    if (!key || !blob) return false;
    const size = Number(blob.size) || 0;
    if (size <= 0 || size > limitBytes) return false;

    const writeEntry = async (): Promise<void> => {
      const stamp = now();
      await store.put({
        key,
        blob,
        size,
        savedAt: stamp,
        lastAccessed: stamp,
        meta: {
          voiceId: String(input?.voiceId ?? ""),
          modelVersion: String(input?.modelVersion ?? ""),
        },
      });
    };

    try {
      const entries = await store.getAll();
      const evictions = planTtsCacheEvictions(
        entries,
        key,
        size,
        limitBytes,
      );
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
          .filter((entry) => entry.key !== key)
          .sort((left, right) => entryRecency(left) - entryRecency(right));
        for (const entry of others) {
          try {
            await store.delete(entry.key);
          } catch {
            // Best effort.
          }
        }
        await writeEntry();
        return true;
      } catch {
        // Quota/storage errors are swallowed: playback still synthesizes
        // fresh audio and caching simply stays unavailable.
        return false;
      }
    }
  }

  async function remove(input: TtsAudioCacheKeyInput): Promise<void> {
    const key = buildTtsAudioKey(input);
    if (!key) return;
    try {
      await store.delete(key);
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

  async function stats(): Promise<TtsAudioCacheStats> {
    try {
      const entries = await store.getAll();
      let totalBytes = 0;
      const keys: string[] = [];
      for (const entry of entries) {
        if (!entry || !entry.key) continue;
        totalBytes += Math.max(0, entrySize(entry));
        keys.push(entry.key);
      }
      return { count: keys.length, totalBytes, limitBytes, keys };
    } catch {
      return { count: 0, totalBytes: 0, limitBytes, keys: [] };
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
      request = indexedDB.open(TTS_AUDIO_CACHE_DB, TTS_AUDIO_CACHE_DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(TTS_AUDIO_CACHE_STORE)) {
        database.createObjectStore(TTS_AUDIO_CACHE_STORE, { keyPath: "key" });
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
    const transaction = database.transaction(TTS_AUDIO_CACHE_STORE, mode);
    const done = transactionComplete(transaction);
    const store = transaction.objectStore(TTS_AUDIO_CACHE_STORE);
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
export function createIndexedDbTtsAudioStore(): TtsAudioCacheStore {
  return {
    async get(key: string): Promise<TtsAudioCacheEntry | null> {
      return withStore("readonly", async (store) => {
        const request = store.get(key) as IDBRequest<
          TtsAudioCacheEntry | undefined
        >;
        const entry = await requestResult(request);
        return entry ?? null;
      });
    },
    async getAll(): Promise<TtsAudioCacheEntry[]> {
      return withStore("readonly", async (store) => {
        const request = store.getAll() as IDBRequest<TtsAudioCacheEntry[]>;
        const entries = await requestResult(request);
        return Array.isArray(entries) ? entries : [];
      });
    },
    async put(entry: TtsAudioCacheEntry): Promise<void> {
      await withStore("readwrite", async (store) => {
        store.put(entry);
      });
    },
    async delete(key: string): Promise<void> {
      await withStore("readwrite", async (store) => {
        store.delete(key);
      });
    },
    async clear(): Promise<void> {
      await withStore("readwrite", async (store) => {
        store.clear();
      });
    },
  };
}

const defaultCache = createTtsAudioCache(createIndexedDbTtsAudioStore());

/** Read a cached render for `(voiceId, modelVersion, text)`, or null. */
export function getTtsAudioBlob(input: TtsAudioCacheKeyInput): Promise<Blob | null> {
  return defaultCache.get(input);
}

/** Cache a rendered WAV blob under the speed-agnostic key (LRU, quota-safe). */
export function saveTtsAudioBlob(
  input: TtsAudioCacheKeyInput,
  blob: Blob,
): Promise<boolean> {
  return defaultCache.save(input, blob);
}

export function deleteTtsAudioBlob(input: TtsAudioCacheKeyInput): Promise<void> {
  return defaultCache.delete(input);
}

export async function clearTtsAudioCache(): Promise<void> {
  await defaultCache.clear();
}

export function getTtsAudioCacheStats(): Promise<TtsAudioCacheStats> {
  return defaultCache.stats();
}

export async function getTtsAudioCacheSize(): Promise<number> {
  const stats = await defaultCache.stats();
  return stats.totalBytes;
}