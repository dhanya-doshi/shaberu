import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * KittenTTS 0.8 Nano local-pack guarantees.
 *
 * The SDK is mocked only where it touches the network/Cache API (the model
 * registry and the asset-cache helpers). The worker transport itself is
 * exercised for real: `vi.stubGlobal("Worker", FakeKittenWorker)` speaks the
 * SDK worker's message protocol (boot / progress / id+ok+result), so the
 * client, warm-up timing test, circuit-breaker, and routing logic all run
 * exactly as they do in the browser. Each test gets a fresh module registry
 * (fresh store state) via `vi.resetModules()`.
 */

const sdkMocks = vi.hoisted(() => ({
  state: {
    cacheEntries: [] as string[],
    cacheAvailable: true,
    clearCount: 0,
  },
}));

const WARMUP_TEXT = "This is your local neural voice.";
const WARMUP_PRIME_TEXT = "Warm up.";
const MODEL_URL =
  "https://huggingface.co/KittenML/kitten-tts-nano-0.8-int8/resolve/test-revision/kitten_tts_nano_v0_8.onnx";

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

function makeMemoryStorage() {
  const map = new Map<string, string>();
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

// ---------------------------------------------------------------------------
// Fake worker speaking the SDK worker protocol
// ---------------------------------------------------------------------------

interface PostedKittenMessage {
  id?: number;
  type: string;
  payload?: unknown;
}

interface FakeWorkerEvent {
  data?: unknown;
  message?: string;
  error?: Error;
}

type KittenResponder = (
  message: PostedKittenMessage,
  worker: FakeKittenWorker,
) => void;

/** Module-level responder: every fake worker routes through it. */
let workerResponder: KittenResponder = () => {};

class FakeKittenWorker {
  static last: FakeKittenWorker | null = null;
  static instances = 0;
  /** The worker URL the client spawned (the Turbopack asset reference). */
  static lastUrl: unknown = null;

  private listeners = new Map<
    string,
    Array<(event: FakeWorkerEvent) => void>
  >();
  posted: PostedKittenMessage[] = [];

  constructor(url: unknown) {
    FakeKittenWorker.last = this;
    FakeKittenWorker.lastUrl = url;
    FakeKittenWorker.instances += 1;
    // The real worker posts "boot" once its bundle has loaded.
    queueMicrotask(() => {
      this.emit({ type: "boot" });
    });
  }

  addEventListener(
    type: string,
    listener: (event: FakeWorkerEvent) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    listener: (event: FakeWorkerEvent) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((entry) => entry !== listener),
    );
  }

  postMessage(message: PostedKittenMessage): void {
    this.posted.push(message);
    workerResponder(message, this);
  }

  emit(data: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data });
    }
  }

  crash(message = "worker crashed"): void {
    const error = new Error(message);
    for (const listener of this.listeners.get("error") ?? []) {
      listener({ message, error });
    }
  }

  terminate(): void {}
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

function initOk(message: PostedKittenMessage, worker: FakeKittenWorker): void {
  if (message.type !== "init") return;
  worker.emit({ type: "progress", phase: "init-start" });
  worker.emit({
    type: "progress",
    phase: "asset-download",
    asset: "kitten_tts_nano_v0_8.onnx",
    loadedBytes: 12_000_000,
    totalBytes: 24_369_971,
  });
  worker.emit({ id: message.id, ok: true, result: RUNTIME_INFO });
}

function synthesizeOk(message: PostedKittenMessage, worker: FakeKittenWorker): void {
  if (message.type !== "synthesize") return;
  worker.emit({ id: message.id, ok: true, result: okResult() });
}

function readyResponder(): KittenResponder {
  return (message, worker) => {
    initOk(message, worker);
    synthesizeOk(message, worker);
    if (message.type === "dispose") {
      worker.emit({ id: message.id, ok: true, result: null });
    }
  };
}

