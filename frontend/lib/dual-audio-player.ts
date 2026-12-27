/**
 * Dual `HTMLAudioElement` ping-pong playback controller (Batch 13).
 *
 * Background / screen-off narration plays neural WAV chunks through two
 * `<audio>` elements: while the active element renders the current chunk, the
 * spare element is pre-loaded with the next one. The instant the active
 * element fires `ended`, the roles swap so the next chunk starts on an
 * element that is already loaded and unlocked — no synthesis gap, no
 * `AudioContext` timer scheduling (which browsers throttle in background
 * tabs).
 *
 * Two hard guarantees live here and are unit-tested with fake elements:
 *
 * 1. **Seamless on `ended`** — the swap happens synchronously inside the
 *    `ended` handler and never pauses anything.
 * 2. **Never paused when hidden** — a `visibilitychange` to `"hidden"` must
 *    not pause playback, cancel synthesis, or touch the audio queue. The
 *    only background-side action is releasing the (progressive-enhancement)
 *    screen wake lock; it is re-acquired when the tab becomes visible again
 *    while playback continues.
 *
 * The controller is DOM-free and takes structural element types, so tests
 * inject fakes; the playback provider wires the real `audioRef`/`spareRef`
 * pair through `getActive`/`getSpare`/`swap`.
 */

/** Structural subset of `HTMLAudioElement` this controller needs. */
export interface DualAudioElementLike {
  pause(): void;
  addEventListener(type: "ended", listener: () => void): void;
  removeEventListener(type: "ended", listener: () => void): void;
}

export interface DualAudioSwapControllerOptions<T extends DualAudioElementLike> {
  /** The element currently rendering audio. */
  getActive: () => T | null;
  /** The pre-loaded backup element. */
  getSpare: () => T | null;
  /** Perform the role swap (refs, object URLs, primed-sentence state). */
  swap: () => void;
  /** True when the spare element already holds the next prepared chunk. */
  isSparePrimed: () => boolean;
  /** Fired after a seamless swap completes (diagnostics/metadata refresh). */
  onSwapped?: (active: T, spare: T) => void;
}

export interface DualAudioSwapController<T extends DualAudioElementLike> {
  /** Attach `ended` listeners to the current active/spare pair (idempotent). */
  attach(): void;
  /** Detach all listeners (unmount). */
  detach(): void;
  /**
   * Handle `ended` on an element. Returns true when a seamless swap to the
   * pre-loaded spare happened; false when the element was not active or the
   * spare was not primed (the caller re-primes instead).
   */
  handleEnded(element: T): boolean;
  /**
   * `visibilitychange` hook. Background playback continues: this never
   * pauses, cancels, or reorders anything — it exists so the guarantee is
   * explicit and testable.
   */
  handleVisibilityChange(visibilityState: string | null | undefined): void;
}

export function createDualAudioSwapController<
  T extends DualAudioElementLike,
>(
  options: DualAudioSwapControllerOptions<T>,
): DualAudioSwapController<T> {
  const attached = new WeakSet<object>();

  const onEnded = (element: T) => {
    // Only the active element's `ended` drives the swap; a stale spare
    // finishing its own (pre-loaded) chunk must never reorder playback.
    if (options.getActive() !== element) return;
    if (!options.isSparePrimed()) return;
    options.swap();
    const active = options.getActive();
    const spare = options.getSpare();
    if (active && spare && options.onSwapped) options.onSwapped(active, spare);
  };

  const listenerFor = new WeakMap<T, () => void>();

  return {
    attach() {
      for (const element of [options.getActive(), options.getSpare()]) {
        if (!element || attached.has(element)) continue;
        const listener = () => onEnded(element);
        listenerFor.set(element, listener);
        element.addEventListener("ended", listener);
        attached.add(element);
      }
    },
    detach() {
      for (const element of [options.getActive(), options.getSpare()]) {
        if (!element) continue;
        const listener = listenerFor.get(element);
        if (listener) {
          element.removeEventListener("ended", listener);
          listenerFor.delete(element);
        }
        attached.delete(element);
      }
    },
    handleEnded(element) {
      const before = options.getActive();
      onEnded(element);
      return options.getActive() !== before;
    },
    handleVisibilityChange(visibilityState) {
      // Guarantee: hidden tabs keep playing. Never pause, never cancel
      // synthesis, never touch the queue here — for any visibility state.
      // Wake-lock release/re-acquire is handled by `createScreenWakeLock`
      // (progressive enhancement), not by the audio pair.
      if (visibilityState === "hidden") {
        // Intentionally empty: background narration continues.
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Media Session metadata helpers (lock-screen / notification chrome)
// ---------------------------------------------------------------------------

/** Lock-screen artist line — always exactly "Shaberu". */
export const MEDIA_SESSION_ARTIST = "Shaberu";

/** Lock-screen album line: `Page X/Y` with safe 1-based clamping. */
export function buildMediaSessionAlbum(page: number, pageCount: number): string {
  const safePage = Math.max(1, Math.trunc(Number(page)) || 1);
  const safeTotal = Math.max(1, Math.trunc(Number(pageCount)) || 1);
  return `Page ${safePage}/${safeTotal}`;
}

// ---------------------------------------------------------------------------
// Screen wake lock (progressive enhancement; released while hidden)
// ---------------------------------------------------------------------------

export interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
  addEventListener?(type: "release", listener: () => void): void;
}

export interface WakeLockLike {
  request(type: "screen"): Promise<WakeLockSentinelLike>;
}

export interface WakeLockHolder {
  navigator?: { wakeLock?: WakeLockLike } | null;
}

export interface ScreenWakeLock {
  /** Request the screen wake lock; resolves false when unsupported/denied. */
  acquire(): Promise<boolean>;
  /** Release the wake lock (idempotent). */
  release(): Promise<void>;
  /** True while a sentinel is held. */
  readonly held: boolean;
}

/**
 * Screen wake lock manager. Browsers without `navigator.wakeLock` (or users
 * who deny it) simply get `false` — background audio playback itself is
 * unaffected because `<audio>` keeps playing in background tabs.
 */
export function createScreenWakeLock(holder: WakeLockHolder): ScreenWakeLock {
  let sentinel: WakeLockSentinelLike | null = null;

  return {
    async acquire(): Promise<boolean> {
      if (sentinel && sentinel.released !== true) return true;
      sentinel = null;
      const wakeLock = holder?.navigator?.wakeLock;
      if (!wakeLock || typeof wakeLock.request !== "function") return false;
      try {
        const requested = await wakeLock.request("screen");
        if (requested && typeof requested.release === "function") {
          requested.addEventListener?.("release", () => {
            if (sentinel === requested) sentinel = null;
          });
          sentinel = requested;
          return true;
        }
      } catch {
        // Denied or unsupported: playback continues, the screen may sleep.
      }
      return false;
    },
    async release(): Promise<void> {
      const current = sentinel;
      sentinel = null;
      if (!current) return;
      try {
        await current.release();
      } catch {
        // Already released by the browser; nothing to do.
      }
    },
    get held() {
      return sentinel !== null && sentinel.released !== true;
    },
  };
}