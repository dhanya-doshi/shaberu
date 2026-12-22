/**
 * Dynamic, speed-aware reading-time engine.
 *
 * Every duration the reader shows — the bottom dock clocks, page and sentence
 * timestamps in the "Full document · Pages" timeline, and the library tile
 * duration badge — is derived here from the *actual readable word count* at
 * the current playback speed. Nothing is stored at upload time, so changing
 * speed, Auto-Skip rules, or the reading position recomputes instantly.
 *
 * Auto-Skip: callers pass the already-filtered sentence lists
 * (`applyAutoSkip` blanks skipped sentences while preserving indices), so
 * excluded blocks/spans contribute zero words and zero seconds.
 *
 * Formula: `seconds = words / (baseWpm × playbackSpeed) × 60`. At 170 WPM a
 * 2.00× listener sees exactly half the 1.00× duration; 1.50× sees two thirds.
 */

import { stripMarkdownForSpeech } from "./formatting";

/** Realistic spoken pace at 1.00× for a neural narrator. */
export const BASE_READING_WPM = 170;
export const MIN_READING_SPEED = 0.5;
export const MAX_READING_SPEED = 3;

export interface ReadingTimePage {
  page: number;
  sentences: string[];
}

export interface ReadingPageClock {
  page: number;
  words: number;
  /** Seconds from the start of the document to the first word of the page. */
  startSeconds: number;
  /** Seconds from the start of the document to the last word of the page. */
  endSeconds: number;
  /** Start offset (seconds) of every sentence, indexed like ``sentences``. */
  sentenceStarts: number[];
}

export interface ReadingTimeline {
  speed: number;
  baseWpm: number;
  totalWords: number;
  totalSeconds: number;
  pages: ReadingPageClock[];
}

export interface ReadingPosition {
  /** Index into the timeline's ``pages`` array. */
  pageIndex: number;
  /** Index into that page's ``sentences`` array (0-based). */
  sentenceIndex: number;
  /** Document page number (``pages[pageIndex].page``). */
  page: number;
  /** Target offset in seconds from the start of the document. */
  seconds: number;
}

export function clampReadingSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1;
  return Math.min(Math.max(speed, MIN_READING_SPEED), MAX_READING_SPEED);
}

function clampFraction(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  return Math.min(Math.max(fraction, 0), 1);
}

