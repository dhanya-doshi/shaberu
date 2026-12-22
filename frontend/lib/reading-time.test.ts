import { describe, expect, it } from "vitest";

import { applyAutoSkip } from "./annotations";
import {
  BASE_READING_WPM,
  computeReadingTimeline,
  countReadableWords,
  durationSecondsFromWords,
  elapsedSecondsForPosition,
  formatReadingClock,
  fractionForPosition,
  positionForFraction,
  readingClockLabels,
  secondsForWords,
} from "./reading-time";
import type { PlaybackPageSentences } from "./playback";

const SAMPLE_PAGES = [
  { page: 1, sentences: ["One two three four five.", "Six seven eight nine ten."] },
  {
    page: 2,
    sentences: [
      "Alpha beta gamma delta epsilon zeta eta theta.",
      "",
      "Iota kappa lambda mu.",
    ],
  },
];

describe("reading-time word counting", () => {
  it("counts Latin and Devanagari tokens, contractions, and per-CJK characters", () => {
    expect(countReadableWords("Hello, brave new world!")).toBe(4);
    expect(countReadableWords("don't stop-believing now")).toBe(4);
    expect(countReadableWords("")).toBe(0);
    expect(countReadableWords("   ...   ")).toBe(0);
    expect(countReadableWords("नमस्ते दुनिया")).toBe(2);
    // CJK has no spaces: each character is one spoken token.
    expect(countReadableWords("日本語")).toBe(3);
    expect(countReadableWords("Hello 世界")).toBe(3);
  });

  it("strips markdown before counting", () => {
    expect(countReadableWords("**bold** and _italic_")).toBe(3);
  });
});

describe("reading-time speed scaling", () => {
  it("derives total duration from words at the base pace", () => {
    expect(BASE_READING_WPM).toBe(170);
    expect(secondsForWords(170, 1)).toBe(60);
    expect(durationSecondsFromWords(340, 1)).toBe(120);
  });

  it("scales duration inversely with playback speed", () => {
    const normal = computeReadingTimeline(SAMPLE_PAGES, { speed: 1 });
    const fast = computeReadingTimeline(SAMPLE_PAGES, { speed: 2 });
    const faster = computeReadingTimeline(SAMPLE_PAGES, { speed: 1.5 });
    const slow = computeReadingTimeline(SAMPLE_PAGES, { speed: 0.5 });

    expect(normal.speed).toBe(1);
    expect(fast.totalSeconds).toBeCloseTo(normal.totalSeconds / 2, 6);
    expect(faster.totalSeconds).toBeCloseTo((normal.totalSeconds * 2) / 3, 6);
    expect(slow.totalSeconds).toBeCloseTo(normal.totalSeconds * 2, 6);
    // Word count is speed-independent.
    expect(fast.totalWords).toBe(normal.totalWords);
    expect(normal.pages[1].startSeconds).toBeCloseTo(normal.pages[0].endSeconds, 6);
  });

  it("clamps invalid speeds instead of producing NaN/negative timings", () => {
    const safe = computeReadingTimeline(SAMPLE_PAGES, { speed: Number.NaN });
    expect(safe.speed).toBe(1);
    expect(Number.isFinite(safe.totalSeconds)).toBe(true);

    const tooFast = computeReadingTimeline(SAMPLE_PAGES, { speed: 99 });
    expect(tooFast.speed).toBe(3);
    const tooSlow = computeReadingTimeline(SAMPLE_PAGES, { speed: 0.01 });
    expect(tooSlow.speed).toBe(0.5);
  });

  it("recomputes instantly when speed changes without touching words", () => {
    const pages = [{ page: 1, sentences: ["word ".repeat(170).trim()] }];
    const one = computeReadingTimeline(pages, { speed: 1 });
    const two = computeReadingTimeline(pages, { speed: 2 });
    expect(one.totalSeconds).toBeCloseTo(60, 5);
    expect(two.totalSeconds).toBeCloseTo(30, 5);
  });
});

describe("reading-time Auto-Skip exclusion", () => {
  it("gives skipped blocks/spans zero words and zero seconds", () => {
    const raw: PlaybackPageSentences[] = [
      {
        page: 1,
        sentences: [
          "Chapter One",
          "This is the real spoken text with six words.",
          "12",
          "More real narration follows right here.",
        ],
      },
    ];
    const skipped = applyAutoSkip(raw, {
      mode: "classic",
      skipPageNumbers: true,
    });
    // The page number stays in place (index preserved) but is blanked.
    expect(skipped[0].sentences[2]).toBe("");

    const withSkip = computeReadingTimeline(skipped, { speed: 1 });
    const explicit = computeReadingTimeline(
      [
        {
          page: 1,
          sentences: [
            "Chapter One",
            "This is the real spoken text with six words.",
            "",
            "More real narration follows right here.",
          ],
        },
      ],
      { speed: 1 },
    );
    expect(withSkip.totalWords).toBe(explicit.totalWords);
    expect(withSkip.totalSeconds).toBeCloseTo(explicit.totalSeconds, 6);
    expect(countReadableWords(skipped[0].sentences[2])).toBe(0);
    // Sentence start indices still align with the original sentence list.
    expect(withSkip.pages[0].sentenceStarts).toHaveLength(4);
    expect(withSkip.pages[0].sentenceStarts[3]).toBeCloseTo(
      withSkip.pages[0].sentenceStarts[2],
      6,
    );
  });
});