function stubBrowserEnv(): void {
  vi.stubGlobal("window", {
    localStorage: makeMemoryStorage(),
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
    crossOriginIsolated: false,
  });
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

function markPackInstalled(): void {
  sdkMocks.state.cacheEntries = [MODEL_URL];
}

function setResponder(responder: KittenResponder): void {
  workerResponder = responder;
}

async function loadModules() {
  const kitten = await import("./kitten-tts");
  const local = await import("./local-tts");
  return { kitten, local };
}

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  FakeKittenWorker.last = null;
  FakeKittenWorker.instances = 0;
  workerResponder = () => {};
  sdkMocks.state.cacheEntries = [];
  sdkMocks.state.cacheAvailable = true;
  sdkMocks.state.clearCount = 0;
  stubBrowserEnv();
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("KittenTTS non-English routing (test b)", () => {
  it("keeps every non-Latin script off the kitten engine (pure routing)", async () => {
    const { kitten } = await loadModules();
    const ready = {
      ...kitten.getKittenStatus(),
      state: "ready" as const,
      packInstalled: true,
    };
    expect(kitten.routeKittenSentence("Hello there.", ready)).toBe("kitten");
    expect(kitten.routeKittenSentence("こんにちは、世界。", ready)).toBe(
      "non-english",
    );
    expect(kitten.routeKittenSentence("नमस्ते दुनिया।", ready)).toBe(
      "non-english",
    );
    expect(kitten.routeKittenSentence("你好，世界。", ready)).toBe(
      "non-english",
    );
    expect(kitten.routeKittenSentence("粵語文本。", ready)).toBe("non-english");
    // Breaker and missing pack never synthesize either.
    expect(
      kitten.routeKittenSentence("Hello.", { ...ready, tripped: true }),
    ).toBe("tripped");
    expect(
      kitten.routeKittenSentence("Hello.", { ...ready, packInstalled: false }),
    ).toBe("not-installed");
  });

  it("narrates non-English text with Browser TTS and never starts the worker", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    setResponder(readyResponder());

    const japanese = await local.synthesizeForPlayback(
      "こんにちは、世界。",
      "kitten-bella",
      1,
    );
    expect(japanese.kind).toBe("device");
    const hindi = await local.synthesizeForPlayback(
      "नमस्ते दुनिया।",
      "kitten-jasper",
      1,
    );
    expect(hindi.kind).toBe("device");

    // The worker was never spawned and never synthesized a single request.
    expect(FakeKittenWorker.instances).toBe(0);

    // Subtle badge reason for the picker.
    const status = kitten.getKittenStatus();
    expect(status.nonEnglishReason).toContain("English-only");
    const badge = local.describeLocalTtsBadge(local.getLocalTtsStatus(), {
      kittenVoice: true,
      kittenStatus: status,
    });
    expect(badge.detail).toContain("English-only");
  });

  it("synthesizes Latin text through the worker once installed", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    setResponder(readyResponder());

    const speech = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    expect(speech.kind).toBe("kitten");
    if (speech.kind !== "kitten") throw new Error("unreachable");
    expect(speech.audio).toBeInstanceOf(Float32Array);
    expect(speech.sampleRate).toBe(24000);
    expect(speech.durationMs).toBeGreaterThan(0);
    expect(speech.wordBoundaries.length).toBeGreaterThan(0);

    // Exactly one singleton worker, and the init payload pins the pinned
    // revision, the SHA-256 integrity digests, and the same-origin WASM path.
    expect(FakeKittenWorker.instances).toBe(1);
    const worker = FakeKittenWorker.last;
    expect(worker).not.toBeNull();
    const initMessage = worker?.posted.find(
      (message) => message.type === "init",
    );
    expect(initMessage).toBeDefined();
    const payload = initMessage?.payload as {
      repoId?: string;
      revision?: string;
      integrity?: Record<string, string>;
      executionMode?: string;
    };
    expect(payload?.repoId).toBe("KittenML/kitten-tts-nano-0.8-int8");
    expect(payload?.revision).toBe("test-revision");
    expect(payload?.integrity?.["kitten_tts_nano_v0_8.onnx"]).toBe("a".repeat(64));
    expect(payload?.integrity?.["voices.npz"]).toBe("b".repeat(64));
    // Deterministic WASM path; the worker injects its bundled ORT module, so
    // no runtime URLs travel over the wire.
    expect(payload?.executionMode).toBe("wasm");
    expect(payload).not.toHaveProperty("ortModuleUrls");

    // Two-phase warm-up (throwaway prime + timed phrase) + the sentence
    // itself went through the worker; the sentence request carries the exact
    // SDK voice name.
    const synthesizeMessages = worker?.posted.filter(
      (message) => message.type === "synthesize",
    );
    expect(synthesizeMessages).toHaveLength(3);
    const sentencePayload = synthesizeMessages?.[2]?.payload as {
      voice?: string;
      speed?: number;
    };
    expect(sentencePayload?.voice).toBe("Bella");
    expect(sentencePayload?.speed).toBe(1);
    expect(kitten.getKittenStatus().state).toBe("ready");
  });

  it("runs a throwaway warm-up before timing the RTF phrase", async () => {
    const { kitten } = await loadModules();
    markPackInstalled();
    setResponder(readyResponder());

    await kitten.ensureKittenTts({ allowDownload: true });

    // Order guarantee: the FIRST synthesis is the short throwaway prime (its
    // duration is never used for the verdict), the SECOND is the timed ~6–10
    // word phrase the RTF is computed from, and only then real sentences.
    const texts = (FakeKittenWorker.last?.posted ?? [])
      .filter((message) => message.type === "synthesize")
      .map((message) => (message.payload as { text?: string })?.text);
    expect(texts).toEqual([WARMUP_PRIME_TEXT, WARMUP_TEXT]);

    // The timed pass published live diagnostics for the Local Pack readout.
    const status = kitten.getKittenStatus();
    expect(status.state).toBe("ready");
    expect(typeof status.rtf).toBe("number");
    expect(status.rtf).toBeGreaterThanOrEqual(0);
    expect(status.threads).toBe(1);
    expect(status.simd).toBe(true);
    expect(status.isolated).toBe(true);
    expect(status.device).toBe("wasm");
  });

  it("Use KittenTTS Anyway bypasses the slow-engine session fallback", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    kitten.setKittenTimeoutsForTests({ warmupMs: 5_000 });
    // Timed warm-up phrase spends ~200ms rendering 0.5ms of audio (RTF ≈ 400);
    // the throwaway prime stays fast.
    setResponder((message, worker) => {
      if (message.type === "init") {
        worker.emit({ id: message.id, ok: true, result: RUNTIME_INFO });
      } else if (message.type === "synthesize") {
        const payload = message.payload as { text?: string } | undefined;
        if (payload?.text === WARMUP_TEXT) {
          void (async () => {
            await new Promise((resolve) => {
              setTimeout(resolve, 120);
            });
            worker.emit({ id: message.id, ok: true, result: okResult(12) });
          })();
          return;
        }
        worker.emit({ id: message.id, ok: true, result: okResult() });
      } else if (message.type === "dispose") {
        worker.emit({ id: message.id, ok: true, result: null });
      }
    });

    // Without the override the device is flagged slow and Browser TTS takes
    // over for the session.
    const slow = await kitten.ensureKittenTts({ allowDownload: true });
    expect(slow.state).toBe("error");
    expect(slow.tripped).toBe(true);
    expect(slow.fallbackReason).toContain("slower than real-time");

    // Persisted override: the warm-up verdict is ignored and the engine stays
    // active (graceful pausing handles any pre-buffer starvation instead).
    kitten.setKittenForceOverride(true);
    expect(window.localStorage.getItem("shaberu_force_kittentts")).toBe("true");
    kitten.retryKittenTts();
    await vi.waitFor(() => {
      expect(kitten.getKittenStatus().state).toBe("ready");
    });
    const forced = kitten.getKittenStatus();
    expect(forced.tripped).toBe(false);
    expect(forced.forceOverride).toBe(true);

    const speech = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    expect(speech.kind).toBe("kitten");
  });

  it("never double-speeds: user playback speed stays out of the model payload", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    setResponder(readyResponder());

    const speech = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      2.5,
    );
    expect(speech.kind).toBe("kitten");

    const synthesizeMessages = FakeKittenWorker.last?.posted.filter(
      (message) => message.type === "synthesize",
    );
    // Prime + timed warm-up + the sentence itself.
    expect(synthesizeMessages).toHaveLength(3);
    const sentencePayload = synthesizeMessages?.[2]?.payload as {
      speed?: number;
    };
    // Playback speed is applied exactly once, by the pitch-preserving audio
    // element — the SDK request must always stay at the neutral 1.0×.
    expect(sentencePayload?.speed).toBe(kitten.KITTEN_MODEL_SPEED);
    expect(kitten.KITTEN_MODEL_SPEED).toBe(1);
  });
});

