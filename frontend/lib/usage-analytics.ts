/**
 * Pure helpers for active/passive usage telemetry and statistics rendering.
 *
 * A heartbeat interval is classified as active only when the tab is visible
 * and focused. Background tabs and locked-phone audio playback are passive.
 */

import type {
  BookUsageStats,
  HighlightBook,
  InputComparison,
  UsageBreakdown,
  UsageDashboard,
  UsageMode,
  UsageSession,
  UsageSessionInput,
  UsageStatistics,
} from "./types";

export const USAGE_HEARTBEAT_SECONDS = 15;
export const USAGE_HEARTBEAT_INTERVAL_MS = USAGE_HEARTBEAT_SECONDS * 1000;
export const DEFAULT_USAGE_WORDS_PER_MINUTE = 200;
export const READING_IDLE_TIMEOUT_MS = 120_000;

export interface UsageFocusState {
  visibilityState: string;
  hasFocus: boolean;
}

export interface ReadingActivityInput extends UsageFocusState {
  lastActivityAt: number;
  now?: number;
  idleTimeoutMs?: number;
}

/** Active only when the tab is visible and focused; otherwise passive. */
export function classifyUsageMode({
  visibilityState,
  hasFocus,
}: UsageFocusState): UsageMode {
  return visibilityState === "visible" && hasFocus ? "active" : "passive";
}

/** Estimate how many words were processed during a heartbeat interval. */
export function estimateUsageWords(
  seconds: number,
  wordsPerMinute: number = DEFAULT_USAGE_WORDS_PER_MINUTE,
): number {
  const safeSeconds = Number.isFinite(seconds) ? Math.max(seconds, 0) : 0;
  const safeRate = Number.isFinite(wordsPerMinute)
    ? Math.max(wordsPerMinute, 0)
    : 0;
  return Math.max(Math.round((safeSeconds / 60) * safeRate), 0);
}

/**
 * Backend expects minutes to add to UTC to reach local time, which is the
 * inverse of JavaScript's ``Date#getTimezoneOffset``.
 */
export function getUsageTimezoneOffsetMinutes(date: Date = new Date()): number {
  const raw = date.getTimezoneOffset();
  if (!Number.isFinite(raw)) return 0;
  const offset = Math.round(-raw);
  return Math.min(Math.max(offset, -720), 840);
}

/** True only while the reader is visible, focused, and recently interacted. */
export function isActiveReadingSession({
  visibilityState,
  hasFocus,
  lastActivityAt,
  now = Date.now(),
  idleTimeoutMs = READING_IDLE_TIMEOUT_MS,
}: ReadingActivityInput): boolean {
  if (visibilityState !== "visible" || !hasFocus) return false;
  const elapsed = now - lastActivityAt;
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= idleTimeoutMs;
}

/** Percentage of a total, clamped to a whole-ish one decimal place. */
export function usagePercent(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) {
    return 0;
  }
  const value = (Math.max(part, 0) / total) * 100;
  return Math.round(Math.min(Math.max(value, 0), 100) * 10) / 10;
}

/** Format seconds as a compact human duration for cards and stats rows. */
export function formatUsageDuration(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(seconds, 0) : 0;
  const rounded = Math.round(safe);
  if (rounded <= 0) return "0m";
  if (rounded < 60) return `${rounded}s`;

  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const remainingSeconds = rounded % 60;

  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (remainingSeconds > 0 && minutes < 10) {
    return `${minutes}m ${remainingSeconds}s`;
  }
  return `${minutes}m`;
}

