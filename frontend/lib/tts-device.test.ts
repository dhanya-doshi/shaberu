import { describe, expect, it, vi } from "vitest";

import {
  detectKokoroDevice,
  isMobileTtsDevice,
  resolveKokoroModelOptions,
} from "./tts-device";

/**
 * WebGPU probing must never hang or break model init: a missing, rejecting,
 * null, or hanging `requestAdapter()` all force the WASM backend.
 */
describe("detectKokoroDevice", () => {
  it("forces wasm when navigator.gpu is absent or lacks requestAdapter", async () => {
    expect(await detectKokoroDevice(undefined)).toBe("wasm");
    expect(await detectKokoroDevice(null)).toBe("wasm");
    expect(await detectKokoroDevice({})).toBe("wasm");
  });

  it("forces wasm when requestAdapter rejects", async () => {
    const gpu = { requestAdapter: () => Promise.reject(new Error("blocked")) };
    expect(await detectKokoroDevice(gpu)).toBe("wasm");
  });

  it("forces wasm when no adapter is returned", async () => {
    const gpu = { requestAdapter: () => Promise.resolve(null) };
    expect(await detectKokoroDevice(gpu)).toBe("wasm");
  });

  it("picks webgpu when an adapter is available", async () => {
    const gpu = { requestAdapter: () => Promise.resolve({}) };
    expect(await detectKokoroDevice(gpu)).toBe("webgpu");
  });

  it("forces wasm when requestAdapter hangs past the timeout", async () => {
    vi.useFakeTimers();
    try {
      const gpu = { requestAdapter: () => new Promise<never>(() => {}) };
      const detection = detectKokoroDevice(gpu, 5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(detection).resolves.toBe("wasm");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("isMobileTtsDevice", () => {
  it("detects coarse pointers, Android/iOS UAs and iPadOS multitouch", () => {
    expect(isMobileTtsDevice({ coarsePointer: true })).toBe(true);
    expect(
      isMobileTtsDevice({
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36",
        platform: "Linux armv8l",
        maxTouchPoints: 5,
      }),
    ).toBe(true);
    expect(
      isMobileTtsDevice({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
        platform: "iPhone",
        maxTouchPoints: 5,
      }),
    ).toBe(true);
    expect(
      isMobileTtsDevice({ platform: "MacIntel", maxTouchPoints: 5 }),
    ).toBe(true);
  });

  it("returns false for desktop pointers and desktops", () => {
    expect(
      isMobileTtsDevice({
        coarsePointer: false,
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0 Safari/537.36",
        platform: "Win32",
        maxTouchPoints: 0,
      }),
    ).toBe(false);
    expect(
      isMobileTtsDevice({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Safari/537.36",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toBe(false);
  });
});

describe("resolveKokoroModelOptions", () => {
  it("defaults WASM to quantized q8 weights", () => {
    expect(resolveKokoroModelOptions("wasm")).toEqual({
      device: "wasm",
      dtype: "q8",
    });
    expect(resolveKokoroModelOptions("wasm", "q8")).toEqual({
      device: "wasm",
      dtype: "q8",
    });
  });

  it("allows explicit fp32 on WASM", () => {
    expect(resolveKokoroModelOptions("wasm", "fp32")).toEqual({
      device: "wasm",
      dtype: "fp32",
    });
  });

  it("always pairs WebGPU with fp32, never q8", () => {
    expect(resolveKokoroModelOptions("webgpu")).toEqual({
      device: "webgpu",
      dtype: "fp32",
    });
    expect(resolveKokoroModelOptions("webgpu", "q8")).toEqual({
      device: "webgpu",
      dtype: "fp32",
    });
    expect(resolveKokoroModelOptions("webgpu", "fp32")).toEqual({
      device: "webgpu",
      dtype: "fp32",
    });
  });
});
