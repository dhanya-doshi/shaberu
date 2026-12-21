import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Playback-fallback guarantees for the explicit desktop-only Local WASM
 * opt-in.
 *
 * Whenever the Kokoro worker errors, crashes, or hangs during synthesis,
 * `synthesizeForPlayback` must hand back a device-engine (Web Speech)
 * narration so playback always produces audio instead of stalling in silence —
 * and must surface the exact short reason for the voice picker badge. A slow
 * first model load, on the other hand, is never abandoned or timed out.
 * Each test gets a fresh module registry (fresh worker/status state) via
 * `vi.resetModules()`.
 */

interface PostedMessage {
  type: string;
  requestId?: number;
}

type Responder = (message: PostedMessage, worker: FakeWorker) => void;

let responder: Responder = () => {};

class FakeWorker {
  static last: FakeWorker | null = null;

  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  posted: PostedMessage[] = [];

  // The real Worker is constructed with a module URL; the stub ignores it.
  constructor() {
    FakeWorker.last = this;
  }

  postMessage(message: PostedMessage): void {
    this.posted.push(message);
    responder(message, this);
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  terminate(): void {}

  emit(data: unknown): void {
    this.onmessage?.({ data });
  }
}

const READY: PostedMessage & { state: "ready" } = {
  type: "status",
  state: "ready",
};

function readyResponder(): Responder {
  return (message, worker) => {
    if (message.type === "init") {
      worker.emit({ ...READY, device: "wasm", progress: 1 });
    } else if (message.type === "synthesize") {
      worker.emit({
        type: "result",
        requestId: message.requestId,
        audio: new Float32Array(2400),
        sampleRate: 24000,
        durationMs: 100,
      });
    }
  };
}

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  FakeWorker.last = null;
  responder = () => {};
  vi.stubGlobal("Worker", FakeWorker);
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
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

async function loadLocalWasmTts() {
  const mod = await import("./local-tts");
  // Local WASM is an explicit desktop-only opt-in; these tests exercise that
  // opted-in path (the default is instant browser TTS/cloud).
  mod.setLocalWasmOptIn(true);
  return mod;
}

afterEach(() => {
  errorSpy.mockRestore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("local-tts playback fallbacks", () => {
  it("falls back to the device engine when Kokoro synthesis errors", async () => {
    responder = (message, worker) => {
      if (message.type === "init") {
        worker.emit({ ...READY, device: "wasm", progress: 1 });
      } else if (message.type === "synthesize") {
        worker.emit({
          type: "error",
          requestId: message.requestId,
          code: "synthesis-failed",
          message: "model exploded",
        });
      }
    };
    const { ensureLocalTts, synthesizeForPlayback, getLocalTtsStatus, describeLocalTtsBadge } =
      await loadLocalWasmTts();

    await expect(ensureLocalTts()).resolves.toMatchObject({ state: "ready" });
    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("device");

    const status = getLocalTtsStatus();
    expect(status.fallbackReason).toContain("model exploded");
    expect(status.producedAudio).toBe(false);
    const badge = describeLocalTtsBadge(status);
    expect(badge.kind).toBe("fallback");
    expect(badge.label).toBe("Browser TTS · Instant");
    expect(badge.reason).toContain("model exploded");
    expect(errorSpy).toHaveBeenCalled();
  });

  it("falls back to the device engine when synthesis hangs past the timeout", async () => {
    vi.useFakeTimers();
    responder = (message, worker) => {
      if (message.type === "init") {
        worker.emit({ ...READY, device: "wasm", progress: 1 });
      }
      // synthesize: deliberately never responds (a hung worker).
    };
    const { ensureLocalTts, synthesizeForPlayback, getLocalTtsStatus, describeLocalTtsBadge } =
      await loadLocalWasmTts();

    await ensureLocalTts();
    const playback = synthesizeForPlayback("Hello there.", "us-ava", 1);
    await vi.advanceTimersByTimeAsync(60_000);
    const speech = await playback;
    expect(speech.kind).toBe("device");
    const status = getLocalTtsStatus();
    expect(status.fallbackReason).toContain("timed out");
    expect(describeLocalTtsBadge(status).label).toBe("Browser TTS · Instant");
  });

  it("falls back to the device engine after a worker crash", async () => {
    responder = readyResponder();
    const { ensureLocalTts, synthesizeForPlayback, getLocalTtsStatus, describeLocalTtsBadge } =
      await loadLocalWasmTts();

    await ensureLocalTts();
    FakeWorker.last?.onerror?.({ message: "worker crashed" });
    expect(getLocalTtsStatus().state).toBe("error");

    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("device");
    const badge = describeLocalTtsBadge(getLocalTtsStatus());
    expect(badge.label).toBe("Browser TTS · Instant");
    expect(badge.reason).toBe("worker crashed");
    expect(errorSpy).toHaveBeenCalled();
  });

  it("surfaces an init error and narrates with the device engine", async () => {
    responder = (message, worker) => {
      if (message.type === "init") {
        worker.emit({
          type: "status",
          state: "error",
          device: null,
          progress: null,
          error: "blocked cdn.jsdelivr.net/ort-wasm.mjs",
        });
      }
    };
    const { ensureLocalTts, synthesizeForPlayback, getLocalTtsStatus, describeLocalTtsBadge } =
      await loadLocalWasmTts();

    await expect(ensureLocalTts()).resolves.toMatchObject({
      state: "error",
      error: "blocked cdn.jsdelivr.net/ort-wasm.mjs",
    });
    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("device");
    const badge = describeLocalTtsBadge(getLocalTtsStatus());
    expect(badge.kind).toBe("fallback");
    expect(badge.label).toBe("Browser TTS · Instant");
    expect(badge.reason).toBe("blocked cdn.jsdelivr.net/ort-wasm.mjs");
    expect(errorSpy).toHaveBeenCalled();
  });

  it("never kills a slow first load and reports live progress", async () => {
    vi.useFakeTimers();
    responder = (message, worker) => {
      if (message.type === "init") {
        // A slow model download: report 45% and wait.
        worker.emit({
          type: "status",
          state: "loading",
          device: "wasm",
          progress: 0.45,
        });
      } else if (message.type === "synthesize") {
        worker.emit({
          type: "result",
          requestId: message.requestId,
          audio: new Float32Array(2400),
          sampleRate: 24000,
          durationMs: 100,
        });
      }
    };
    const { ensureLocalTts, synthesizeForPlayback, getLocalTtsStatus, describeLocalTtsBadge } =
      await loadLocalWasmTts();

    let settled = false;
    const ready = ensureLocalTts().then((value) => {
      settled = true;
      return value;
    });

    const loadingStatus = getLocalTtsStatus();
    expect(loadingStatus.state).toBe("loading");
    expect(loadingStatus.progress).toBeCloseTo(0.45);
    const loadingBadge = describeLocalTtsBadge(loadingStatus);
    expect(loadingBadge.kind).toBe("loading");
    expect(loadingBadge.label).toBe("Loading neural model... 45%");
    expect(loadingBadge.loadingText).toBe("Loading neural voice 45%...");
    expect(loadingBadge.percent).toBe(45);

    // Advance far past the old 180s permanent timeout: the worker must live on.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(settled).toBe(false);
    expect(getLocalTtsStatus().state).toBe("loading");

    // The load finishes and Kokoro produces neural audio.
    FakeWorker.last?.emit({
      type: "status",
      state: "ready",
      device: "wasm",
      progress: 1,
    });
    await expect(ready).resolves.toMatchObject({ state: "ready" });
    expect(settled).toBe(true);

    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("kokoro");
    const activeBadge = describeLocalTtsBadge(getLocalTtsStatus());
    expect(activeBadge.kind).toBe("active");
    expect(activeBadge.label).toBe("Local Neural · Desktop");
  });

  it("holds the cold budget to ~30s and clears buffering on timeout", async () => {
    vi.useFakeTimers();
    responder = (message, worker) => {
      if (message.type === "init") {
        worker.emit({ ...READY, device: "wasm", progress: 1 });
      }
      // synthesize: deliberately never responds (a hung worker).
    };
    const {
      ensureLocalTts,
      synthesizeForPlayback,
      isLocalTtsBuffering,
      getLocalTtsStatus,
      refreshCloudTtsStatus,
    } = await loadLocalWasmTts();

    await ensureLocalTts();
    await refreshCloudTtsStatus();
    const playback = synthesizeForPlayback("Hello there.", "us-ava", 1);
    // A hung request is "buffering" until it settles.
    expect(isLocalTtsBuffering()).toBe(true);

    // Just short of the cold budget: still pending, still buffering.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(isLocalTtsBuffering()).toBe(true);

    // At ~30s the request times out: buffering clears and the device engine
    // narrates instead of leaving the reader stuck.
    await vi.advanceTimersByTimeAsync(1_000);
    const speech = await playback;
    expect(speech.kind).toBe("device");
    expect(isLocalTtsBuffering()).toBe(false);
    expect(getLocalTtsStatus().fallbackReason).toContain("timed out");
  });

  it("tightens the budget to ~18s once the engine is warm", async () => {
    vi.useFakeTimers();
    responder = (message, worker) => {
      if (message.type === "init") {
        // A successful warm-up marks the engine warm.
        worker.emit({ ...READY, device: "wasm", progress: 1, warm: true });
      }
      // synthesize: deliberately never responds.
    };
    const {
      ensureLocalTts,
      synthesizeForPlayback,
      isLocalTtsBuffering,
      refreshCloudTtsStatus,
    } = await loadLocalWasmTts();

    await ensureLocalTts();
    await refreshCloudTtsStatus();
    const playback = synthesizeForPlayback("Hello there.", "us-ava", 1);

    // The warm budget (18s) is shorter than cold (30s): at 18s the hung
    // request has already timed out and buffering is cleared.
    await vi.advanceTimersByTimeAsync(18_000);
    expect(isLocalTtsBuffering()).toBe(false);
    const speech = await playback;
    expect(speech.kind).toBe("device");
  });

  it("does not flag a fallback for a cancelled (skipped) request", async () => {
    responder = (message, worker) => {
      if (message.type === "init") {
        worker.emit({ ...READY, device: "wasm", progress: 1 });
      }
      // synthesize: hang so the request is still pending when it is cancelled.
    };
    const {
      ensureLocalTts,
      synthesizeForPlayback,
      cancelPendingSynthesis,
      getLocalTtsStatus,
      isLocalTtsBuffering,
      refreshCloudTtsStatus,
    } = await loadLocalWasmTts();

    await ensureLocalTts();
    await refreshCloudTtsStatus();
    const playback = synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(isLocalTtsBuffering()).toBe(true);
    // Cancelling (skip/seek/new track) is not an engine failure: the request
    // resolves to the device engine and records no fallback, and buffering
    // clears so a stale sentence can never play.
    cancelPendingSynthesis();
    const speech = await playback;
    expect(speech.kind).toBe("device");
    expect(isLocalTtsBuffering()).toBe(false);
    expect(getLocalTtsStatus().fallbackReason).toBeNull();
  });
});
