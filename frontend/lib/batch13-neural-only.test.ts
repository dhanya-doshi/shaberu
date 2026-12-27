import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Batch 13 strict neural-only guarantees.
 *
 * With "Neural voices only (no browser fallback)" persisted (`true`), a
 * KittenTTS voice must NEVER degrade to `window.speechSynthesis` — not on a
 * synthesis timeout, not on a pre-buffer underrun/failure. Playback throws
 * so the provider pauses smoothly ("Buffering neural audio…") instead of
 * silently swapping in a random device voice.
 *
 * Without the persisted preference, the honest Browser TTS fallback stays
 * exactly as before (regression guard).
 *
 * The SDK is mocked only where it touches the network/Cache API; the worker
 * transport is exercised for real through a fake that speaks the SDK worker
 * protocol. Each test gets a fresh module registry via `vi.resetModules()`.
 */

const sdkMocks = vi.hoisted(() => ({
  state: {
    cacheEntries: [] as string[],
    cacheAvailable: true,
    clearCount: 0,
  },
}));

vi.mock("@biwills/kittentts", () => ({
  resolveKittenTtsModel: (model: string) => ({
    id: model,
    repoId: "KittenML/kitten-tts-nano-0.8-int8",
    revision: "test-revision",
    modelFilename: "kitten_tts_nano_v0_8.onnx",
    voicesFilename: "voices.npz",
    approximateBytes: 25000000,
    modelBytes: 24369971,
    voicesBytes: 3278902,
    parameters: 15000000,
    quantization: "int8" as const,
    modelSha256: "a".repeat(64),
    voicesSha256: "b".repeat(64),
    configSha256: "c".repeat(64),
  }),
}));

vi.mock("@biwills/kittentts/browser", () => ({
  browserAssetCacheInfo: () =>
    Promise.resolve({
      available: sdkMocks.state.cacheAvailable,
      cacheName: "kittentts-js-v1",
      entries: sdkMocks.state.cacheEntries,
    }),
  clearBrowserAssetCache: () => {
    sdkMocks.state.clearCount += 1;
    return Promise.resolve(true);
  },
}));

function makeMemoryStorage(seed?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(seed ?? {}));
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key) : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => map.clear(),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
  };
}

const RUNTIME_INFO = {
  sampleRate: 24000,
  executionProviders: ["wasm"],
  executionMode: "wasm" as const,
  numThreads: 1,
  simd: true,
  isolated: true,
};

function okResult(samples = 24000) {
  return {
    sampleRate: 24000,
    cleanedText: "",
    audio: new Float32Array(samples),
    chunks: [],
  };
}

interface PostedKittenMessage {
  id?: number;
  type: string;
  payload?: unknown;
}

type KittenResponder = (
  message: PostedKittenMessage,
  worker: FakeKittenWorker,
) => void;

let workerResponder: KittenResponder = () => {};

class FakeKittenWorker {
  private listeners = new Map<
    string,
    Array<(event: { data?: unknown; message?: string; error?: Error }) => void>
  >();
  posted: PostedKittenMessage[] = [];

  constructor() {
    queueMicrotask(() => {
      this.emit({ type: "boot" });
    });
  }

  addEventListener(
    type: string,
    listener: (event: { data?: unknown; message?: string; error?: Error }) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(): void {}

  postMessage(message: PostedKittenMessage): void {
    this.posted.push(message);
    workerResponder(message, this);
  }

  emit(data: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data });
    }
  }

  terminate(): void {}
}

const WARMUP_TEXT = "This is your local neural voice.";
const WARMUP_PRIME_TEXT = "Warm up.";

function isWarmupText(message: PostedKittenMessage): boolean {
  const payload = message.payload as { text?: string } | undefined;
  return payload?.text === WARMUP_TEXT || payload?.text === WARMUP_PRIME_TEXT;
}

/** Ready engine; playback synthesis hangs (never responds). */
function hangingResponder(): KittenResponder {
  return (message, worker) => {
    if (message.type === "init") {
      worker.emit({ id: message.id, ok: true, result: RUNTIME_INFO });
      return;
    }
    if (message.type === "synthesize") {
      if (isWarmupText(message)) {
        worker.emit({ id: message.id, ok: true, result: okResult() });
      }
      // Playback synthesis: hang forever (the race gate must reject).
      return;
    }
    if (message.type === "dispose") {
      worker.emit({ id: message.id, ok: true, result: null });
    }
  };
}

/** Ready engine; playback synthesis fails (underrun). */
function failingResponder(): KittenResponder {
  return (message, worker) => {
    if (message.type === "init") {
      worker.emit({ id: message.id, ok: true, result: RUNTIME_INFO });
      return;
    }
    if (message.type === "synthesize") {
      if (isWarmupText(message)) {
        worker.emit({ id: message.id, ok: true, result: okResult() });
        return;
      }
      worker.emit({
        id: message.id,
        ok: false,
        error: { message: "underrun: worker dropped the request" },
      });
      return;
    }
    if (message.type === "dispose") {
      worker.emit({ id: message.id, ok: true, result: null });
    }
  };
}

let speakSpy: ReturnType<typeof vi.fn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

/**
 * Stub the browser env. `neuralOnlySeed`:
 * - `"true"` → persisted strict neural-only choice.
 * - `null` → empty storage (no explicit choice; pack-aware default applies).
 */
