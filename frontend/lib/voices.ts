import type { VoicePreset } from "./types";
import { deriveKittenGender } from "./kitten-voices";

/**
 * The curated, copyright-clean Shaberu voice catalog.
 *
 * Every preset is an original Shaberu creation mapped to a built-in voice of
 * the Apache-2.0 licensed Kokoro-82M model (`hexgrad/Kokoro-82M`, ONNX
 * weights by `onnx-community`). No scraped or trademarked TTS voice names are
 * used anywhere in this catalog. Device presets cover locales Kokoro does not
 * ship (Cantonese, Indian English) through the browser's native Web Speech
 * engine.
 *
 * `kokoro_support` describes the in-browser Kokoro path:
 * - `"full"`: Kokoro-82M synthesizes this locale directly in the browser.
 * - `"device"`: the preset intentionally uses the browser's Web Speech
 *   engine (only the `engine: "web-speech"` extras for locales Kokoro does
 *   not ship).
 */

export const VOICE_LICENSE = "Apache-2.0";
export const DEVICE_VOICE_LICENSE = "On-device";

export const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
/** Quantized weights for WASM: ~92 MB, cached in browser storage. */
export const KOKORO_DTYPE = "q8";
/** WebGPU uses full precision; the quantized q8 graph is not WebGPU-safe. */
export const KOKORO_WEBGPU_DTYPE = "fp32";

/**
 * Every real voice id shipped by `onnx-community/Kokoro-82M-v1.0-ONNX`.
 *
 * Ids encode language + speaker gender in the first two characters:
 * language letter (`a` American English, `b` British English, `e` Spanish,
 * `f` French, `h` Hindi, `i` Italian, `j` Japanese, `p` Brazilian Portuguese,
 * `z` Mandarin Chinese) followed by `f` (female) or `m` (male).
 */
export const KOKORO_MODEL_VOICES: readonly string[] = [
  // American English
  "af_alloy",
  "af_aoede",
  "af_bella",
  "af_heart",
  "af_jessica",
  "af_kore",
  "af_nicole",
  "af_nova",
  "af_river",
  "af_sarah",
  "af_sky",
  "am_adam",
  "am_echo",
  "am_eric",
  "am_fenrir",
  "am_liam",
  "am_michael",
  "am_onyx",
  "am_puck",
  "am_santa",
  // British English
  "bf_alice",
  "bf_emma",
  "bf_isabella",
  "bf_lily",
  "bm_daniel",
  "bm_fable",
  "bm_george",
  "bm_lewis",
  // Spanish
  "ef_dora",
  "em_alex",
  "em_santa",
  // French
  "ff_siwis",
  // Hindi
  "hf_alpha",
  "hf_beta",
  "hm_omega",
  "hm_psi",
  // Italian
  "if_sara",
  "im_nicola",
  // Japanese
  "jf_alpha",
  "jf_gongitsune",
  "jf_nezumi",
  "jf_tebukuro",
  "jm_kumo",
  // Brazilian Portuguese
  "pf_dora",
  "pm_alex",
  "pm_santa",
  // Mandarin Chinese
  "zf_xiaobei",
  "zf_xiaoni",
  "zf_xiaoxiao",
  "zf_xiaoyi",
  "zm_yunjian",
  "zm_yunxi",
  "zm_yunxia",
  "zm_yunyang",
];

const KOKORO_VOICE_SET = new Set(KOKORO_MODEL_VOICES);

/** True when ``voiceId`` is a voice the in-browser Kokoro model can generate. */
export function isValidKokoroVoice(voiceId: string): boolean {
  return KOKORO_VOICE_SET.has((voiceId ?? "").trim());
}

export type VoiceGender = "female" | "male";

/** Strictly parse an explicit gender label (`Female`/`Male`, or f/m). */
export function normalizeVoiceGender(
  value: string | null | undefined,
): VoiceGender | null {
  const token = String(value ?? "").trim().toLowerCase();
  if (token === "female" || token === "f" || token === "woman") {
    return "female";
  }
  if (token === "male" || token === "m" || token === "man") {
    return "male";
  }
  return null;
}

/**
 * Strictly derive a Kokoro voice's gender from the second character of its
 * model id (`f` = female, `m` = male). Never uses substring matching, so
 * "female" can never be mistaken for "male".
 */
export function deriveKokoroGender(voiceId: string): VoiceGender {
  const id = (voiceId ?? "").trim().toLowerCase();
  if (!KOKORO_VOICE_SET.has(id)) {
    throw new Error(`Unknown Kokoro-82M v1.0 voice id "${voiceId}".`);
  }
  return id.charAt(1) === "f" ? "female" : "male";
}

export const kokoroVoiceGender = deriveKokoroGender;

