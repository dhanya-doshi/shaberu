/**
 * "Neural voices only (no browser fallback)" preference (Batch 13).
 *
 * When enabled, a selected neural voice NEVER silently degrades to
 * `window.speechSynthesis`: on a synthesis timeout, pre-buffer underrun, or
 * slow-RTF verdict playback pauses smoothly (with a gentle breathing pulse
 * and "Buffering neural audio…") until the next neural chunk arrives.
 *
 * Persistence: `shaberu_neural_only`. The default is `true` when the
 * KittenTTS local pack is downloaded/ready and `false` otherwise — a fresh
 * device without the pack keeps the honest Browser TTS fallback so nothing
 * silently stalls.
 */

import { getKittenStatus } from "./kitten-tts";

/** Persisted preference key (exactly `shaberu_neural_only`). */
export const NEURAL_ONLY_KEY = "shaberu_neural_only";

function readStoredNeuralOnly(): boolean | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(NEURAL_ONLY_KEY);
    if (stored === "true") return true;
    if (stored === "false") return false;
    return null;
  } catch {
    return null;
  }
}

function writeStoredNeuralOnly(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(NEURAL_ONLY_KEY, enabled ? "true" : "false");
  } catch {
    // Persisting is best-effort.
  }
}

/**
 * Default neural-only verdict: on exactly when the KittenTTS pack is
 * downloaded (Cache API) or the engine is ready; off otherwise.
 */
export function getDefaultNeuralOnly(): boolean {
  try {
    const kitten = getKittenStatus();
    return kitten.state === "ready" || kitten.packInstalled === true;
  } catch {
    return false;
  }
}

/** Effective preference: the stored value when set, else the pack-aware default. */
export function getNeuralOnlyPreference(): boolean {
  const stored = readStoredNeuralOnly();
  return stored !== null ? stored : getDefaultNeuralOnly();
}

/**
 * True when strict neural-only routing is ENFORCED: only an explicitly
 * persisted choice (`shaberu_neural_only === "true"`) may suppress the
 * Browser TTS fallback. The pack-aware default drives the toggle's initial
 * checked state (and `ensureNeuralOnlyPersisted` writes it once on mount),
 * but routing never flips to strict behind a listener's back mid-session.
 */
export function isNeuralOnlyEnforced(): boolean {
  return readStoredNeuralOnly() === true;
}

/**
 * Persist the pack-aware default the first time the picker mounts (when the
 * user has never set the toggle). Idempotent; never overwrites an explicit
 * choice.
 */
export function ensureNeuralOnlyPersisted(): boolean {
  const stored = readStoredNeuralOnly();
  if (stored !== null) return stored;
  const fallback = getDefaultNeuralOnly();
  writeStoredNeuralOnly(fallback);
  return fallback;
}

/** Persist the toggle and return the new value. */
export function setNeuralOnlyPreference(enabled: boolean): boolean {
  const next = Boolean(enabled);
  writeStoredNeuralOnly(next);
  return next;
}

/** True once the KittenTTS pack is downloaded or the engine is ready. */
export function isNeuralPackReady(): boolean {
  return getDefaultNeuralOnly();
}