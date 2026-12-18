import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, uploadDocument, warmUpApi } from "./api";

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
