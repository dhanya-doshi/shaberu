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
  try {
    const adapter = await Promise.race([
      // A rejecting adapter (blocklisted GPU) must never surface as an error.
      Promise.resolve(gpu.requestAdapter()).catch(() => null),
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    return adapter ? "webgpu" : "wasm";
  } catch {
    // WebGPU probing must never block playback; fall through to WASM.
    return "wasm";
  }
}
