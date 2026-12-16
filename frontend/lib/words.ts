import type { WordBoundary } from "./types";

export const DEFAULT_MS_PER_CHAR = 60;
export const MIN_ESTIMATED_SPEECH_MS = 240;

export interface SentencePart {
  type: "word" | "space";
  text: string;
  start: number;
  end: number;
  /** 0-based whitespace-token index, or -1 for whitespace. */
  wordIndex: number;
}

/**
 * Split a sentence into word/whitespace runs while preserving exact character
 * offsets. Reassembling ``parts.text`` reproduces the original sentence, which
 * keeps browser text selection offsets exact.
 */
export function tokenizeSentence(text: string): SentencePart[] {
  const source = String(text ?? "");
  const parts: SentencePart[] = [];
  let cursor = 0;
  let wordIndex = 0;
  while (cursor < source.length) {
    const isSpace = /\s/.test(source[cursor]);
    let next = cursor + 1;
    while (next < source.length && /\s/.test(source[next]) === isSpace) {
      next += 1;
    }
    parts.push({
      type: isSpace ? "space" : "word",
      text: source.slice(cursor, next),
      start: cursor,
      end: next,
      wordIndex: isSpace ? -1 : wordIndex,
    });
    if (!isSpace) wordIndex += 1;
    cursor = next;
  }
  return parts;
}

export function splitWordTokens(text: string): string[] {
  return tokenizeSentence(text)
    .filter((part) => part.type === "word")
    .map((part) => part.text);
}

export function estimateSentenceDurationMs(text: string): number {
  const source = String(text ?? "");
  const tokenCount = splitWordTokens(source).length;
  return Math.max(
    Math.round(source.length * DEFAULT_MS_PER_CHAR),
    MIN_ESTIMATED_SPEECH_MS,
    tokenCount,
  );
}

export function makeProportionalWordBoundaries(
  text: string,
  durationMs?: number | null,
): WordBoundary[] {
  const tokens = splitWordTokens(text);
  if (tokens.length === 0) return [];
  const totalDuration =
    typeof durationMs === "number" &&
    Number.isFinite(durationMs) &&
    durationMs > 0
      ? Math.max(durationMs, tokens.length)
      : estimateSentenceDurationMs(text);
  const weights = tokens.map((token) => Math.max(token.length, 1));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  let elapsed = 0;
  return tokens.map((token, index) => {
    const start = Math.round((elapsed / totalWeight) * totalDuration);
    elapsed += weights[index];
    const end = Math.round((elapsed / totalWeight) * totalDuration);
    return {
      text: token,
      offset_ms: start,
      duration_ms: Math.max(end - start, 1),
    };
  });
}

/**
 * Ensure boundary metadata lines up one-to-one with the rendered words,
 * falling back to character-proportional timings when it does not.
 */
export function normalizeWordBoundaries(
  text: string,
  boundaries: WordBoundary[] | null | undefined,
  durationMs?: number | null,
): WordBoundary[] {
  const tokens = splitWordTokens(text);
  if (tokens.length === 0) return [];
  const usable = Array.isArray(boundaries)
    ? boundaries.filter(
        (boundary) =>
          boundary &&
          typeof boundary.text === "string" &&
          Number.isFinite(Number(boundary.offset_ms)) &&
          Number.isFinite(Number(boundary.duration_ms)),
      )
    : [];
  if (usable.length === tokens.length) {
    return usable.map((boundary) => ({
      text: String(boundary.text),
      offset_ms: Math.max(Math.round(Number(boundary.offset_ms)), 0),
      duration_ms: Math.max(Math.round(Number(boundary.duration_ms)), 1),
    }));
  }
  const inferredDuration =
    typeof durationMs === "number" && Number.isFinite(durationMs)
      ? durationMs
      : usable.length > 0
        ? Math.max(
            ...usable.map(
              (boundary) =>
                Number(boundary.offset_ms) + Number(boundary.duration_ms),
            ),
          )
        : undefined;
  return makeProportionalWordBoundaries(text, inferredDuration);
}

export function findActiveWordIndex(
  boundaries: WordBoundary[] | null | undefined,
  timeMs: number,
): number {
  if (!Array.isArray(boundaries) || boundaries.length === 0) return -1;
  if (!Number.isFinite(timeMs)) return -1;
  if (timeMs < boundaries[0].offset_ms) return -1;
  for (let index = boundaries.length - 1; index >= 0; index -= 1) {
    if (timeMs >= boundaries[index].offset_ms) return index;
  }
  return -1;
}

export function resolveWordStartMs(
  boundaries: WordBoundary[] | null | undefined,
  wordIndex: number,
  text: string,
  durationMs?: number | null,
): number {
  const safeIndex = Math.max(Math.trunc(wordIndex) || 0, 0);
  const list =
    Array.isArray(boundaries) && boundaries.length > 0
      ? boundaries
      : makeProportionalWordBoundaries(text, durationMs);
  if (safeIndex >= list.length) {
    const fallback = makeProportionalWordBoundaries(text, durationMs);
    return fallback[safeIndex]?.offset_ms ?? 0;
  }
  return Math.max(Math.round(Number(list[safeIndex]?.offset_ms) || 0), 0);
}

export interface SegmentLike {
  text: string;
  color: string | null;
  match: boolean;
}

export type WordPiece = SegmentLike;

/**
 * Slice sentence segments down to one word's character range so saved
 * highlights and active search matches stay visible inside clickable words.
 */
export function sliceSegmentsForWord(
  sentence: string,
  start: number,
  end: number,
  segments: SegmentLike[],
): WordPiece[] {
  const pieces: WordPiece[] = [];
  let cursor = 0;
  for (const segment of segments ?? []) {
    const segmentStart = cursor;
    const segmentEnd = cursor + segment.text.length;
    cursor = segmentEnd;
    const from = Math.max(start, segmentStart);
    const to = Math.min(end, segmentEnd);
    if (to <= from) continue;
    const text = sentence.slice(from, to);
    if (!text) continue;
    pieces.push({ text, color: segment.color, match: segment.match });
  }
  return pieces;
}
