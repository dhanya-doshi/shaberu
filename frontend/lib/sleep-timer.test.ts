import { describe, expect, it } from "vitest";

import {
  SLEEP_TIMER_OPTIONS,
  formatSleepCountdown,
  getSleepTimerOption,
  remainingSleepMs,
  sleepTimerDurationMs,
  sleepTimerEndsAt,
  sleepTimerSummary,
} from "./sleep-timer";

describe("sleep timer helpers", () => {
  it("offers the minute presets plus end-of-page and off", () => {
    expect(SLEEP_TIMER_OPTIONS.map((option) => option.label)).toEqual([
      "10 min",
      "15 min",
      "30 min",
      "45 min",
      "60 min",
      "End of Page/Chapter",
      "Off",
    ]);
  });

  it("computes minute deadlines and remaining time", () => {
    expect(sleepTimerDurationMs("30m")).toBe(30 * 60_000);
    expect(sleepTimerDurationMs("end-of-page")).toBeNull();
    const endsAt = sleepTimerEndsAt("10m", 1_000);
    expect(endsAt).toBe(1_000 + 600_000);
    if (endsAt === null) throw new Error("expected minute deadline");
    expect(remainingSleepMs(endsAt, 1_000 + 60_000)).toBe(540_000);
    expect(remainingSleepMs(endsAt, endsAt + 50)).toBe(0);
    expect(remainingSleepMs(null, 10)).toBeNull();
  });

  it("formats live countdowns", () => {
    expect(formatSleepCountdown(600_000)).toBe("10:00");
    expect(formatSleepCountdown(61_200)).toBe("1:02");
    expect(formatSleepCountdown(1)).toBe("0:01");
    expect(formatSleepCountdown(-50)).toBe("0:00");
  });

  it("summarizes active and inactive timers", () => {
    expect(sleepTimerSummary("off", null)).toBe("Off");
    expect(sleepTimerSummary("end-of-page", null)).toBe("End of Page/Chapter");
    expect(sleepTimerSummary("15m", 125_000)).toBe("2:05");
    expect(getSleepTimerOption("60m").minutes).toBe(60);
  });
});