const CJK_PATTERN =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
const WORD_PATTERN = /[\p{L}\p{N}\p{M}]+(?:['’][\p{L}\p{M}]+)*/gu;

/**
 * Count spoken words in one sentence: Latin/Devanagari word tokens plus one
 * token per CJK character (CJK scripts have no inter-word spaces, so a naive
 * whitespace split would under-count them by an order of magnitude).
 */
export function countReadableWords(text: string): number {
  const stripped = stripMarkdownForSpeech(String(text ?? "")).trim();
  if (!stripped) return 0;
  const cjkCount = stripped.match(CJK_PATTERN)?.length ?? 0;
  const remainder = stripped.replace(CJK_PATTERN, " ");
  const wordCount = remainder.match(WORD_PATTERN)?.length ?? 0;
  return cjkCount + wordCount;
}

/** Seconds needed to speak ``words`` at ``baseWpm × speed``. */
export function secondsForWords(
  words: number,
  speed = 1,
  baseWpm = BASE_READING_WPM,
): number {
  const safeWords = Math.max(Number(words) || 0, 0);
  const safeWpm =
    Number.isFinite(baseWpm) && baseWpm > 0 ? baseWpm : BASE_READING_WPM;
  const safeSpeed = clampReadingSpeed(speed);
  return safeWords > 0 ? (safeWords / (safeWpm * safeSpeed)) * 60 : 0;
}

/** Total spoken seconds for a whole document's word count at ``speed``. */
export function durationSecondsFromWords(
  words: number,
  speed = 1,
): number {
  return secondsForWords(words, speed);
}

/**
 * Build the whole speed-adjusted timeline in one pass. ``pages`` must already
 * have Auto-Skip applied (blanked sentences are fine: they count as 0 words).
 */
export function computeReadingTimeline(
  pages: ReadingTimePage[],
  options: { speed?: number; baseWpm?: number } = {},
): ReadingTimeline {
  const speed = clampReadingSpeed(options.speed ?? 1);
  const baseWpm =
    Number.isFinite(options.baseWpm) && (options.baseWpm ?? 0) > 0
      ? (options.baseWpm as number)
      : BASE_READING_WPM;
  const secondsPerWord = 60 / (baseWpm * speed);

  let runningSeconds = 0;
  let totalWords = 0;
  const clocks: ReadingPageClock[] = (pages ?? []).map((page, index) => {
    const sentences = page?.sentences ?? [];
    const sentenceStarts: number[] = [];
    let pageWords = 0;
    for (const sentence of sentences) {
      sentenceStarts.push(runningSeconds + pageWords * secondsPerWord);
      pageWords += countReadableWords(sentence);
    }
    const startSeconds = runningSeconds;
    const endSeconds = runningSeconds + pageWords * secondsPerWord;
    runningSeconds = endSeconds;
    totalWords += pageWords;
    return {
      page: page?.page ?? index + 1,
      words: pageWords,
      startSeconds,
      endSeconds,
      sentenceStarts,
    };
  });

  return {
    speed,
    baseWpm,
    totalWords,
    totalSeconds: runningSeconds,
    pages: clocks,
  };
}

/** Seconds elapsed at the start of a page/sentence position. */
export function elapsedSecondsForPosition(
  timeline: ReadingTimeline,
  pageIndex: number,
  sentenceIndex: number,
): number {
  if (timeline.pages.length === 0) return 0;
  const page =
    timeline.pages[
      Math.min(Math.max(Math.trunc(pageIndex) || 0, 0), timeline.pages.length - 1)
    ];
  const starts = page.sentenceStarts;
  if (starts.length === 0) return page.startSeconds;
  const index = Math.min(
    Math.max(Math.trunc(sentenceIndex) || 0, 0),
    starts.length - 1,
  );
  return starts[index];
}

/** Fraction (0..1) of the document at the start of a page/sentence. */
export function fractionForPosition(
  timeline: ReadingTimeline,
  pageIndex: number,
  sentenceIndex: number,
): number {
  if (timeline.totalSeconds <= 0) return 0;
  return clampFraction(
    elapsedSecondsForPosition(timeline, pageIndex, sentenceIndex) /
      timeline.totalSeconds,
  );
}

/**
 * Map a 0..1 scrub fraction onto an exact page/sentence pair. Always returns
 * indices inside the supplied pages/sentences (never out of bounds), preferring
 * the last sentence that has started by the target instant.
 */
export function positionForFraction(
  timeline: ReadingTimeline,
  fraction: number,
): ReadingPosition {
  if (timeline.pages.length === 0) {
    return { pageIndex: 0, sentenceIndex: 0, page: 1, seconds: 0 };
  }
  const target = clampFraction(fraction) * Math.max(timeline.totalSeconds, 0);

  let pageIndex = 0;
  for (let index = 0; index < timeline.pages.length; index += 1) {
    if (timeline.pages[index].startSeconds <= target) pageIndex = index;
  }
  const page = timeline.pages[pageIndex];
  const starts = page.sentenceStarts;
  let sentenceIndex = 0;
  if (starts.length > 0) {
    for (let index = 0; index < starts.length; index += 1) {
      if (starts[index] <= target) sentenceIndex = index;
    }
  }
  return {
    pageIndex,
    sentenceIndex,
    page: page.page,
    seconds: target,
  };
}

/**
 * Compact reading clock: ``MM:SS`` under an hour, ``H:MM:SS`` above. Used in
 * the dock, the scrub preview pill, and every timeline timestamp so nothing
 * wraps or clips on a phone.
 */
export function formatReadingClock(totalSeconds: number): string {
  const seconds = Math.max(Math.round(Number(totalSeconds) || 0), 0);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(remainder)}`;
  return `${minutes}:${pad(remainder)}`;
}

export interface ReadingClockLabels {
  elapsed: string;
  total: string;
  remaining: string;
}

/** Elapsed / total / remaining strings for the bottom dock. */
export function readingClockLabels(
  elapsedSeconds: number,
  totalSeconds: number,
): ReadingClockLabels {
  const total = Math.max(Number(totalSeconds) || 0, 0);
  const elapsed = Math.min(Math.max(Number(elapsedSeconds) || 0, 0), total);
  return {
    elapsed: formatReadingClock(elapsed),
    total: formatReadingClock(total),
    remaining: formatReadingClock(Math.max(total - elapsed, 0)),
  };
}
