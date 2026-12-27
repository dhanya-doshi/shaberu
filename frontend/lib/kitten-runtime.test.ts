import { describe, expect, it } from "vitest";

import {
  computeKittenNumThreads,
  detectKittenMobile,
  KITTEN_CLAUSE_MAX_WORDS,
  KITTEN_CLAUSE_MIN_WORDS,
  KITTEN_DESKTOP_THREAD_CAP,
  KITTEN_FIRST_CLAUSE_MAX_WORDS,
  KITTEN_FIRST_CLAUSE_MIN_WORDS,
  KITTEN_MOBILE_THREAD_CAP,
  KITTEN_PREFETCH_CLAUSES,
  KITTEN_THREAD_OPTIONS,
  parseKittenThreadPreference,
  splitKittenClauses,
} from "./kitten-runtime";

/**
 * KittenTTS WASM threading guarantees.
 *
 * ONNX Runtime Web can only use more than one WASM thread when the page is
 * cross-origin isolated (SharedArrayBuffer). Without isolation the old SDK
 * path silently ran a single thread regardless of hardware; these tests pin
 * the isolation gate and the mobile (2) / desktop (4) caps.
 */
describe("computeKittenNumThreads (isolation + caps)", () => {
  it("forces a single thread when the page is not cross-origin isolated", () => {
    // No SharedArrayBuffer => multi-threaded WASM workers cannot spawn.
    expect(
      computeKittenNumThreads({ isolated: false, hardwareConcurrency: 16 }),
    ).toBe(1);
    expect(
      computeKittenNumThreads({
        isolated: false,
        hardwareConcurrency: 8,
        mobile: false,
        preference: 4,
      }),
    ).toBe(1);
  });

  it("caps desktop threads at 4 even on high-core machines", () => {
    expect(KITTEN_DESKTOP_THREAD_CAP).toBe(4);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 16 }),
    ).toBe(4);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 4 }),
    ).toBe(4);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 3 }),
    ).toBe(3);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 1 }),
    ).toBe(1);
  });

  it("caps mobile threads at 2 regardless of core count", () => {
    expect(KITTEN_MOBILE_THREAD_CAP).toBe(2);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 8, mobile: true }),
    ).toBe(2);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 2, mobile: true }),
    ).toBe(2);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 1, mobile: true }),
    ).toBe(1);
  });

  it("honours an explicit 1/2/4 selector, clamped by cap and cores", () => {
    // Desktop: every selector fits the 4-thread cap.
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 8, preference: 1 }),
    ).toBe(1);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 8, preference: 2 }),
    ).toBe(2);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 8, preference: 4 }),
    ).toBe(4);
    // Mobile: a 4-thread request clamps down to the 2-thread cap.
    expect(
      computeKittenNumThreads({
        isolated: true,
        hardwareConcurrency: 8,
        mobile: true,
        preference: 4,
      }),
    ).toBe(2);
    // Cores always win: a 2-core phone asking for 4 gets 2.
    expect(
      computeKittenNumThreads({
        isolated: true,
        hardwareConcurrency: 2,
        mobile: true,
        preference: 4,
      }),
    ).toBe(2);
    // Unknown hardware concurrency falls back to the cap.
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: null }),
    ).toBe(4);
    expect(
      computeKittenNumThreads({ isolated: true, hardwareConcurrency: 0, mobile: true }),
    ).toBe(2);
  });

  it("exposes the compact Auto/1/2/4 selector options", () => {
    expect(KITTEN_THREAD_OPTIONS).toEqual(["auto", 1, 2, 4]);
  });
});

describe("parseKittenThreadPreference", () => {
  it("parses the persisted selector values", () => {
    expect(parseKittenThreadPreference(null)).toBe("auto");
    expect(parseKittenThreadPreference(undefined)).toBe("auto");
    expect(parseKittenThreadPreference("auto")).toBe("auto");
    expect(parseKittenThreadPreference("1")).toBe(1);
    expect(parseKittenThreadPreference("2")).toBe(2);
    expect(parseKittenThreadPreference("4")).toBe(4);
  });

  it("falls back to auto for anything else", () => {
    expect(parseKittenThreadPreference("3")).toBe("auto");
    expect(parseKittenThreadPreference("8")).toBe("auto");
    expect(parseKittenThreadPreference("bogus")).toBe("auto");
    expect(parseKittenThreadPreference("")).toBe("auto");
  });
});