export const VOICE_CATEGORIES = [
  "American English",
  "British English",
  "Japanese",
  "Mandarin Chinese",
  "Hindi",
  "French",
  "Spanish",
  "Device voices",
  "KittenTTS Local",
] as const;

/** Engine family for the downloadable KittenTTS 0.8 Nano local pack. */
export const KITTEN_ENGINE = "kitten" as const;

/** True when a preset belongs to the KittenTTS local voice pack. */
export function isKittenPreset(voice: VoicePreset | null | undefined): boolean {
  return voice?.engine === KITTEN_ENGINE;
}

export const LANGUAGE_LABELS: Record<string, string> = {
  "en-US": "American English",
  "en-GB": "British English",
  "en-IN": "Indian English",
  "ja-JP": "Japanese",
  "zh-CN": "Mandarin Chinese",
  "zh-HK": "Cantonese",
  "hi-IN": "Hindi",
  "fr-FR": "French",
  "es-ES": "Spanish",
};

function kokoroVoice(
  preset: Omit<VoicePreset, "engine" | "license" | "gender"> & {
    gender?: string;
    kokoro_support?: "full" | "device";
  },
): VoicePreset {
  // Gender is never guessed from names/indexes: derive it from the voice id's
  // second character and reject conflicting metadata.
  const gender = deriveKokoroGender(preset.voice_id);
  if (
    preset.gender !== undefined &&
    normalizeVoiceGender(preset.gender) !== gender
  ) {
    throw new Error(
      `Voice "${preset.id}" declares gender "${preset.gender}" but ${preset.voice_id} is ${gender}.`,
    );
  }
  return {
    ...preset,
    gender: gender === "female" ? "Female" : "Male",
    engine: "kokoro",
    license: VOICE_LICENSE,
    // Every Kokoro-82M v1.0 catalog voice is G2P-covered in-browser by uccharan.
    kokoro_support: "full",
  };
}

/**
 * Build one KittenTTS 0.8 Nano catalog preset. Gender comes from the explicit
 * voice-id map (never guessed), and `voice_id` is the exact name the SDK
 * expects (`voice: "Bella"`). KittenTTS is English-only, so these presets are
 * routed to the local pack engine and fall back to Browser TTS for non-English
 * scripts or when the pack is unavailable.
 */
function kittenVoice(
  preset: Omit<VoicePreset, "engine" | "license" | "gender"> & {
    gender?: string;
  },
): VoicePreset {
  const gender = deriveKittenGender(preset.voice_id);
  if (
    preset.gender !== undefined &&
    normalizeVoiceGender(preset.gender) !== gender
  ) {
    throw new Error(
      `Voice "${preset.id}" declares gender "${preset.gender}" but ${preset.voice_id} is ${gender}.`,
    );
  }
  return {
    ...preset,
    gender: gender === "female" ? "Female" : "Male",
    engine: KITTEN_ENGINE,
    license: VOICE_LICENSE,
    // English-only fallback locales for Browser TTS routing + previews.
    web_speech_locales: ["en-US", "en"],
  };
}

