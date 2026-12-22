import { describe, expect, it } from "vitest";

import {
  clearLibraryCache,
  LIBRARY_CACHE_KEY,
  readLibraryCache,
  shouldPreserveCachedLibrary,
  writeLibraryCache,
} from "./library-cache";
import type { DocumentSummary } from "./types";

function doc(id: string): DocumentSummary {
  return {
    id,
    title: id,
    source_type: "pdf",
    source_url: null,
    total_pages: 1,
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

/**
 * The "documents disappeared on reload" guard. An empty/failed server response
 * must never wipe a populated local cache, but a genuinely empty library still
 * persists as empty and real deletes are unaffected.
 */
describe("shouldPreserveCachedLibrary", () => {
  it("preserves a populated cache when an empty response arrives", () => {
    expect(shouldPreserveCachedLibrary([], [doc("a"), doc("b")])).toBe(true);
  });

  it("does not preserve when the incoming list is non-empty", () => {
    expect(shouldPreserveCachedLibrary([doc("c")], [doc("a")])).toBe(false);
  });

  it("does not preserve when there is no cached library", () => {
    expect(shouldPreserveCachedLibrary([], null)).toBe(false);
    expect(shouldPreserveCachedLibrary([], [])).toBe(false);
  });

  it("preserves even a single cached document against an empty response", () => {
    expect(shouldPreserveCachedLibrary([], [doc("only")])).toBe(true);
  });
});

/**
 * The sign-out / account-switch guard. ``clearLibraryCache`` must remove the
 * persisted library key so a previous account's shelf can never be re-painted
 * from cache (or preserved by the empty-response guard above) after identity
 * changes. ``AuthProvider`` calls it on explicit sign-out and on any
 * ``SIGNED_OUT`` event, including sign-outs that happen in another tab.
 */
describe("clearLibraryCache", () => {
  function withStorageStub(run: (store: Map<string, string>) => void): void {
    const store = new Map<string, string>();
    const windowStub = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    };
    (globalThis as { window?: unknown }).window = windowStub;
    try {
      run(store);
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  }

  it("removes the cached library key so the next paint refetches", () => {
    withStorageStub((store) => {
      writeLibraryCache([doc("a"), doc("b")]);
      expect(store.has(LIBRARY_CACHE_KEY)).toBe(true);
      expect(readLibraryCache()?.length).toBe(2);

      clearLibraryCache();

      expect(store.has(LIBRARY_CACHE_KEY)).toBe(false);
      expect(readLibraryCache()).toBeNull();
    });
  });

  it("leaves per-document page caches untouched", () => {
    withStorageStub((store) => {
      writeLibraryCache([doc("a")]);
      store.set(
        "shaberu_document_cache.a",
        JSON.stringify({
          version: 1,
          id: "a",
          source_type: "pdf",
          pages: [{ page: 1, text: "hello" }],
          cachedAt: "2026-01-01T00:00:00.000Z",
        }),
      );

      clearLibraryCache();

      expect(store.has(LIBRARY_CACHE_KEY)).toBe(false);
      expect(store.has("shaberu_document_cache.a")).toBe(true);
    });
  });

  it("is a safe no-op when storage is unavailable (SSR / private mode)", () => {
    // No window stub: typeof window === "undefined" must not throw.
    expect(() => clearLibraryCache()).not.toThrow();
  });
});
