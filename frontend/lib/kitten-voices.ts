import type { VoiceGender } from "./voices";

/**
 * KittenTTS 0.8 "nano" local voice pack (`KittenML/kitten-tts-nano-0.8`,
 * Apache-2.0, ~25 MB int8 ONNX, 15M parameters).
 *
 * The pack is an optional, 100%-free, downloadable local neural voice set for
 * desktop and mobile. Synthesis runs strictly in a singleton Web Worker via
 * `@biwills/kittentts`; Cloud Neural and instant Browser TTS remain seamless
 * alternatives at every point.
 *
 * The phonemizer targets `en-us` only: non-English scripts (Japanese, Hindi,
 * Mandarin, Cantonese, …) must never be routed to this engine — playback
 * routes them to Browser TTS instead (see `routeKittenSentence`).
 */

/** Model id accepted by `@biwills/kittentts` (int8 nano, ~25 MB download). */
export const KITTEN_MODEL_ID = "nano-int8" as const;

/** KittenTTS 0.8 Nano always renders 24 kHz mono PCM. */
export const KITTEN_SAMPLE_RATE = 24000;

/** One-time download size promised by the setup card (~25 MB, SDK registry). */
export const KITTEN_PACK_APPROX_BYTES = 25_000_000;

/** Compact, honest size copy for badges/buttons: "~25 MB". */
export const KITTEN_PACK_SIZE_LABEL = "~25 MB";

export interface KittenVoiceInfo {
  /** Voice name passed to the SDK (`voice: "Bella"`). */
  id: string;
  gender: VoiceGender;
  /** Short picker copy, e.g. "Warm female". */
  blurb: string;
}

/**
 * The eight voices shipped with KittenTTS 0.8 Nano. Female: Bella, Luna,
 * Rosie, Kiki. Male: Jasper, Bruno, Hugo, Leo. Gender is an explicit, exact
 * map — never derived from names or indexes.
 */
export const KITTEN_VOICES: readonly KittenVoiceInfo[] = [
  { id: "Bella", gender: "female", blurb: "Warm, steady female narrator" },
  { id: "Luna", gender: "female", blurb: "Soft, gentle female narrator" },
  { id: "Rosie", gender: "female", blurb: "Bright, cheerful female narrator" },
  { id: "Kiki", gender: "female", blurb: "Lively, playful female narrator" },
  { id: "Jasper", gender: "male", blurb: "Calm, clear male narrator" },
  { id: "Bruno", gender: "male", blurb: "Deep, grounded male narrator" },
  { id: "Hugo", gender: "male", blurb: "Rich, measured male narrator" },
  { id: "Leo", gender: "male", blurb: "Friendly, upbeat male narrator" },
];

const KITTEN_VOICE_BY_ID = new Map(
  KITTEN_VOICES.map((voice) => [voice.id.toLowerCase(), voice]),
);

/** True when ``voiceId`` is one of the eight KittenTTS 0.8 Nano voices. */
export function isValidKittenVoice(voiceId: string): boolean {
  return KITTEN_VOICE_BY_ID.has(String(voiceId ?? "").trim().toLowerCase());
}

/**
 * Strictly map a KittenTTS voice id to its gender. Throws on unknown ids so
 * a typo can never silently narrate with the wrong voice.
 */
export function deriveKittenGender(voiceId: string): VoiceGender {
  const voice = KITTEN_VOICE_BY_ID.get(
    String(voiceId ?? "").trim().toLowerCase(),
  );
  if (!voice) {
    throw new Error(`Unknown KittenTTS 0.8 Nano voice id "${voiceId}".`);
  }
  return voice.gender;
}

/** Look up one catalog voice (case-insensitive id match). */
export function findKittenVoice(
  voiceId: string | null | undefined,
): KittenVoiceInfo | null {
  return (
    KITTEN_VOICE_BY_ID.get(String(voiceId ?? "").trim().toLowerCase()) ?? null
  );
}

/** The four female and four male KittenTTS voices, in catalog order. */
export function kittenVoicesByGender(
  gender: VoiceGender,
): readonly KittenVoiceInfo[] {
  return KITTEN_VOICES.filter((voice) => voice.gender === gender);
}

/**
 * Shaberu catalog id for a KittenTTS voice (e.g. `Bella` → `kitten-bella`).
 * Kept in one place so the picker, persistence, and routing agree.
 */
export function kittenPresetId(voiceId: string): string {
  return `kitten-${String(voiceId ?? "").trim().toLowerCase()}`;
}