describe("KittenTTS preferred-voice persistence (test c)", () => {
  it("stores male and female picks under separate keys", async () => {
    const { kitten } = await loadModules();
    expect(kitten.getPreferredKittenVoice("male")).toBeNull();
    expect(kitten.getPreferredKittenVoice("female")).toBeNull();

    kitten.setPreferredKittenVoice("male", "Jasper");
    kitten.setPreferredKittenVoice("female", "Bella");

    expect(
      window.localStorage.getItem("shaberu.preferred_male_voice_id"),
    ).toBe("Jasper");
    expect(
      window.localStorage.getItem("shaberu.preferred_female_voice_id"),
    ).toBe("Bella");
    expect(kitten.getPreferredKittenVoice("male")).toBe("Jasper");
    expect(kitten.getPreferredKittenVoice("female")).toBe("Bella");

    // Updating one gender never touches the other.
    kitten.setPreferredKittenVoice("female", "Luna");
    expect(kitten.getPreferredKittenVoice("male")).toBe("Jasper");
    expect(kitten.getPreferredKittenVoice("female")).toBe("Luna");
  });

  it("rejects unknown voices and stays independent of the cached model", async () => {
    const { kitten } = await loadModules();
    kitten.setPreferredKittenVoice("male", "Jasper");
    kitten.setPreferredKittenVoice("female", "NotAVoice");
    expect(kitten.getPreferredKittenVoice("female")).toBeNull();

    // Install the pack, then remove it: preferences survive the cache state.
    markPackInstalled();
    await kitten.refreshKittenPackInstalled(true);
    expect(kitten.getKittenStatus().packInstalled).toBe(true);

    await kitten.removeKittenModel();
    expect(kitten.getKittenStatus().packInstalled).toBe(false);
    expect(sdkMocks.state.clearCount).toBe(1);
    expect(kitten.getPreferredKittenVoice("male")).toBe("Jasper");
    expect(
      window.localStorage.getItem("shaberu.preferred_male_voice_id"),
    ).toBe("Jasper");
  });

  it("tracks the once-per-device setup flag separately", async () => {
    const { kitten } = await loadModules();
    expect(kitten.hasSeenKittenSetup()).toBe(false);
    kitten.markKittenSetupSeen();
    expect(kitten.hasSeenKittenSetup()).toBe(true);
    expect(window.localStorage.getItem("shaberu.kitten_setup_seen")).toBe(
      "true",
    );
  });
});

