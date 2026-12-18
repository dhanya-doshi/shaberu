import type { VoicePreset } from "./types";

/**
 * The curated, copyright-clean Shaberu voice catalog.
 *
 * Every preset is an original Shaberu creation mapped to a built-in voice of
 * the Apache-2.0 licensed Kokoro-82M model (`hexgrad/Kokoro-82M`, ONNX
 * weights by `onnx-community`). No scraped or trademarked TTS voice names are
 * used anywhere in this catalog. Device presets cover locales Kokoro does not
 * ship (Cantonese, Indian English) through the browser's native Web Speech
 * engine, so playback works instantly on any device.
 *
 * `kokoro_support` describes the in-browser Kokoro path:
 * - `"full"`: Kokoro-82M synthesizes this locale directly in the browser.
 * - `"device"`: the preset is mapped to a Kokoro voice for catalog fidelity,
 *   but the current in-browser G2P stack cannot phonemize the locale, so the
 *   Web Speech engine narrates it (the worker still attempts Kokoro first and
 *   falls back cleanly).
 */

export const VOICE_LICENSE = "Apache-2.0";
export const DEVICE_VOICE_LICENSE = "On-device";

export const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-ONNX";
/** Quantized weights: ~92 MB fp32-equivalent, cached in browser storage. */
export const KOKORO_DTYPE = "q8";

/**
 * The voice ids the kokoro-js 1.2.x model exposes for direct `generate()`
 * calls (American/British English). Every catalog preset marked
 * `kokoro_support: "full"` MUST map to one of these; anything else is either
 * narrated by the device engine or carries explicit Web Speech locales.
 */
export const KOKORO_MODEL_VOICES: readonly string[] = [
  "af_heart",
  "af_alloy",
  "af_aoede",
  "af_bella",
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
  "bf_alice",
  "bf_emma",
  "bf_isabella",
  "bf_lily",
  "bm_daniel",
  "bm_fable",
  "bm_george",
  "bm_lewis",
];

const KOKORO_VOICE_SET = new Set(KOKORO_MODEL_VOICES);

/** True when ``voiceId`` is a voice the in-browser Kokoro model can generate. */
export function isValidKokoroVoice(voiceId: string): boolean {
  return KOKORO_VOICE_SET.has((voiceId ?? "").trim());
}

export const VOICE_CATEGORIES = [
  "American English",
  "British English",
  "Japanese",
  "Mandarin Chinese",
  "Hindi",
  "French",
  "Spanish",
  "Device voices",
] as const;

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
  preset: Omit<VoicePreset, "engine" | "license" | "kokoro_support"> & {
    kokoro_support?: "full" | "device";
  },
): VoicePreset {
  return {
    ...preset,
    engine: "kokoro",
    license: VOICE_LICENSE,
    kokoro_support: preset.kokoro_support ?? "full",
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
    kokoro_support: "device",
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
    kokoro_support: "device",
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
    kokoro_support: "device",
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
    kokoro_support: "device",
    web_speech_locales: ["zh-CN", "zh"],
  }),
  // -- Hindi (Kokoro hf_/hm_ voices) ----------------------------------------
  kokoroVoice({
    id: "in-tara",
    name: "Tara",
    language: "hi-IN",
    gender: "Female",
    voice_id: "hf_beta",
    description: "Lyrical Hindi narrator for Devanagari text.",
    category: "Hindi",
    style: "Lyrical",
    kokoro_support: "device",
    web_speech_locales: ["hi-IN", "hi"],
  }),
  kokoroVoice({
    id: "in-arjun",
    name: "Arjun",
    language: "hi-IN",
    gender: "Male",
    voice_id: "hm_psi",
    description: "Grounded Hindi male voice for nonfiction.",
    category: "Hindi",
    style: "Grounded",
    kokoro_support: "device",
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
    kokoro_support: "device",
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
    kokoro_support: "device",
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
    kokoro_support: "device",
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
