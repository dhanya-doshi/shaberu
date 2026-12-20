import type { VoicePreset } from "./types";
import { normalizeVoiceGender } from "./voices";

/**
 * Deterministic duotone orb/monogram avatars for the voice catalog.
 *
 * No external assets or dependencies: every voice gets a cached, locally
 * generated inline SVG (a two-tone gradient orb with a crisp monogram and a
 * deterministic geometric ring/offset). Works offline, paints instantly, and
 * is unique per voice id.
 */

export function hashSeed(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function isFemaleVoice(voice: Pick<VoicePreset, "gender">): boolean {
  return normalizeVoiceGender(voice.gender) === "female";
}

/** Small deterministic monogram badge used inside the orb. */
export function voiceInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "V";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

interface DuoTone {
  light: string;
  dark: string;
}

const FEMALE_TONES: readonly DuoTone[] = [
  { light: "#ffd7cf", dark: "#9f1239" },
  { light: "#ffe4c2", dark: "#b45309" },
  { light: "#ecdcff", dark: "#6d28d9" },
  { light: "#ffd6e8", dark: "#be185d" },
];

const MALE_TONES: readonly DuoTone[] = [
  { light: "#cdeee9", dark: "#0f766e" },
  { light: "#d6e4ff", dark: "#1d4ed8" },
  { light: "#d9f0d1", dark: "#166534" },
  { light: "#dbe1f0", dark: "#334155" },
];

function pick<T>(items: readonly T[], seed: number, salt: number): T {
  return items[(seed + salt * 7919) % items.length];
}

export function voiceAvatarTones(voice: Pick<VoicePreset, "id" | "gender" | "voice_id">): DuoTone {
  const seed = hashSeed(`${voice.id}:${voice.gender}:${voice.voice_id}`);
  return isFemaleVoice(voice)
    ? pick(FEMALE_TONES, seed, 1)
    : pick(MALE_TONES, seed, 1);
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

interface CachedAvatar {
  svg: string;
  dataUri: string;
}

const avatarCache = new Map<string, CachedAvatar>();

function buildAvatar(voice: VoicePreset): CachedAvatar {
  const seed = hashSeed(`${voice.id}:${voice.gender}:${voice.voice_id}`);
  const tones = voiceAvatarTones(voice);
  const uid = `v${seed.toString(36)}`;
  const initials = escapeXml(voiceInitials(voice.name || "Voice"));
  const female = isFemaleVoice(voice);
  // Deterministic orb position + ring radius so every voice feels distinct
  // while staying inside the same minimalist geometric family.
  const orbX = 22 + (seed % 17);
  const orbY = 21 + ((seed >>> 5) % 15);
  const orbR = female ? 21 + (seed % 4) : 19 + (seed % 4);
  const ringR = 25 + ((seed >>> 9) % 4);
  const rot = seed % 360;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="${escapeXml(voice.name || "Voice")} avatar">
<defs>
<linearGradient id="bg-${uid}" x1="0" y1="0" x2="1" y2="1">
<stop offset="0" stop-color="${tones.light}"/>
<stop offset="1" stop-color="${tones.dark}"/>
</linearGradient>
<radialGradient id="orb-${uid}" cx="0.32" cy="0.28" r="0.8">
<stop offset="0" stop-color="#ffffff" stop-opacity="0.62"/>
<stop offset="0.6" stop-color="#ffffff" stop-opacity="0.12"/>
<stop offset="1" stop-color="#000000" stop-opacity="0.22"/>
</radialGradient>
</defs>
<rect width="64" height="64" fill="url(#bg-${uid})"/>
<g transform="rotate(${rot} 32 32)" opacity="0.5">
<circle cx="${orbX}" cy="${orbY}" r="${orbR}" fill="url(#orb-${uid})"/>
<circle cx="32" cy="32" r="${ringR}" fill="none" stroke="#ffffff" stroke-opacity="0.32" stroke-width="1.4"/>
<path d="M32 4 A28 28 0 0 1 60 32" fill="none" stroke="#ffffff" stroke-opacity="0.4" stroke-width="1.6" stroke-linecap="round"/>
</g>
<text x="32" y="39" text-anchor="middle" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="22" font-weight="700" letter-spacing="-0.5" fill="#ffffff" fill-opacity="0.96">${initials}</text>
</svg>`;
  const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  return { svg, dataUri };
}

function cachedAvatar(voice: VoicePreset): CachedAvatar {
  const key = voice.id;
  const cached = avatarCache.get(key);
  if (cached) return cached;
  const built = buildAvatar(voice);
  avatarCache.set(key, built);
  return built;
}

/** Inline SVG markup for the voice orb (cached per voice id). */
export function voiceAvatarSvg(voice: VoicePreset): string {
  return cachedAvatar(voice).svg;
}

/** Data-URI version of the voice orb (cached per voice id). */
export function voiceAvatarDataUri(voice: VoicePreset): string {
  return cachedAvatar(voice).dataUri;
}

/** Drop every cached avatar (used by tests / a hard theme reset). */
export function clearVoiceAvatarCache(): void {
  avatarCache.clear();
}
