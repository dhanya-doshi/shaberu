/**
 * Batch 17 — server-side chapter preparation status (phone: "close the app").
 *
 * The Azure Container Apps Kokoro-82M worker (Batch 15 plan) is not connected
 * yet, so `GET /api/tts/cloud-prep/status` honestly reports
 * `configured: false` until `CLOUD_PREP_WORKER_URL` is set on the backend.
 * Every call here is bounded and failure-tolerant: a missing backend, a
 * cold-starting Render instance, or a 404 all resolve to `null` and the
 * caller falls back to the resumable local IndexedDB pre-renderer.
 */

import { API_URL } from "./api";

export interface CloudPrepStatus {
  configured: boolean;
  provider?: string;
  message?: string | null;
}

export interface CloudPrepQueueInput {
  documentId: string;
  fromPage: number;
  toPage: number;
}

export interface CloudPrepQueueResult {
  ok: boolean;
  message: string;
}

const CLOUD_PREP_TIMEOUT_MS = 3_000;

/**
 * Bounded honest status probe. `null` means "unknown / not configured" —
 * the caller must offer the local fallback, never a fake ready state.
 */
export async function getCloudPrepStatus(): Promise<CloudPrepStatus | null> {
  if (typeof window === "undefined") return null;
  const controller = new AbortController();
  const timer = window.setTimeout(
    () => controller.abort(),
    CLOUD_PREP_TIMEOUT_MS,
  );
  try {
    const response = await fetch(`${API_URL}/api/tts/cloud-prep/status`, {
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<CloudPrepStatus>;
    return {
      configured: data.configured === true,
      provider: typeof data.provider === "string" ? data.provider : undefined,
      message:
        typeof data.message === "string" ? data.message : null,
    };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Queue a chapter/page-range preparation on the cloud worker. Resolves
 * `{ ok: false, message }` (never throws) so the UI can honestly fall back
 * to local preparation while the worker is disconnected.
 */
export async function queueCloudPrep(
  input: CloudPrepQueueInput,
): Promise<CloudPrepQueueResult> {
  if (typeof window === "undefined") {
    return { ok: false, message: "Cloud prep requires a browser." };
  }
  const controller = new AbortController();
  const timer = window.setTimeout(
    () => controller.abort(),
    CLOUD_PREP_TIMEOUT_MS * 4,
  );
  try {
    const response = await fetch(`${API_URL}/api/tts/cloud-prep`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        document_id: input.documentId,
        from_page: input.fromPage,
        to_page: input.toPage,
      }),
    });
    if (response.ok) {
      return {
        ok: true,
        message:
          "Chapter queued on the cloud worker — you can close the app; " +
          "prepared audio syncs into the offline cache when you reopen.",
      };
    }
    let detail = "";
    try {
      const data = (await response.json()) as { detail?: string };
      detail = typeof data.detail === "string" ? data.detail : "";
    } catch {
      // Body parsing is best-effort.
    }
    return {
      ok: false,
      message:
        detail ||
        "Cloud prep worker not connected — local preparation is available.",
    };
  } catch {
    return {
      ok: false,
      message:
        "Could not reach the cloud prep worker — local preparation is available.",
    };
  } finally {
    window.clearTimeout(timer);
  }
}