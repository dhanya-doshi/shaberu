/**
 * Native Web Speech API adapter.
 *
 * The browser's built-in `speechSynthesis` engine is the primary path for
 * locales Kokoro does not ship (Cantonese `zh-HK`, Indian English `en-IN`),
 * the explicit Fast Native Voice opt-in (off by default), and the visibly
 * reported last-resort fallback if in-browser Kokoro synthesis genuinely
 * crashes. It is never used to silently replace Kokoro while the model loads.
 */

export interface WebSpeechLocalePick {
  /** BCP-47 tag handed to `SpeechSynthesisUtterance.lang`. */
  lang: string;
  /** The matching device voice, when the browser exposes one. */
  voice: SpeechSynthesisVoice | null;
}

export type WebSpeechGender = "female" | "male";

/**
 * Explicit gender tokens found in device voice names/URIs. Matching is done
 * token-by-token (never substring matching), so `"female"` can never satisfy
 * a `"male"` check even though it contains the letters "male".
 */
const FEMALE_GENDER_TOKENS = new Set([
  "female",
  "woman",
  "girl",
  "lady",
  "madam",
  "ms",
  "mrs",
  "miss",
  "f",
  "fem",
]);
const MALE_GENDER_TOKENS = new Set([
  "male",
  "man",
  "boy",
  "gentleman",
  "sir",
  "mr",
  "m",
  "masc",
]);

/**
 * Classify a device voice by its explicit gender tokens, or return null when
 * the voice has no unambiguous marker. Never guesses from substring matches.
 */
export function webSpeechVoiceGender(
  voice: Pick<SpeechSynthesisVoice, "name"> & { voiceURI?: string },
): WebSpeechGender | null {
  const raw = `${voice.name ?? ""} ${voice.voiceURI ?? ""}`.toLowerCase();
  if (!raw.trim()) return null;
  const tokens = raw.split(/[^a-z0-9]+/).filter(Boolean);
  let female = false;
  let male = false;
  for (const token of tokens) {
    if (FEMALE_GENDER_TOKENS.has(token)) female = true;
    if (MALE_GENDER_TOKENS.has(token)) male = true;
  }
  if (female === male) return null; // both or neither: unknown, never guessed
  return female ? "female" : "male";
}

export function isWebSpeechSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.SpeechSynthesisUtterance === "function"
  );
}

/** All device voices, defensively (the list loads asynchronously in some browsers). */
export function listDeviceVoices(): SpeechSynthesisVoice[] {
  if (!isWebSpeechSupported()) return [];
  try {
    return window.speechSynthesis.getVoices() ?? [];
  } catch {
    return [];
  }
}

/**
 * Pick the best device voice for a list of preferred locales and, optionally,
 * an explicit gender.
 *
 * Locales are tried in order (e.g. `["zh-HK", "zh"]`). When a gender is given,
 * voices with a matching explicit gender token win; voices with no explicit
 * marker may be used only when no same-gender voice exists, and a voice
 * explicitly marked as the opposite gender is never selected. If no suitable
 * voice is exposed, the first locale becomes the utterance language and lets
 * the OS choose.
 */
