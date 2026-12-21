import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SHABERU_VOICE_CATALOG } from "./voices";

/**
 * Every Kokoro catalog voice must reach the in-browser Kokoro worker and come
 * back as synthesized neural audio once the desktop user explicitly opts into
 * Local WASM. No audio synthesis may hit `/api/tts` when the cloud endpoint is
 * reported unconfigured.
 */

interface PostedMessage {
  type: string;
  requestId?: number;
  voice?: string;
  text?: string;
}

class FakeWorker {
  static last: FakeWorker | null = null;

  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  posted: PostedMessage[] = [];

  constructor() {
    FakeWorker.last = this;
  }

  postMessage(message: PostedMessage): void {
    this.posted.push(message);
    if (message.type === "init") {
      this.emit({ type: "status", state: "ready", device: "wasm", progress: 1 });
    } else if (message.type === "synthesize") {
      this.emit({
        type: "result",
        requestId: message.requestId,
        audio: new Float32Array(4800),
        sampleRate: 24000,
        durationMs: 200,
      });
    } else if (message.type === "prepare") {
      this.emit({ type: "prepared", requestId: message.requestId });
    }
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  terminate(): void {}

  emit(data: unknown): void {
    this.onmessage?.({ data });
  }
}

beforeEach(() => {
  vi.resetModules();
  FakeWorker.last = null;
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Kokoro catalog routing", () => {
  it("synthesizes every Kokoro voice locally without touching the network", async () => {
    const statusUrls: string[] = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/tts/status")) {
        statusUrls.push(url);
        return new Response(
          JSON.stringify({
            configured: false,
            reachable: false,
            provider: "none",
            voices: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`network synthesis must not be called: ${url}`);
    });
    vi.stubGlobal("fetch", fetchSpy);

    const {
      setLocalWasmOptIn,
      synthesizeForPlayback,
      getLocalTtsStatus,
      describeLocalTtsBadge,
    } = await import("./local-tts");
    setLocalWasmOptIn(true);
    const kokoroVoices = SHABERU_VOICE_CATALOG.filter(
      (voice) => voice.engine === "kokoro",
    );
    expect(kokoroVoices.length).toBeGreaterThanOrEqual(16);

    for (const voice of kokoroVoices) {
      const speech = await synthesizeForPlayback(
        `This is ${voice.name}.`,
        voice.id,
        1,
      );
      expect(speech.kind).toBe("kokoro");
      if (speech.kind !== "kokoro") continue;
      expect(speech.blob.type).toBe("audio/wav");
      expect(speech.blob.size).toBeGreaterThan(44);
      expect(speech.durationMs).toBeGreaterThan(0);
      expect(speech.wordBoundaries.length).toBeGreaterThan(0);
    }

    const postedSynthesize = (FakeWorker.last?.posted ?? []).filter(
      (message) => message.type === "synthesize",
    );
    expect(postedSynthesize.length).toBe(kokoroVoices.length);
    expect(postedSynthesize.map((message) => message.voice)).toEqual(
      kokoroVoices.map((voice) => voice.id),
    );
    // Only the bounded status probe touched the network; zero audio synthesis.
    expect(statusUrls.length).toBeLessThanOrEqual(1);
    expect(
      fetchSpy.mock.calls.filter(([input]) =>
        String(input).endsWith("/api/tts"),
      ),
    ).toEqual([]);

    const status = getLocalTtsStatus();
    expect(status.producedAudio).toBe(true);
    expect(status.fallbackReason).toBeNull();
    expect(describeLocalTtsBadge(status).label).toBe(
      "Local Neural · Desktop",
    );
  });
});