describe("detectKittenMobile", () => {
  it("detects phones and tablets from the user agent", () => {
    expect(
      detectKittenMobile({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)" }),
    ).toBe(true);
    expect(
      detectKittenMobile({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)" }),
    ).toBe(true);
    expect(detectKittenMobile({ userAgent: "Mozilla/5.0 (iPad)" })).toBe(true);
  });

  it("detects touch-enabled Macs (iPad-style Safari) via maxTouchPoints", () => {
    expect(
      detectKittenMobile({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
        maxTouchPoints: 5,
      }),
    ).toBe(true);
  });

  it("keeps desktops on the 4-thread cap", () => {
    expect(
      detectKittenMobile({
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
      }),
    ).toBe(false);
    expect(detectKittenMobile(null)).toBe(false);
    expect(detectKittenMobile(undefined)).toBe(false);
  });
});

/**
 * Two-tier clause splitting (Batch 13): the first clause after Play/Seek is
 * deliberately short (4–7 words) so the first neural audio arrives quickly,
 * and prefetched follow-ups widen to 12–16 words so the worker needs fewer
 * inference calls. Each clause stays small enough for the rolling pre-buffer.
 */
describe("splitKittenClauses", () => {
  it("leaves short sentences as a single clause", () => {
    expect(splitKittenClauses("Hello there.")).toEqual(["Hello there."]);
    expect(splitKittenClauses("")).toEqual([]);
    expect(splitKittenClauses("   ")).toEqual([]);
    const words = Array.from({ length: KITTEN_CLAUSE_MAX_WORDS }, (_, i) => `w${i}`);
    expect(splitKittenClauses(words.join(" "))).toHaveLength(1);
  });

  it("splits long sentences into speech-sized clauses", () => {
    const long =
      "the quick brown fox jumps over the lazy dog, and then it runs away quickly " +
      "because the hunter is approaching from the other side of the forest tonight";
    const clauses = splitKittenClauses(long);
    expect(clauses.length).toBeGreaterThan(1);
    for (const clause of clauses) {
      // Every clause stays within the synthesis budget (a tiny tail merge is
      // allowed to overshoot by two words at most).
      expect(clause.split(" ").length).toBeLessThanOrEqual(KITTEN_CLAUSE_MAX_WORDS + 2);
    }
    // No words are dropped or reordered.
    expect(clauses.join(" ")).toBe(long.replace(/\s+/g, " "));
  });

  it("uses a short 4–7 word first clause for a fast start", () => {
    const long =
      "the quick brown fox jumps over the lazy dog and then it runs away quickly " +
      "because the hunter is approaching from the other side of the forest tonight";
    const clauses = splitKittenClauses(long);
    expect(clauses.length).toBeGreaterThan(1);
    const firstWords = clauses[0].split(" ").length;
    expect(firstWords).toBeGreaterThanOrEqual(KITTEN_FIRST_CLAUSE_MIN_WORDS);
    expect(firstWords).toBeLessThanOrEqual(KITTEN_FIRST_CLAUSE_MAX_WORDS);
  });

  it("widens prefetched follow-up clauses to 12–16 words", () => {
    const long =
      "the quick brown fox jumps over the lazy dog, and then it runs away quickly " +
      "because the hunter is approaching from the other side of the forest tonight " +
      "while the trees are shaking in the cold winter wind and the snow begins to fall";
    const clauses = splitKittenClauses(long);
    expect(clauses.length).toBeGreaterThanOrEqual(2);
    for (const clause of clauses.slice(1)) {
      const words = clause.split(" ").length;
      // Follow-ups target the 12–16 window (tiny-tail merges may overshoot
      // by at most two words).
      expect(words).toBeGreaterThanOrEqual(KITTEN_CLAUSE_MIN_WORDS - 2);
      expect(words).toBeLessThanOrEqual(KITTEN_CLAUSE_MAX_WORDS + 2);
    }
  });

  it("prefers punctuation boundaries for clause breaks", () => {
    // The comma sits inside the short first-clause window, so the first
    // clause breaks on it.
    const text =
      "alpha beta gamma delta epsilon zeta, eta theta iota kappa lambda mu nu " +
      "xi omicron pi rho sigma tau upsilon phi chi psi omega";
    const clauses = splitKittenClauses(text);
    expect(clauses.length).toBeGreaterThan(1);
    expect(clauses[0].endsWith(",")).toBe(true);
  });

  it("keeps a small pre-buffer window of clauses", () => {
    expect(KITTEN_PREFETCH_CLAUSES).toBe(3);
  });
});