function stubBrowserEnv(neuralOnlySeed: "true" | null): void {
  speakSpy = vi.fn();
  vi.stubGlobal(
    "window",
    {
      localStorage: makeMemoryStorage(
        neuralOnlySeed === "true"
          ? { shaberu_neural_only: "true" }
          : undefined,
      ),
      caches: {},
      matchMedia: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
      speechSynthesis: {
        getVoices: () => [],
        speak: speakSpy,
        cancel: () => {},
        pause: () => {},
        resume: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        speaking: false,
        pending: false,
        paused: false,
      },
      SpeechSynthesisUtterance: class {
        lang = "";
        voice: unknown = null;
        rate = 1;
        text: string;
        constructor(text: string) {
          this.text = text;
        }
      },
      crossOriginIsolated: false,
    },
  );
  vi.stubGlobal("Worker", FakeKittenWorker);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            configured: false,
            reachable: false,
            provider: "none",
            voices: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ),
  );
}

async function loadModules() {
  const kitten = await import("./kitten-tts");
  const local = await import("./local-tts");
  const neural = await import("./neural-only");
  return { kitten, local, neural };
}

function markPackInstalled(): void {
  sdkMocks.state.cacheEntries = [
    "https://huggingface.co/KittenML/kitten-tts-nano-0.8-int8/resolve/test-revision/kitten_tts_nano_v0_8.onnx",
  ];
}

beforeEach(() => {
  vi.resetModules();
  workerResponder = () => {};
  sdkMocks.state.cacheEntries = [];
  sdkMocks.state.cacheAvailable = true;
  sdkMocks.state.clearCount = 0;
  stubBrowserEnv("true");
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("neural-only preference persistence", () => {
  it("reads the persisted shaberu_neural_only choice", async () => {
    const { neural } = await loadModules();
    expect(neural.getNeuralOnlyPreference()).toBe(true);
    expect(neural.isNeuralOnlyEnforced()).toBe(true);
    expect(neural.setNeuralOnlyPreference(false)).toBe(false);
    expect(neural.getNeuralOnlyPreference()).toBe(false);
    expect(neural.isNeuralOnlyEnforced()).toBe(false);
  });

  it("defaults to off when the pack is not ready and nothing is persisted", async () => {
    // Empty storage: no explicit choice has ever been persisted.
    stubBrowserEnv(null);
    const { neural } = await loadModules();
    // Fresh status: engine idle, pack not installed.
    expect(neural.getDefaultNeuralOnly()).toBe(false);
    expect(neural.getNeuralOnlyPreference()).toBe(false);
    expect(neural.isNeuralOnlyEnforced()).toBe(false);
  });

  it("defaults to on once the pack is downloaded/ready (UI default)", async () => {
    const { kitten, neural } = await loadModules();
    markPackInstalled();
    await kitten.refreshKittenPackInstalled(true);
    expect(kitten.getKittenStatus().packInstalled).toBe(true);
    expect(neural.getDefaultNeuralOnly()).toBe(true);
    // ensureNeuralOnlyPersisted writes the default once on picker mount.
    expect(neural.ensureNeuralOnlyPersisted()).toBe(true);
    expect(neural.isNeuralOnlyEnforced()).toBe(true);
  });
});

describe("strict neural-only mode never touches window.speechSynthesis", () => {
  it("rejects on a synthesis timeout instead of falling back (hang)", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    kitten.setKittenTimeoutsForTests({
      warmupMs: 5_000,
      coldMs: 60,
      warmMs: 60,
    });
    workerResponder = hangingResponder();

    await kitten.ensureKittenTts({ allowDownload: true });
    expect(kitten.getKittenStatus().state).toBe("ready");

    // Strict mode: the timeout must surface as a rejection (the provider
    // pauses with "Buffering neural audio…"), never as device speech.
    await expect(
      local.synthesizeForPlayback("Hello there.", "kitten-bella", 1),
    ).rejects.toThrow(/timed out|unavailable|KittenTTS/i);
    expect(speakSpy).not.toHaveBeenCalled();
    expect(kitten.getKittenStatus().tripped).toBe(true);
  });

  it("rejects on a pre-buffer underrun (synthesis failure)", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    workerResponder = failingResponder();

    await kitten.ensureKittenTts({ allowDownload: true });

    await expect(
      local.synthesizeForPlayback("Hello there.", "kitten-bella", 1),
    ).rejects.toThrow(/underrun|KittenTTS/i);
    expect(speakSpy).not.toHaveBeenCalled();
  });
});

describe("honest Browser TTS fallback stays intact without the preference", () => {
  it("still returns device speech on timeout when neural-only is off", async () => {
    stubBrowserEnv(null);
    const { kitten, local } = await loadModules();
    markPackInstalled();
    kitten.setKittenTimeoutsForTests({
      warmupMs: 5_000,
      coldMs: 60,
      warmMs: 60,
    });
    workerResponder = hangingResponder();

    await kitten.ensureKittenTts({ allowDownload: true });

    const speech = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    // No persisted choice => the session falls back honestly, as before.
    expect(speech.kind).toBe("device");
    expect(kitten.getKittenStatus().tripped).toBe(true);
    expect(speakSpy).not.toHaveBeenCalled();
  });
});