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

// ---------------------------------------------------------------------------
// Batch 13: device-voice catalog, filters, preview, and persistence
// ---------------------------------------------------------------------------

/**
 * Gender classification for the Browser TTS (Device Voices) section.
 *
 * Strict exact-token matching with word boundaries: `"female"` can NEVER be
 * classified as `"male"` (the token sets are disjoint and matched whole).
 * Voices with no unambiguous marker classify as `"device"` (Device/Other) —
 * never a guess.
 */
export type DeviceVoiceGender = "female" | "male" | "device";

const DEVICE_FEMALE_TOKENS = new Set([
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
  "zira",
  "hazel",
  "susan",
  "samantha",
  "victoria",
  "karen",
  "moira",
  "tessa",
  "fiona",
  "veena",
  "lekha",
  "swara",
  "kalpana",
]);
const DEVICE_MALE_TOKENS = new Set([
  "male",
  "man",
  "boy",
  "gentleman",
  "sir",
  "mr",
  "m",
  "masc",
  "daniel",
  "alex",
  "fred",
  "tom",
  "mark",
  "james",
  "george",
  "arthur",
  "oliver",
  "thomas",
  "ravi",
  "hemant",
  "madhur",
]);

export function classifyDeviceVoiceGender(
  voice: Pick<SpeechSynthesisVoice, "name"> & { voiceURI?: string },
): DeviceVoiceGender {
  const raw = `${voice.name ?? ""} ${voice.voiceURI ?? ""}`.toLowerCase();
  if (!raw.trim()) return "device";
  // Split on every non-alphanumeric character (hyphens included) so
  // "female-1" tokenizes to "female" + "1" — exact whole-token matching,
  // never substring matching.
  const tokens = raw.split(/[^a-z0-9]+/).filter(Boolean);
  let female = false;
  let male = false;
  for (const token of tokens) {
    if (DEVICE_FEMALE_TOKENS.has(token)) female = true;
    if (DEVICE_MALE_TOKENS.has(token)) male = true;
  }
  // Exact-token matching: "female" only ever hits the female set, so it can
  // never satisfy the male check even though it contains the letters "male".
  if (female && !male) return "female";
  if (male && !female) return "male";
  return "device";
}

const LANGUAGE_LABELS: Record<string, string> = {
  en: "English",
  ja: "Japanese",
  hi: "Hindi",
  zh: "Chinese",
  "zh-cmn": "Mandarin",
  "zh-yue": "Cantonese",
  ko: "Korean",
  fr: "French",
  de: "German",
  es: "Spanish",
  it: "Italian",
  pt: "Portuguese",
  ru: "Russian",
  ar: "Arabic",
  bn: "Bengali",
  ta: "Tamil",
  te: "Telugu",
  mr: "Marathi",
  ur: "Urdu",
  vi: "Vietnamese",
  th: "Thai",
  id: "Indonesian",
  nl: "Dutch",
  pl: "Polish",
  tr: "Turkish",
  sw: "Swahili",
};

const REGION_LABELS: Record<string, string> = {
  us: "US",
  gb: "UK",
  uk: "UK",
  in: "India",
  au: "Australia",
  ca: "Canada",
  ie: "Ireland",
  za: "South Africa",
  cn: "China",
  hk: "Hong Kong",
  tw: "Taiwan",
  sg: "Singapore",
  my: "Malaysia",
};

/**
 * Human-readable Language/Accent label parsed from `voice.lang`
 * (e.g. `en-US` → "English (US)", `en-GB` → "English (UK)", `en-IN` →
 * "English (India)", `ja-JP` → "Japanese"). Unknown tags fall back to the
 * raw BCP-47 tag so the picker never shows an empty label.
 */
export function deviceVoiceLanguageLabel(lang: string): string {
  const raw = String(lang ?? "").trim();
  if (!raw) return "Unknown";
  const parts = raw.split(/[-_]/).filter(Boolean);
  const primary = (parts[0] ?? "").toLowerCase();
  const language = LANGUAGE_LABELS[primary];
  if (!language) return raw;
  if (parts.length < 2) return language;
  const region = (parts[1] ?? "").toLowerCase();
  const regionLabel = REGION_LABELS[region];
  return regionLabel ? `${language} (${regionLabel})` : language;
}

export interface DeviceVoiceInfo {
  voice: SpeechSynthesisVoice;
  voiceURI: string;
  name: string;
  gender: DeviceVoiceGender;
  /** Language/Accent label, e.g. "English (US)". */
  languageLabel: string;
  /** BCP-47 tag from `voice.lang`. */
  lang: string;
  /** True for on-device voices; false for network-synthesized ones. */
  localService: boolean;
}

/**
 * Normalize the device voice list for the picker: strict gender
 * classification, language/accent labels, and the subtle Offline/Network
 * indicator derived from `voice.localService`.
 */
export function listDeviceVoiceInfos(
  voices: SpeechSynthesisVoice[] = listDeviceVoices(),
): DeviceVoiceInfo[] {
  return (voices ?? []).map((voice) => ({
    voice,
    voiceURI: voice.voiceURI ?? voice.name ?? "",
    name: voice.name || voice.voiceURI || "Device voice",
    gender: classifyDeviceVoiceGender(voice),
    languageLabel: deviceVoiceLanguageLabel(voice.lang),
    lang: voice.lang ?? "",
    localService: voice.localService === true,
  }));
}

