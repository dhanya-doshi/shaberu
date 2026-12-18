"use client";

import { voiceAvatarDataUri } from "@/lib/voice-avatars-dicebear";
import type { VoicePreset } from "@/lib/types";

interface VoiceAvatarProps {
  voice: VoicePreset;
  className?: string;
}

/**
 * Circular DiceBear (CC0 "Open Peeps") voice portrait. The SVG data URI is
 * generated deterministically per voice — gender-matched hair, optional facial
 * hair, varied skin/outfit/glasses — and cached at module scope, so it paints
 * instantly with zero re-render cost and no SVG id collisions.
 */
export function VoiceAvatar({ voice, className = "" }: VoiceAvatarProps) {
  const src = voiceAvatarDataUri(voice);
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={`${voice.name} portrait`}
      draggable={false}
      className={`voice-avatar rounded-full object-cover ${className}`.trim()}
    />
  );
}