export function pickWebSpeechLocale(
  preferredLocales: string[],
  voices: SpeechSynthesisVoice[] = listDeviceVoices(),
  gender: WebSpeechGender | null = null,
): WebSpeechLocalePick {
  const fallbackLang = preferredLocales[0] ?? "";
  if (voices.length === 0) {
    return { lang: fallbackLang, voice: null };
  }

  const exactMatch = (voice: SpeechSynthesisVoice, locale: string) =>
    voice.lang.toLowerCase() === locale.toLowerCase();
  const primaryMatch = (voice: SpeechSynthesisVoice, locale: string) => {
    const primary = locale.split("-")[0]?.toLowerCase();
    return Boolean(primary) &&
      voice.lang.toLowerCase().split("-")[0] === primary;
  };

  if (gender) {
    const explicitSameGender = (voice: SpeechSynthesisVoice) =>
      webSpeechVoiceGender(voice) === gender;
    const unknownGender = (voice: SpeechSynthesisVoice) =>
      webSpeechVoiceGender(voice) === null;

    // 1. Exact locale + explicit matching gender.
    for (const locale of preferredLocales) {
      const match = voices.find(
        (voice) => exactMatch(voice, locale) && explicitSameGender(voice),
      );
      if (match) return { lang: match.lang, voice: match };
    }
    // 2. Same primary language + explicit matching gender.
    for (const locale of preferredLocales) {
      const match = voices.find(
        (voice) => primaryMatch(voice, locale) && explicitSameGender(voice),
      );
      if (match) return { lang: match.lang, voice: match };
    }
    // 3. Exact locale without a gender marker (never knowingly opposite).
    for (const locale of preferredLocales) {
      const match = voices.find(
        (voice) => exactMatch(voice, locale) && unknownGender(voice),
      );
      if (match) return { lang: match.lang, voice: match };
    }
    // 4. Same primary language without a gender marker.
    for (const locale of preferredLocales) {
      const match = voices.find(
        (voice) => primaryMatch(voice, locale) && unknownGender(voice),
      );
      if (match) return { lang: match.lang, voice: match };
    }
    return { lang: fallbackLang, voice: null };
  }

  for (const locale of preferredLocales) {
    const exact = voices.find((voice) => exactMatch(voice, locale));
    if (exact) return { lang: exact.lang, voice: exact };
  }
  for (const locale of preferredLocales) {
    const partial = voices.find((voice) => primaryMatch(voice, locale));
    if (partial) return { lang: partial.lang, voice: partial };
  }
  return { lang: fallbackLang, voice: null };
}

/** Create a configured utterance for a sentence. */
export function createWebSpeechUtterance(
  text: string,
  pick: WebSpeechLocalePick,
  rate: number,
): SpeechSynthesisUtterance {
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = pick.lang;
  if (pick.voice) utterance.voice = pick.voice;
  utterance.rate = Math.min(Math.max(rate, 0.5), 3);
  return utterance;
}

/** Pause narration (keeps the current sentence position). */
export function pauseWebSpeech(): void {
  if (!isWebSpeechSupported()) return;
  try {
    window.speechSynthesis.pause();
  } catch {
    // Some engines throw when nothing is speaking; safe to ignore.
  }
}

/** Resume a paused narration. */
export function resumeWebSpeech(): void {
  if (!isWebSpeechSupported()) return;
  try {
    window.speechSynthesis.resume();
  } catch {
    // Ignore engines that reject a resume without a paused utterance.
  }
}

/** Cancel everything queued or currently speaking. */
export function cancelWebSpeech(): void {
  if (!isWebSpeechSupported()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    // Cancellation failures must never break playback control.
  }
}

/**
 * Chrome/Android can silently stop a long utterance without firing ``end``.
 * Nudge the queue periodically and report a stalled engine so playback can
 * continue to the next sentence instead of freezing forever.
 */
export function startWebSpeechWatchdog(options: {
  /** True while the user deliberately paused playback. */
  isPaused: () => boolean;
  /** Called once when speech stalled without an end/error event. */
  onStalled: () => void;
  /** True only after the utterance has started speaking. */
  hasStarted: () => boolean;
  /** True when the utterance already settled (end/error/cancel). */
  isSettled: () => boolean;
  intervalMs?: number;
  keepAliveMs?: number;
  stallTicks?: number;
}): () => void {
  if (!isWebSpeechSupported()) return () => undefined;
  const intervalMs = options.intervalMs ?? 500;
  const keepAliveMs = options.keepAliveMs ?? 10_000;
  const stallTicks = options.stallTicks ?? 4;
  let lastNudge = Date.now();
  let idleTicks = 0;

  const tick = () => {
    if (options.isSettled()) return;
    const synth = window.speechSynthesis;
    if (options.isPaused() || synth.paused) {
      idleTicks = 0;
      return;
    }
    if (options.hasStarted() && !synth.speaking && !synth.pending) {
      idleTicks += 1;
      if (idleTicks >= stallTicks) {
        options.onStalled();
      }
      return;
    }
    idleTicks = 0;
    if (Date.now() - lastNudge >= keepAliveMs && synth.speaking) {
      lastNudge = Date.now();
      try {
        // Pause+resume keeps long utterances alive past Chrome's timeout.
        synth.pause();
        synth.resume();
      } catch {
        // Ignore engines that reject pause/resume while speaking.
      }
    }
  };

  const timer = window.setInterval(tick, intervalMs);
  return () => window.clearInterval(timer);
}
