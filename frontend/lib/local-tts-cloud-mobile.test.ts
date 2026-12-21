import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Cloud Neural priority + mobile safety guarantees.
 *
 * - Phones/tablets must never auto-load or auto-start the ~90 MB browser Kokoro
 *   WASM worker, even when a stale opt-in flag exists.
 * - A clean `503` from `/api/tts` must fall back to instant
 *   `window.speechSynthesis` immediately, never sitting on the old 18s
 *   synthesis spinner.
 * - When Cloud Neural is healthy, sentences stream from `/api/tts` and the
 *   next two sentences are prefetched into the bounded LRU.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const UNCONFIGURED_STATUS = {
  configured: false,
  reachable: false,
  provider: "none",
  voices: [],
};

const REACHABLE_STATUS = {
  configured: true,
  reachable: true,
  provider: "cloud_kokoro",
  voices: ["af_heart", "bf_emma"],
};

function makeMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
  };
}

let workerConstructions = 0;

class CountingWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;

  constructor() {
    workerConstructions += 1;
  }

  postMessage(): void {}

  addEventListener(): void {}

  removeEventListener(): void {}

  terminate(): void {}

  emit(data: unknown): void {
    this.onmessage?.({ data });
  }
}

beforeEach(() => {
  vi.resetModules();
  workerConstructions = 0;
  vi.stubGlobal("Worker", CountingWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("mobile never auto-loads local Kokoro WASM", () => {
  it("stays on instant browser TTS when coarse pointer/Android UA is detected", async () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36",
      platform: "Linux armv8l",
      maxTouchPoints: 5,
    });
    vi.stubGlobal("window", {
      matchMedia: (query: string) => ({
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
      localStorage: makeMemoryStorage(),
      crossOriginIsolated: false,
    });
    const statusUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        statusUrls.push(url);
        return jsonResponse(UNCONFIGURED_STATUS);
      }),
    );

    const { isMobileTtsDevice } = await import("./tts-device");
    expect(isMobileTtsDevice()).toBe(true);

    const {
      describeLocalTtsBadge,
      getLocalTtsStatus,
      getLocalWasmOptIn,
      isLocalWasmEnabled,
      preloadLocalTts,
      refreshCloudTtsStatus,
      setLocalWasmOptIn,
      synthesizeForPlayback,
    } = await import("./local-tts");

    preloadLocalTts();
    await refreshCloudTtsStatus();
    expect(workerConstructions).toBe(0);

    // Even an explicit/stale opt-in cannot enable WASM on a phone.
    setLocalWasmOptIn(true);
    expect(isLocalWasmEnabled()).toBe(false);
    expect(getLocalWasmOptIn()).toBe(false);
    preloadLocalTts();
    await refreshCloudTtsStatus();
    expect(workerConstructions).toBe(0);

    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("device");
    expect(workerConstructions).toBe(0);
    expect(getLocalTtsStatus().state).not.toBe("ready");
    expect(describeLocalTtsBadge(getLocalTtsStatus()).label).toBe(
      "Browser TTS · Instant",
    );
    // The only network touch is the bounded status probe, never /api/tts audio.
    expect(statusUrls.every((url) => url.endsWith("/api/tts/status"))).toBe(
      true,
    );
  });
});

describe("cloud Neural TTS priority and instant fallback", () => {
  it("falls back to device speech immediately when /api/tts returns 503", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.endsWith("/api/tts/status")) {
          return jsonResponse(REACHABLE_STATUS);
        }
        if (url.endsWith("/api/tts")) {
          return jsonResponse(
            { detail: "Cloud Neural TTS upstream returned HTTP 503." },
            503,
          );
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const {
      describeLocalTtsBadge,
      getLocalTtsStatus,
      synthesizeForPlayback,
    } = await import("./local-tts");

    const started = Date.now();
    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    const elapsed = Date.now() - started;

    // Immediate fallback: nowhere near the old 18s local synthesis timeout.
    expect(elapsed).toBeLessThan(2_000);
    expect(speech.kind).toBe("device");
    expect(workerConstructions).toBe(0);

    const post = calls.find((call) => call.url.endsWith("/api/tts"));
    expect(post).toBeDefined();
    expect(post?.init?.method).toBe("POST");
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      text: "Hello there.",
      voice_id: "us-ava",
      speed: 1,
    });

    const status = getLocalTtsStatus();
    expect(status.cloud.configured).toBe(true);
    expect(status.cloud.reachable).toBe(false);
    const badge = describeLocalTtsBadge(status);
    expect(badge.kind).toBe("ready");
    expect(badge.label).toBe("Browser TTS · Instant");
  });

  it("narrates immediately with browser TTS when cloud is unconfigured", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/api/tts/status")) {
          return jsonResponse(UNCONFIGURED_STATUS);
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const {
      describeLocalTtsBadge,
      getLocalTtsStatus,
      synthesizeForPlayback,
    } = await import("./local-tts");

    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("device");
    expect(workerConstructions).toBe(0);
    expect(calls.some((url) => url.endsWith("/api/tts"))).toBe(false);
    expect(describeLocalTtsBadge(getLocalTtsStatus()).label).toBe(
      "Browser TTS · Instant",
    );
  });

  it("streams Cloud Neural audio and prefetches the next two sentences", async () => {
    const posted: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/tts/status")) {
          return jsonResponse(REACHABLE_STATUS);
        }
        if (url.endsWith("/api/tts")) {
          posted.push(JSON.parse(String(init?.body)));
          return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]), {
            status: 200,
            headers: { "Content-Type": "audio/mpeg" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const {
      describeLocalTtsBadge,
      getLocalTtsStatus,
      prefetchCloudTtsSentences,
      synthesizeForPlayback,
    } = await import("./local-tts");

    const speech = await synthesizeForPlayback("Hello there.", "us-ava", 1);
    expect(speech.kind).toBe("cloud");
    if (speech.kind !== "cloud") return;
    expect(speech.voiceId).toBe("us-ava");
    expect(speech.blob.type).toBe("audio/mpeg");
    expect(speech.blob.size).toBeGreaterThan(0);
    expect(speech.wordBoundaries.length).toBeGreaterThan(0);
    expect(workerConstructions).toBe(0);
    expect(posted[0]).toEqual({
      text: "Hello there.",
      voice_id: "us-ava",
      speed: 1,
    });

    const status = getLocalTtsStatus();
    expect(status.cloudProducedAudio).toBe(true);
    const badge = describeLocalTtsBadge(status);
    expect(badge.kind).toBe("active");
    expect(badge.label).toBe("Cloud Neural · Active");

    // Rolling prefetch: next two sentences are requested ahead of playback.
    prefetchCloudTtsSentences([
      { text: "Next one.", voiceId: "us-ava" },
      { text: "Next two.", voiceId: "us-ava" },
    ]);
    expect(posted.map((body) => body.text)).toEqual([
      "Hello there.",
      "Next one.",
      "Next two.",
    ]);

    // The prefetched blob is reused from cache rather than re-requested.
    const next = await synthesizeForPlayback("Next one.", "us-ava", 1);
    expect(next.kind).toBe("cloud");
    expect(posted.length).toBe(3);
  });
});