/**
 * Subscribe to the browser's asynchronous `voiceschanged` event (Chrome
 * populates the voice list only after this fires). Returns an unsubscribe
 * function; safe to call before the engine exists.
 */
export function subscribeVoicesChanged(listener: () => void): () => void {
  if (!isWebSpeechSupported()) return () => undefined;
  const handler = () => {
    try {
      listener();
    } catch {
      // A listener error must never break the voice list.
    }
  };
  try {
    window.speechSynthesis.addEventListener("voiceschanged", handler);
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      window.speechSynthesis.removeEventListener("voiceschanged", handler);
    } catch {
      // Ignore teardown races.
    }
  };
}

/** Persisted exact `voiceURI` chosen in the Browser TTS section. */
export const BROWSER_VOICE_URI_KEY = "shaberu_browser_voice_uri";

export function getBrowserVoiceUri(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(BROWSER_VOICE_URI_KEY);
    return stored && stored.trim() ? stored.trim() : null;
  } catch {
    return null;
  }
}

export function setBrowserVoiceUri(voiceURI: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const clean = String(voiceURI ?? "").trim();
    if (clean) window.localStorage.setItem(BROWSER_VOICE_URI_KEY, clean);
    else window.localStorage.removeItem(BROWSER_VOICE_URI_KEY);
  } catch {
    // Persisting is best-effort.
  }
}

/** Find a device voice by its exact `voiceURI` (null when absent). */
export function findDeviceVoiceByUri(
  voiceURI: string | null | undefined,
  voices: SpeechSynthesisVoice[] = listDeviceVoices(),
): SpeechSynthesisVoice | null {
  const clean = String(voiceURI ?? "").trim();
  if (!clean) return null;
  return (
    (voices ?? []).find((voice) => (voice.voiceURI ?? "") === clean) ?? null
  );
}

/**
 * Locale pick that honors the reader's explicitly chosen device `voiceURI`
 * (persisted under `shaberu_browser_voice_uri`) whenever it exists and its
 * language matches one of the preferred locales. Falls back to
 * `pickWebSpeechLocale` otherwise — the exact chosen voice is never silently
 * substituted when it is still available.
 */
export function pickWebSpeechLocaleWithPreference(
  preferredLocales: string[],
  voices: SpeechSynthesisVoice[] = listDeviceVoices(),
  gender: WebSpeechGender | null = null,
): WebSpeechLocalePick {
  const preferred = getBrowserVoiceUri();
  const chosen = findDeviceVoiceByUri(preferred, voices);
  if (chosen) {
    const langPrimary = String(chosen.lang ?? "")
      .toLowerCase()
      .split(/[-_]/)[0];
    const wanted = preferredLocales.some(
      (locale) =>
        String(locale ?? "").toLowerCase().split(/[-_]/)[0] === langPrimary,
    );
    const genderOk =
      !gender || webSpeechVoiceGender(chosen) === null ||
      webSpeechVoiceGender(chosen) === gender;
    if (wanted && genderOk) {
      return { lang: chosen.lang, voice: chosen };
    }
  }
  return pickWebSpeechLocale(preferredLocales, voices, gender);
}

// ---------------------------------------------------------------------------
// Device-voice preview (one-shot; cancels any previous preview cleanly)
// ---------------------------------------------------------------------------

let devicePreviewUtterance: SpeechSynthesisUtterance | null = null;

/** Stop an in-flight device-voice preview (idempotent). */
export function stopDeviceVoicePreview(): void {
  if (!isWebSpeechSupported()) return;
  const utterance = devicePreviewUtterance;
  devicePreviewUtterance = null;
  if (!utterance) return;
  try {
    utterance.onend = null;
    utterance.onerror = null;
    window.speechSynthesis.cancel();
  } catch {
    // Cancellation failures must never break the picker.
  }
}

/**
 * Audition one device voice with a short sample, canceling any active
 * preview first. Returns false when the engine or voice is unavailable.
 */
export function previewDeviceVoice(
  voice: SpeechSynthesisVoice | null,
  text = "Hi, this is how I sound.",
): boolean {
  if (!isWebSpeechSupported() || !voice) return false;
  stopDeviceVoicePreview();
  try {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = voice.lang || "en-US";
    utterance.voice = voice;
    utterance.rate = 1;
    devicePreviewUtterance = utterance;
    utterance.onend = () => {
      if (devicePreviewUtterance === utterance) devicePreviewUtterance = null;
    };
    utterance.onerror = () => {
      if (devicePreviewUtterance === utterance) devicePreviewUtterance = null;
    };
    window.speechSynthesis.speak(utterance);
    return true;
  } catch {
    devicePreviewUtterance = null;
    return false;
  }
}

/**
 * Android/HiOS sticky-pause workaround: after the app returns from
 * background, `speechSynthesis.resume()` can silently no-op and the engine
 * stays `paused` forever. Call this on resume; when it reports
 * `"restart-needed"` the caller must cancel and restart the current
 * utterance instead of trusting `resume()`.
 */
export function resumeWebSpeechRobust(): "resumed" | "restart-needed" {
  if (!isWebSpeechSupported()) return "resumed";
  try {
    window.speechSynthesis.resume();
  } catch {
    // Ignore engines that reject a resume without a paused utterance.
  }
  try {
    if (window.speechSynthesis.paused) return "restart-needed";
  } catch {
    return "resumed";
  }
  return "resumed";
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
