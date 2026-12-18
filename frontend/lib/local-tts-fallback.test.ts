import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Playback-fallback guarantees.
 *
 * Whenever the Kokoro worker errors, crashes, or hangs, `synthesizeForPlayback`
 * must hand back a device-engine (Web Speech) narration so playback always
 * produces audio instead of stalling in silence. Each test gets a fresh module
 * registry (fresh worker/status state) via `vi.resetModules()`.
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
    }
  };
}

beforeEach(() => {
  vi.resetModules();
  FakeWorker.last = null;
  responder = () => {};
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(() => {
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
    const { ensureLocalTts, synthesizeForPlayback } = await import("./local-tts");

    await expect(ensureLocalTts()).resolves.toMatchObject({ state: "ready" });
    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("device");
  });

  it("falls back to the device engine when synthesis hangs past the timeout", async () => {
    vi.useFakeTimers();
    responder = (message, worker) => {
      if (message.type === "init") {
        worker.emit({ ...READY, device: "wasm", progress: 1 });
      }
      // synthesize: deliberately never responds (a hung worker).
    };
    const { ensureLocalTts, synthesizeForPlayback } = await import("./local-tts");

    await ensureLocalTts();
    const playback = synthesizeForPlayback("Hello there.", "us-ava", 1);
    await vi.advanceTimersByTimeAsync(60_000);
    const speech = await playback;
    expect(speech.kind).toBe("device");
  });

  it("falls back to the device engine after a worker crash", async () => {
    responder = readyResponder();
    const { ensureLocalTts, synthesizeForPlayback, getLocalTtsStatus } =
      await import("./local-tts");

    await ensureLocalTts();
    FakeWorker.last?.onerror?.({ message: "worker crashed" });
    expect(getLocalTtsStatus().state).toBe("error");

    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("device");
  });

  it("surfaces an init timeout but keeps narrating with the device engine", async () => {
    vi.useFakeTimers();
    responder = () => {
      // init: deliberately never responds (a stalled model download).
    };
    const { ensureLocalTts, synthesizeForPlayback, getLocalTtsStatus } =
      await import("./local-tts");

    const ready = ensureLocalTts();
    await vi.advanceTimersByTimeAsync(180_000);
    await expect(ready).resolves.toMatchObject({ state: "error" });
    expect(getLocalTtsStatus().state).toBe("error");

    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("device");
  });
});