export const SHABERU_VOICE_CATALOG: VoicePreset[] = [
  // -- American English (Kokoro af_/am_ voices) ----------------------------
  kokoroVoice({
    id: "us-ava",
    name: "Ava",
    language: "en-US",
    gender: "Female",
    voice_id: "af_heart",
    description: "Signature Shaberu narrator — warm, steady American English.",
    category: "American English",
    style: "Warm",
    kokoro_support: "full",
    web_speech_locales: ["en-US", "en"],
  }),
  kokoroVoice({
    id: "us-maya",
    name: "Maya",
    language: "en-US",
    gender: "Female",
    voice_id: "af_bella",
    description: "Bright, expressive voice for fiction and biography.",
    category: "American English",
    style: "Radiant",
    kokoro_support: "full",
    web_speech_locales: ["en-US", "en"],
  }),
  kokoroVoice({
    id: "us-quinn",
    name: "Quinn",
    language: "en-US",
    gender: "Male",
    voice_id: "am_michael",
    description: "Neutral American male voice for nonfiction and study.",
    category: "American English",
    style: "Clear",
    kokoro_support: "full",
    web_speech_locales: ["en-US", "en"],
  }),
  kokoroVoice({
    id: "us-atlas",
    name: "Atlas",
    language: "en-US",
    gender: "Male",
    voice_id: "am_fenrir",
    description: "Deep, grounded narration for long-form listening.",
    category: "American English",
    style: "Deep",
    kokoro_support: "full",
    web_speech_locales: ["en-US", "en"],
  }),
  // -- British English (Kokoro bf_/bm_ voices) ------------------------------
  kokoroVoice({
    id: "uk-isla",
    name: "Isla",
    language: "en-GB",
    gender: "Female",
    voice_id: "bf_emma",
    description: "Polished British narrator with a crisp cadence.",
    category: "British English",
    style: "Polished",
    kokoro_support: "full",
    web_speech_locales: ["en-GB", "en"],
  }),
  kokoroVoice({
    id: "uk-lyra",
    name: "Lyra",
    language: "en-GB",
    gender: "Female",
    voice_id: "bf_isabella",
    description: "Crisp, articulate British English for dense material.",
    category: "British English",
    style: "Crisp",
    kokoro_support: "full",
    web_speech_locales: ["en-GB", "en"],
  }),
  kokoroVoice({
    id: "uk-arthur",
    name: "Arthur",
    language: "en-GB",
    gender: "Male",
    voice_id: "bm_george",
    description: "Measured British narration, ideal for audiobooks.",
    category: "British English",
    style: "Measured",
    kokoro_support: "full",
    web_speech_locales: ["en-GB", "en"],
  }),
  // -- Japanese (Kokoro jf_/jm_ voices) -------------------------------------
  kokoroVoice({
    id: "jp-hikari",
    name: "Hikari",
    language: "ja-JP",
    gender: "Female",
    voice_id: "jf_alpha",
    description: "Gentle Japanese narrator mapped to Kokoro's Hikari voice.",
    category: "Japanese",
    style: "Gentle",
    kokoro_support: "full",
    web_speech_locales: ["ja-JP", "ja"],
  }),
  kokoroVoice({
    id: "jp-kumo",
    name: "Kumo",
    language: "ja-JP",
    gender: "Male",
    voice_id: "jm_kumo",
    description: "Calm male Japanese voice for novels and essays.",
    category: "Japanese",
    style: "Calm",
    kokoro_support: "full",
    web_speech_locales: ["ja-JP", "ja"],
  }),
  // -- Mandarin Chinese (Kokoro zf_/zm_ voices) -----------------------------
  kokoroVoice({
    id: "cn-ling",
    name: "Ling",
    language: "zh-CN",
    gender: "Female",
    voice_id: "zf_xiaoxiao",
    description: "Melodic Mandarin narrator (Mainland China).",
    category: "Mandarin Chinese",
    style: "Melodic",
    kokoro_support: "full",
    web_speech_locales: ["zh-CN", "zh"],
  }),
  kokoroVoice({
    id: "cn-wei",
    name: "Wei",
    language: "zh-CN",
    gender: "Male",
    voice_id: "zm_yunxi",
    description: "Steady male Mandarin voice for study material.",
    category: "Mandarin Chinese",
    style: "Steady",
    kokoro_support: "full",
    web_speech_locales: ["zh-CN", "zh"],
  }),
  // -- Hindi (Kokoro hf_/hm_ voices) ----------------------------------------
  kokoroVoice({
    id: "in-tara",
    name: "Tara",
    language: "hi-IN",
    gender: "Female",
    voice_id: "hf_alpha",
    description: "Lyrical Hindi narrator for Devanagari text.",
    category: "Hindi",
    style: "Lyrical",
    kokoro_support: "full",
    web_speech_locales: ["hi-IN", "hi"],
  }),
  kokoroVoice({
    id: "in-arjun",
    name: "Arjun",
    language: "hi-IN",
    gender: "Male",
    voice_id: "hm_omega",
    description: "Grounded Hindi male voice for nonfiction.",
    category: "Hindi",
    style: "Grounded",
    kokoro_support: "full",
    web_speech_locales: ["hi-IN", "hi"],
  }),
  // -- French (Kokoro ff_ voice) ---------------------------------------------
  kokoroVoice({
    id: "fr-celeste",
    name: "Céleste",
    language: "fr-FR",
    gender: "Female",
    voice_id: "ff_siwis",
    description: "Elegant French narrator (France).",
    category: "French",
    style: "Elegant",
    kokoro_support: "full",
    web_speech_locales: ["fr-FR", "fr"],
  }),
  // -- Spanish (Kokoro ef_/em_ voices) ---------------------------------------
  kokoroVoice({
    id: "es-luna",
    name: "Luna",
    language: "es-ES",
    gender: "Female",
    voice_id: "ef_dora",
    description: "Vivid Spanish narrator for everyday reading.",
    category: "Spanish",
    style: "Vivid",
    kokoro_support: "full",
    web_speech_locales: ["es-ES", "es-419", "es-MX", "es"],
  }),
  kokoroVoice({
    id: "es-mateo",
    name: "Mateo",
    language: "es-ES",
    gender: "Male",
    voice_id: "em_alex",
    description: "Natural Spanish male voice for articles and books.",
    category: "Spanish",
    style: "Natural",
    kokoro_support: "full",
    web_speech_locales: ["es-ES", "es-419", "es-MX", "es"],
  }),
  // -- On-device Web Speech extras (locales Kokoro does not ship) ------------
  {
    id: "in-veda",
    name: "Veda",
    language: "en-IN",
    gender: "Female",
    voice_id: "en-IN",
    description:
      "Indian English through your device voice engine — zero download.",
    category: "Device voices",
    style: "Regional",
    engine: "web-speech",
    license: DEVICE_VOICE_LICENSE,
    kokoro_support: "device",
    web_speech_locales: ["en-IN", "en"],
  },
  {
    id: "hk-wan",
    name: "Wan",
    language: "zh-HK",
    gender: "Female",
    voice_id: "zh-HK",
    description: "Cantonese (Hong Kong) through your device voice engine.",
    category: "Device voices",
    style: "Cantonese",
    engine: "web-speech",
    license: DEVICE_VOICE_LICENSE,
    kokoro_support: "device",
    web_speech_locales: ["zh-HK", "zh"],
  },
  // -- KittenTTS 0.8 Nano local pack (optional ~25 MB download) --------------
  // Apache-2.0 neural voices synthesized entirely on-device in a Web Worker.
  // English only; every other script routes to Browser TTS.
  kittenVoice({
    id: "kitten-bella",
    name: "Bella",
    language: "en-US",
    gender: "Female",
    voice_id: "Bella",
    description:
      "Local KittenTTS narrator — warm American English, ~25 MB one-time download.",
    category: "KittenTTS Local",
    style: "Warm",
  }),
  kittenVoice({
    id: "kitten-luna",
    name: "Luna",
    language: "en-US",
    gender: "Female",
    voice_id: "Luna",
    description:
      "Local KittenTTS narrator — soft, gentle American English, ~25 MB download.",
    category: "KittenTTS Local",
    style: "Gentle",
  }),
  kittenVoice({
    id: "kitten-rosie",
    name: "Rosie",
    language: "en-US",
    gender: "Female",
    voice_id: "Rosie",
    description:
      "Local KittenTTS narrator — bright American English, ~25 MB one-time download.",
    category: "KittenTTS Local",
    style: "Bright",
  }),
  kittenVoice({
    id: "kitten-kiki",
    name: "Kiki",
    language: "en-US",
    gender: "Female",
    voice_id: "Kiki",
    description:
      "Local KittenTTS narrator — lively American English, ~25 MB one-time download.",
    category: "KittenTTS Local",
    style: "Playful",
  }),
  kittenVoice({
    id: "kitten-jasper",
    name: "Jasper",
    language: "en-US",
    gender: "Male",
    voice_id: "Jasper",
    description:
      "Local KittenTTS narrator — calm American English, ~25 MB one-time download.",
    category: "KittenTTS Local",
    style: "Calm",
  }),
  kittenVoice({
    id: "kitten-bruno",
    name: "Bruno",
    language: "en-US",
    gender: "Male",
    voice_id: "Bruno",
    description:
      "Local KittenTTS narrator — deep American English, ~25 MB one-time download.",
    category: "KittenTTS Local",
    style: "Deep",
  }),
  kittenVoice({
    id: "kitten-hugo",
    name: "Hugo",
    language: "en-US",
    gender: "Male",
    voice_id: "Hugo",
    description:
      "Local KittenTTS narrator — rich American English, ~25 MB one-time download.",
    category: "KittenTTS Local",
    style: "Measured",
  }),
  kittenVoice({
    id: "kitten-leo",
    name: "Leo",
    language: "en-US",
    gender: "Male",
    voice_id: "Leo",
    description:
      "Local KittenTTS narrator — friendly American English, ~25 MB one-time download.",
    category: "KittenTTS Local",
    style: "Friendly",
  }),
];

/** The default narrator: the highest-graded American English Kokoro voice. */
export const DEFAULT_SHABERU_VOICE_ID = "us-ava";

const PRESETS_BY_ID = new Map(
  SHABERU_VOICE_CATALOG.map((voice) => [voice.id, voice]),
);

/** Look up a catalog preset by its Shaberu id. */
export function findVoice(voiceId: string | null | undefined): VoicePreset | null {
  const key = (voiceId ?? "").trim();
  if (!key) return null;
  return PRESETS_BY_ID.get(key) ?? null;
}

/** True when a stored voice id still exists in the catalog. */
export function isKnownVoice(voiceId: string | null | undefined): boolean {
  return findVoice(voiceId) !== null;
}

/** Human-readable language label for the voice picker. */
export function voiceLanguageLabel(voice: VoicePreset): string {
  return LANGUAGE_LABELS[voice.language] ?? voice.language;
}
