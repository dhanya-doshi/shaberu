/**
 * Kokoro device detection shared by the speech worker.
 *
 * ``navigator.gpu.requestAdapter()`` can reject on blocklisted GPUs or simply
 * never settle on buggy drivers (a known Android WebView failure mode). Both
 * outcomes must force the WASM backend instead of hanging model init — and
 * therefore hanging playback — so the probe is race-guarded with a timeout and
 * a rejection catch.
 */

export type KokoroDevice = "webgpu" | "wasm";
export type KokoroDtype = "q8" | "fp32";

export interface KokoroModelOptions {
  device: KokoroDevice;
  dtype: KokoroDtype;
}

/** The subset of ``navigator.gpu`` this probe touches. */
export interface GpuLike {
  requestAdapter?: () => Promise<unknown>;
}

/** How long to wait for an adapter before forcing WASM. */
export const ADAPTER_TIMEOUT_MS = 5_000;

export async function detectKokoroDevice(
  gpu: GpuLike | null | undefined,
  timeoutMs: number = ADAPTER_TIMEOUT_MS,
): Promise<KokoroDevice> {
  if (!gpu || typeof gpu.requestAdapter !== "function") return "wasm";
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const adapter = await Promise.race([
      // A rejecting adapter (blocklisted GPU) must never surface as an error.
      Promise.resolve(gpu.requestAdapter()).catch(() => null),
      timeout,
    ]);
    return adapter ? "webgpu" : "wasm";
  } catch {
    // WebGPU probing must never block playback; fall through to WASM.
    return "wasm";
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Resolve the Kokoro-82M load options for a backend.
 *
 * The default is WASM with quantized `q8` weights. WebGPU is ONLY ever paired
 * with full-precision `fp32` weights: the q8 graph is not WebGPU-safe and
 * silently produces bad or missing audio when forced onto a GPU backend.
 */
export function resolveKokoroModelOptions(
  device: KokoroDevice,
  requestedDtype: KokoroDtype = "q8",
): KokoroModelOptions {
  if (device === "webgpu") {
    return { device: "webgpu", dtype: "fp32" };
  }
  return { device: "wasm", dtype: requestedDtype === "fp32" ? "fp32" : "q8" };
}
