import type { VoicePreset } from "./types";

/**
 * Deterministic local SVG portraits for the voice fan-out.
 *
 * Every preset receives the same layered anatomy — backdrop, hair, face,
 * eyewear/accessory and lighting — but the seed comes from ``voice.id`` and
 * ``voice.gender``. Nothing is fetched, so avatars work offline and carry no
 * external copyright risk.
 */

export interface VoiceAvatarPalette {
  backdrop: string;
  skin: string;
  hair: string;
  shirt: string;
  accessory: string;
  light: string;
}

export function hashSeed(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function pick<T>(items: readonly T[], seed: number, salt: number): T {
  return items[(seed + salt * 7919) % items.length];
}

const SKIN_TONES = ["#f2c9a5", "#e0ac7e", "#c9885c", "#9c6644", "#7c4a2d", "#f7d7b8"] as const;
const HAIR_COLORS = ["#2b1d16", "#4a2c1a", "#111827", "#6b3f23", "#8a5a2b", "#374151"] as const;
const SHIRTS = ["#2563eb", "#0f766e", "#7c3aed", "#b45309", "#be123c", "#334155"] as const;
const BACKDROPS = ["#111827", "#172554", "#1e293b", "#291f14", "#14202b", "#231a2e"] as const;
const HAIR_STYLES = ["short", "long", "bun", "curls", "side", "buzz"] as const;
const ACCESSORIES = ["none", "glasses", "earring", "beard", "necklace"] as const;

export function voiceAvatarPalette(voice: VoicePreset): VoiceAvatarPalette {
  const seed = hashSeed(`${voice.id}:${voice.gender}:${voice.voice_id}`);
  const female = /female/i.test(voice.gender);
  return {
    backdrop: pick(BACKDROPS, seed, 1),
    skin: pick(SKIN_TONES, seed, 2),
    hair: pick(HAIR_COLORS, seed, 3),
    shirt: pick(SHIRTS, seed, 4),
    accessory: pick(ACCESSORIES, seed, 5),
    light: female ? "#fff4dd" : "#eef6ff",
  };
}

/** A stable style descriptor used by the SVG component. */
export interface VoiceAvatarTraits {
  hair: (typeof HAIR_STYLES)[number];
  accessory: (typeof ACCESSORIES)[number];
  glasses: boolean;
  beard: boolean;
  earring: boolean;
  necklace: boolean;
}

export function voiceAvatarTraits(voice: VoicePreset): VoiceAvatarTraits {
  const seed = hashSeed(`${voice.id}:${voice.gender}`);
  const female = /female/i.test(voice.gender);
  const accessory = pick(ACCESSORIES, seed, 5);
  const hair = pick(HAIR_STYLES, seed, female ? 6 : 7);
  return {
    hair,
    accessory,
    glasses: accessory === "glasses" || (seed & 1) === 1,
    beard: !female && (accessory === "beard" || (seed & 2) === 2),
    earring: female && (accessory === "earring" || (seed & 4) === 4),
    necklace: accessory === "necklace" || (seed & 8) === 8,
  };
}

/** Small deterministic badge used next to the fan-out trigger. */
export function voiceInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "V";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}
