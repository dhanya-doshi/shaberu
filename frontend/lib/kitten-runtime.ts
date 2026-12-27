/**
 * Pure helpers shared by the KittenTTS worker, the main-thread store, and
 * unit tests for the WASM threading / SIMD configuration.
 *
 * ONNX Runtime Web can only use more than one WASM thread when the page is
 * cross-origin isolated (SharedArrayBuffer). Phones cannot use many threads
 * productively for a 15M-parameter model, so the runtime caps mobile devices
 * at 2 threads and desktop devices at 4.
 */

export type KittenThreadPreference = "auto" | 1 | 2 | 4;

export const KITTEN_THREAD_OPTIONS: readonly KittenThreadPreference[] = [
  "auto",
  1,
  2,
  4,
];

export const KITTEN_MOBILE_THREAD_CAP = 2;
export const KITTEN_DESKTOP_THREAD_CAP = 4;

const MOBILE_UA_PATTERN = /Mobi|Android|iPhone|iPad|iPod/i;

/** Best-effort mobile detection from a navigator-like object. */
export function detectKittenMobile(
  nav:
    | { userAgent?: string | null; maxTouchPoints?: number | null }
    | null
    | undefined,
): boolean {
  const userAgent = String(nav?.userAgent ?? "");
  if (MOBILE_UA_PATTERN.test(userAgent)) return true;
  const touchPoints = Number(nav?.maxTouchPoints ?? 0);
  if (touchPoints > 1 && /Macintosh/i.test(userAgent)) return true;
  return false;
}

export function parseKittenThreadPreference(
  raw: string | null | undefined,
): KittenThreadPreference {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "1" || value === "2" || value === "4") {
    return Number(value) as 1 | 2 | 4;
  }
  return "auto";
}

function normalizeThreadPreference(
  preference: KittenThreadPreference | string | number | null | undefined,
): KittenThreadPreference {
  return parseKittenThreadPreference(
    typeof preference === "number" ? String(preference) : preference,
  );
}

/**
 * Effective `ort.env.wasm.numThreads`:
 * - Not cross-origin isolated -> 1 (SharedArrayBuffer is unavailable).
 * - Isolated -> min(cap, hardwareConcurrency) where cap is 2 mobile / 4
 *   desktop; an explicit 1/2/4 preference is clamped by the same cap and by
 *   the device's actual hardware concurrency.
 */
export function computeKittenNumThreads(options: {
  isolated: boolean;
  hardwareConcurrency?: number | null;
  mobile?: boolean | null;
  preference?: KittenThreadPreference | string | number | null;
}): number {
  if (!options.isolated) return 1;
  const mobile = Boolean(options.mobile);
  const cap = mobile ? KITTEN_MOBILE_THREAD_CAP : KITTEN_DESKTOP_THREAD_CAP;
  const hardware = Math.max(Math.trunc(Number(options.hardwareConcurrency) || 0), 0);
  const available = hardware > 0 ? Math.min(cap, hardware) : cap;
  const preference = normalizeThreadPreference(options.preference);
  if (preference === "auto") return available;
  return Math.max(1, Math.min(preference, available));
}

// ---------------------------------------------------------------------------
// Clause splitting (fast-start first clause + wider prefetched follow-ups)
// ---------------------------------------------------------------------------

/**
 * Two-tier clause sizing:
 * - The first clause after Play/Seek is deliberately short (4–7 words) so
 *   the first neural audio arrives quickly and screen-off playback starts
 *   almost immediately.
 * - Follow-up clauses that are prefetched while the first plays widen to
 *   12–16 words so the worker needs fewer inference calls overall.
 */
const FIRST_CLAUSE_MIN_WORDS = 4;
const FIRST_CLAUSE_TARGET_WORDS = 5;
const FIRST_CLAUSE_MAX_WORDS = 7;
const CLAUSE_MIN_WORDS = 12;
const CLAUSE_TARGET_WORDS = 14;
const CLAUSE_MAX_WORDS = 16;
/** Existing merge tolerance: a tiny tail may join its previous clause. */
const TAIL_MERGE_MAX_WORDS = CLAUSE_MAX_WORDS + 2;
const CLAUSE_BREAK_END = /[,;:—–][)"'\]]?$/;
const CLAUSE_CONJUNCTION_START =
  /^(and|but|or|so|yet|because|which|while|when|where|although|though|unless|since|if)\b/i;