describe("KittenTTS fallback guarantees (test d)", () => {
  it("falls back to Browser TTS immediately when init fails", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    setResponder((message, worker) => {
      if (message.type === "init") {
        worker.emit({
          id: message.id,
          ok: false,
          error: { message: "worker boot failed" },
        });
      } else if (message.type === "dispose") {
        worker.emit({ id: message.id, ok: true, result: null });
      }
    });

    const status = await kitten.ensureKittenTts({ allowDownload: true });
    expect(status.state).toBe("error");
    expect(status.tripped).toBe(true);
    expect(status.error).toContain("worker boot failed");

    // Playback narrates with the device engine — no hang, no spinner loop.
    const speech = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    expect(speech.kind).toBe("device");

    const badge = local.describeLocalTtsBadge(local.getLocalTtsStatus(), {
      kittenVoice: true,
      kittenStatus: kitten.getKittenStatus(),
    });
    expect(badge.kind).toBe("fallback");
    expect(badge.label).toBe("Browser TTS · Instant");
    expect(badge.reason).toContain("worker boot failed");
    expect(errorSpy).toHaveBeenCalled();
  });

  it("falls back when the worker crashes mid-session", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    setResponder(readyResponder());

    await kitten.ensureKittenTts({ allowDownload: true });
    expect(kitten.getKittenStatus().state).toBe("ready");

    FakeKittenWorker.last?.crash("worker crashed");
    expect(kitten.getKittenStatus().state).toBe("error");

    const speech = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    expect(speech.kind).toBe("device");
    const badge = kitten.describeKittenBadge(kitten.getKittenStatus());
    expect(badge.kind).toBe("fallback");
    expect(badge.reason).toBe("worker crashed");
  });

  it("trips to Browser TTS when synthesis hangs past the cold budget", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    // Shrink the budgets so the hang path settles in milliseconds of real
    // time (no fake timers: the race gate must reject on a real timer). The
    // warm-up success flips the engine warm, so both budgets shrink.
    kitten.setKittenTimeoutsForTests({
      warmupMs: 5_000,
      coldMs: 60,
      warmMs: 60,
    });
    setResponder((message, worker) => {
      if (message.type === "init") {
        worker.emit({ id: message.id, ok: true, result: RUNTIME_INFO });
      } else if (message.type === "synthesize") {
        const payload = message.payload as { text?: string } | undefined;
        if (
          payload?.text === WARMUP_TEXT ||
          payload?.text === WARMUP_PRIME_TEXT
        ) {
          worker.emit({ id: message.id, ok: true, result: okResult() });
          return;
        }
        // A hung worker: never responds, ignores the cancel message.
      } else if (message.type === "dispose") {
        worker.emit({ id: message.id, ok: true, result: null });
      }
    });

    await kitten.ensureKittenTts({ allowDownload: true });
    expect(kitten.getKittenStatus().state).toBe("ready");

    const startedAt = Date.now();
    const speech = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    const elapsedMs = Date.now() - startedAt;
    // Playback fell back after the (shrunk) cold budget — never a hang.
    expect(elapsedMs).toBeGreaterThanOrEqual(50);
    expect(elapsedMs).toBeLessThan(5_000);
    expect(speech.kind).toBe("device");

    const status = kitten.getKittenStatus();
    expect(status.tripped).toBe(true);
    expect(status.fallbackReason).toContain("timed out");

    // The breaker holds for the session: the next sentence is device speech
    // immediately, without paying the timeout again.
    const secondStartedAt = Date.now();
    const second = await local.synthesizeForPlayback(
      "Second sentence.",
      "kitten-bella",
      1,
    );
    expect(second.kind).toBe("device");
    expect(Date.now() - secondStartedAt).toBeLessThan(1_000);
    expect(errorSpy).toHaveBeenCalled();
  });

  it("trips the session when the warm-up runs slower than real-time", async () => {
    const { kitten } = await loadModules();
    markPackInstalled();
    kitten.setKittenTimeoutsForTests({ warmupMs: 5_000 });
    setResponder((message, worker) => {
      if (message.type === "init") {
        worker.emit({ id: message.id, ok: true, result: RUNTIME_INFO });
      } else if (message.type === "synthesize") {
        const payload = message.payload as { text?: string } | undefined;
        if (payload?.text === WARMUP_TEXT) {
          // Spend ~200ms of device time rendering 0.5ms of audio (RTF ≈ 400).
          void (async () => {
            await new Promise((resolve) => {
              setTimeout(resolve, 200);
            });
            worker.emit({ id: message.id, ok: true, result: okResult(12) });
          })();
          return;
        }
        worker.emit({ id: message.id, ok: true, result: okResult() });
      } else if (message.type === "dispose") {
        worker.emit({ id: message.id, ok: true, result: null });
      }
    });

    const status = await kitten.ensureKittenTts({ allowDownload: true });
    expect(status.state).toBe("error");
    expect(status.tripped).toBe(true);
    expect(status.error).toContain("slower than real-time");
    expect(status.producedAudio).toBe(false);
  });

  it("recovers through retryKittenTts after the breaker trips", async () => {
    const { kitten } = await loadModules();
    markPackInstalled();
    let attempts = 0;
    setResponder((message, worker) => {
      if (message.type === "init") {
        attempts += 1;
        if (attempts === 1) {
          worker.emit({
            id: message.id,
            ok: false,
            error: { message: "transient boot failure" },
          });
          return;
        }
        worker.emit({ id: message.id, ok: true, result: RUNTIME_INFO });
      } else if (message.type === "synthesize") {
        worker.emit({ id: message.id, ok: true, result: okResult() });
      } else if (message.type === "dispose") {
        worker.emit({ id: message.id, ok: true, result: null });
      }
    });

    const first = await kitten.ensureKittenTts({ allowDownload: true });
    expect(first.state).toBe("error");
    expect(first.tripped).toBe(true);

    kitten.retryKittenTts();
    // retryKittenTts kicks ensure asynchronously; settle it.
    await vi.waitFor(() => {
      expect(kitten.getKittenStatus().state).toBe("ready");
    });
    expect(kitten.getKittenStatus().tripped).toBe(false);
    expect(attempts).toBe(2);
  });

  it("never auto-downloads during playback when the pack is missing", async () => {
    const { kitten, local } = await loadModules();
    // No cache entries: the pack is not installed.
    setResponder(readyResponder());

    const speech = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    expect(speech.kind).toBe("device");
    // The playback path must never trigger the multi-MB download: the worker
    // is never even spawned.
    expect(FakeKittenWorker.instances).toBe(0);
    expect(kitten.getKittenStatus().fallbackReason).toContain(
      "not downloaded",
    );
  });
});

