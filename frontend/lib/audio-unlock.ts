/**
 * Mobile/desktop audio unlock.
 *
 * Browsers only start audio from a user gesture. The Play/Pause handlers are
 * synchronous right up to this call, so resuming a shared ``AudioContext``
 * inside the gesture marks the page as "unlocked". The HTMLAudioElements and
 * the speechSynthesis queue that begin after the (async) synthesis work can
 * then start without the browser blocking them for lack of activation.
 *
 * This is best-effort: every playback path keeps its own fallbacks, so a
 * failed unlock never breaks playback — it just removes one mobile hurdle.
 */

let unlockedContext: AudioContext | null = null;

type WindowWithWebkitAudio = Window &
  typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };

export function unlockAudioOnGesture(): void {
  if (typeof window === "undefined") return;
  try {
    const scope = window as WindowWithWebkitAudio;
    const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
    if (!Ctor) return;
    if (!unlockedContext || unlockedContext.state === "closed") {
      unlockedContext = new Ctor();
    }
    if (unlockedContext.state === "suspended") {
      void unlockedContext.resume().catch(() => undefined);
    }
  } catch {
    // Unlocking is an optimization; playback paths handle their own fallbacks.
  }
}

/**
 * The shared unlock context's hardware sample rate, or null when no context
 * exists yet. Used by the KittenTTS audio-path diagnostic so support can
 * verify the model rate (24 kHz) against the device clock (commonly 48 kHz
 * on Android) without creating a context just to inspect it.
 */
export function getUnlockedContextSampleRate(): number | null {
  if (!unlockedContext || unlockedContext.state === "closed") return null;
  try {
    return unlockedContext.sampleRate;
  } catch {
    return null;
  }
}
