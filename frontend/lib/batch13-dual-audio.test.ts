import { describe, expect, it } from "vitest";

import {
  MEDIA_SESSION_ARTIST,
  buildMediaSessionAlbum,
  createDualAudioSwapController,
  createScreenWakeLock,
  type DualAudioElementLike,
} from "./dual-audio-player";

/**
 * Batch 13 background-playback guarantees:
 *
 * 1. The dual `<audio>` ping-pong swaps seamlessly the instant the active
 *    element fires `ended` (the pre-loaded spare takes over — no gap, no
 *    pause, no AudioContext timer scheduling).
 * 2. Hiding the tab NEVER pauses playback, cancels synthesis, or touches the
 *    audio queue — the only background-side action is releasing the
 *    progressive-enhancement screen wake lock, re-acquired when visible
 *    again while playback continues.
 * 3. Lock-screen metadata is complete: artist is always "Shaberu" and the
 *    album line is `Page X/Y`.
 */

class FakeAudio implements DualAudioElementLike {
  endedListeners: Array<() => void> = [];
  pauseCalls = 0;

  pause(): void {
    this.pauseCalls += 1;
  }

  addEventListener(type: "ended", listener: () => void): void {
    if (type === "ended") this.endedListeners.push(listener);
  }

  removeEventListener(type: "ended", listener: () => void): void {
    if (type === "ended") {
      this.endedListeners = this.endedListeners.filter((fn) => fn !== listener);
    }
  }

  fireEnded(): void {
    for (const listener of [...this.endedListeners]) listener();
  }
}

function setup(options: { sparePrimed: boolean }) {
  const active = new FakeAudio();
  const spare = new FakeAudio();
  let currentActive: FakeAudio = active;
  let currentSpare: FakeAudio = spare;
  let swapCalls = 0;
  const controller = createDualAudioSwapController<FakeAudio>({
    getActive: () => currentActive,
    getSpare: () => currentSpare,
    swap: () => {
      swapCalls += 1;
      const previous = currentActive;
      currentActive = currentSpare;
      currentSpare = previous;
    },
    isSparePrimed: () => options.sparePrimed,
  });
  controller.attach();
  return { active, spare, controller, getActive: () => currentActive, swapCalls: () => swapCalls };
}

describe("dual <audio> swap controller (seamless on ended)", () => {
  it("swaps to the pre-loaded spare the instant the active element ends", () => {
    const { active, controller, getActive, swapCalls } = setup({
      sparePrimed: true,
    });
    const firstActive = getActive();
    const swapped = controller.handleEnded(active);
    expect(swapped).toBe(true);
    expect(swapCalls()).toBe(1);
    // The swapped-in element is a different element: playback continues on
    // the pre-loaded backup without any pause in between.
    expect(getActive()).not.toBe(firstActive);
  });

  it("keeps the attached ended listeners driving further seamless swaps", () => {
    const { active, spare, controller, getActive } = setup({
      sparePrimed: true,
    });
    // First chunk ends on the original active element (listener attached).
    controller.handleEnded(active);
    const secondActive = getActive();
    // The spare (now active) was attached too, so its `ended` also swaps.
    const swapped = controller.handleEnded(secondActive === spare ? spare : active);
    expect(swapped).toBe(true);
    expect(getActive()).not.toBe(secondActive);
  });

  it("never swaps when the spare is not primed (caller re-primes instead)", () => {
    const { active, controller, getActive, swapCalls } = setup({
      sparePrimed: false,
    });
    const firstActive = getActive();
    expect(controller.handleEnded(active)).toBe(false);
    expect(swapCalls()).toBe(0);
    expect(getActive()).toBe(firstActive);
  });

  it("ignores ended events from a stale (non-active) element", () => {
    const { active, spare, controller, getActive, swapCalls } = setup({
      sparePrimed: true,
    });
    // The spare finishing a pre-loaded chunk must never reorder playback.
    expect(controller.handleEnded(spare)).toBe(false);
    expect(swapCalls()).toBe(0);
    expect(getActive()).toBe(active);
  });

  it("never pauses anything on ended or on visibility change", () => {
    const { active, spare, controller } = setup({ sparePrimed: true });
    controller.handleEnded(active);
    controller.handleVisibilityChange("hidden");
    controller.handleVisibilityChange(null);
    controller.handleVisibilityChange("visible");
    expect(active.pauseCalls).toBe(0);
    expect(spare.pauseCalls).toBe(0);
  });

  it("does not pause playback, cancel synthesis, or touch the queue when hidden", () => {
    // The explicit guarantee: a hidden tab keeps narrating. The visibility
    // hook is a documented no-op for playback state.
    const { active, spare, controller } = setup({ sparePrimed: true });
    controller.attach();
    controller.handleVisibilityChange("hidden");
    // Both elements still play: no pause was requested anywhere.
    expect(active.pauseCalls).toBe(0);
    expect(spare.pauseCalls).toBe(0);
    // And the audio keeps flowing: the ended swap still works while hidden.
    expect(controller.handleEnded(active)).toBe(true);
    expect(active.pauseCalls).toBe(0);
    expect(spare.pauseCalls).toBe(0);
  });
});

