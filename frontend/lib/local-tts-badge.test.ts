import { describe, expect, it } from "vitest";

import {
  ENGINE_LABEL_BROWSER_INSTANT,
  ENGINE_LABEL_CLOUD_ACTIVE,
  ENGINE_LABEL_FALLBACK,
  ENGINE_LABEL_LOADING,
  ENGINE_LABEL_LOCAL_DESKTOP,
  ENGINE_LABEL_WARMING,
  LOCAL_WASM_MOBILE_NOTE,
  WARMING_TEXT,
  describeLocalTtsBadge,
  formatLoadingProgress,
  progressPercent,
  type CloudTtsSnapshot,
  type LocalTtsStatus,
} from "./local-tts";

function cloud(patch: Partial<CloudTtsSnapshot> = {}): CloudTtsSnapshot {
  return {
    configured: false,
    reachable: false,
    provider: "none",
    voices: [],
    checked: true,
    checking: false,
    reason: null,
    ...patch,
  };
}

function status(patch: Partial<LocalTtsStatus> = {}): LocalTtsStatus {
  return {
    state: "idle",
    device: null,
    progress: null,
    error: null,
    producedAudio: false,
    fallbackReason: null,
    cloud: cloud(),
    cloudProducedAudio: false,
    localTripped: false,
    ...patch,
  };
}

describe("loading progress formatting", () => {
  it("rounds and clamps progress percentages", () => {
    expect(progressPercent(0)).toBe(0);
    expect(progressPercent(0.454)).toBe(45);
    expect(progressPercent(1)).toBe(100);
    expect(progressPercent(-1)).toBe(0);
    expect(progressPercent(2)).toBe(100);
    expect(progressPercent(null)).toBeNull();
    expect(progressPercent(Number.NaN)).toBeNull();
  });

  it("formats compact loading copy", () => {
    expect(formatLoadingProgress(0.45)).toBe("Loading neural voice 45%...");
    expect(formatLoadingProgress(0)).toBe("Loading neural voice 0%...");
    expect(formatLoadingProgress(null)).toBe("Loading neural voice...");
  });
});

describe("describeLocalTtsBadge", () => {
  it("shows Browser TTS · Instant (never a red error) when cloud is unconfigured", () => {
    const badge = describeLocalTtsBadge(status(), { mobile: true });
    expect(badge.kind).toBe("ready");
    expect(badge.kind).not.toBe("fallback");
    expect(badge.label).toBe(ENGINE_LABEL_BROWSER_INSTANT);
    expect(badge.label).toBe("Browser TTS · Instant");
    expect(badge.reason).toBeNull();
  });

  it("shows Cloud Neural · Active whenever configured && reachable", () => {
    const active = describeLocalTtsBadge(
      status({
        producedAudio: true,
        cloud: cloud({
          configured: true,
          reachable: true,
          provider: "cloud_kokoro",
          voices: ["af_heart"],
        }),
        cloudProducedAudio: true,
      }),
      { mobile: true },
    );
    expect(active.kind).toBe("active");
    expect(active.label).toBe(ENGINE_LABEL_CLOUD_ACTIVE);
    expect(active.label).toBe("Cloud Neural · Active");
    expect(active.reason).toBeNull();
  });

  it("shows Browser TTS · Instant while a configured cloud endpoint sleeps or checks", () => {
    const sleeping = describeLocalTtsBadge(
      status({
        cloud: cloud({
          configured: true,
          reachable: false,
          provider: "cloud_kokoro",
          reason: "Cloud Neural TTS endpoint is sleeping or unreachable.",
        }),
      }),
      { mobile: true },
    );
    expect(sleeping.kind).toBe("ready");
    expect(sleeping.label).toBe("Browser TTS · Instant");
    expect(sleeping.detail).toMatch(/sleeping|unreachable/i);

    const checking = describeLocalTtsBadge(
      status({
        cloud: cloud({
          configured: false,
          reachable: false,
          checked: false,
          checking: true,
        }),
      }),
      { mobile: true },
    );
    expect(checking.kind).toBe("ready");
    expect(checking.label).toBe("Browser TTS · Instant");
    expect(checking.detail).toMatch(/checking/i);
  });

  it("shows Local Neural · Desktop only for explicit desktop WASM opt-in", () => {
    const local = describeLocalTtsBadge(
      status({ state: "ready", progress: 1, producedAudio: true }),
      { localWasmOptIn: true, mobile: false },
    );
    expect(local.kind).toBe("active");
    expect(local.label).toBe(ENGINE_LABEL_LOCAL_DESKTOP);
    expect(local.label).toBe("Local Neural · Desktop");

    // A phone can never activate local WASM even if a stale flag was stored.
    const phone = describeLocalTtsBadge(
      status({ state: "ready", progress: 1, producedAudio: true }),
      { localWasmOptIn: true, mobile: true },
    );
    expect(phone.label).toBe("Browser TTS · Instant");
    expect(phone.kind).toBe("ready");
  });

  it("shows Loading neural model... with live progress while local WASM loads", () => {
    const loading = describeLocalTtsBadge(
      status({ state: "loading", progress: 0.45 }),
      { localWasmOptIn: true, mobile: false },
    );
    expect(loading.kind).toBe("loading");
    expect(loading.label).toBe("Loading neural model... 45%");
    expect(loading.label.startsWith(ENGINE_LABEL_LOADING)).toBe(true);
    expect(loading.loadingText).toBe("Loading neural voice 45%...");
    expect(loading.percent).toBe(45);

    const warming = describeLocalTtsBadge(
      status({ state: "warming", progress: 1 }),
      { localWasmOptIn: true, mobile: false },
    );
    expect(warming.kind).toBe("loading");
    expect(warming.label).toBe(ENGINE_LABEL_WARMING);
    expect(warming.label).toBe("Warming up...");
    expect(warming.loadingText).toBe(WARMING_TEXT);
  });

  it("keeps Fallback reason visible when an opted-in local WASM engine fails", () => {
    const fallback = describeLocalTtsBadge(
      status({
        state: "error",
        error: "worker crashed",
        fallbackReason: "worker crashed",
      }),
      { localWasmOptIn: true, mobile: false },
    );
    expect(fallback.kind).toBe("fallback");
    expect(fallback.label).toBe(ENGINE_LABEL_FALLBACK);
    expect(fallback.label).toBe("Browser TTS · Instant");
    expect(fallback.reason).toBe("worker crashed");
    expect(fallback.detail).toBe(fallback.reason);
  });

  it("labels explicit Fast Native Voice and device-only voices as Browser TTS · Instant", () => {
    const optedIn = describeLocalTtsBadge(status(), {
      preferDeviceEngine: true,
    });
    expect(optedIn.kind).toBe("ready");
    expect(optedIn.label).toBe("Browser TTS · Instant");
    expect(optedIn.detail).toMatch(/Fast Native Voice/i);

    const deviceVoice = describeLocalTtsBadge(status(), {
      deviceVoice: true,
    });
    expect(deviceVoice.kind).toBe("ready");
    expect(deviceVoice.label).toBe("Browser TTS · Instant");
    expect(deviceVoice.detail).toMatch(/device/i);
  });

  it("documents the mobile note on the Local WASM toggle", () => {
    expect(LOCAL_WASM_MOBILE_NOTE).toBe("Desktop only — heavy on mobile");
  });
});
