import { describe, expect, it } from "vitest";

import {
  ENGINE_LABEL_ACTIVE,
  ENGINE_LABEL_FALLBACK,
  ENGINE_LABEL_LOADING,
  ENGINE_LABEL_READY,
  ENGINE_LABEL_WARMING,
  WARMING_TEXT,
  describeLocalTtsBadge,
  formatLoadingProgress,
  progressPercent,
  type LocalTtsStatus,
} from "./local-tts";

function status(patch: Partial<LocalTtsStatus> = {}): LocalTtsStatus {
  return {
    state: "idle",
    device: null,
    progress: null,
    error: null,
    producedAudio: false,
    fallbackReason: null,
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
  it("shows Kokoro Neural · Active only after the worker produced audio", () => {
    const active = describeLocalTtsBadge(
      status({ state: "ready", progress: 1, producedAudio: true }),
    );
    expect(active.kind).toBe("active");
    expect(active.label).toBe(ENGINE_LABEL_ACTIVE);
    expect(active.label).toBe("Kokoro Neural · Active");
    expect(active.reason).toBeNull();

    const ready = describeLocalTtsBadge(status({ state: "ready", progress: 1 }));
    expect(ready.kind).toBe("ready");
    expect(ready.label).toBe(ENGINE_LABEL_READY);
  });

  it("shows Loading neural model... with live progress while loading", () => {
    const loading = describeLocalTtsBadge(
      status({ state: "loading", progress: 0.45 }),
    );
    expect(loading.kind).toBe("loading");
    expect(loading.label).toBe("Loading neural model... 45%");
    expect(loading.label.startsWith(ENGINE_LABEL_LOADING)).toBe(true);
    expect(loading.label).toBe(`${ENGINE_LABEL_LOADING} 45%`);
    expect(loading.loadingText).toBe("Loading neural voice 45%...");
    expect(loading.percent).toBe(45);

    const idle = describeLocalTtsBadge(status({ state: "idle" }));
    expect(idle.kind).toBe("loading");
    expect(idle.label).toBe("Loading neural model...");
    expect(idle.loadingText).toBe("Loading neural voice...");
  });

  it("shows the Warming up... badge while the post-load warm-up runs", () => {
    const warming = describeLocalTtsBadge(
      status({ state: "warming", progress: 1 }),
    );
    expect(warming.kind).toBe("loading");
    expect(warming.label).toBe("Warming up...");
    expect(warming.label).toBe(ENGINE_LABEL_WARMING);
    expect(warming.loadingText).toBe(WARMING_TEXT);
    expect(warming.loadingText).toBe("Warming up neural voice...");
    expect(warming.reason).toBeNull();
  });

  it("surfaces Fallback: Browser TTS with the exact short error reason", () => {
    const fallback = describeLocalTtsBadge(
      status({
        state: "error",
        error: "blocked https://cdn.jsdelivr.net/npm/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs",
        fallbackReason: "blocked https://cdn.jsdelivr.net/npm/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs",
      }),
    );
    expect(fallback.kind).toBe("fallback");
    expect(fallback.label).toBe(ENGINE_LABEL_FALLBACK);
    expect(fallback.label).toBe("Fallback: Browser TTS");
    expect(fallback.reason).toBe(
      "blocked https://cdn.jsdelivr.net/npm/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs",
    );
    expect(fallback.detail).toBe(fallback.reason);
  });

  it("keeps the fallback surface even if a later status looks ready", () => {
    const fallback = describeLocalTtsBadge(
      status({
        state: "ready",
        producedAudio: true,
        fallbackReason: "synthesis-timeout: Kokoro synthesis timed out.",
      }),
    );
    expect(fallback.kind).toBe("fallback");
    expect(fallback.label).toBe("Fallback: Browser TTS");
    expect(fallback.reason).toContain("synthesis-timeout");
  });

  it("uses fallback reason for an error status without a recorded reason", () => {
    const fallback = describeLocalTtsBadge(
      status({ state: "error", error: "worker crashed" }),
    );
    expect(fallback.kind).toBe("fallback");
    expect(fallback.label).toBe("Fallback: Browser TTS");
    expect(fallback.reason).toBe("worker crashed");
  });

  it("shows fallback for explicit Fast Native Voice and device-only voices", () => {
    const optedIn = describeLocalTtsBadge(status({ state: "ready" }), {
      preferDeviceEngine: true,
    });
    expect(optedIn.label).toBe("Fallback: Browser TTS");
    expect(optedIn.reason).toContain("Fast Native Voice");

    const deviceVoice = describeLocalTtsBadge(status({ state: "ready" }), {
      deviceVoice: true,
    });
    expect(deviceVoice.label).toBe("Fallback: Browser TTS");
    expect(deviceVoice.reason).toMatch(/device/i);
  });
});