/** Format a word count compactly (for example ``1.2k``). */
export function formatUsageWords(words: number): string {
  const safe = Number.isFinite(words) ? Math.max(Math.round(words), 0) : 0;
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${safe}`;
}

// ---------------------------------------------------------------------------
// Local usage event log + client-side aggregation fallback
// ---------------------------------------------------------------------------

export const USAGE_LOCAL_SESSIONS_KEY = "shaberu.usage.sessions.v1";
export const MAX_LOCAL_USAGE_SESSIONS = 4000;

export interface LocalUsageStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface LocalUsageSession extends UsageSession {
  document_title?: string;
}

export interface UsageAggregationDocument {
  id?: string | null;
  document_id?: string | null;
  title?: string | null;
  created_at?: string | null;
  word_count?: number | null;
}

export interface UsageAggregationOptions {
  now?: Date | number | string;
  tzOffsetMinutes?: number;
  documents?: UsageAggregationDocument[];
}

function safeLocalUsageStorage(): LocalUsageStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function toTimestamp(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === "string" && value.trim()) {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
  }
  return null;
}

function sanitizeLocalSession(value: unknown): LocalUsageSession | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const mode: UsageMode = row.mode === "passive" ? "passive" : "active";
  const seconds = Number(row.seconds);
  const words = Number(row.words_processed);
  const recorded = toTimestamp(row.recorded_at);
  if (recorded === null) return null;
  const documentId =
    typeof row.document_id === "string" && row.document_id.trim()
      ? row.document_id.trim()
      : null;
  const title =
    typeof row.document_title === "string" && row.document_title.trim()
      ? row.document_title.trim()
      : undefined;
  return {
    id:
      typeof row.id === "string" && row.id
        ? row.id
        : `local-${recorded}`,
    document_id: documentId,
    mode,
    seconds: Number.isFinite(seconds) ? Math.max(Math.trunc(seconds), 0) : 0,
    words_processed: Number.isFinite(words)
      ? Math.max(Math.trunc(words), 0)
      : 0,
    recorded_at: new Date(recorded).toISOString(),
    ...(title ? { document_title: title } : {}),
  };
}

export function readLocalUsageSessions(
  storage: LocalUsageStorage | null = safeLocalUsageStorage(),
): LocalUsageSession[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(USAGE_LOCAL_SESSIONS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const sessions: LocalUsageSession[] = [];
    for (const entry of parsed) {
      const sanitized = sanitizeLocalSession(entry);
      if (sanitized) sessions.push(sanitized);
    }
    return sessions;
  } catch {
    return [];
  }
}

/**
 * Append one heartbeat/read interval to the browser-local event log. Used both
 * as the client-side fallback source for statistics and as immediate UI data
 * when the API/Supabase is unavailable.
 */
export function appendLocalUsageSession(
  input: UsageSessionInput,
  options?: {
    documentTitle?: string;
    storage?: LocalUsageStorage | null;
    now?: Date | number | string;
    generateId?: () => string;
  },
): LocalUsageSession {
  const nowMs = toTimestamp(options?.now) ?? Date.now();
  const seconds = Number.isFinite(input.seconds)
    ? Math.max(Math.trunc(input.seconds), 1)
    : 1;
  const words = Number.isFinite(input.words_processed)
    ? Math.max(Math.trunc(input.words_processed), 0)
    : 0;
  const recordedMs = toTimestamp(input.recorded_at) ?? nowMs;
  const documentId =
    typeof input.document_id === "string" && input.document_id.trim()
      ? input.document_id.trim()
      : null;
  const title =
    typeof options?.documentTitle === "string" && options.documentTitle.trim()
      ? options.documentTitle.trim()
      : undefined;
  const id = options?.generateId
    ? options.generateId()
    : `local-${nowMs.toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 10)}`;
  const row: LocalUsageSession = {
    id,
    document_id: documentId,
    mode: input.mode === "passive" ? "passive" : "active",
    seconds,
    words_processed: words,
    recorded_at: new Date(recordedMs).toISOString(),
    ...(title ? { document_title: title } : {}),
  };
  const storage =
    options && "storage" in options
      ? options.storage ?? null
      : safeLocalUsageStorage();
  if (!storage) return row;
  try {
    const existing = readLocalUsageSessions(storage);
    existing.push(row);
    const trimmed =
      existing.length > MAX_LOCAL_USAGE_SESSIONS
        ? existing.slice(existing.length - MAX_LOCAL_USAGE_SESSIONS)
        : existing;
    storage.setItem(USAGE_LOCAL_SESSIONS_KEY, JSON.stringify(trimmed));
  } catch {
    // Storage quota/private-mode failures must never break playback.
  }
  return row;
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function aggregateBreakdown(
  rows: LocalUsageSession[],
  divisor = 1,
): UsageBreakdown {
  let activeSeconds = 0;
  let passiveSeconds = 0;
  let activeWords = 0;
  let passiveWords = 0;
  for (const row of rows) {
    const seconds = Number.isFinite(row.seconds)
      ? Math.max(Math.trunc(row.seconds), 0)
      : 0;
    const words = Number.isFinite(row.words_processed)
      ? Math.max(Math.trunc(row.words_processed), 0)
      : 0;
    if (row.mode === "passive") {
      passiveSeconds += seconds;
      passiveWords += words;
    } else {
      activeSeconds += seconds;
      activeWords += words;
    }
  }
  const safeDivisor = Number.isFinite(divisor) && divisor > 0 ? divisor : 1;
  const activeSecondsValue = roundTo(activeSeconds / safeDivisor, 2);
  const passiveSecondsValue = roundTo(passiveSeconds / safeDivisor, 2);
  const totalSeconds = roundTo(activeSecondsValue + passiveSecondsValue, 2);
  const activePercent =
    totalSeconds > 0
      ? roundTo((activeSecondsValue / totalSeconds) * 100, 1)
      : 0;
  const passivePercent =
    totalSeconds > 0 ? roundTo(100 - activePercent, 1) : 0;
  return {
    active_seconds: activeSecondsValue,
    passive_seconds: passiveSecondsValue,
    total_seconds: totalSeconds,
    active_words: roundTo(activeWords / safeDivisor, 2),
    passive_words: roundTo(passiveWords / safeDivisor, 2),
    active_percent: activePercent,
    passive_percent: passivePercent,
  };
}

function resolveNowMs(now: UsageAggregationOptions["now"]): number {
  return toTimestamp(now) ?? Date.now();
}

function resolveOffset(options?: UsageAggregationOptions): number {
  const raw = options?.tzOffsetMinutes;
  if (!Number.isFinite(raw)) return 0;
  return Math.min(Math.max(Math.trunc(raw as number), -720), 840);
}

function localMidnightUtcMs(localDate: Date, offsetMinutes: number): number {
  return (
    Date.UTC(
      localDate.getUTCFullYear(),
      localDate.getUTCMonth(),
      localDate.getUTCDate(),
    ) -
    offsetMinutes * 60_000
  );
}

function documentIdOf(doc: UsageAggregationDocument): string | null {
  const id = doc.id ?? doc.document_id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

/**
 * Aggregate local usage sessions using the exact same timeframe windows,
 * rounding and per-book grouping as the FastAPI backend.
 */
export function aggregateUsageStatistics(
  sessions: LocalUsageSession[],
  options?: UsageAggregationOptions,
): UsageStatistics {
  const nowMs = resolveNowMs(options?.now);
  const offset = resolveOffset(options);
  const localNow = new Date(nowMs + offset * 60_000);
  const startToday = localMidnightUtcMs(localNow, offset);
  const weekStart = startToday - 6 * 24 * 60 * 60 * 1000;
  const monthStart = localMidnightUtcMs(
    new Date(
      Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), 1),
    ),
    offset,
  );
  const yearStart = localMidnightUtcMs(
    new Date(Date.UTC(localNow.getUTCFullYear(), 0, 1)),
    offset,
  );

  const daily: LocalUsageSession[] = [];
  const weekly: LocalUsageSession[] = [];
  const monthly: LocalUsageSession[] = [];
  const yearly: LocalUsageSession[] = [];
  for (const row of sessions) {
    const stamp = toTimestamp(row.recorded_at);
    if (stamp === null) continue;
    if (stamp >= startToday) daily.push(row);
    if (stamp >= weekStart) weekly.push(row);
    if (stamp >= monthStart) monthly.push(row);
    if (stamp >= yearStart) yearly.push(row);
  }

  const titles = new Map<string, string>();
  for (const doc of options?.documents ?? []) {
    const id = documentIdOf(doc);
    if (id && typeof doc.title === "string" && doc.title.trim()) {
      titles.set(id, doc.title.trim());
    }
  }
  for (const row of sessions) {
    if (
      row.document_id &&
      row.document_title &&
      !titles.has(row.document_id)
    ) {
      titles.set(row.document_id, row.document_title);
    }
  }

  const grouped = new Map<string, LocalUsageSession[]>();
  for (const row of sessions) {
    if (!row.document_id) continue;
    const bucket = grouped.get(row.document_id);
    if (bucket) bucket.push(row);
    else grouped.set(row.document_id, [row]);
  }
  const books: BookUsageStats[] = [];
  for (const [documentId, rows] of grouped.entries()) {
    const breakdown = aggregateBreakdown(rows);
    books.push({
      document_id: documentId,
      title: titles.get(documentId) ?? "Untitled document",
      active_seconds: breakdown.active_seconds,
      passive_seconds: breakdown.passive_seconds,
      total_seconds: breakdown.total_seconds,
      active_words: breakdown.active_words,
      passive_words: breakdown.passive_words,
    });
  }
  books.sort((left, right) => {
    if (right.total_seconds !== left.total_seconds) {
      return right.total_seconds - left.total_seconds;
    }
    const titleCompare = left.title.localeCompare(right.title);
    if (titleCompare !== 0) return titleCompare;
    return left.document_id.localeCompare(right.document_id);
  });

  return {
    daily: aggregateBreakdown(daily),
    weekly: aggregateBreakdown(weekly, 7),
    monthly: aggregateBreakdown(monthly),
    yearly: aggregateBreakdown(yearly),
    books,
  };
}

/** Aggregate today's input comparison from the library document list. */
export function aggregateTodayInput(
  documents: UsageAggregationDocument[],
  options?: Pick<UsageAggregationOptions, "now" | "tzOffsetMinutes">,
): InputComparison {
  const nowMs = resolveNowMs(options?.now);
  const offset = resolveOffset(options as UsageAggregationOptions);
  const localNow = new Date(nowMs + offset * 60_000);
  const startToday = localMidnightUtcMs(localNow, offset);
  const today = { documents: 0, words: 0 };
  const previous = { documents: 0, words: 0 };
  for (const doc of documents) {
    const wordsRaw = Number(doc.word_count);
    const words = Number.isFinite(wordsRaw)
      ? Math.max(Math.trunc(wordsRaw), 0)
      : 0;
    const created = toTimestamp(doc.created_at);
    const target = created !== null && created >= startToday ? today : previous;
    target.documents += 1;
    target.words += words;
  }
  return { today, previous };
}

/**
 * Aggregate the dashboard cards locally (today vs previous input and the
 * seven-day highlight book) when the remote dashboard is unreachable.
 */
export function aggregateUsageDashboard(
  sessions: LocalUsageSession[],
  options?: UsageAggregationOptions,
): UsageDashboard {
  const nowMs = resolveNowMs(options?.now);
  const todayInput = aggregateTodayInput(options?.documents ?? [], {
    now: nowMs,
    tzOffsetMinutes: options?.tzOffsetMinutes,
  });
  const titles = new Map<string, string>();
  for (const doc of options?.documents ?? []) {
    const id = documentIdOf(doc);
    if (id && typeof doc.title === "string" && doc.title.trim()) {
      titles.set(id, doc.title.trim());
    }
  }
  const weekStart = nowMs - 7 * 24 * 60 * 60 * 1000;
  const buckets = new Map<
    string,
    {
      total: number;
      active: number;
      passive: number;
      latest: number;
      title: string;
    }
  >();
  for (const row of sessions) {
    if (!row.document_id) continue;
    const stamp = toTimestamp(row.recorded_at);
    if (stamp === null || stamp < weekStart) continue;
    const seconds = Number.isFinite(row.seconds)
      ? Math.max(Math.trunc(row.seconds), 0)
      : 0;
    const title =
      row.document_title ??
      titles.get(row.document_id) ??
      "Untitled document";
    if (!titles.has(row.document_id)) titles.set(row.document_id, title);
    const bucket = buckets.get(row.document_id) ?? {
      total: 0,
      active: 0,
      passive: 0,
      latest: -Infinity,
      title,
    };
    bucket.total += seconds;
    if (row.mode === "passive") bucket.passive += seconds;
    else bucket.active += seconds;
    if (stamp > bucket.latest) {
      bucket.latest = stamp;
      if (row.document_title) bucket.title = row.document_title;
    }
    if (!bucket.title || bucket.title === "Untitled document") {
      bucket.title = titles.get(row.document_id) ?? title;
    }
    buckets.set(row.document_id, bucket);
  }

  let highlight: HighlightBook | null = null;
  for (const [documentId, bucket] of buckets.entries()) {
    const candidate: HighlightBook = {
      document_id: documentId,
      title: titles.get(documentId) ?? bucket.title ?? "Untitled document",
      total_seconds: bucket.total,
      active_seconds: bucket.active,
      passive_seconds: bucket.passive,
    };
    if (!highlight) {
      highlight = candidate;
      continue;
    }
    const bestBucket = buckets.get(highlight.document_id)!;
    if (
      candidate.total_seconds > highlight.total_seconds ||
      (candidate.total_seconds === highlight.total_seconds &&
        (bucket.latest > bestBucket.latest ||
          (bucket.latest === bestBucket.latest &&
            (candidate.title.localeCompare(highlight.title) < 0 ||
              (candidate.title === highlight.title &&
                candidate.document_id.localeCompare(highlight.document_id) <
                  0)))))
    ) {
      highlight = candidate;
    }
  }
  return { today_input: todayInput, highlight_of_week: highlight };
}
