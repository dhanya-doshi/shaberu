"use client";

import { voiceAvatarSvg } from "@/lib/voice-avatars";
import type { VoicePreset } from "@/lib/types";

interface VoiceAvatarProps {
  voice: VoicePreset;
  className?: string;
}

/**
 * Hard-locked 36px circular voice orb. The wrapper clamps every min/max size
 * utility so flex layouts or long names can never stretch the avatar, and the
 * inline SVG is forced to fill the circle edge-to-edge.
 */
export function VoiceAvatar({ voice, className = "" }: VoiceAvatarProps) {
  const svg = voiceAvatarSvg(voice);
  return (
    <span
      className={`voice-avatar-frame inline-flex w-9 h-9 min-w-9 min-h-9 max-w-9 max-h-9 shrink-0 items-center justify-center overflow-hidden rounded-full ${className}`.trim()}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
