import { describe, expect, it } from "vitest";

import {
  DEFAULT_USAGE_WORDS_PER_MINUTE,
  READING_IDLE_TIMEOUT_MS,
  USAGE_HEARTBEAT_SECONDS,
  USAGE_LOCAL_SESSIONS_KEY,
  aggregateTodayInput,
  aggregateUsageDashboard,
  aggregateUsageStatistics,
  appendLocalUsageSession,
  classifyUsageMode,
  estimateUsageWords,
  formatUsageDuration,
  formatUsageWords,
  getUsageTimezoneOffsetMinutes,
  isActiveReadingSession,
  readLocalUsageSessions,
  usagePercent,
  type LocalUsageSession,
  type LocalUsageStorage,
} from "./usage-analytics";

class MemoryStorage implements LocalUsageStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function session(
  id: string,
  documentId: string,
  mode: "active" | "passive",
  seconds: number,
  words: number,
  recordedAt: string,
  documentTitle?: string,
): LocalUsageSession {
  return {
    id,
    document_id: documentId,
    mode,
    seconds,
    words_processed: words,
    recorded_at: recordedAt,
    ...(documentTitle ? { document_title: documentTitle } : {}),
  };
}

const AGGREGATION_NOW = "2026-12-17T12:00:00.000Z";
const AGGREGATION_SESSIONS: LocalUsageSession[] = [
  session("s1", "book-a", "active", 15, 50, "2026-12-17T10:00:00.000Z", "Alpha"),
  session("s2", "book-a", "passive", 15, 50, "2026-12-17T11:00:00.000Z", "Alpha"),
  session("s3", "book-b", "active", 45, 150, "2026-12-16T10:00:00.000Z", "Beta"),
  session("s4", "book-b", "passive", 30, 100, "2026-12-11T10:00:00.000Z", "Beta"),
  session("s5", "book-c", "active", 60, 200, "2026-12-10T10:00:00.000Z", "Gamma"),
  session("s6", "book-c", "passive", 90, 300, "2026-11-20T10:00:00.000Z", "Gamma"),
  session("s7", "book-a", "active", 120, 400, "2026-01-05T10:00:00.000Z", "Alpha"),
  session("s8", "book-d", "active", 10, 20, "2025-12-20T10:00:00.000Z", "Delta"),
];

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

  it("formats durations compactly and never shows NaN", () => {
    expect(formatUsageDuration(0)).toBe("0m");
    expect(formatUsageDuration(Number.NaN)).toBe("0m");
    expect(formatUsageDuration(45)).toBe("45s");
    expect(formatUsageDuration(90)).toBe("1m 30s");
    expect(formatUsageDuration(600)).toBe("10m");
    expect(formatUsageDuration(3_600)).toBe("1h");
    expect(formatUsageDuration(5_400)).toBe("1h 30m");
    expect(formatUsageDuration(-10)).toBe("0m");
  });

  it("formats word counts compactly", () => {
    expect(formatUsageWords(0)).toBe("0");
    expect(formatUsageWords(950)).toBe("950");
    expect(formatUsageWords(1_200)).toBe("1.2k");
    expect(formatUsageWords(2_000)).toBe("2k");
    expect(formatUsageWords(1_500_000)).toBe("1.5M");
  });
});

describe("local usage event log", () => {
  it("appends and reads sanitized events with document titles", () => {
    const storage = new MemoryStorage();
    const stored = appendLocalUsageSession(
      {
        document_id: " doc-1 ",
        mode: "active",
        seconds: 15,
        words_processed: 50,
        recorded_at: "2026-12-17T10:00:00.000Z",
      },
      {
        documentTitle: "Sample Book",
        storage,
        now: "2026-12-17T10:00:00.000Z",
        generateId: () => "event-1",
      },
    );
    expect(stored.id).toBe("event-1");
    expect(stored.document_id).toBe("doc-1");
    expect(stored.document_title).toBe("Sample Book");

    appendLocalUsageSession(
      {
        document_id: null,
        mode: "passive",
        seconds: 15,
        words_processed: 50,
      },
      {
        storage,
        now: "2026-12-17T10:00:15.000Z",
        generateId: () => "event-2",
      },
    );

    const events = readLocalUsageSessions(storage);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      id: "event-1",
      document_id: "doc-1",
      mode: "active",
      seconds: 15,
      words_processed: 50,
      recorded_at: "2026-12-17T10:00:00.000Z",
      document_title: "Sample Book",
    });
    expect(events[1]).toMatchObject({
      id: "event-2",
      document_id: null,
      mode: "passive",
      seconds: 15,
      recorded_at: "2026-12-17T10:00:15.000Z",
    });
  });

  it("ignores corrupted storage payloads", () => {
    const storage = new MemoryStorage();
    storage.setItem(USAGE_LOCAL_SESSIONS_KEY, "not-json");
    expect(readLocalUsageSessions(storage)).toEqual([]);
  });
});

