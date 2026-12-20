import { describe, expect, it } from "vitest";

import {
  CLAUSE_MAX_WORDS,
  CLAUSE_MIN_WORDS,
  countSpeechWords,
  normalizeSpeechText,
  splitIntoSpeechClauses,
} from "./speech-chunks";

/**
 * Kokoro clause chunking. Long single sentences are the usual cause of a
 * synthesis hang/timeout (one huge tensor) and of silent truncation (the
 * tokenizer caps ~510 tokens). These tests pin the two guarantees that matter:
 * no clause exceeds the bound, and no word is lost or duplicated.
 */
describe("normalizeSpeechText", () => {
  it("collapses whitespace and trims", () => {
    expect(normalizeSpeechText("  a   b\n\tc  ")).toBe("a b c");
    expect(normalizeSpeechText("")).toBe("");
  });
});

describe("countSpeechWords", () => {
  it("counts whitespace-separated words", () => {
    expect(countSpeechWords("one two three")).toBe(3);
    expect(countSpeechWords("")).toBe(0);
    expect(countSpeechWords("  spaced   out  ")).toBe(2);
  });
});

describe("splitIntoSpeechClauses", () => {
  it("returns nothing for empty input", () => {
    expect(splitIntoSpeechClauses("")).toEqual([]);
    expect(splitIntoSpeechClauses("   ")).toEqual([]);
  });

  it("keeps a short sentence whole", () => {
    expect(splitIntoSpeechClauses("This is a short sentence.")).toEqual([
      "This is a short sentence.",
    ]);
  });

  it("keeps each sentence whole when all are within the bound", () => {
    expect(splitIntoSpeechClauses("First one. Second one. Third.")).toEqual([
      "First one.",
      "Second one.",
      "Third.",
    ]);
  });

  it("never returns a clause longer than the bound", () => {
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`);
    const clauses = splitIntoSpeechClauses(words.join(" "), {
      maxWords: 20,
    });
    expect(clauses.length).toBeGreaterThan(1);
    for (const clause of clauses) {
      expect(countSpeechWords(clause)).toBeLessThanOrEqual(20);
    }
  });

  it("defaults to a 15–22 word target", () => {
    expect(CLAUSE_MIN_WORDS).toBe(15);
    expect(CLAUSE_MAX_WORDS).toBe(22);
    const words = Array.from({ length: 50 }, (_, i) => `w${i}`);
    for (const clause of splitIntoSpeechClauses(words.join(" "))) {
      expect(countSpeechWords(clause)).toBeLessThanOrEqual(CLAUSE_MAX_WORDS);
    }
  });

  it("splits one 44-word sentence into two balanced 22-word clauses", () => {
    const words = Array.from({ length: 44 }, () => "word");
    const clauses = splitIntoSpeechClauses(words.join(" "), { maxWords: 22 });
    expect(clauses).toHaveLength(2);
    expect(countSpeechWords(clauses[0])).toBe(22);
    expect(countSpeechWords(clauses[1])).toBe(22);
  });

  it("preserves every word exactly once (join reproduces the text)", () => {
    const text =
      "Alpha beta gamma. Delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau. Upsilon phi chi psi omega.";
    const clauses = splitIntoSpeechClauses(text, { maxWords: 10 });
    expect(clauses.join(" ")).toBe(normalizeSpeechText(text));
  });
});
