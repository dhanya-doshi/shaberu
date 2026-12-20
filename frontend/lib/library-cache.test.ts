import { describe, expect, it } from "vitest";

import { shouldPreserveCachedLibrary } from "./library-cache";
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
