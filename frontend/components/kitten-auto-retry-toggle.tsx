"use client";

import { useEffect, useSyncExternalStore } from "react";

import { Toggle } from "@/components/toggle";
import {
  getKittenStatus,
  kittenRetryingLabel,
  refreshKittenAutoRetry,
  setKittenAutoRetry,
  subscribeKittenTts,
} from "@/lib/kitten-tts";

/**
 * Opt-in "Auto-retry KittenTTS on timeout" preference, shared by the
 * "Choose a voice" popover and Settings. Persisted under
 * `shaberu_kittentts_auto_retry` (default off). While a bounded retry streak
 * is scheduled/running, a live status line (`Retrying KittenTTS (1/3)…`)
 * keeps the listener informed; Browser TTS keeps narrating meanwhile.
 */
export function KittenAutoRetryToggle({ className = "" }: { className?: string }) {
  const kitten = useSyncExternalStore(
    subscribeKittenTts,
    getKittenStatus,
    getKittenStatus,
  );

  // Hydrate the persisted preference into the status store on mount so the
  // toggle reflects localStorage even before playback starts.
  useEffect(() => {
    refreshKittenAutoRetry();
  }, []);

  const retrying = kitten.retryAttempt > 0;

  return (
    <div className={className.trim()}>
      <Toggle
        checked={kitten.autoRetry}
        onChange={(next) => setKittenAutoRetry(next)}
        aria-label="Auto-retry KittenTTS on timeout"
        label="Auto-retry KittenTTS on timeout"
        hint="Up to 3 tries (1s → 2s → 4s) while Browser TTS narrates"
      />
      {retrying && (
        <p
          role="status"
          aria-live="polite"
          className="mt-1.5 flex items-center gap-1.5 font-mono text-[9px] leading-snug text-accent"
        >
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent motion-safe:animate-pulse"
            aria-hidden="true"
          />
          {kittenRetryingLabel(kitten.retryAttempt)}
        </p>
      )}
      {kitten.retryExhausted && (
        <p
          role="status"
          className="mt-1.5 font-mono text-[9px] leading-snug text-ochre"
        >
          Auto-retry stopped after 3 attempts — Browser TTS stays active until
          you tap Retry KittenTTS.
        </p>
      )}
    </div>
  );
}
