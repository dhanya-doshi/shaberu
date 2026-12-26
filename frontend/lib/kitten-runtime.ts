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
// Clause splitting (~10–14 words per inference request)
// ---------------------------------------------------------------------------

const CLAUSE_MIN_WORDS = 8;
const CLAUSE_TARGET_WORDS = 12;
const CLAUSE_MAX_WORDS = 14;
const CLAUSE_BREAK_END = /[,;:—–][)"'\]]?$/;
const CLAUSE_CONJUNCTION_START =
  /^(and|but|or|so|yet|because|which|while|when|where|although|though|unless|since|if)\b/i;

/**
 * Split a long sentence into speech-sized clauses (~10–14 words each), preferring
 * punctuation and conjunction boundaries so KittenTTS can synthesize/pre-buffer
 * smaller chunks instead of one giant inference request.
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
    if (remaining <= CLAUSE_MAX_WORDS) {
      const tail = words.slice(start).join(" ");
      if (clauses.length > 0) {
        const tailWords = words.length - start;
        const prev = clauses[clauses.length - 1].split(" ");
        if (tailWords < 4 && prev.length + tailWords <= CLAUSE_MAX_WORDS + 2) {
          clauses[clauses.length - 1] = `${clauses[clauses.length - 1]} ${tail}`;
          break;
        }
      }
      clauses.push(tail);
      break;
    }
    const maxBreak = start + CLAUSE_MAX_WORDS - 1;
    const minBreak = start + CLAUSE_MIN_WORDS - 1;
    let breakAt = -1;
    // Prefer punctuation boundary closest to the 14-word cap.
    for (let index = maxBreak; index >= minBreak; index -= 1) {
      if (CLAUSE_BREAK_END.test(words[index])) {
        breakAt = index;
        break;
      }
    }
    // Otherwise prefer a conjunction boundary near the 12-word target.
    if (breakAt < 0) {
      for (let index = start + CLAUSE_TARGET_WORDS - 1; index <= maxBreak; index += 1) {
        if (index + 1 < words.length && CLAUSE_CONJUNCTION_START.test(words[index + 1])) {
          breakAt = index;
          break;
        }
      }
    }
    // Fall back to a balanced 12-word break.
    if (breakAt < 0) {
      breakAt = start + CLAUSE_TARGET_WORDS - 1;
    }
    clauses.push(words.slice(start, breakAt + 1).join(" "));
    start = breakAt + 1;
  }
  return clauses.filter((clause) => clause.length > 0);
}

export const KITTEN_PREFETCH_CLAUSES = 3;
export const KITTEN_CLAUSE_TARGET_WORDS = CLAUSE_TARGET_WORDS;
export const KITTEN_CLAUSE_MAX_WORDS = CLAUSE_MAX_WORDS;
