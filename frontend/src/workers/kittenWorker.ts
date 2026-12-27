/**
 * Shaberu KittenTTS Web Worker.
 *
 * Runs the Apache-2.0 licensed KittenTTS 0.8 "nano" model
 * (`KittenML/kitten-tts-nano-0.8-int8`, ~25 MB, 15M parameters) fully in the
 * browser:
 *
 * - **Singleton inference** — the `@biwills/kittentts` worker runtime owns the
 *   ONNX Runtime session; every synthesis request is serialized inside this
 *   one worker, and audio comes back as transferable 24 kHz `Float32Array`
 *   PCM (never WAV blobs, never Blob URLs).
 * - **Bundled ONNX Runtime** — `onnxruntime-web/wasm` is imported with a
 *   static specifier so Turbopack bundles it into this worker chunk. The
 *   SDK's URL-based ORT loading (`ortModuleUrls`) cannot survive bundling:
 *   its dynamic `import(variable)` is replaced with a module-not-found stub.
 *   The object-form `env.wasm.wasmPaths` below keeps ORT on its inlined
 *   glue path and fetches the wasm binary from our same-origin
 *   `/onnx-kitten/` copy (`scripts/copy-tts-assets.mjs`), never a CDN.
 * - **Integrity-checked weight cache** — the model, voice archive, and config
 *   download once from the pinned Hugging Face revision, are verified against
 *   SHA-256 digests, and live in the browser Cache API. Fully offline once
 *   warm; weights never leave the device.
 *
 * This file is the worker entry: `lib/kitten-worker-client.ts` spawns it with
 * the inline `new Worker(new URL(...))` pattern Next.js/Turbopack recognizes
 * (the same one the Kokoro worker uses) and speaks this wire protocol over
 * the boundary:
 *
 * - main → worker: `{ id, type: "init" | "synthesize" | "cancel" | "dispose", payload }`
 * - worker → main: `{ type: "boot" }`, `{ type: "progress", phase, asset?, loadedBytes?, totalBytes? }`,
 *   and `{ id, ok: true, result }` / `{ id, ok: false, error: { message, stack } }`
 *
 * (Identical to the SDK's own `dist/browser/worker.js` protocol, which is why
 * the client can swap one for the other transparently.)
 */

import {
  createBrowserKittenTts,
  type BrowserKittenTtsOptions,
  type BrowserSynthesisRequest,
  type BrowserSynthesisResult,
} from "@biwills/kittentts/browser";
import {
  computeKittenNumThreads,
  detectKittenMobile,
} from "../../lib/kitten-runtime";

// The project tsconfig ships the DOM lib, not the webworker lib, so type the
// worker scope structurally instead of pulling in duplicate globals (same
// approach as ttsWorker.ts).
interface WorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent) => void,
  ): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  crossOriginIsolated?: boolean;
  hardwareConcurrency?: number;
  navigator?: {
    hardwareConcurrency?: number;
    userAgent?: string;
    maxTouchPoints?: number;
  };
}

const workerScope = globalThis as unknown as WorkerScope;

/** Same-origin wasm binary copy served from /onnx-kitten/ (see above). */
const ORT_WASM_BINARY_URL = "/onnx-kitten/ort-wasm-simd-threaded.wasm";

type KittenInitPayload = BrowserKittenTtsOptions & {
  /** "auto" | 1 | 2 | 4 chosen in Choose a voice -> Local Pack. */
  threadPreference?: string | number;
};

let runtime: Awaited<ReturnType<typeof createBrowserKittenTts>> | null = null;
const activeRequests = new Map<number, AbortController>();
let ortSessionPatched = false;

/**
 * The session options actually handed to `ort.InferenceSession.create` by the
 * SDK (after our patch merges them). Captured at init time so the main thread
 * can prove — and report — that `graphOptimizationLevel: "all"` really
 * reached the ONNX Runtime session instead of being silently dropped.
 */
let appliedSessionOptions: {
  graphOptimizationLevel: string | null;
  executionProviders: string[];
} = { graphOptimizationLevel: null, executionProviders: [] };

/** Per-synthesis inference timing accumulator (see `synthesize` handler). */
interface RunTiming {
  /** Sum of every `session.run` duration (the actual ONNX inference). */
  inferMs: number;
  /** Number of `session.run` calls (one per model chunk). */
  runs: number;
  /** When the first `session.run` started relative to the worker clock. */
  firstRunStartedAt: number | null;
}
let currentRunTiming: RunTiming | null = null;