function pickBreakIndex(
  words: string[],
  start: number,
  minWords: number,
  maxWords: number,
  targetWords: number,
): number {
  const minIndex = start + minWords - 1;
  const maxIndex = Math.min(start + maxWords - 1, words.length - 1);
  // Prefer the punctuation boundary closest to the window's max.
  for (let index = maxIndex; index >= minIndex; index -= 1) {
    if (CLAUSE_BREAK_END.test(words[index])) return index;
  }
  // Otherwise prefer a conjunction boundary near the target window.
  const targetIndex = Math.min(
    Math.max(start + targetWords - 1, minIndex),
    maxIndex,
  );
  for (let index = targetIndex; index <= maxIndex; index += 1) {
    if (
      index + 1 < words.length &&
      CLAUSE_CONJUNCTION_START.test(words[index + 1])
    ) {
      return index;
    }
  }
  for (let index = targetIndex - 1; index >= minIndex; index -= 1) {
    if (
      index + 1 < words.length &&
      CLAUSE_CONJUNCTION_START.test(words[index + 1])
    ) {
      return index;
    }
  }
  return targetIndex;
}

/**
 * Split a long sentence into speech-sized clauses: a short 4–7 word first
 * clause for a fast start, then 12–16 word follow-up clauses. Punctuation and
 * conjunction boundaries are preferred so clauses break naturally.
 */
export function splitKittenClauses(text: string): string[] {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const words = clean.split(" ");
  if (words.length <= CLAUSE_MAX_WORDS) return [clean];

  const clauses: string[] = [];
  let start = 0;
  while (start < words.length) {
    const remaining = words.length - start;
    if (clauses.length === 0) {
      // Reserve at least 12 words for the follow-up clause whenever the
      // sentence is long enough to need one.
      const maxFirst = Math.max(
        FIRST_CLAUSE_MIN_WORDS,
        Math.min(FIRST_CLAUSE_MAX_WORDS, remaining - CLAUSE_MIN_WORDS),
      );
      const minFirst = Math.min(FIRST_CLAUSE_MIN_WORDS, maxFirst);
      const targetFirst = Math.min(FIRST_CLAUSE_TARGET_WORDS, maxFirst);
      const breakAt = pickBreakIndex(
        words,
        start,
        minFirst,
        maxFirst,
        targetFirst,
      );
      clauses.push(words.slice(start, breakAt + 1).join(" "));
      start = breakAt + 1;
      continue;
    }

    if (remaining <= CLAUSE_MAX_WORDS) {
      clauses.push(words.slice(start).join(" "));
      break;
    }

    // Non-final follow-up: pick a 12–16 word window that leaves either zero
    // or at least 12 words for the next clause (avoid tiny orphans).
    let maxChunk = CLAUSE_MAX_WORDS;
    while (
      maxChunk > CLAUSE_MIN_WORDS &&
      remaining - maxChunk > 0 &&
      remaining - maxChunk < CLAUSE_MIN_WORDS
    ) {
      maxChunk -= 1;
    }
    if (remaining - maxChunk > 0 && remaining - maxChunk < CLAUSE_MIN_WORDS) {
      // The remainder cannot form a 12+ word clause (e.g. 17–23 words):
      // absorb it into this clause unless a tiny tail can merge cleanly.
      if (remaining <= TAIL_MERGE_MAX_WORDS) {
        clauses.push(words.slice(start).join(" "));
        break;
      }
      maxChunk = Math.min(CLAUSE_MAX_WORDS, remaining);
    }
    const target = Math.min(CLAUSE_TARGET_WORDS, maxChunk);
    const breakAt = pickBreakIndex(
      words,
      start,
      CLAUSE_MIN_WORDS,
      maxChunk,
      target,
    );
    clauses.push(words.slice(start, breakAt + 1).join(" "));
    start = breakAt + 1;
  }

  // Merge a very short final tail into its previous clause when it fits the
  // existing merge tolerance (keeps the last prefetch from being a stub).
  if (clauses.length > 1) {
    const lastWords = clauses[clauses.length - 1].split(" ");
    const prevWords = clauses[clauses.length - 2].split(" ");
    if (
      lastWords.length < CLAUSE_MIN_WORDS &&
      prevWords.length + lastWords.length <= TAIL_MERGE_MAX_WORDS
    ) {
      clauses[clauses.length - 2] = `${clauses[clauses.length - 2]} ${
        clauses[clauses.length - 1]
      }`;
      clauses.pop();
    }
  }
  return clauses.filter((clause) => clause.length > 0);
}

export const KITTEN_PREFETCH_CLAUSES = 3;
export const KITTEN_FIRST_CLAUSE_MIN_WORDS = FIRST_CLAUSE_MIN_WORDS;
export const KITTEN_FIRST_CLAUSE_MAX_WORDS = FIRST_CLAUSE_MAX_WORDS;
export const KITTEN_CLAUSE_MIN_WORDS = CLAUSE_MIN_WORDS;
export const KITTEN_CLAUSE_TARGET_WORDS = CLAUSE_TARGET_WORDS;
export const KITTEN_CLAUSE_MAX_WORDS = CLAUSE_MAX_WORDS;