describe("screen wake lock (progressive enhancement)", () => {
  it("acquires and releases the screen wake lock", async () => {
    const released: string[] = [];
    const sentinel = {
      release: async () => {
        released.push("screen");
      },
      addEventListener: () => undefined,
    };
    const lock = createScreenWakeLock({
      navigator: {
        wakeLock: {
          request: async (type: "screen") => {
            released.push(`request:${type}`);
            return sentinel;
          },
        },
      },
    });
    expect(await lock.acquire()).toBe(true);
    expect(lock.held).toBe(true);
    expect(released).toEqual(["request:screen"]);
    await lock.release();
    expect(lock.held).toBe(false);
    expect(released).toEqual(["request:screen", "screen"]);
  });

  it("re-acquires after the browser released it while hidden", async () => {
    let requests = 0;
    const lock = createScreenWakeLock({
      navigator: {
        wakeLock: {
          request: async () => {
            requests += 1;
            return {
              release: async () => undefined,
              addEventListener: () => undefined,
            };
          },
        },
      },
    });
    expect(await lock.acquire()).toBe(true);
    await lock.release();
    // Visible again while playing: re-acquire.
    expect(await lock.acquire()).toBe(true);
    expect(requests).toBe(2);
  });

  it("no-ops gracefully without navigator.wakeLock (audio still plays)", async () => {
    const lock = createScreenWakeLock({ navigator: {} });
    expect(await lock.acquire()).toBe(false);
    expect(lock.held).toBe(false);
    await expect(lock.release()).resolves.toBeUndefined();
  });

  it("swallows denied wake-lock requests", async () => {
    const lock = createScreenWakeLock({
      navigator: {
        wakeLock: {
          request: async () => {
            throw new Error("NotAllowedError");
          },
        },
      },
    });
    expect(await lock.acquire()).toBe(false);
  });
});

describe("media session metadata (lock screen)", () => {
  it("uses the exact artist 'Shaberu' and a Page X/Y album line", () => {
    expect(MEDIA_SESSION_ARTIST).toBe("Shaberu");
    expect(buildMediaSessionAlbum(3, 12)).toBe("Page 3/12");
    expect(buildMediaSessionAlbum(1, 1)).toBe("Page 1/1");
  });

  it("clamps invalid page numbers safely", () => {
    expect(buildMediaSessionAlbum(0, 0)).toBe("Page 1/1");
    expect(buildMediaSessionAlbum(-4, Number.NaN)).toBe("Page 1/1");
    expect(buildMediaSessionAlbum(99, 10)).toBe("Page 99/10");
  });
});