import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ApiError,
  COLD_START_RETRY_DELAYS_MS,
  listDocuments,
  uploadDocument,
  warmUpApi,
} from "./api";

/**
 * Cold-start resilience tests.
 *
 * Render's free-tier container sleeps when idle and answers 502/503 (or hangs)
 * while it boots. These tests mock `fetch` and use fake timers so the warm-up
 * polling and upload retry backoff run instantly without real waits.
 *
 * Rejection assertions attach their handler *before* advancing fake timers so
 * the interim rejected promise is never momentarily unhandled.
 */

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function emptyResponse(status: number): Response {
  return new Response("", { status });
}

/** Advance fake time in small steps so cascading async chains can settle. */
async function settle(totalMs: number, step = 500): Promise<void> {
  for (let elapsed = 0; elapsed < totalMs; elapsed += step) {
    await vi.advanceTimersByTimeAsync(step);
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("warmUpApi", () => {
  it("polls through 502s until the container answers 200", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        if (calls < 3) return emptyResponse(502);
        return jsonResponse({ status: "ok" }, 200);
      }),
    );

    const warmUp = warmUpApi();
    await settle(15_000);
    await expect(warmUp).resolves.toBeUndefined();
    expect(calls).toBe(3);
  });

  it("stops immediately on a non-transient error", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        return emptyResponse(404);
      }),
    );

    const warmUp = warmUpApi();
    const rejection = expect(warmUp).rejects.toBeInstanceOf(ApiError);
    await settle(15_000);
    await rejection;
    expect(calls).toBe(1);
  });
});

describe("uploadDocument", () => {
  function stubRoutes(handlers: {
    health?: () => Response;
    upload?: (call: number) => Response;
  }) {
    let uploadCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/health")) {
          return (handlers.health ?? (() => jsonResponse({ status: "ok" }, 200)))();
        }
        if (url.includes("/api/documents/upload")) {
          uploadCalls += 1;
          return (handlers.upload ?? (() => jsonResponse({}, 200)))(uploadCalls);
        }
        return emptyResponse(404);
      }),
    );
    return () => uploadCalls;
  }

  it("retries a transient 503 and succeeds on the next attempt", async () => {
    vi.useFakeTimers();
    const getUploadCalls = stubRoutes({
      upload: (call) =>
        call < 2
          ? jsonResponse({ detail: "Service Unavailable" }, 503)
          : jsonResponse({ document_id: "doc-1", page_count: 1 }, 200),
    });

    const upload = uploadDocument(
      new File(["hi"], "test.txt", { type: "text/plain" }),
    );
    await settle(15_000);
    const result = await upload;

    expect(getUploadCalls()).toBe(2);
    expect(result.document_id).toBe("doc-1");
  });

  it("does not retry a non-transient 400", async () => {
    vi.useFakeTimers();
    const getUploadCalls = stubRoutes({
      upload: () => jsonResponse({ detail: "File exceeds the 25 MB limit." }, 400),
    });

    const upload = uploadDocument(
      new File(["hi"], "test.txt", { type: "text/plain" }),
    );
    const rejection = expect(upload).rejects.toThrow(/File exceeds/);
    await settle(15_000);
    await rejection;

    expect(getUploadCalls()).toBe(1);
  });

  it("gives up after the retry budget on repeated transient failures", async () => {
    vi.useFakeTimers();
    const getUploadCalls = stubRoutes({
      upload: () => emptyResponse(503),
    });

    const upload = uploadDocument(
      new File(["hi"], "test.txt", { type: "text/plain" }),
    );
    const rejection = expect(upload).rejects.toBeInstanceOf(ApiError);
    await settle(30_000);
    await rejection;

    // Health stays 200, so the warm-up succeeds; the upload itself is then
    // attempted exactly UPLOAD_MAX_ATTEMPTS (3) times before giving up.
    expect(getUploadCalls()).toBe(3);
  });
});

describe("listDocuments cold-start retry", () => {
  it("retries 503 with 2s → 4s → 8s → 12s backoff and reports waking status", async () => {
    vi.useFakeTimers();
    const attemptTimes: number[] = [];
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        attemptTimes.push(Date.now());
        calls += 1;
        if (calls <= 4) {
          return jsonResponse({ detail: "Service Unavailable" }, 503);
        }
        return jsonResponse(
          [
            {
              id: "doc-1",
              title: "Saved book",
              source_type: "pdf",
              total_pages: 3,
              created_at: null,
              file_available: true,
            },
          ],
          200,
        );
      }),
    );

    const waking: boolean[] = [];
    const pending = listDocuments({
      onWakingChange: (value) => waking.push(value),
    });
    const assertion = expect(pending).resolves.toHaveLength(1);
    await settle(40_000);
    await assertion;
    const documents = await pending;

    expect(calls).toBe(5);
    expect(COLD_START_RETRY_DELAYS_MS).toEqual([2_000, 4_000, 8_000, 12_000]);
    for (let index = 1; index < attemptTimes.length; index += 1) {
      expect(attemptTimes[index] - attemptTimes[index - 1]).toBe(
        COLD_START_RETRY_DELAYS_MS[index - 1],
      );
    }
    expect(waking).toEqual([true, false]);
    expect(documents[0]?.id).toBe("doc-1");
    expect(documents[0]?.file_available).toBe(true);
  });

  it("retries a hung request after the per-attempt timeout", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: unknown, init?: RequestInit) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            const abort = () =>
              reject(new DOMException("Aborted", "AbortError"));
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort);
          });
        }
        return Promise.resolve(jsonResponse([], 200));
      }),
    );

    const waking: boolean[] = [];
    const pending = listDocuments({
      onWakingChange: (value) => waking.push(value),
    });
    const assertion = expect(pending).resolves.toEqual([]);
    await settle(15_000);
    await assertion;

    expect(calls).toBe(2);
    expect(waking).toEqual([true, false]);
  });

  it("only resolves [] for a real 200 empty response; repeated 503 gives up bounded", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        return emptyResponse(503);
      }),
    );

    const waking: boolean[] = [];
    const pending = listDocuments({
      onWakingChange: (value) => waking.push(value),
    });
    const rejection = expect(pending).rejects.toBeInstanceOf(ApiError);
    await settle(35_000);
    await rejection;

    // Initial attempt + 4 retries (2s, 4s, 8s, 12s).
    expect(calls).toBe(5);
    expect(waking).toEqual([true, false]);
  });

  it("does not retry a non-transient error", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        return emptyResponse(401);
      }),
    );

    const waking: boolean[] = [];
    const pending = listDocuments({
      onWakingChange: (value) => waking.push(value),
    });
    const rejection = expect(pending).rejects.toBeInstanceOf(ApiError);
    await settle(10_000);
    await rejection;

    expect(calls).toBe(1);
    expect(waking).toEqual([]);
  });
});
