/**
 * Clause chunking for Kokoro-82M synthesis.
 *
 * A single very long sentence makes `generate_from_ids` produce one huge audio
 * tensor: it is slow (the usual cause of a `synthesis-timeout`), and the
 * tokenizer truncates past ~510 tokens so the tail of the sentence is silently
 * dropped. Splitting text into ~15–22 word clauses keeps every inference call
 * small and fast, and lets the worker concatenate the results.
 *
 * The chunker is deliberately pure and deterministic so it can be unit-tested
 * without a browser or the model:
 *
 * - sentences (split on `.!?…`) of `maxWords` words or fewer are kept whole;
 * - longer sentences are split into balanced word chunks, each `maxWords`
 *   words or fewer;
 * - joining every returned clause with a single space reproduces the
 *   whitespace-normalised input exactly (no words lost or duplicated).
 */

/** Target lower bound for a clause (a soft guide, not a hard floor). */
export const CLAUSE_MIN_WORDS = 15;
/** Hard upper bound: no clause ever exceeds this many words. */
export const CLAUSE_MAX_WORDS = 22;

/** Sentence terminator run (ASCII + the Unicode ellipsis). */
const SENTENCE_PATTERN = /[^.!?…]+[.!?…]*/g;

/** Collapse all whitespace runs to single spaces and trim. */
export function normalizeSpeechText(text: string): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

/** Count whitespace-separated words in a clause. */
export function countSpeechWords(text: string): number {
  const normalized = normalizeSpeechText(text);
  if (!normalized) return 0;
  return normalized.split(" ").length;
}

/**
 * Split a long sentence into balanced word chunks, each at most ``maxWords``
 * long. Chunks are contiguous word ranges, so re-joining them with a single
 * space reproduces the sentence.
 */
function chunkLongSentence(
  sentence: string,
  maxWords: number,
): string[] {
  const words = sentence.split(" ").filter(Boolean);
  if (words.length <= maxWords) return [sentence];
  const chunkCount = Math.ceil(words.length / maxWords);
  const base = Math.floor(words.length / chunkCount);
  const remainder = words.length % chunkCount;
  const chunks: string[] = [];
  let cursor = 0;
  for (let index = 0; index < chunkCount; index += 1) {
    const size = base + (index < remainder ? 1 : 0);
    if (size <= 0) continue;
    chunks.push(words.slice(cursor, cursor + size).join(" "));
    cursor += size;
  }
  return chunks;
}

/**
 * Split ``text`` into speech clauses of at most ``maxWords`` words.
 *
 * @param text raw sentence(s) to chunk
 * @param options.minWords soft lower target (informational; balanced chunking
 *   may produce shorter chunks when the sentence is only slightly over the
 *   upper bound)
 * @param options.maxWords hard upper bound per clause (default 22)
 */
export function splitIntoSpeechClauses(
  text: string,
  options: { minWords?: number; maxWords?: number } = {},
): string[] {
  const maxWords = Math.max(Math.trunc(options.maxWords ?? CLAUSE_MAX_WORDS), 1);
  const normalized = normalizeSpeechText(text);
  if (!normalized) return [];

  const sentences = normalized.match(SENTENCE_PATTERN) ?? [normalized];
  const clauses: string[] = [];
  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if (countSpeechWords(sentence) <= maxWords) {
      clauses.push(sentence);
      continue;
    }
    clauses.push(...chunkLongSentence(sentence, maxWords));
  }
  return clauses.filter((clause) => clause.length > 0);
}
