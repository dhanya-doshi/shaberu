import { afterEach, describe, expect, it } from "vitest";

import {
  describeLocalTtsBadge,
  getLocalTtsStatus,
  getPreferDeviceEngine,
  setPreferDeviceEngine,
  synthesizeForPlayback,
} from "./local-tts";

/**
 * Fast Native Voice is an explicit opt-in only. The default is always the
 * local Kokoro-82M neural engine; a slow first load never flips this flag on
 * automatically.
 */
afterEach(() => {
  setPreferDeviceEngine(false);
});

describe("explicit Fast Native Voice opt-in", () => {
  it("defaults to off (Kokoro is the primary engine)", () => {
    expect(getPreferDeviceEngine()).toBe(false);
    const badge = describeLocalTtsBadge(getLocalTtsStatus(), {
      preferDeviceEngine: false,
    });
    expect(badge.kind).not.toBe("fallback");
  });

  it("narrates a Kokoro voice with the device engine once explicitly enabled", async () => {
    setPreferDeviceEngine(true);
    expect(getPreferDeviceEngine()).toBe(true);

    // us-ava is a full Kokoro voice; the explicit opt-in must override it.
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

  it("labels the active engine as instant browser TTS while enabled", () => {
    setPreferDeviceEngine(true);
    const badge = describeLocalTtsBadge(getLocalTtsStatus(), {
      preferDeviceEngine: true,
    });
    expect(badge.kind).toBe("ready");
    expect(badge.label).toBe("Browser TTS · Instant");
    expect(badge.detail).toContain("Fast Native Voice");
    expect(badge.reason).toBeNull();
  });

  it("can be turned back off explicitly", () => {
    setPreferDeviceEngine(true);
    expect(getPreferDeviceEngine()).toBe(true);
    setPreferDeviceEngine(false);
    expect(getPreferDeviceEngine()).toBe(false);
  });
});
