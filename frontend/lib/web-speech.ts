/**
 * Native Web Speech API adapter.
 *
 * The browser's built-in `speechSynthesis` engine is the instant, zero-download
 * fallback while the Apache-2.0 Kokoro-82M model initializes in the Web Worker,
 * and the primary engine for locales Kokoro does not ship (Cantonese `zh-HK`,
 * Indian English `en-IN`, ...). It is also the graceful fallback whenever
 * Kokoro synthesis fails for a sentence.
 */

export interface WebSpeechLocalePick {
  /** BCP-47 tag handed to `SpeechSynthesisUtterance.lang`. */
  lang: string;
  /** The matching device voice, when the browser exposes one. */
  voice: SpeechSynthesisVoice | null;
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
 * Pick the best device voice for a list of preferred locales.
 *
 * Locales are tried in order (e.g. `["zh-HK", "zh"]`); the first locale with a
 * matching device voice wins, otherwise the first locale becomes the utterance
 * language and lets the OS choose the voice.
 */
export function pickWebSpeechLocale(
  preferredLocales: string[],
  voices: SpeechSynthesisVoice[] = listDeviceVoices(),
): WebSpeechLocalePick {
  const fallbackLang = preferredLocales[0] ?? "";
  if (voices.length === 0) {
    return { lang: fallbackLang, voice: null };
  }
  for (const locale of preferredLocales) {
    const exact = voices.find(
      (voice) => voice.lang.toLowerCase() === locale.toLowerCase(),
    );
    if (exact) return { lang: exact.lang, voice: exact };
  }
  for (const locale of preferredLocales) {
    const primary = locale.split("-")[0]?.toLowerCase();
    if (!primary) continue;
    const partial = voices.find(
      (voice) => voice.lang.toLowerCase().split("-")[0] === primary,
    );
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