describe("KittenTTS honest badges", () => {
  it("describes every pack lifecycle state", async () => {
    const { kitten } = await loadModules();

    // Not installed: calm browser-TTS prompt, never a red error banner.
    const idle = kitten.describeKittenBadge({
      ...kitten.getKittenStatus(),
      state: "idle",
      packInstalled: false,
    });
    expect(idle.kind).toBe("ready");
    expect(idle.label).toBe("Browser TTS · Instant");
    expect(idle.detail).toContain("not downloaded");

    // Downloading: live percent + the ~25 MB promise.
    const downloading = kitten.describeKittenBadge({
      ...kitten.getKittenStatus(),
      state: "downloading",
      progress: 0.45,
    });
    expect(downloading.kind).toBe("loading");
    expect(downloading.label).toBe("Downloading ~25 MB… 45%");
    expect(downloading.percent).toBe(45);
    expect(downloading.loadingText).toContain("45%");

    // Warming up.
    const warming = kitten.describeKittenBadge({
      ...kitten.getKittenStatus(),
      state: "initializing",
    });
    expect(warming.kind).toBe("loading");
    expect(warming.label).toBe("Warming up local neural voice...");

    // Active.
    const active = kitten.describeKittenBadge({
      ...kitten.getKittenStatus(),
      state: "ready",
      producedAudio: true,
    });
    expect(active.kind).toBe("active");
    expect(active.label).toBe("KittenTTS Local · Active");

    // Tripped: exact reason + Browser TTS label.
    const tripped = kitten.describeKittenBadge({
      ...kitten.getKittenStatus(),
      tripped: true,
      fallbackReason: "KittenTTS synthesis timed out after 20s.",
    });
    expect(tripped.kind).toBe("fallback");
    expect(tripped.label).toBe("Browser TTS · Instant");
    expect(tripped.reason).toContain("timed out");
  });

  it("delegates the picker badge to the kitten state for kitten voices", async () => {
    const { kitten, local } = await loadModules();
    const status = kitten.getKittenStatus();
    const badge = local.describeLocalTtsBadge(local.getLocalTtsStatus(), {
      kittenVoice: true,
      kittenStatus: {
        ...status,
        state: "ready",
        packInstalled: true,
        producedAudio: true,
      },
    });
    expect(badge.kind).toBe("active");
    expect(badge.label).toBe("KittenTTS Local · Active");

    // Non-kitten voices keep the existing cloud/browser badges untouched.
    const other = local.describeLocalTtsBadge(local.getLocalTtsStatus(), {});
    expect(other.label).not.toBe("KittenTTS Local · Active");
  });
});

