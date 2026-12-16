import { describe, expect, it } from "vitest";

import {
  estimateSentenceDurationMs,
  findActiveWordIndex,
  makeProportionalWordBoundaries,
  normalizeWordBoundaries,
  resolveWordStartMs,
  sliceSegmentsForWord,
  splitWordTokens,
  tokenizeSentence,
} from "./words";

describe("word timing helpers", () => {
  it("tokenizes while preserving exact sentence characters", () => {
    const sentence = "Hello, brave world!";
    const parts = tokenizeSentence(sentence);
    expect(parts.map((part) => part.text).join("")).toBe(sentence);
    expect(
      parts
        .filter((part) => part.type === "word")
        .map((part) => part.wordIndex),
    ).toEqual([0, 1, 2]);
    expect(splitWordTokens("  one\ttwo\nthree ")).toEqual([
      "one",
      "two",
      "three",
    ]);
  });

  it("builds proportional timings when events are unavailable", () => {
    const fallback = makeProportionalWordBoundaries("Hi wonderful", 2_000);
    expect(fallback.map((word) => word.text)).toEqual(["Hi", "wonderful"]);
    expect(fallback[0].offset_ms).toBe(0);
    expect(fallback[1].offset_ms).toBe(fallback[0].duration_ms);
    expect(fallback[1].duration_ms).toBeGreaterThan(fallback[0].duration_ms);
    const last = fallback[fallback.length - 1];
    expect(last.offset_ms + last.duration_ms).toBe(2_000);
    expect(estimateSentenceDurationMs("Hi")).toBeGreaterThanOrEqual(240);
  });

  it("normalizes provider boundaries and falls back on mismatch", () => {
    const normalized = normalizeWordBoundaries("Hello brave world", [
      { text: "Hello", offset_ms: 100, duration_ms: 200 },
      { text: "brave", offset_ms: 300, duration_ms: 250 },
      { text: "world", offset_ms: 550, duration_ms: 300 },
    ]);
    expect(normalized).toHaveLength(3);
    expect(normalized[1].offset_ms).toBe(300);

    const fallback = normalizeWordBoundaries(
      "one two",
      [{ text: "one", offset_ms: 0, duration_ms: 100 }],
      1_000,
    );
    expect(fallback.map((word) => word.text)).toEqual(["one", "two"]);
    expect(fallback[1].offset_ms + fallback[1].duration_ms).toBe(1_000);
  });

  it("finds the active word and resolves a word start offset", () => {
    const boundaries = [
      { text: "one", offset_ms: 0, duration_ms: 300 },
      { text: "two", offset_ms: 300, duration_ms: 300 },
      { text: "three", offset_ms: 600, duration_ms: 400 },
    ];
    expect(findActiveWordIndex(boundaries, -1)).toBe(-1);
    expect(findActiveWordIndex(boundaries, 0)).toBe(0);
    expect(findActiveWordIndex(boundaries, 299)).toBe(0);
    expect(findActiveWordIndex(boundaries, 300)).toBe(1);
    expect(findActiveWordIndex(boundaries, 900)).toBe(2);
    expect(resolveWordStartMs(boundaries, 2, "one two three")).toBe(600);
    expect(resolveWordStartMs([], 1, "one two", 1_000)).toBe(500);
  });

  it("keeps saved highlight and search segments inside a word", () => {
    const sentence = "Hello world";
    const segments = [
      { text: "Hello ", color: null, match: false },
      { text: "wor", color: null, match: true },
      { text: "ld", color: "yellow", match: false },
    ];
    expect(sliceSegmentsForWord(sentence, 0, 5, segments)).toEqual([
      { text: "Hello", color: null, match: false },
    ]);
    expect(sliceSegmentsForWord(sentence, 6, 11, segments)).toEqual([
      { text: "wor", color: null, match: true },
      { text: "ld", color: "yellow", match: false },
    ]);
  });
});
