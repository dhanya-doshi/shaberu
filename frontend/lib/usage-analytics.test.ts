import { describe, expect, it } from "vitest";

import {
  DEFAULT_USAGE_WORDS_PER_MINUTE,
  READING_IDLE_TIMEOUT_MS,
  USAGE_HEARTBEAT_SECONDS,
  classifyUsageMode,
  estimateUsageWords,
  formatUsageDuration,
  formatUsageWords,
  getUsageTimezoneOffsetMinutes,
  isActiveReadingSession,
  usagePercent,
} from "./usage-analytics";

describe("usage analytics helpers", () => {
  it("uses a fifteen second heartbeat interval", () => {
    expect(USAGE_HEARTBEAT_SECONDS).toBe(15);
  });

  it("classifies visible focused tabs as active and everything else passive", () => {
    expect(
      classifyUsageMode({ visibilityState: "visible", hasFocus: true }),
    ).toBe("active");
    expect(
      classifyUsageMode({ visibilityState: "hidden", hasFocus: true }),
    ).toBe("passive");
    expect(
      classifyUsageMode({ visibilityState: "visible", hasFocus: false }),
    ).toBe("passive");
    expect(
      classifyUsageMode({ visibilityState: "hidden", hasFocus: false }),
    ).toBe("passive");
  });

  it("estimates words processed per interval", () => {
    expect(estimateUsageWords(15)).toBe(50);
    expect(estimateUsageWords(60, 120)).toBe(120);
    expect(estimateUsageWords(-15)).toBe(0);
    expect(estimateUsageWords(15, DEFAULT_USAGE_WORDS_PER_MINUTE)).toBe(50);
    expect(estimateUsageWords(Number.NaN)).toBe(0);
  });

  it("converts the browser timezone offset for the backend", () => {
    const date = new Date("2026-12-17T12:00:00Z");
    const original = Date.prototype.getTimezoneOffset;
    try {
      Date.prototype.getTimezoneOffset = () => 300;
      expect(getUsageTimezoneOffsetMinutes(date)).toBe(-300);
      Date.prototype.getTimezoneOffset = () => -120;
      expect(getUsageTimezoneOffsetMinutes(date)).toBe(120);
    } finally {
      Date.prototype.getTimezoneOffset = original;
    }
  });

  it("only counts active reading while visible, focused, and recently active", () => {
    const now = 1_000_000;
    expect(
      isActiveReadingSession({
        visibilityState: "visible",
        hasFocus: true,
        lastActivityAt: now - 1_000,
        now,
      }),
    ).toBe(true);
    expect(
      isActiveReadingSession({
        visibilityState: "hidden",
        hasFocus: true,
        lastActivityAt: now - 1_000,
        now,
      }),
    ).toBe(false);
    expect(
      isActiveReadingSession({
        visibilityState: "visible",
        hasFocus: false,
        lastActivityAt: now - 1_000,
        now,
      }),
    ).toBe(false);
    expect(
      isActiveReadingSession({
        visibilityState: "visible",
        hasFocus: true,
        lastActivityAt: now - READING_IDLE_TIMEOUT_MS - 1,
        now,
      }),
    ).toBe(false);
  });

  it("computes clamped percentages", () => {
    expect(usagePercent(50, 200)).toBe(25);
    expect(usagePercent(1, 3)).toBe(33.3);
    expect(usagePercent(10, 0)).toBe(0);
    expect(usagePercent(-5, 100)).toBe(0);
  });

  it("formats durations compactly", () => {
    expect(formatUsageDuration(0)).toBe("0s");
    expect(formatUsageDuration(45)).toBe("45s");
    expect(formatUsageDuration(90)).toBe("1m 30s");
    expect(formatUsageDuration(600)).toBe("10m");
    expect(formatUsageDuration(3_600)).toBe("1h");
    expect(formatUsageDuration(5_400)).toBe("1h 30m");
    expect(formatUsageDuration(-10)).toBe("0s");
  });

  it("formats word counts compactly", () => {
    expect(formatUsageWords(0)).toBe("0");
    expect(formatUsageWords(950)).toBe("950");
    expect(formatUsageWords(1_200)).toBe("1.2k");
    expect(formatUsageWords(2_000)).toBe("2k");
    expect(formatUsageWords(1_500_000)).toBe("1.5M");
  });
});
