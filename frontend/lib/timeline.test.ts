import { describe, expect, it } from "vitest";

import {
  buildTimelineChapters,
  countPageWords,
  estimatePageSeconds,
  formatListeningDuration,
  formatTimelineClock,
} from "./timeline";

describe("buildTimelineChapters", () => {
  it("returns a single Full document chapter without outline entries", () => {
    expect(buildTimelineChapters([], 12)).toEqual([
      { id: "chapter-1", title: "Full document", startPage: 1, endPage: 12 },
    ]);
  });

  it("spans 350+ pages in one Full document chapter with no 200-page cap", () => {
    // A 533-page PDF with no outline must list every page, not stop at 200.
    expect(buildTimelineChapters([], 533)).toEqual([
      { id: "chapter-1", title: "Full document", startPage: 1, endPage: 533 },
    ]);
    expect(buildTimelineChapters([], 350)[0].endPage).toBe(350);
    expect(buildTimelineChapters([], 1000)[0].endPage).toBe(1000);
  });

  it("splits outline entries into page-range chapters", () => {
    const chapters = buildTimelineChapters(
      [
        { title: "Chapter 2", page: 9 },
        { title: "Chapter 1", page: 1 },
        { title: "Chapter 3", page: 20 },
      ],
      30,
    );
    expect(chapters).toEqual([
      { id: "chapter-1", title: "Chapter 1", startPage: 1, endPage: 8 },
      { id: "chapter-2", title: "Chapter 2", startPage: 9, endPage: 19 },
      { id: "chapter-3", title: "Chapter 3", startPage: 20, endPage: 30 },
    ]);
  });

  it("absorbs leading pages before the first outline entry", () => {
    const chapters = buildTimelineChapters([{ title: "Part I", page: 5 }], 10);
    expect(chapters).toEqual([
      { id: "chapter-1", title: "Part I", startPage: 1, endPage: 10 },
    ]);
  });

  it("drops empty titles, invalid pages, and empty documents", () => {
    expect(
      buildTimelineChapters(
        [
          { title: "  ", page: 2 },
          { title: "No page", page: 0 },
          { title: "Real", page: 3 },
        ],
        0,
      ),
    ).toEqual([]);
  });
});

describe("timeline clocks", () => {
  it("estimates page seconds from word count at the default pace", () => {
    expect(estimatePageSeconds(0)).toBe(0);
    expect(estimatePageSeconds(200)).toBe(60);
    expect(estimatePageSeconds(1000, 250)).toBe(240);
  });

  it("formats compact and long clocks", () => {
    expect(formatTimelineClock(0)).toBe("0:00");
    expect(formatTimelineClock(812)).toBe("13:32");
    expect(formatTimelineClock(3750)).toBe("1:02:30");
    expect(formatTimelineClock(-5)).toBe("0:00");
  });

  it("formats listening durations", () => {
    expect(formatListeningDuration(0)).toBe("0m");
    expect(formatListeningDuration(45)).toBe("45s");
    expect(formatListeningDuration(720)).toBe("12m");
    expect(formatListeningDuration(3 * 3600 + 45 * 60)).toBe("3h 45m");
    expect(formatListeningDuration(2 * 3600)).toBe("2h");
  });

  it("counts words for clock estimates", () => {
    expect(countPageWords("  hello   world \n again ")).toBe(3);
    expect(countPageWords("")).toBe(0);
  });
});
