import { describe, expect, it, vi } from "vitest";

import { detectKokoroDevice } from "./tts-device";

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