/**
 * Phase split for one synthesis, measured in-worker:
 * - `phonemizeMs`: from request start until the first `session.run` begins
 *   (text cleaning, phonemization, and feed building).
 * - `inferMs`: the sum of all `session.run` durations (ONNX WASM inference).
 * - `postMs`: everything after inference (model-audio trim + segment concat).
 */
function buildSynthesisTiming(
  startedAt: number,
  timing: RunTiming,
): {
  phonemizeMs: number;
  inferMs: number;
  postMs: number;
  totalMs: number;
  runs: number;
} {
  const totalMs = Math.max(Date.now() - startedAt, 0);
  const inferMs = Math.round(Math.max(timing.inferMs, 0));
  const firstRunOffset =
    timing.firstRunStartedAt === null
      ? totalMs
      : Math.max(0, timing.firstRunStartedAt - startedAt);
  const phonemizeMs = Math.max(
    0,
    Math.min(Math.round(firstRunOffset), Math.max(totalMs - inferMs, 0)),
  );
  const postMs = Math.max(0, totalMs - inferMs - phonemizeMs);
  return { phonemizeMs, inferMs, postMs, totalMs, runs: timing.runs };
}

interface IncomingMessage {
  id?: number;
  type?: string;
  payload?: unknown;
}

function serializeError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    return { message: error.message, stack: error.stack };
  }
  return { message: String(error) };
}

/** Transfer every PCM buffer back with zero copy (spec: no Blob URLs). */
function audioTransferList(result: BrowserSynthesisResult): Transferable[] {
  // Float32Array buffers are always plain ArrayBuffers here (ORT hands back
  // regular heap memory); the cast silences TS 5.9's ArrayBufferLike default.
  const transfers: Transferable[] = [result.audio.buffer as ArrayBuffer];
  for (const chunk of result.chunks) {
    transfers.push(chunk.audio.buffer as ArrayBuffer);
  }
  return transfers;
}

// Start the ORT module load immediately (bundled by Turbopack as a static
// specifier); the init handler awaits it. A failure surfaces through the
// init error path, so keep a no-op catch to avoid an idle unhandled rejection.
const ortModulePromise = import("onnxruntime-web/wasm");
ortModulePromise.catch(() => undefined);