describe("reading-time scrub mapper", () => {
  const timeline = computeReadingTimeline(SAMPLE_PAGES, { speed: 1 });

  it("clamps 0–100% bounds and invalid fractions", () => {
    const start = positionForFraction(timeline, 0);
    expect(start.pageIndex).toBe(0);
    expect(start.sentenceIndex).toBe(0);
    expect(start.page).toBe(1);
    expect(start.seconds).toBeCloseTo(0, 6);

    const end = positionForFraction(timeline, 1);
    expect(end.pageIndex).toBe(timeline.pages.length - 1);
    const lastPage = timeline.pages[timeline.pages.length - 1];
    expect(end.sentenceIndex).toBe(lastPage.sentenceStarts.length - 1);
    expect(end.seconds).toBeCloseTo(timeline.totalSeconds, 6);

    expect(positionForFraction(timeline, -2).seconds).toBe(0);
    expect(positionForFraction(timeline, 4).seconds).toBeCloseTo(
      timeline.totalSeconds,
      6,
    );
    expect(positionForFraction(timeline, Number.NaN).seconds).toBe(0);
  });

  it("maps mid-document fractions onto a started sentence within bounds", () => {
    for (let step = 0; step <= 100; step += 1) {
      const position = positionForFraction(timeline, step / 100);
      expect(position.pageIndex).toBeGreaterThanOrEqual(0);
      expect(position.pageIndex).toBeLessThan(timeline.pages.length);
      const clock = timeline.pages[position.pageIndex];
      expect(position.sentenceIndex).toBeGreaterThanOrEqual(0);
      expect(position.sentenceIndex).toBeLessThanOrEqual(
        Math.max(clock.sentenceStarts.length - 1, 0),
      );
      expect(position.seconds).toBeGreaterThanOrEqual(0);
      expect(position.seconds).toBeLessThanOrEqual(timeline.totalSeconds);
    }
  });

  it("is safe on empty timelines", () => {
    const empty = computeReadingTimeline([], { speed: 1 });
    expect(empty.totalSeconds).toBe(0);
    expect(positionForFraction(empty, 0.5)).toEqual({
      pageIndex: 0,
      sentenceIndex: 0,
      page: 1,
      seconds: 0,
    });
    expect(fractionForPosition(empty, 0, 0)).toBe(0);
    expect(elapsedSecondsForPosition(empty, 0, 0)).toBe(0);
  });

  it("round-trips a sentence's fraction back to its position", () => {
    const target = timeline.pages[1].sentenceStarts[2];
    const fraction = target / timeline.totalSeconds;
    const pageIndex = 1;
    expect(
      fractionForPosition(
        timeline,
        pageIndex,
        2,
      ),
    ).toBeCloseTo(fraction, 6);
    const position = positionForFraction(timeline, fraction + 0.0001);
    expect(position.pageIndex).toBe(1);
    expect(position.sentenceIndex).toBe(2);
  });
});

describe("reading-time clock formatting", () => {
  it("formats compact MM:SS and H:MM:SS clocks", () => {
    expect(formatReadingClock(0)).toBe("0:00");
    expect(formatReadingClock(-12)).toBe("0:00");
    expect(formatReadingClock(Number.NaN)).toBe("0:00");
    expect(formatReadingClock(9)).toBe("0:09");
    expect(formatReadingClock(65)).toBe("1:05");
    expect(formatReadingClock(3599)).toBe("59:59");
    expect(formatReadingClock(3600)).toBe("1:00:00");
    expect(formatReadingClock(3661)).toBe("1:01:01");
  });

  it("returns clamped elapsed/total/remaining dock labels", () => {
    expect(readingClockLabels(30, 90)).toEqual({
      elapsed: "0:30",
      total: "1:30",
      remaining: "1:00",
    });
    expect(readingClockLabels(-5, 90).elapsed).toBe("0:00");
    expect(readingClockLabels(500, 90)).toEqual({
      elapsed: "1:30",
      total: "1:30",
      remaining: "0:00",
    });
  });
});
