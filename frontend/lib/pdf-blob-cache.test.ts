import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearPdfBlobCache,
  createPdfBlobCache,
  deletePdfBlob,
  getPdfBlob,
  getPdfBlobCacheStats,
  PDF_BLOB_CACHE_LIMIT_BYTES,
  planPdfCacheEvictions,
  savePdfBlob,
  type PdfBlobCacheEntry,
  type PdfBlobCacheStore,
} from "./pdf-blob-cache";

/**
 * Batch 12 offline PDF cache: raw PDF blobs are stored in IndexedDB keyed
 * strictly by document.id, bounded by an LRU size cap, and every storage edge
 * (missing IndexedDB, quota errors) fails silently so reading still works.
 */

function pdfBlob(label: string, bytes = 40): Blob {
  const base = label.repeat(Math.ceil(bytes / Math.max(label.length, 1)));
  return new Blob([base.slice(0, bytes)], { type: "application/pdf" });
}

function makeMemoryStore() {
  const entries = new Map<string, PdfBlobCacheEntry>();
  let failPuts = 0;
  const store: PdfBlobCacheStore = {
    async get(documentId) {
      return entries.get(documentId) ?? null;
    },
    async getAll() {
      return [...entries.values()];
    },
    async put(entry) {
      if (failPuts > 0) {
        if (failPuts !== Number.POSITIVE_INFINITY) failPuts -= 1;
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      entries.set(entry.documentId, entry);
    },
    async delete(documentId) {
      entries.delete(documentId);
    },
    async clear() {
      entries.clear();
    },
  };
  return {
    entries,
    store,
    failNextPuts(count = 1) {
      failPuts = count;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("planPdfCacheEvictions", () => {
  it("evicts oldest-accessed entries first until the incoming blob fits", () => {
    const entries = [
      { documentId: "a", size: 40, savedAt: 1, lastAccessed: 10 },
      { documentId: "b", size: 40, savedAt: 2, lastAccessed: 30 },
      { documentId: "c", size: 40, savedAt: 3, lastAccessed: 20 },
    ];
    // Total 120; incoming 40 -> need to free 60 -> evict a (10) then c (20).
    expect(planPdfCacheEvictions(entries, "d", 40, 100)).toEqual(["a", "c"]);
  });

  it("does not count an overwritten document twice", () => {
    const entries = [
      { documentId: "a", size: 80, savedAt: 1, lastAccessed: 1 },
      { documentId: "b", size: 15, savedAt: 2, lastAccessed: 2 },
    ];
    // Replacing a (80) with a new 85 keeps total 100 -> nothing evicted.
    expect(planPdfCacheEvictions(entries, "a", 85, 100)).toEqual([]);
  });
});

describe("createPdfBlobCache (IndexedDB contract)", () => {
  it("stores and reads raw PDF blobs keyed strictly by document.id", async () => {
    const memory = makeMemoryStore();
    const cache = createPdfBlobCache(memory.store);
    const first = pdfBlob("A", 64);
    const second = pdfBlob("B", 32);

    expect(await cache.save("doc-1", first)).toBe(true);
    expect(await cache.save("doc-2", second)).toBe(true);

    expect(await cache.get("doc-1")).toBe(first);
    expect(await cache.get("doc-2")).toBe(second);
    expect(await cache.get("doc-3")).toBeNull();
    expect(memory.entries.get("doc-1")?.blob.type).toBe("application/pdf");
  });

  it("evicts least-recently-used blobs first when the size cap is exceeded", async () => {
    let clock = 1_000;
    const memory = makeMemoryStore();
    const cache = createPdfBlobCache(memory.store, {
      limitBytes: 100,
      now: () => clock,
    });

    expect(await cache.save("a", pdfBlob("a", 40))).toBe(true);
    clock += 10;
    expect(await cache.save("b", pdfBlob("b", 40))).toBe(true);
    clock += 10;
    // Touch "a" so "b" becomes the oldest-accessed entry.
    expect(await cache.get("a")).not.toBeNull();
    clock += 10;
    expect(await cache.save("c", pdfBlob("c", 40))).toBe(true);

    expect(await cache.get("b")).toBeNull();
    expect(await cache.get("a")).not.toBeNull();
    expect(await cache.get("c")).not.toBeNull();
    const stats = await cache.stats();
    expect(stats.count).toBe(2);
    expect(stats.totalBytes).toBe(80);
    expect(stats.limitBytes).toBe(100);
    expect(stats.documentIds.sort()).toEqual(["a", "c"]);
  });

  it("refuses blobs larger than the cache limit without evicting anything", async () => {
    const memory = makeMemoryStore();
    const cache = createPdfBlobCache(memory.store, { limitBytes: 100 });
    expect(await cache.save("small", pdfBlob("s", 60))).toBe(true);
    expect(await cache.save("huge", pdfBlob("h", 101))).toBe(false);
    expect(await cache.get("small")).not.toBeNull();
    expect(await cache.get("huge")).toBeNull();
  });

  it("swallows quota errors and still returns false instead of throwing", async () => {
    const memory = makeMemoryStore();
    const cache = createPdfBlobCache(memory.store);
    memory.failNextPuts(Number.POSITIVE_INFINITY);

    await expect(cache.save("doc-quota", pdfBlob("q", 20))).resolves.toBe(false);
    await expect(cache.get("doc-quota")).resolves.toBeNull();
  });

  it("recovers from a one-off quota error by evicting older entries", async () => {
    let clock = 1_000;
    const memory = makeMemoryStore();
    const cache = createPdfBlobCache(memory.store, { now: () => clock++ });
    expect(await cache.save("old", pdfBlob("o", 20))).toBe(true);

    memory.failNextPuts(1);
    expect(await cache.save("new", pdfBlob("n", 20))).toBe(true);
    expect(await cache.get("new")).not.toBeNull();
  });

  it("deletes one document, clears all, and reports stats", async () => {
    const memory = makeMemoryStore();
    const cache = createPdfBlobCache(memory.store);
    await cache.save("one", pdfBlob("1", 12));
    await cache.save("two", pdfBlob("2", 18));

    await cache.delete("one");
    expect(await cache.get("one")).toBeNull();
    expect((await cache.stats()).count).toBe(1);

    await cache.clear();
    const stats = await cache.stats();
    expect(stats).toEqual({
      count: 0,
      totalBytes: 0,
      limitBytes: PDF_BLOB_CACHE_LIMIT_BYTES,
      documentIds: [],
    });
  });
});

describe("default cache without IndexedDB", () => {
  it("is safe in non-browser/private-mode environments", async () => {
    vi.stubGlobal("indexedDB", undefined);
    await expect(getPdfBlob("doc-1")).resolves.toBeNull();
    await expect(savePdfBlob("doc-1", pdfBlob("x", 10))).resolves.toBe(false);
    await expect(deletePdfBlob("doc-1")).resolves.toBeUndefined();
    await expect(clearPdfBlobCache()).resolves.toBeUndefined();
    const stats = await getPdfBlobCacheStats();
    expect(stats.count).toBe(0);
    expect(stats.totalBytes).toBe(0);
  });
});
