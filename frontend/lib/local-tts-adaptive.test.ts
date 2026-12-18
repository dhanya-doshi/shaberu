import { afterEach, describe, expect, it } from "vitest";

import {
  ADAPTIVE_SPEED_THRESHOLD,
  getPreferDeviceEngine,
  setPreferDeviceEngine,
  shouldPreferDeviceEngine,
  synthesizeForPlayback,
} from "./local-tts";

/**
 * Adaptive speed fallback (requirement c): when the warm-up phrase shows the
 * in-browser model synthesizes slower than ~1.5x real time, playback must
 * switch to the instant native Web Speech engine instead of stalling.
 */
afterEach(() => {
  setPreferDeviceEngine(false);
});

describe("shouldPreferDeviceEngine", () => {
  it("flags device preference when synthesis exceeds the latency threshold", () => {
    // 2000ms to synthesize a 1000ms phrase => 2.0x slower than the 1.5x bar.
    expect(shouldPreferDeviceEngine(2000, 1000)).toBe(true);
    // Exactly at the bar is not "over" it.
    expect(shouldPreferDeviceEngine(1500, 1000)).toBe(false);
    // Synthesizing faster than real time keeps the neural engine.
    expect(shouldPreferDeviceEngine(900, 1000)).toBe(false);
    expect(ADAPTIVE_SPEED_THRESHOLD).toBe(1.5);
  });

  it("respects a custom threshold", () => {
    expect(shouldPreferDeviceEngine(1200, 1000, 1.0)).toBe(true);
    expect(shouldPreferDeviceEngine(1200, 1000, 2.0)).toBe(false);
  });

  it("ignores non-positive or invalid timings", () => {
    expect(shouldPreferDeviceEngine(0, 1000)).toBe(false);
    expect(shouldPreferDeviceEngine(2000, 0)).toBe(false);
    expect(shouldPreferDeviceEngine(NaN, 1000)).toBe(false);
    expect(shouldPreferDeviceEngine(2000, Infinity)).toBe(false);
  });
});

describe("adaptive Web Speech switch", () => {
  it("narrates a Kokoro voice with the device engine once the flag is set", async () => {
    expect(getPreferDeviceEngine()).toBe(false);
    setPreferDeviceEngine(true);
    expect(getPreferDeviceEngine()).toBe(true);

    // us-ava is a full Kokoro voice; the adaptive flag must override it.
    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("device");
    if (speech.kind !== "device") return;
    expect(speech.lang).toBeTruthy();
    expect(speech.wordBoundaries.length).toBeGreaterThan(0);
    expect(speech.durationMs).toBeGreaterThan(0);
  });

  it("falls back to the device engine for the default narrator too", async () => {
    setPreferDeviceEngine(true);
    const speech = await synthesizeForPlayback("Another sentence.", "", 1);
    expect(speech.kind).toBe("device");
  });
});
