import { describe, expect, it } from "vitest";

import {
  clearReadingMode,
  getReadingMode,
  isReadingMode,
  READING_MODES_STORAGE_KEY,
  setReadingMode,
  type ReadingModeStorage,
} from "./reading-modes";

class MemoryStorage implements ReadingModeStorage {
  values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

describe("reading modes", () => {
  it("validates mode values", () => {
    expect(isReadingMode("fiction")).toBe(true);
    expect(isReadingMode("nonfiction")).toBe(true);
    expect(isReadingMode("poetry")).toBe(false);
    expect(isReadingMode(null)).toBe(false);
  });

  it("persists, reads, and clears modes per document", () => {
    const storage = new MemoryStorage();
    expect(getReadingMode("doc-1", storage)).toBeNull();

    setReadingMode("doc-1", "fiction", storage);
    setReadingMode("doc-2", "nonfiction", storage);
    expect(getReadingMode("doc-1", storage)).toBe("fiction");
    expect(getReadingMode("doc-2", storage)).toBe("nonfiction");

    const raw = JSON.parse(
      storage.getItem(READING_MODES_STORAGE_KEY) ?? "{}",
    ) as Record<string, string>;
    expect(raw).toEqual({ "doc-1": "fiction", "doc-2": "nonfiction" });

    clearReadingMode("doc-1", storage);
    expect(getReadingMode("doc-1", storage)).toBeNull();
    expect(getReadingMode("doc-2", storage)).toBe("nonfiction");
  });

  it("ignores invalid ids, modes, and corrupt storage", () => {
    const storage = new MemoryStorage();
    setReadingMode("  ", "fiction", storage);
    setReadingMode("doc-3", "poetry" as never, storage);
    expect(storage.values.size).toBe(0);

    storage.setItem(READING_MODES_STORAGE_KEY, "{not json");
    expect(getReadingMode("doc-3", storage)).toBeNull();

    storage.setItem(
      READING_MODES_STORAGE_KEY,
      JSON.stringify({ "doc-4": "fiction", broken: 42 }),
    );
    expect(getReadingMode("doc-4", storage)).toBe("fiction");
    expect(getReadingMode("broken", storage)).toBeNull();
  });
});
