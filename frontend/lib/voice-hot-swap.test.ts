import { describe, expect, it, vi } from "vitest";

import { clearPrebufferedAudio, selectVoice } from "./voice-hot-swap";

describe("voice hot-swap", () => {
  it("updates the active voice immediately and rewrites queued voices", () => {
    const next = selectVoice("uk-isla", {
      voiceId: "us-ava",
      voices: ["us-ava", "us-ava", "us-ava"],
    });

    expect(next.voiceId).toBe("uk-isla");
    expect(next.voices).toEqual(["uk-isla", "uk-isla", "uk-isla"]);
  });

  it("pauses, detaches and revokes every pre-buffered audio element", () => {
    const first = {
      pause: vi.fn(),
      removeAttribute: vi.fn(),
      load: vi.fn(),
    };
    const second = {
      pause: vi.fn(),
      removeAttribute: vi.fn(),
      load: vi.fn(),
    };
    const revoke = vi.fn();

    clearPrebufferedAudio([first, second], ["blob:one", "blob:two", null], revoke);

    expect(first.pause).toHaveBeenCalledTimes(1);
    expect(first.removeAttribute).toHaveBeenCalledWith("src");
    expect(first.load).toHaveBeenCalledTimes(1);
    expect(second.pause).toHaveBeenCalledTimes(1);
    expect(revoke.mock.calls).toEqual([["blob:one"], ["blob:two"]]);
  });
});
