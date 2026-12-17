/**
 * Pure pieces of the live voice hot-swap.
 *
 * The provider still owns the React state and worker, but the two invariants
 * that caused stale-voice bugs live here and are unit-tested: the active voice
 * reference changes immediately, and every pre-buffered next-sentence audio
 * buffer is revoked/cleared before the new voice synthesizes.
 */

export interface VoiceSwitchState {
  voiceId: string;
  voices: string[];
}

export function selectVoice(next: string, current: VoiceSwitchState): VoiceSwitchState {
  const voiceId = next.trim();
  if (!voiceId) return current;
  return {
    voiceId,
    voices: current.voices.map(() => voiceId),
  };
}

export interface ClearableAudio {
  pause(): void;
  removeAttribute(name: "src"): void;
  load(): void;
}

/** Pause, detach and revoke both audio elements used for pre-buffering. */
export function clearPrebufferedAudio(
  elements: Array<ClearableAudio | null | undefined>,
  urls: Array<string | null>,
  revoke: (url: string) => void = (url) => URL.revokeObjectURL(url),
): void {
  for (const element of elements) {
    if (!element) continue;
    try {
      element.pause();
      element.removeAttribute("src");
      element.load();
    } catch {
      // Teardown must never throw during a voice switch.
    }
  }
  for (const url of urls) {
    if (!url) continue;
    try {
      revoke(url);
    } catch {
      // Ignore double-revoked object URLs.
    }
  }
}
