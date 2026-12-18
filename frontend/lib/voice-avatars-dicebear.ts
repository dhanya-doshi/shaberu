import { Avatar, Style } from "@dicebear/core";
import openPeeps from "@dicebear/styles/open-peeps.json";
import { hashSeed } from "./voice-avatars";
import type { VoicePreset } from "./types";

/**
 * Gender-specific voice avatars built with DiceBear v11 (CC0 1.0 "Open Peeps"
 * style, bundled locally — no external URLs, no copyright risk, works offline).
 *
 * Only the single `open-peeps` style JSON is imported to keep the bundle tiny.
 * The style is parsed once into a reusable `Style`; each voice gets a
 * deterministic, explicitly gender-matched option set (masculine short hair +
 * optional facial hair, or feminine medium/long hair + zero facial hair, with
 * varied skin tones, outfits and glasses). Rendered SVG data URIs are cached in
 * a module-level Map so avatars paint instantly with zero re-render cost, and
 * `idRandomization` keeps SVG gradient/clip ids unique across avatars.
 */

const style = new Style(openPeeps);

/** Masculine short/cropped hairstyles from the open-peeps head variants. */
export const MALE_SHORT_HAIR = [
  "short1",
  "short2",
  "short3",
  "short4",
  "short5",
  "flatTop",
  "mohawk",
  "cornrows",
  "dreads1",
  "twists",
  "shaved1",
  "noHair1",
  "pomp",
  "bantuKnots",
] as const;

/** Feminine medium/long hairstyles from the open-peeps head variants. */
export const FEMALE_LONG_HAIR = [
  "long",
  "longCurly",
  "longBangs",
  "longAfro",
  "medium1",
  "medium2",
  "medium3",
  "mediumStraight",
  "mediumBangs",
  "bun",
  "buns",
  "grayBun",
  "grayMedium",
  "bangs",
  "afro",
] as const;

/** Masculine facial-hair variants. */
export const MALE_FACIAL_HAIR = [
  "goatee1",
  "goatee2",
  "moustache1",
  "moustache3",
  "moustache5",
  "chin",
  "full",
  "full2",
] as const;

export const GLASSES_VARIANTS = [
  "glasses",
  "glasses2",
  "glasses3",
  "glasses4",
  "glasses5",
  "sunglasses",
] as const;

export const SKIN_TONES = [
  "#ffdbb4",
  "#edb98a",
  "#d08b5b",
  "#ae5d29",
  "#694d3d",
] as const;

export const CLOTHING_COLORS = [
  "#8fa7df",
  "#78e185",
  "#ffcf77",
  "#e279c7",
  "#e78276",
  "#9ddadb",
  "#fdea6b",
] as const;

export interface VoiceAvatarOptions {
  seed: string;
  idRandomization: boolean;
  borderRadius: number;
  headVariant: string;
  skinColor: string;
  clothingColor: string;
  facialHairVariant?: string;
  facialHairProbability?: number;
  accessoriesVariant?: string;
  accessoriesProbability?: number;
}

function pick<T>(items: readonly T[], seed: number, salt: number): T {
  return items[(seed + salt * 7919) % items.length];
}

/** Deterministic per-voice probability gate (decorrelated by `salt`). */
function chance(seed: number, salt: number, percent: number): boolean {
  return ((seed + salt * 104729) % 100) < percent;
}

export function isFemaleVoice(voice: Pick<VoicePreset, "gender">): boolean {
  return /female/i.test(voice.gender ?? "");
}

/**
 * Build the deterministic, gender-matched DiceBear options for a voice.
 * Exported for unit testing (the rendered SVG itself is not inspectable).
 */
export function voiceAvatarOptions(voice: VoicePreset): VoiceAvatarOptions {
  const seed = hashSeed(`${voice.id}:${voice.gender}:${voice.voice_id}`);
  const female = isFemaleVoice(voice);
  const options: VoiceAvatarOptions = {
    seed: voice.id,
    idRandomization: true,
    borderRadius: 50,
    headVariant: female
      ? pick(FEMALE_LONG_HAIR, seed, 1)
      : pick(MALE_SHORT_HAIR, seed, 1),
    skinColor: pick(SKIN_TONES, seed, 2),
    clothingColor: pick(CLOTHING_COLORS, seed, 3),
  };
  if (female) {
    // Feminine voices never carry facial hair.
    options.facialHairProbability = 0;
  } else {
    const hasFacialHair = chance(seed, 11, 60);
    options.facialHairProbability = hasFacialHair ? 100 : 0;
    if (hasFacialHair) {
      options.facialHairVariant = pick(MALE_FACIAL_HAIR, seed, 4);
    }
  }
  if (chance(seed, 13, 35)) {
    options.accessoriesVariant = pick(GLASSES_VARIANTS, seed, 5);
    options.accessoriesProbability = 100;
  } else {
    options.accessoriesProbability = 0;
  }
  return options;
}

/** Module-level cache: voice id -> rendered SVG data URI. */
const avatarCache = new Map<string, string>();

type AvatarOptionsArg = ConstructorParameters<typeof Avatar>[1];

/**
 * Return the cached circular SVG data URI for a voice, generating (and caching)
 * it on first use. Deterministic per voice id, so re-renders are free.
 */
export function voiceAvatarDataUri(voice: VoicePreset): string {
  const key = voice.id;
  const cached = avatarCache.get(key);
  if (cached) return cached;
  const options = voiceAvatarOptions(voice);
  const avatar = new Avatar(style, options as unknown as AvatarOptionsArg);
  const uri = avatar.toDataUri();
  avatarCache.set(key, uri);
  return uri;
}

/** Drop every cached avatar (used by tests / a hard theme reset). */
export function clearVoiceAvatarCache(): void {
  avatarCache.clear();
}