workerScope.addEventListener("message", async (event: MessageEvent) => {
  const { id, type, payload } = (event.data ?? {}) as IncomingMessage;
  try {
    switch (type) {
      case "init": {
        if (runtime) await runtime.release();
        workerScope.postMessage({ type: "progress", phase: "init-start" });
        const rawOptions = (payload ?? {}) as KittenInitPayload;
        const { threadPreference, ...options } = rawOptions;
        const ort = await ortModulePromise;
        const isolated = Boolean(workerScope.crossOriginIsolated);
        const navigatorLike = workerScope.navigator;
        const mobile = detectKittenMobile(navigatorLike);
        const hardwareConcurrency = Number(
          navigatorLike?.hardwareConcurrency ??
            workerScope.hardwareConcurrency ??
            0,
        );
        const numThreads = computeKittenNumThreads({
          isolated,
          mobile,
          hardwareConcurrency,
          preference: threadPreference ?? options.numThreads,
        });
        let simd = true;
        try {
          // SharedArrayBuffer (multi-threaded ORT) requires cross-origin
          // isolation; keep the proxy off so inference stays inside this
          // dedicated worker instead of spawning ORT's own nested worker.
          ort.env.wasm.simd = true;
          ort.env.wasm.numThreads = numThreads;
          (ort.env.wasm as { proxy?: boolean }).proxy = false;
          // Read back through the widened type: the assignment above narrows
          // the property to the literal `true` for the compiler.
          simd = (ort.env.wasm as { simd?: boolean }).simd !== false;
          // Object-form wasmPaths is ORT's own default shape: inlined glue +
          // an explicitly fetched binary. Point the binary at the same-origin
          // copy so nothing is ever loaded from a CDN.
          (ort.env.wasm as { wasmPaths?: unknown }).wasmPaths = {
            wasm: ORT_WASM_BINARY_URL,
          };
        } catch {
          // Frozen env in exotic builds: the module-directory default still
          // applies; the copy script guarantees the sibling binary layout.
          simd = (ort.env.wasm as { simd?: boolean }).simd !== false;
        }
        if (!ortSessionPatched) {
          // @biwills/kittentts only passes `executionProviders` to ORT; merge
          // the full graph optimization level so wasm kernels get fused.
          // Every `create` call is captured (proving the options actually
          // reached the session) and every session's `run` is wrapped so the
          // synthesize handler can report real phonemize/infer/post timings.
          const sessionClass = ort.InferenceSession as unknown as {
            create: (
              model: unknown,
              sessionOptions?: Record<string, unknown>,
            ) => Promise<unknown>;
          };
          const originalCreate = sessionClass.create.bind(sessionClass);
          sessionClass.create = (
            model: unknown,
            sessionOptions?: Record<string, unknown>,
          ) => {
            const merged: Record<string, unknown> = {
              graphOptimizationLevel: "all",
              ...(sessionOptions ?? {}),
              executionProviders: ["wasm"],
            };
            appliedSessionOptions = {
              graphOptimizationLevel:
                typeof merged.graphOptimizationLevel === "string"
                  ? merged.graphOptimizationLevel
                  : null,
              executionProviders: Array.isArray(merged.executionProviders)
                ? merged.executionProviders.map((provider) => String(provider))
                : [],
            };
            return Promise.resolve(
              originalCreate(model, merged),
            ).then((session) => {
              const runnable = session as {
                run?: (
                  feeds: unknown,
                  fetches?: unknown,
                ) => Promise<unknown>;
              };
              if (runnable && typeof runnable.run === "function") {
                const originalRun = runnable.run.bind(runnable);
                runnable.run = async (feeds: unknown, fetches?: unknown) => {
                  const startedAt = Date.now();
                  if (
                    currentRunTiming &&
                    currentRunTiming.firstRunStartedAt === null
                  ) {
                    currentRunTiming.firstRunStartedAt = startedAt;
                  }
                  try {
                    return await originalRun(feeds, fetches);
                  } finally {
                    if (currentRunTiming) {
                      currentRunTiming.inferMs += Date.now() - startedAt;
                      currentRunTiming.runs += 1;
                    }
                  }
                };
              }
              return session;
            });
          };
          ortSessionPatched = true;
        }
        runtime = await createBrowserKittenTts({
          ...options,
          numThreads,
          // Inject the already-bundled ORT module: the SDK's URL-based
          // loader would hit Turbopack's module-not-found stub.
          ortModuleLoader: async () => ort,
          onProgress: (phase: string) => {
            workerScope.postMessage({ type: "progress", phase });
          },
          onDownloadProgress: (
            asset: string,
            loadedBytes: number,
            totalBytes?: number,
          ) => {
            workerScope.postMessage({
              type: "progress",
              phase: "asset-download",
              asset,
              loadedBytes,
              totalBytes,
            });
          },
        });
        workerScope.postMessage({
          id,
          ok: true,
          result: {
            sampleRate: runtime.config.sampleRate,
            executionProviders: [...runtime.executionProviders],
            executionMode: runtime.executionMode,
            numThreads: runtime.numThreads,
            simd,
            isolated,
            manifestUrl: runtime.manifestUrl,
            modelUrl: runtime.modelUrl,
            voicesUrl: runtime.voicesUrl,
            // The ONNX session options actually applied by the patched
            // `InferenceSession.create` (graphOptimizationLevel + providers).
            sessionOptions: { ...appliedSessionOptions },
          },
        });
        return;
      }
      case "synthesize": {
        if (!runtime) throw new Error("worker runtime not initialized");
        const controller = new AbortController();
        if (id !== undefined) activeRequests.set(id, controller);
        const request = (payload ?? {}) as BrowserSynthesisRequest;
        // Phase timing: phonemize (pre-first-run) / infer (session.run) /
        // post (trim + concat). The run wrapper fills `currentRunTiming`.
        const timingState: RunTiming = {
          inferMs: 0,
          runs: 0,
          firstRunStartedAt: null,
        };
        currentRunTiming = timingState;
        const synthStartedAt = Date.now();
        const result = await runtime.synthesize({
          ...request,
          signal: controller.signal,
        });
        const timing = buildSynthesisTiming(synthStartedAt, timingState);
        currentRunTiming = null;
        if (id !== undefined) activeRequests.delete(id);
        controller.signal.throwIfAborted();
        // Timing travels alongside the transferable PCM; the transfer list
        // still moves only the audio buffers (zero copy preserved).
        workerScope.postMessage(
          { id, ok: true, result: { ...result, timing } },
          audioTransferList(result),
        );
        return;
      }
      case "cancel": {
        if (id !== undefined) activeRequests.get(id)?.abort();
        return;
      }
      case "dispose": {
        if (runtime) {
          await runtime.release();
          runtime = null;
        }
        workerScope.postMessage({ id, ok: true, result: null });
        return;
      }
      default:
        throw new Error(`unsupported worker message '${type}'`);
    }
  } catch (error) {
    if (id !== undefined) activeRequests.delete(id);
    workerScope.postMessage({
      id,
      ok: false,
      error: serializeError(error),
    });
  }
});

workerScope.postMessage({ type: "boot" });
