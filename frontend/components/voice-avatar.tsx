"use client";

import {
  voiceAvatarPalette,
  voiceAvatarTraits,
} from "@/lib/voice-avatars";
import type { VoicePreset } from "@/lib/types";

interface VoiceAvatarProps {
  voice: VoicePreset;
  className?: string;
}

/**
 * Layered procedural portrait. The same anatomy is reused for every voice;
 * hairstyle, skin tone, shirt, accessory and lighting are seeded by the voice
 * id and gender, so output is deterministic and completely local.
 */
export function VoiceAvatar({ voice, className = "" }: VoiceAvatarProps) {
  const palette = voiceAvatarPalette(voice);
  const traits = voiceAvatarTraits(voice);
  const clipId = `voice-clip-${voice.id.replace(/[^a-z0-9_-]/gi, "")}`;

  return (
    <svg
      viewBox="0 0 96 96"
      className={`voice-avatar ${className}`.trim()}
      role="img"
      aria-label={`${voice.name} portrait`}
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="48" cy="48" r="46" />
        </clipPath>
        <radialGradient id={`voice-light-${clipId}`} cx="30%" cy="22%" r="80%">
          <stop offset="0" stopColor={palette.light} stopOpacity="0.55" />
          <stop offset="1" stopColor={palette.light} stopOpacity="0" />
        </radialGradient>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect width="96" height="96" fill={palette.backdrop} />
        <path
          d="M14 96c4-20 16-30 34-30s30 10 34 30Z"
          fill={palette.shirt}
        />
        <path
          d="M36 62c2 8 4 12 12 12s10-4 12-12Z"
          fill={palette.skin}
        />
        <ellipse cx="48" cy="43" rx="21" ry="24" fill={palette.skin} />

        {traits.hair === "short" && (
          <path d="M25 42c0-17 10-27 23-27s23 10 23 27c-5-10-12-15-23-15s-18 5-23 15Z" fill={palette.hair} />
        )}
        {traits.hair === "long" && (
          <path d="M22 76V42c0-18 11-28 26-28s26 10 26 28v34H64V45c-4 7-9 10-16 10s-12-3-16-10v31Z" fill={palette.hair} />
        )}
        {traits.hair === "bun" && (
          <>
            <circle cx="48" cy="15" r="10" fill={palette.hair} />
            <path d="M25 42c0-17 10-27 23-27s23 10 23 27c-5-10-12-15-23-15s-18 5-23 15Z" fill={palette.hair} />
          </>
        )}
        {traits.hair === "curls" && (
          <>
            <circle cx="29" cy="31" r="11" fill={palette.hair} />
            <circle cx="45" cy="22" r="12" fill={palette.hair} />
            <circle cx="62" cy="29" r="12" fill={palette.hair} />
            <circle cx="70" cy="43" r="9" fill={palette.hair} />
            <circle cx="26" cy="45" r="9" fill={palette.hair} />
          </>
        )}
        {traits.hair === "side" && (
          <path d="M24 44c0-19 12-29 27-27 12 2 20 11 21 25-7-8-15-12-25-11-8 1-15 5-23 13Z" fill={palette.hair} />
        )}
        {traits.hair === "buzz" && (
          <path d="M28 38c2-14 10-22 20-22s18 8 20 22c-6-6-12-9-20-9s-14 3-20 9Z" fill={palette.hair} />
        )}

        <circle cx="40" cy="43" r="2.4" fill="#1f2937" />
        <circle cx="56" cy="43" r="2.4" fill="#1f2937" />
        <path d="M43 54c3 2 7 2 10 0" stroke="#7c2d12" strokeWidth="2" strokeLinecap="round" fill="none" />

        {traits.beard && (
          <path d="M31 48c2 14 8 21 17 21s15-7 17-21c-5 7-10 10-17 10s-12-3-17-10Z" fill={palette.hair} opacity="0.92" />
        )}
        {traits.glasses && (
          <>
            <circle cx="40" cy="43" r="7" fill="none" stroke="#111827" strokeWidth="2" />
            <circle cx="56" cy="43" r="7" fill="none" stroke="#111827" strokeWidth="2" />
            <path d="M47 43h2M33 42l-5-2M63 42l5-2" stroke="#111827" strokeWidth="2" strokeLinecap="round" />
          </>
        )}
        {traits.earring && <circle cx="27" cy="52" r="2.5" fill="#fbbf24" />}
        {traits.necklace && (
          <path d="M38 70c3 5 17 5 20 0" stroke="#fbbf24" strokeWidth="2" fill="none" strokeLinecap="round" />
        )}
        <rect width="96" height="96" fill={`url(#voice-light-${clipId})`} />
      </g>
      <circle cx="48" cy="48" r="46" fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth="2" />
    </svg>
  );
}
