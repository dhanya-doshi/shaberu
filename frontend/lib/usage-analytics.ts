/**
 * Pure helpers for active/passive usage telemetry and statistics rendering.
 *
 * A heartbeat interval is classified as active only when the tab is visible
 * and focused. Background tabs and locked-phone audio playback are passive.
 */

import type { UsageMode } from "./types";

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