describe("KittenTTS auto-retry on timeout", () => {
  it("persists the opt-in preference under the exact key (default off)", async () => {
    const { kitten } = await loadModules();
    expect(kitten.getKittenAutoRetry()).toBe(false);
    expect(kitten.getKittenStatus().autoRetry).toBe(false);

    kitten.setKittenAutoRetry(true);
    expect(window.localStorage.getItem("shaberu_kittentts_auto_retry")).toBe(
      "true",
    );
    expect(kitten.getKittenAutoRetry()).toBe(true);
    expect(kitten.getKittenStatus().autoRetry).toBe(true);

    kitten.setKittenAutoRetry(false);
    expect(window.localStorage.getItem("shaberu_kittentts_auto_retry")).toBe(
      "false",
    );
    expect(kitten.getKittenStatus().autoRetry).toBe(false);
  });

  it("retries with backoff, recycles the worker, and shows live status", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    kitten.setKittenTimeoutsForTests({
      warmupMs: 2_000,
      coldMs: 40,
      warmMs: 40,
    });
    kitten.setKittenRetryDelaysForTests([50, 50, 50]);
    kitten.setKittenAutoRetry(true);

    let hungOnce = false;
    setResponder((message, worker) => {
      if (message.type === "init") {
        initOk(message, worker);
      } else if (message.type === "synthesize") {
        const payload = message.payload as { text?: string } | undefined;
        if (
          !hungOnce &&
          payload?.text !== WARMUP_TEXT &&
          payload?.text !== WARMUP_PRIME_TEXT &&
          FakeKittenWorker.instances === 1
        ) {
          // The first real sentence hangs past the (shrunk) cold budget.
          hungOnce = true;
          return;
        }
        worker.emit({ id: message.id, ok: true, result: okResult() });
      } else if (message.type === "dispose") {
        worker.emit({ id: message.id, ok: true, result: null });
      }
    });

    await kitten.ensureKittenTts({ allowDownload: true });
    expect(kitten.getKittenStatus().state).toBe("ready");

    const first = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    // Playback falls back to Browser TTS immediately — never a hang.
    expect(first.kind).toBe("device");

    const pending = kitten.getKittenStatus();
    expect(pending.tripped).toBe(true);
    expect(pending.retryAttempt).toBe(1);
    expect(pending.retryExhausted).toBe(false);

    // Live status label while the retry is scheduled.
    const badge = kitten.describeKittenBadge(pending);
    expect(badge.kind).toBe("loading");
    expect(badge.label).toBe("Retrying KittenTTS (1/3)…");

    // The retry recycles the worker and re-initializes from the cache.
    await vi.waitFor(
      () => {
        const current = kitten.getKittenStatus();
        expect(current.state).toBe("ready");
        expect(current.retryAttempt).toBe(0);
        expect(current.tripped).toBe(false);
      },
      { timeout: 3_000 },
    );
    expect(FakeKittenWorker.instances).toBe(2);

    // Next sentence narrates through the healed local engine again.
    const second = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    expect(second.kind).toBe("kitten");
  });

  it("stops after 3 failed attempts and keeps manual Retry working", async () => {
    const { kitten, local } = await loadModules();
    markPackInstalled();
    kitten.setKittenTimeoutsForTests({
      warmupMs: 25,
      coldMs: 25,
      warmMs: 25,
    });
    kitten.setKittenRetryDelaysForTests([5, 5, 5]);
    kitten.setKittenAutoRetry(true);

    let workerCount = 0;
    let heal = false;
    setResponder((message, worker) => {
      if (heal) {
        initOk(message, worker);
        synthesizeOk(message, worker);
        if (message.type === "dispose") {
          worker.emit({ id: message.id, ok: true, result: null });
        }
        return;
      }
      if (message.type === "init") {
        workerCount += 1;
        if (workerCount === 1) initOk(message, worker);
        else worker.emit({ id: message.id, ok: true, result: RUNTIME_INFO });
      } else if (message.type === "synthesize") {
        const payload = message.payload as { text?: string } | undefined;
        if (
          workerCount === 1 &&
          (payload?.text === WARMUP_TEXT || payload?.text === WARMUP_PRIME_TEXT)
        ) {
          worker.emit({ id: message.id, ok: true, result: okResult() });
          return;
        }
        // First sentence hangs; every recycled worker's warm-up hangs too.
      } else if (message.type === "dispose") {
        worker.emit({ id: message.id, ok: true, result: null });
      }
    });

    await kitten.ensureKittenTts({ allowDownload: true });
    const first = await local.synthesizeForPlayback(
      "Hello there.",
      "kitten-bella",
      1,
    );
    expect(first.kind).toBe("device");

    await vi.waitFor(
      () => {
        expect(kitten.getKittenStatus().retryExhausted).toBe(true);
      },
      { timeout: 4_000 },
    );
    const exhausted = kitten.getKittenStatus();
    expect(exhausted.tripped).toBe(true);
    expect(exhausted.retryAttempt).toBe(0);
    // Initial worker + exactly 3 retry workers; no fourth attempt.
    expect(FakeKittenWorker.instances).toBe(4);
    expect(exhausted.fallbackReason).not.toBeNull();

    const badge = kitten.describeKittenBadge(exhausted);
    expect(badge.kind).toBe("fallback");
    expect(badge.detail).toContain("Auto-retry stopped");

    // Stay stopped: no further worker spawns.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(FakeKittenWorker.instances).toBe(4);

    // Manual Retry starts a fresh streak and recovers.
    heal = true;
    kitten.retryKittenTts();
    await vi.waitFor(
      () => {
        const current = kitten.getKittenStatus();
        expect(current.state).toBe("ready");
        expect(current.tripped).toBe(false);
        expect(current.retryExhausted).toBe(false);
        expect(current.retryAttempt).toBe(0);
      },
      { timeout: 3_000 },
    );
  });

  it("cancels pending timers on pause/voice-change and when toggled off", async () => {
    const { kitten } = await loadModules();
    markPackInstalled();
    kitten.setKittenTimeoutsForTests({
      warmupMs: 2_000,
      coldMs: 20,
      warmMs: 20,
    });
    kitten.setKittenRetryDelaysForTests([120, 120, 120]);
    kitten.setKittenAutoRetry(true);
    setResponder((message, worker) => {
      if (message.type === "init") {
        initOk(message, worker);
      } else if (message.type === "synthesize") {
        const payload = message.payload as { text?: string } | undefined;
        if (
          payload?.text === WARMUP_TEXT ||
          payload?.text === WARMUP_PRIME_TEXT
        ) {
          worker.emit({ id: message.id, ok: true, result: okResult() });
          return;
        }
        // Hang every real sentence to trigger timeouts on demand.
      } else if (message.type === "dispose") {
        worker.emit({ id: message.id, ok: true, result: null });
      }
    });

    await kitten.ensureKittenTts({ allowDownload: true });
    await expect(
      kitten.synthesizeKittenSentence("Hello there.", "Bella"),
    ).rejects.toMatchObject({ code: "synthesis-timeout" });
    expect(kitten.getKittenStatus().retryAttempt).toBe(1);
    expect(FakeKittenWorker.instances).toBe(1);

    // Pause / voice-change call this: timer cleared, streak reset.
    kitten.resetKittenRetryStreak();
    expect(kitten.getKittenStatus().retryAttempt).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(FakeKittenWorker.instances).toBe(1);

    // Turning the preference off also cancels a pending retry.
    await expect(
      kitten.synthesizeKittenSentence("Second try.", "Bella"),
    ).rejects.toMatchObject({ code: "synthesis-timeout" });
    expect(kitten.getKittenStatus().retryAttempt).toBe(1);
    kitten.setKittenAutoRetry(false);
    expect(kitten.getKittenStatus().retryAttempt).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(FakeKittenWorker.instances).toBe(1);
  });
});

describe("KittenTTS synthesis hygiene", () => {
  it("serializes requests and honours cancellation without tripping", async () => {
    const { kitten } = await loadModules();
    markPackInstalled();
    setResponder(readyResponder());
    await kitten.ensureKittenTts({ allowDownload: true });

    // Cancelling with nothing in flight is a harmless no-op.
    kitten.cancelKittenSynthesis();
    expect(kitten.getKittenStatus().tripped).toBe(false);

    const speech = await kitten.synthesizeKittenSentence("Hello there.", "Leo");
    expect(speech.kind).toBe("kitten");
    expect(speech.audio).toBeInstanceOf(Float32Array);
    expect(kitten.isKittenTtsBusy()).toBe(false);
  });

  it("rejects unknown kitten voices instead of guessing", async () => {
    const { kitten } = await loadModules();
    markPackInstalled();
    setResponder(readyResponder());
    await kitten.ensureKittenTts({ allowDownload: true });
    await expect(
      kitten.synthesizeKittenSentence("Hello there.", "NotAVoice"),
    ).rejects.toMatchObject({ code: "unknown-voice" });
  });
});