describe("local usage aggregation fallback", () => {
  const options = {
    now: new Date(AGGREGATION_NOW),
    tzOffsetMinutes: 0,
  };

  it("aggregates active/passive daily, weekly average, monthly and yearly breakdowns", () => {
    const stats = aggregateUsageStatistics(AGGREGATION_SESSIONS, options);

    expect(stats.daily).toEqual({
      active_seconds: 15,
      passive_seconds: 15,
      total_seconds: 30,
      active_words: 50,
      passive_words: 50,
      active_percent: 50,
      passive_percent: 50,
    });

    // Rolling 7-day window (Dec 11-17): divisor 7 for a per-day average.
    expect(stats.weekly).toEqual({
      active_seconds: 8.57,
      passive_seconds: 6.43,
      total_seconds: 15,
      active_words: 28.57,
      passive_words: 21.43,
      active_percent: 57.1,
      passive_percent: 42.9,
    });

    expect(stats.monthly).toEqual({
      active_seconds: 120,
      passive_seconds: 45,
      total_seconds: 165,
      active_words: 400,
      passive_words: 150,
      active_percent: 72.7,
      passive_percent: 27.3,
    });

    expect(stats.yearly).toEqual({
      active_seconds: 240,
      passive_seconds: 135,
      total_seconds: 375,
      active_words: 800,
      passive_words: 450,
      active_percent: 64,
      passive_percent: 36,
    });
  });

  it("groups per-book lifetime stats sorted by total time", () => {
    const stats = aggregateUsageStatistics(AGGREGATION_SESSIONS, {
      ...options,
      documents: [
        { id: "book-a", title: "Alpha" },
        { id: "book-b", title: "Beta" },
        { id: "book-c", title: "Gamma" },
        { id: "book-d", title: "Delta" },
      ],
    });
    expect(stats.books.map((book) => [book.document_id, book.total_seconds])).toEqual([
      ["book-a", 150],
      ["book-c", 150],
      ["book-b", 75],
      ["book-d", 10],
    ]);
    expect(stats.books[0]).toMatchObject({
      title: "Alpha",
      active_seconds: 135,
      passive_seconds: 15,
      active_words: 450,
      passive_words: 50,
    });
  });

  it("computes today's input vs previous input from documents", () => {
    const comparison = aggregateTodayInput(
      [
        {
          id: "today-1",
          title: "Today One",
          created_at: "2026-12-17T08:00:00.000Z",
          word_count: 1000,
        },
        {
          id: "today-2",
          title: "Today Two",
          created_at: "2026-12-17T01:00:00.000Z",
          word_count: 500,
        },
        {
          id: "old-1",
          title: "Old One",
          created_at: "2026-12-16T23:59:00.000Z",
          word_count: 2000,
        },
        {
          id: "old-2",
          title: "Old Two",
          created_at: null,
          word_count: 300,
        },
      ],
      options,
    );
    expect(comparison).toEqual({
      today: { documents: 2, words: 1500 },
      previous: { documents: 2, words: 2300 },
    });
  });

  it("picks the weekly highlight book by time then latest activity", () => {
    const dashboard = aggregateUsageDashboard(AGGREGATION_SESSIONS, {
      ...options,
      documents: [
        { id: "book-a", title: "Alpha" },
        { id: "book-b", title: "Beta" },
        { id: "book-c", title: "Gamma" },
      ],
    });
    expect(dashboard.highlight_of_week).toEqual({
      document_id: "book-b",
      title: "Beta",
      total_seconds: 75,
      active_seconds: 45,
      passive_seconds: 30,
    });
    expect(dashboard.today_input.today.documents).toBe(0);

    // Equal weekly totals: the more recently recorded book wins.
    const tied = aggregateUsageDashboard(
      [
        session("t1", "book-old", "active", 60, 100, "2026-12-12T10:00:00.000Z", "Older"),
        session("t2", "book-new", "active", 60, 100, "2026-12-17T10:00:00.000Z", "Newer"),
      ],
      options,
    );
    expect(tied.highlight_of_week?.document_id).toBe("book-new");
  });
});
