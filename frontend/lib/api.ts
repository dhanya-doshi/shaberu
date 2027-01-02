import type {
  ArticleResponse,
  Bookmark,
  BookUsageStats,
  ChatMessage,
  ChatReply,
  CloudTtsRequest,
  CloudTtsStatus,
  DocumentDetail,
  DocumentSummary,
  Highlight,
  HighlightColor,
  HighlightBook,
  InputComparison,
  InputStats,
  PageText,
  Progress,
  Recap,
  RestorePdfResponse,
  SemanticBlock,
  SupportReportInput,
  SupportReportResponse,
  TextIngestResponse,
  TocEntry,
  UploadResponse,
  UsageBreakdown,
  UsageDashboard,
  UsageMode,
  UsageSession,
  UsageSessionInput,
  UsageStatistics,
  VoiceCloneStatus,
  VoicePreset,
  VoiceProfile,
  ClonedVoice,
  HealthStatus,
} from "./types";
import {
  createLocalAnnotationId,
  eraseHighlightIntervals,
  isHighlightColor,
  isLocalAnnotationId,
  normalizePageText,
  readLocalBookmarks,
  readLocalHighlights,
  resolveHighlightIntervals,
  writeLocalBookmarks,
  writeLocalHighlights,
} from "./annotations";
import { getRequestHeaders } from "./identity";

const DEFAULT_API_URL = "http://localhost:8000";
// Render's free-tier containers sleep after ~15 minutes idle and can take up
// to a minute to boot. During that window the edge answers 502/503 or hangs,
// so the warm-up *polls* `/health` (rather than firing one request) and the
// upload retries with backoff — the cold start must never surface as a hard
// "Failed to fetch" on the large multipart request.
const WARM_UP_PROBE_TIMEOUT_MS = 20_000;
const WARM_UP_POLL_DELAY_MS = 2_500;
const WARM_UP_BUDGET_MS = 90_000;
const UPLOAD_MAX_ATTEMPTS = 3;
const UPLOAD_RETRY_BASE_DELAY_MS = 2_500;

// Bounded cold-start retry for library/document reads. Render's free container
// can take ~60s to boot while the edge answers 502/503 or the request hangs.
// Backoff: 2s → 4s → 8s → 12s with a bounded per-attempt timeout.
export const COLD_START_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 12_000] as const;
export const LIST_RETRY_DELAYS_MS = COLD_START_RETRY_DELAYS_MS;
const COLD_START_REQUEST_TIMEOUT_MS = 8_000;
const COLD_START_BUDGET_MS = 60_000;

function resolveApiBase(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (!value) return DEFAULT_API_URL;
  // Ignore every trailing slash, then drop a duplicated ``/api`` suffix because
  // every caller below already prefixes its path with ``/api``.
  let base = value.replace(/\/+$/, "");
  while (/\/api$/i.test(base)) {
    base = base.replace(/\/api$/i, "");
  }
  return base || DEFAULT_API_URL;
}

export const API_URL = resolveApiBase(process.env.NEXT_PUBLIC_API_URL);

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

function describeFetchError(cause: unknown): string {
  if (cause instanceof DOMException && cause.name === "AbortError") {
    return "AbortError: the request timed out before the server responded.";
  }
  if (cause instanceof Error) {
    const prefix = cause.name && cause.name !== "Error" ? `${cause.name}: ` : "";
    const nested = (cause as Error & { cause?: unknown }).cause;
    const nestedMessage = nested instanceof Error ? ` (${nested.message})` : "";
    return `${prefix}${cause.message || "no error message"}${nestedMessage}`;
  }
  return String(cause);
}

export function isTransientError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 0 || [502, 503, 504].includes(error.status);
  }
  return error instanceof DOMException && error.name === "AbortError";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Defensive JSON helpers
//
// FastAPI may return either a flat object or one nested under ``document``
// depending on the endpoint/deployment. These helpers read both shapes so a
// response-shape change never surfaces as a misleading client error.
// ---------------------------------------------------------------------------
type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return undefined;
}

function firstBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

function normalizeBlocks(value: unknown): SemanticBlock[] {
  if (!Array.isArray(value)) return [];
  const blocks: SemanticBlock[] = [];
  for (const entry of value) {
    const row = asRecord(entry);
    if (!row) continue;
    const blockType = firstString(row.block_type, row.blockType) ?? "paragraph";
    const text = firstString(row.text, row.content) ?? "";
    const rows: string[][] = [];
    if (Array.isArray(row.rows)) {
      for (const tableRow of row.rows) {
        if (Array.isArray(tableRow)) {
          rows.push(tableRow.map((cell) => String(cell ?? "")));
        }
      }
    }
    if (blockType === "table" ? rows.length === 0 && !text : !text) continue;
    blocks.push({
      block_type: blockType,
      text,
      level: firstNumber(row.level) ?? 0,
      rows,
      html: firstString(row.html) ?? "",
      markdown: firstString(row.markdown) ?? "",
      source: firstString(row.source) ?? "deterministic",
    });
  }
  return blocks;
}

function normalizePages(value: unknown): PageText[] {
  if (!Array.isArray(value)) return [];
  const pages: PageText[] = [];
  value.forEach((entry, index) => {
    if (typeof entry === "string") {
      pages.push({ page: index + 1, text: entry });
      return;
    }
    const row = asRecord(entry);
    if (!row) return;
    const page = firstNumber(row.page, row.page_number, row.number) ?? index + 1;
    const text = firstString(row.text, row.content, row.body) ?? "";
    const blocks = normalizeBlocks(row.blocks);
    const cleanHtml = firstString(row.clean_html, row.cleanHtml) ?? "";
    const markdown = firstString(row.markdown) ?? "";
    const normalized: PageText = { page, text };
    if (blocks.length > 0) normalized.blocks = blocks;
    if (cleanHtml) normalized.clean_html = cleanHtml;
    if (markdown) normalized.markdown = markdown;
    pages.push(normalized);
  });
  return pages.sort((left, right) => left.page - right.page);
}

export function normalizeUploadResponse(payload: unknown): UploadResponse {
  const root = asRecord(payload) ?? {};
  const nested = asRecord(root.document) ?? {};

  const pages = normalizePages(root.pages ?? nested.pages);
  const text =
    firstString(root.text, nested.text) ??
    pages.map((page) => page.text).join("\n\n");
  const documentId =
    firstString(root.document_id, root.id, nested.document_id, nested.id) ?? null;
  const rawStatus = firstString(root.processing_status, nested.processing_status);
  const processingStatus =
    rawStatus === "ready" || rawStatus === "enhancing" ? rawStatus : null;

  return {
    filename:
      firstString(root.filename, root.name, nested.filename, nested.title) ??
      "Uploaded document",
    kind:
      firstString(root.kind, root.source_type, nested.kind, nested.source_type) ??
      "txt",
    page_count:
      firstNumber(root.page_count, nested.page_count, nested.total_pages) ??
      pages.length,
    pages,
    text,
    char_count: firstNumber(root.char_count, nested.char_count) ?? text.length,
    document_id: documentId,
    persisted: firstBoolean(root.persisted, nested.persisted) ?? documentId !== null,
    first_heading: firstString(root.first_heading, nested.first_heading) ?? null,
    processing_status: processingStatus,
  };
}

export function normalizeArticleResponse(payload: unknown): ArticleResponse {
  const root = asRecord(payload) ?? {};
  const nested = asRecord(root.document) ?? {};

  const text = firstString(root.text, nested.text) ?? "";
  const authors = Array.isArray(root.authors)
    ? root.authors.filter((author): author is string => typeof author === "string")
    : [];
  const documentId =
    firstString(root.document_id, root.id, nested.document_id, nested.id) ?? null;

  return {
    url: firstString(root.url, nested.source_url) ?? "",
    title: firstString(root.title, nested.title) ?? "Untitled article",
    authors,
    text,
    char_count: firstNumber(root.char_count, nested.char_count) ?? text.length,
    document_id: documentId,
    persisted: firstBoolean(root.persisted, nested.persisted) ?? documentId !== null,
  };
}

export function normalizeDocumentSummary(
  value: unknown,
): DocumentSummary | null {
  const row = asRecord(value);
  if (!row) return null;
  const id = firstString(row.id, row.document_id);
  if (!id) return null;
  const storagePath = firstString(row.storage_path) ?? null;
  const fileAvailable = firstBoolean(row.file_available);
  return {
    ...(row as unknown as DocumentSummary),
    id,
    document_id: firstString(row.document_id) ?? id,
    title: firstString(row.title) ?? "Untitled document",
    source_type: firstString(row.source_type, row.kind) ?? "txt",
    source_url: firstString(row.source_url) ?? null,
    total_pages: firstNumber(row.total_pages, row.page_count) ?? 0,
    word_count: firstNumber(row.word_count) ?? 0,
    created_at: firstString(row.created_at) ?? null,
    updated_at: firstString(row.updated_at) ?? null,
    last_opened_at: firstString(row.last_opened_at) ?? null,
    cover_url: firstString(row.cover_url, row.coverUrl, row.thumbnail_url) ?? null,
    storage_path: storagePath,
    ...(fileAvailable !== undefined ? { file_available: fileAvailable } : {}),
  };
}

function normalizeProgress(value: unknown): Progress | null {
  const row = asRecord(value);
  if (!row) return null;
  return {
    document_id: firstString(row.document_id) ?? "",
    current_page: firstNumber(row.current_page) ?? 1,
    current_paragraph: firstNumber(row.current_paragraph) ?? 0,
    sentence_index: Math.max(firstNumber(row.sentence_index) ?? 0, 0),
    updated_at: firstString(row.updated_at) ?? null,
  };
}

function normalizeToc(value: unknown): TocEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: TocEntry[] = [];
  value.forEach((entry) => {
    const row = asRecord(entry);
    if (!row) return;
    const title = firstString(row.title);
    if (!title) return;
    entries.push({
      title,
      page: Math.max(firstNumber(row.page) ?? 1, 1),
      level: Math.max(firstNumber(row.level) ?? 1, 1),
    });
  });
  return entries;
}

export function normalizeDocumentDetail(
  payload: unknown,
  fallbackId: string,
): DocumentDetail {
  const root = asRecord(payload) ?? {};
  const nested = asRecord(root.document) ?? root;

  const pages = normalizePages(root.pages ?? nested.pages);
  return {
    id: firstString(nested.id, root.id) ?? fallbackId,
    title: firstString(nested.title, root.title) ?? "Untitled document",
    source_type: firstString(nested.source_type, root.source_type) ?? "pdf",
    source_url: firstString(nested.source_url, root.source_url) ?? null,
    total_pages:
      firstNumber(nested.total_pages, root.total_pages, pages.length) ?? pages.length,
    word_count: firstNumber(nested.word_count, root.word_count) ?? 0,
    created_at: firstString(nested.created_at, root.created_at) ?? null,
    updated_at: firstString(nested.updated_at, root.updated_at) ?? null,
    last_opened_at:
      firstString(nested.last_opened_at, root.last_opened_at) ?? null,
    pages,
    progress: normalizeProgress(root.progress ?? nested.progress),
    pdf_url: firstString(root.pdf_url, nested.pdf_url) ?? null,
    cover_url:
      firstString(root.cover_url, nested.cover_url, root.coverUrl, nested.coverUrl) ??
      null,
    storage_path: firstString(root.storage_path, nested.storage_path) ?? null,
    ...(firstBoolean(root.file_available, nested.file_available) !== undefined
      ? {
          file_available: firstBoolean(
            root.file_available,
            nested.file_available,
          ) as boolean,
        }
      : {}),
    toc: normalizeToc(root.toc ?? nested.toc),
  };
}

async function readError(response: Response): Promise<string> {
  try {
    const data: unknown = await response.json();
    if (
      data &&
      typeof data === "object" &&
      "detail" in data &&
      typeof (data as { detail?: unknown }).detail === "string"
    ) {
      return (data as { detail: string }).detail;
    }
  } catch {
    // Ignore invalid JSON bodies.
  }
  return response.statusText || `Request failed with status ${response.status}`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? "GET";

  // Identity travels on every call so the backend can scope the library to the
  // signed-in user or this browser's guest id.
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(getRequestHeaders())) {
    headers.set(name, value);
  }

  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, { ...init, headers });
  } catch (cause) {
    // A rejected fetch() is a transport problem, never a server response.
    const detail = describeFetchError(cause);
    console.error(`[shaberu] ${method} ${path} network error: ${detail}`, cause);
    throw new ApiError(
      `Could not reach the Shaberu API at ${API_URL} (${method} ${path}). ` +
        `The server may be waking up from idle — free-tier servers sleep after ` +
        `inactivity, so this usually resolves on its own. Please wait a few ` +
        `seconds and try again. (${detail})`,
      0,
    );
  }

  if (!response.ok) {
    const detail = await readError(response);
    const status = `HTTP ${response.status}`;
    const message = detail.includes(status)
      ? `${method} ${path} → ${detail}`
      : `${method} ${path} → ${status}: ${detail}`;
    console.error(`[shaberu] ${method} ${path} failed with ${response.status}`, detail);
    throw new ApiError(message, response.status);
  }

  if (response.status === 204 || response.headers.get("content-length") === "0") {
    return undefined as T;
  }

  try {
    return (await response.json()) as T;
  } catch (cause) {
    console.error(`[shaberu] ${method} ${path} returned invalid JSON`, cause);
    throw new ApiError(
      `${method} ${path} → HTTP ${response.status}: The server returned an unreadable response.`,
      response.status,
    );
  }
}

function jsonInit(body: unknown, method = "POST"): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/**
 * Wake Render's free container before a multipart upload leaves the browser.
 *
 * A sleeping container answers 502/503 (or hangs) while it boots, which can
 * take up to a minute. Instead of firing a single `GET /health` and giving up,
 * poll until the container answers 200 (or the total budget runs out) so the
 * cold start is absorbed here — far cheaper than letting the large upload
 * request pay for it and fail with an opaque "Failed to fetch".
 */
export async function warmUpApi(): Promise<void> {
  const deadline = Date.now() + WARM_UP_BUDGET_MS;
  let lastError: unknown = null;
  for (;;) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      WARM_UP_PROBE_TIMEOUT_MS,
    );
    try {
      await request<unknown>("/health", {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      });
      return; // The container is awake.
    } catch (cause) {
      lastError = cause;
      // Only transient failures (network blips, 502/503/504, boot hangs) are
      // worth polling for; anything else (e.g. a 404) means stop immediately.
      if (!isTransientError(cause)) throw cause;
    } finally {
      clearTimeout(timer);
    }
    if (Date.now() >= deadline) break;
    await sleep(WARM_UP_POLL_DELAY_MS);
  }
  throw (
    lastError ??
    new ApiError(
      `The Shaberu API at ${API_URL} did not wake up in time.`,
      0,
    )
  );
}

/**
 * Lightweight health probe. Callers use ``storage_mode`` to warn the reader
 * when the backend is running on ephemeral RAM (Supabase env vars missing) so
 * documents will not survive a container restart. Best-effort: a cold-starting
 * container may reject this, and callers should ignore the failure.
 */
export function getHealth(): Promise<HealthStatus> {
  return request<HealthStatus>("/health", {
    method: "GET",
    cache: "no-store",
  });
}

/**
 * Run `task`, retrying transient failures (network errors, 502/503/504) with
 * exponential backoff. Non-transient errors and the final attempt rethrow so
 * real failures still surface promptly.
 */
async function retryTransient<T>(
  task: () => Promise<T>,
  maxAttempts: number,
  baseDelayMs: number,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await task();
    } catch (cause) {
      lastError = cause;
      const isLastAttempt = attempt >= maxAttempts;
      if (!isTransientError(cause) || isLastAttempt) throw cause;
      const delay = baseDelayMs * 2 ** (attempt - 1);
      console.warn(
        `[shaberu] transient failure (${describeFetchError(cause)}); ` +
          `retrying in ${Math.round(delay / 1000)}s ` +
          `(attempt ${attempt}/${maxAttempts - 1})`,
        cause,
      );
      await sleep(delay);
    }
  }
  throw lastError;
}

function uploadForm(file: File, formatMode: "classic" | "ai" = "classic"): FormData {
  const form = new FormData();
  form.append("file", file);
  form.append("format_mode", formatMode === "ai" ? "ai" : "classic");
  return form;
}

function sendUpload(
  file: File,
  formatMode: "classic" | "ai" = "classic",
): Promise<unknown> {
  return request<unknown>("/api/documents/upload", {
    method: "POST",
    body: uploadForm(file, formatMode),
  });
}

export interface ColdStartRetryOptions {
  /** Toggles true while retrying a sleeping/transient backend, false when done. */
  onWakingChange?: (waking: boolean) => void;
  /** Backoff schedule between transient attempts (defaults to 2/4/8/12s). */
  retryDelaysMs?: readonly number[];
  /** Per-attempt request timeout so a hung cold start is retried. */
  requestTimeoutMs?: number;
  /** Overall time budget for the retry loop (~60s by default). */
  budgetMs?: number;
}

async function requestWithColdStartRetry<T>(
  path: string,
  init: RequestInit | undefined,
  options: ColdStartRetryOptions = {},
): Promise<T> {
  const delays = options.retryDelaysMs ?? COLD_START_RETRY_DELAYS_MS;
  const timeoutMs = options.requestTimeoutMs ?? COLD_START_REQUEST_TIMEOUT_MS;
  const budgetMs = options.budgetMs ?? COLD_START_BUDGET_MS;
  const notify = options.onWakingChange ?? (() => undefined);
  const deadline = Date.now() + budgetMs;
  let waking = false;
  const setWaking = (next: boolean) => {
    if (waking === next) return;
    waking = next;
    notify(next);
  };
  let lastError: unknown;

  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let value: T | undefined;
    let failure: unknown;
    let failed = false;
    try {
      value = await request<T>(path, { ...init, signal: controller.signal });
    } catch (cause) {
      failure = cause;
      failed = true;
    } finally {
      clearTimeout(timer);
    }
    if (!failed) {
      setWaking(false);
      return value as T;
    }
    lastError = failure;
    const remaining = deadline - Date.now();
    const isLast = attempt >= delays.length;
    if (!isTransientError(failure) || isLast || remaining <= 0) {
      setWaking(false);
      throw failure;
    }
    setWaking(true);
    const delay = Math.min(delays[attempt], Math.max(0, remaining));
    console.warn(
      `[shaberu] GET ${path} is waiting for the server to wake up ` +
        `(${describeFetchError(failure)}); retrying in ` +
        `${Math.round(delay / 1000)}s (attempt ${attempt + 1}/${delays.length})`,
    );
    await sleep(delay);
  }
  setWaking(false);
  throw lastError ?? new ApiError(`GET ${path} failed.`, 0);
}

/**
 * Fetch the library with bounded cold-start retries.
 *
 * Render's free tier answers 502/503 or hangs while waking. Retrying with
 * 2s → 4s → 8s → 12s backoff avoids surfacing a misleading error or empty
 * state; `onWakingChange` lets the library keep cached cards visible under a
 * subtle "Waking server…" badge. Only a real 200 response resolves to `[]`.
 */
export async function listDocuments(
  options: ColdStartRetryOptions = {},
): Promise<DocumentSummary[]> {
  const payload = await requestWithColdStartRetry<unknown>(
    "/api/documents",
    undefined,
    options,
  );
  if (!Array.isArray(payload)) return [];
  return payload
    .map(normalizeDocumentSummary)
    .filter((document): document is DocumentSummary => document !== null);
}

/**
 * Reject an empty or legacy-undefined id before it can become
 * ``DELETE /api/documents/`` (which the router would answer with 405 after a
 * slash redirect) or ``/api/documents/undefined``.
 */
function requireDocumentId(id: string | null | undefined): string {
  const clean = (id ?? "").trim();
  if (!clean) {
    throw new ApiError(
      "This document is missing its storage id. Refresh the library and try again.",
      0,
    );
  }
  return clean;
}

export async function getDocument(
  id: string,
  options: ColdStartRetryOptions = {},
): Promise<DocumentDetail> {
  const documentId = requireDocumentId(id);
  const payload = await requestWithColdStartRetry<unknown>(
    `/api/documents/${encodeURIComponent(documentId)}`,
    undefined,
    options,
  );
  const document = normalizeDocumentDetail(payload, documentId);
  if (document.pages.length === 0) {
    console.warn(
      `[shaberu] document ${documentId} returned no pages; the reader will show an empty state`,
    );
  }
  return document;
}

export function normalizeRestorePdfResponse(
  payload: unknown,
  fallbackId: string,
): RestorePdfResponse {
  const root = asRecord(payload) ?? {};
  return {
    document_id: firstString(root.document_id, root.id) ?? fallbackId,
    storage_path: firstString(root.storage_path) ?? null,
    file_available: firstBoolean(root.file_available) ?? true,
    pdf_url: firstString(root.pdf_url) ?? null,
  };
}

async function fetchPdfResponse(
  target: string,
  sendAuth: boolean,
  signal?: AbortSignal,
): Promise<Response> {
  const headers = new Headers();
  if (sendAuth) {
    for (const [name, value] of Object.entries(getRequestHeaders())) {
      headers.set(name, value);
    }
  }
  try {
    return await fetch(target, {
      headers,
      cache: sendAuth ? "no-store" : "force-cache",
      signal,
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    const detail = describeFetchError(cause);
    throw new ApiError(`GET ${target} → network error: ${detail}`, 0);
  }
}

/**
 * Download the original PDF bytes as a raw `Blob`.
 *
 * Accepts a signed Storage URL or the API streaming route. If a signed URL
 * fails, the API `/file` route (which uses the service-role key) is tried as a
 * fallback. Throws `ApiError` with status 404 when the file is missing.
 */
export async function fetchDocumentPdfBlob(
  documentId: string,
  options: {
    url?: string | null;
    withAuth?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<Blob> {
  const id = requireDocumentId(documentId);
  const apiPath = `/api/documents/${encodeURIComponent(id)}/file`;
  const apiTarget = `${API_URL}${apiPath}`;
  const requested = (options.url ?? "").trim();

  const targets: Array<{ target: string; auth: boolean }> = [];
  if (requested) {
    const absolute = requested.startsWith("/")
      ? `${API_URL}${requested}`
      : requested;
    targets.push({ target: absolute, auth: requested.startsWith("/") || Boolean(options.withAuth) });
    const alreadyApiRoute =
      absolute === apiTarget ||
      absolute === `${API_URL}/api/documents/${encodeURIComponent(id)}/pdf`;
    if (!alreadyApiRoute) targets.push({ target: apiTarget, auth: true });
  } else {
    targets.push({ target: apiTarget, auth: true });
  }

  let lastError: unknown = null;
  for (let index = 0; index < targets.length; index += 1) {
    const entry = targets[index];
    try {
      const response = await fetchPdfResponse(
        entry.target,
        entry.auth,
        options.signal,
      );
      if (!response.ok) {
        const detail = await readError(response);
        const status = `HTTP ${response.status}`;
        const message = detail.includes(status)
          ? `GET ${entry.target} → ${detail}`
          : `GET ${entry.target} → ${status}: ${detail}`;
        lastError = new ApiError(message, response.status);
        if (index < targets.length - 1) continue;
        throw lastError;
      }
      const buffer = await response.arrayBuffer();
      return new Blob([buffer], { type: "application/pdf" });
    } catch (cause) {
      lastError = cause;
      if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
      if (index < targets.length - 1) continue;
      throw cause;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Could not load the original PDF.");
}

/** Re-attach a replacement PDF to an existing document without losing data. */
export async function restoreDocumentPdf(
  id: string,
  file: File,
): Promise<RestorePdfResponse> {
  const documentId = requireDocumentId(id);
  await warmUpApi().catch((cause) => {
    console.warn(
      `[shaberu] health warm-up incomplete, attempting PDF restore anyway: ${describeFetchError(cause)}`,
      cause,
    );
  });
  return retryTransient(async () => {
    const form = new FormData();
    form.append("file", file);
    const payload = await request<unknown>(
      `/api/documents/${encodeURIComponent(documentId)}/file`,
      { method: "POST", body: form },
    );
    return normalizeRestorePdfResponse(payload, documentId);
  }, UPLOAD_MAX_ATTEMPTS, UPLOAD_RETRY_BASE_DELAY_MS);
}

export function updateProgress(
  id: string,
  currentPage: number,
  currentParagraph = 0,
  sentenceIndex = 0,
): Promise<unknown> {
  return request(`/api/documents/${encodeURIComponent(id)}/progress`, {
    ...jsonInit(
      {
        current_page: currentPage,
        current_paragraph: currentParagraph,
        sentence_index: Math.max(Math.trunc(sentenceIndex) || 0, 0),
      },
      "PUT",
    ),
  });
}

export async function uploadDocument(
  file: File,
  formatMode: "classic" | "ai" = "classic",
): Promise<UploadResponse> {
  // Wake a sleeping Render container first; an incomplete wake is non-fatal,
  // so we still attempt the upload (with retries below).
  await warmUpApi().catch((cause) => {
    console.warn(
      `[shaberu] health warm-up incomplete, attempting upload anyway: ${describeFetchError(cause)}`,
      cause,
    );
  });

  // Retry the upload with backoff so a still-booting container or a transient
  // 502/503 doesn't surface as a hard failure.
  return retryTransient(
    async () => normalizeUploadResponse(await sendUpload(file, formatMode)),
    UPLOAD_MAX_ATTEMPTS,
    UPLOAD_RETRY_BASE_DELAY_MS,
  );
}

export async function ingestUrl(
  url: string,
  formatMode: "classic" | "ai" = "classic",
): Promise<ArticleResponse> {
  const payload = await request<unknown>(
    "/api/documents/url",
    jsonInit({ url, format_mode: formatMode }),
  );
  return normalizeArticleResponse(payload);
}

export function ingestText(
  title: string,
  text: string,
  formatMode: "classic" | "ai" = "classic",
): Promise<TextIngestResponse> {
  return request<TextIngestResponse>(
    "/api/documents/text",
    jsonInit({ title, text, format_mode: formatMode }),
  );
}

export function renameDocument(
  id: string,
  title: string,
): Promise<DocumentSummary> {
  return request<DocumentSummary>(
    `/api/documents/${encodeURIComponent(requireDocumentId(id))}`,
    jsonInit({ title }, "PATCH"),
  );
}

export function deleteDocument(id: string): Promise<void> {
  return request<void>(
    `/api/documents/${encodeURIComponent(requireDocumentId(id))}`,
    {
      method: "DELETE",
    },
  );
}

/** Move this browser's guest library onto the signed-in account. */
export function claimDocuments(): Promise<{ claimed: number }> {
  return request<{ claimed: number }>("/api/documents/claim", {
    method: "POST",
  });
}

// ---------------------------------------------------------------------------
// Batch 18: on-device OCR documents (photos + scanned-PDF page commits)
// ---------------------------------------------------------------------------

export interface ImageDocumentPageInput {
  page_number: number;
  text: string;
  /** Compact normalized boxes `{ l: [[text,x,y,w,h]], w: [...] }` (0..1). */
  boxes?: unknown;
  /** Average confidence, 0..1. */
  confidence?: number;
  language?: string;
}

export interface CreateImageDocumentInput {
  title: string;
  /** OCR'd page texts, in the same order as ``files``. */
  pages: ImageDocumentPageInput[];
  /** Original image files (Batch 12 permanent storage pattern). */
  files: Array<File | Blob>;
}

export interface CreateImageDocumentResult {
  document_id: string | null;
  page_count: number;
  persisted: boolean;
}

function normalizeCreateImageResponse(payload: unknown): CreateImageDocumentResult {
  const root = asRecord(payload) ?? {};
  const id = firstString(root.document_id, root.id) ?? null;
  const count = Number(root.page_count);
  return {
    document_id: id,
    page_count: Number.isFinite(count) ? count : 0,
    persisted: root.persisted !== false && Boolean(id),
  };
}

/**
 * Create a multi-page image document from client-side OCR results: the
 * backend stores the original photos (Supabase Storage, Batch 12 pattern) +
 * the OCR page texts/boxes, so Document View, Clean Text, TTS, search, recap,
 * and the timeline all work immediately.
 */
export async function createImageDocument(
  input: CreateImageDocumentInput,
): Promise<CreateImageDocumentResult> {
  const form = new FormData();
  form.append("title", input.title);
  form.append(
    "pages",
    JSON.stringify(
      input.pages.map((page) => ({
        page_number: page.page_number,
        text: page.text,
        boxes: page.boxes ?? null,
        confidence: page.confidence ?? null,
        language: page.language ?? null,
      })),
    ),
  );
  input.files.forEach((file, index) => {
    const name =
      file instanceof File && file.name
        ? file.name
        : `page-${index + 1}.png`;
    form.append("files", file, name);
  });
  const payload = await request<unknown>("/api/documents/images", {
    method: "POST",
    body: form,
  });
  return normalizeCreateImageResponse(payload);
}

export interface SavePageOcrInput {
  page_number: number;
  text: string;
  boxes?: unknown;
  confidence?: number;
  language?: string;
}

export interface SavePageOcrResult {
  updated: number;
  /** True when the 014 migration is missing: text saved, boxes dropped. */
  columns_missing?: boolean;
  warning?: string | null;
}

/**
 * Commit OCR results for a batch of pages (called after EVERY page so a
 * cancel halfway keeps the finished pages permanently converted). When the
 * 014 migration has not been applied yet the backend saves the text only and
 * reports `columns_missing`; the client then keeps the boxes in IndexedDB and
 * warns instead of failing silently.
 */
export async function savePageOcr(
  documentId: string,
  pages: SavePageOcrInput[],
): Promise<SavePageOcrResult> {
  const payload = await request<unknown>(
    `/api/documents/${encodeURIComponent(
      requireDocumentId(documentId),
    )}/pages/ocr`,
    jsonInit({ pages }),
  );
  const root = asRecord(payload) ?? {};
  const updated = Number(root.updated);
  return {
    updated: Number.isFinite(updated) ? updated : pages.length,
    columns_missing: root.columns_missing === true,
    warning: firstString(root.warning),
  };
}

/** URL of one page's original image (streams from permanent Storage). */
export function documentPageImageUrl(
  documentId: string,
  page: number,
): string {
  return `${API_URL}/api/documents/${encodeURIComponent(
    requireDocumentId(documentId),
  )}/pages/${Math.max(Math.trunc(page) || 1, 1)}/image`;
}

/**
 * Download one photo page's original bytes (image documents). Always uses
 * the API route with identity headers — an `<img>` tag cannot send them.
 */
export async function fetchDocumentPageImageBlob(
  documentId: string,
  page: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const id = requireDocumentId(documentId);
  const target = documentPageImageUrl(id, page);
  const headers = new Headers();
  for (const [name, value] of Object.entries(getRequestHeaders())) {
    headers.set(name, value);
  }
  let response: Response;
  try {
    response = await fetch(target, {
      headers,
      cache: "no-store",
      signal,
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") {
      throw cause;
    }
    throw new ApiError(
      `GET ${target} → network error: ${describeFetchError(cause)}`,
      0,
    );
  }
  if (!response.ok) {
    const detail = await readError(response);
    throw new ApiError(
      `GET ${target} → HTTP ${response.status}: ${detail}`,
      response.status,
    );
  }
  return response.blob();
}

export function normalizeHighlight(value: unknown): Highlight | null {
  const row = asRecord(value);
  if (!row) return null;
  const id = firstString(row.id);
  if (!id) return null;
  const rawColor = firstString(row.color);
  return {
    id,
    document_id: firstString(row.document_id) ?? "",
    page_number: Math.max(firstNumber(row.page_number) ?? 1, 1),
    text: firstString(row.text) ?? "",
    color: isHighlightColor(rawColor) ? rawColor : "yellow",
    offsets: asRecord(row.offsets) ?? {},
    created_at: firstString(row.created_at) ?? null,
  };
}

export function normalizeBookmark(value: unknown): Bookmark | null {
  const row = asRecord(value);
  if (!row) return null;
  const id = firstString(row.id);
  if (!id) return null;
  const page = Math.max(firstNumber(row.page_number) ?? 1, 1);
  return {
    id,
    document_id: firstString(row.document_id) ?? "",
    page_number: page,
    label: firstString(row.label) ?? `Page ${page}`,
    created_at: firstString(row.created_at) ?? null,
  };
}

function warnAnnotationFallback(action: string, cause: unknown): void {
  console.warn(
    `[shaberu] ${action} unavailable; using localStorage annotations: ${describeFetchError(cause)}`,
    cause,
  );
}

function mergeServerWithPendingHighlights(
  documentId: string,
  serverRows: Highlight[],
  pageTextFor?: (pageNumber: number) => string | null | undefined,
): Highlight[] {
  const pendingLocal = readLocalHighlights(documentId).filter((row) =>
    isLocalAnnotationId(row.id),
  );
  let merged = [...serverRows];
  for (const row of pendingLocal) {
    if (merged.some((item) => item.id === row.id)) continue;
    const pageText = pageTextFor?.(Number(row.page_number)) ?? null;
    // Offline highlights may overlap rows saved on the server; resolve them
    // through the interval splitter so the list never duplicates a phrase.
    merged = resolveHighlightIntervals(merged, row, pageText).highlights;
  }
  writeLocalHighlights(documentId, merged);
  return merged;
}

function pageTextLookup(pages?: PageText[]) {
  if (!Array.isArray(pages) || pages.length === 0) return undefined;
  return (pageNumber: number): string | null => {
    const entry = pages.find(
      (page) => page && Number(page.page) === Number(pageNumber),
    );
    return entry ? normalizePageText(entry.text) : null;
  };
}

function mergeServerWithPendingBookmarks(
  documentId: string,
  serverRows: Bookmark[],
): Bookmark[] {
  const pendingLocal = readLocalBookmarks(documentId).filter((row) =>
    isLocalAnnotationId(row.id),
  );
  const merged = [...serverRows];
  for (const row of pendingLocal) {
    if (!merged.some((item) => item.id === row.id)) merged.push(row);
  }
  merged.sort((left, right) => left.page_number - right.page_number);
  writeLocalBookmarks(documentId, merged);
  return merged;
}

export async function listHighlights(
  id: string,
  pages?: PageText[],
): Promise<Highlight[]> {
  const documentId = requireDocumentId(id);
  try {
    const rows = await request<unknown[]>(
      `/api/documents/${encodeURIComponent(documentId)}/highlights`,
    );
    const normalized = Array.isArray(rows)
      ? rows
          .map(normalizeHighlight)
          .filter((row): row is Highlight => row !== null)
      : [];
    return mergeServerWithPendingHighlights(
      documentId,
      normalized,
      pageTextLookup(pages),
    );
  } catch (cause) {
    warnAnnotationFallback("Highlights", cause);
    return readLocalHighlights(documentId);
  }
}

export async function createHighlight(
  id: string,
  payload: {
    page_number: number;
    text: string;
    color: HighlightColor;
    offsets?: Record<string, unknown>;
  },
  pageText?: string | null,
): Promise<Highlight> {
  const documentId = requireDocumentId(id);
  try {
    const row = await request<unknown>(
      `/api/documents/${encodeURIComponent(documentId)}/highlights`,
      jsonInit(payload, "POST"),
    );
    const normalized = normalizeHighlight(row);
    if (!normalized) throw new Error("The server returned an invalid highlight.");
    const resolved = resolveHighlightIntervals(
      readLocalHighlights(documentId),
      normalized,
      pageText,
    );
    writeLocalHighlights(documentId, resolved.highlights);
    return resolved.applied;
  } catch (cause) {
    warnAnnotationFallback("Saving a highlight", cause);
    const local: Highlight = {
      id: createLocalAnnotationId("highlight"),
      document_id: documentId,
      page_number: Math.max(Math.trunc(payload.page_number) || 1, 1),
      text: payload.text,
      color: isHighlightColor(payload.color) ? payload.color : "yellow",
      offsets: payload.offsets ?? {},
      created_at: new Date().toISOString(),
    };
    const resolved = resolveHighlightIntervals(
      readLocalHighlights(documentId),
      local,
      pageText,
    );
    writeLocalHighlights(documentId, resolved.highlights);
    return resolved.applied;
  }
}

export async function eraseHighlight(
  id: string,
  payload: {
    page_number: number;
    start_offset: number;
    end_offset: number;
  },
  pageText?: string | null,
): Promise<Highlight[]> {
  const documentId = requireDocumentId(id);
  const eraseLocal = (): Highlight[] => {
    const rows = eraseHighlightIntervals(readLocalHighlights(documentId), {
      pageNumber: payload.page_number,
      start: payload.start_offset,
      end: payload.end_offset,
      pageText,
    });
    writeLocalHighlights(documentId, rows);
    return rows;
  };
  try {
    const response = await request<unknown[]>(
      `/api/documents/${encodeURIComponent(documentId)}/highlights/erase`,
      jsonInit(payload, "POST"),
    );
    const normalized = Array.isArray(response)
      ? response
          .map(normalizeHighlight)
          .filter((row): row is Highlight => row !== null)
      : [];
    return mergeServerWithPendingHighlights(
      documentId,
      normalized,
      pageText != null
        ? (pageNumber) =>
            Number(pageNumber) === Number(payload.page_number)
              ? pageText
              : null
        : undefined,
    );
  } catch (cause) {
    warnAnnotationFallback("Clearing a highlight", cause);
    return eraseLocal();
  }
}

export async function deleteHighlight(
  id: string,
  highlightId: string,
): Promise<void> {
  const documentId = requireDocumentId(id);
  const removeLocal = () => {
    writeLocalHighlights(
      documentId,
      readLocalHighlights(documentId).filter((row) => row.id !== highlightId),
    );
  };
  try {
    await request<void>(
      `/api/documents/${encodeURIComponent(documentId)}/highlights/${encodeURIComponent(highlightId)}`,
      { method: "DELETE" },
    );
    removeLocal();
  } catch (cause) {
    warnAnnotationFallback("Deleting a highlight", cause);
    removeLocal();
  }
}

export async function listBookmarks(id: string): Promise<Bookmark[]> {
  const documentId = requireDocumentId(id);
  try {
    const rows = await request<unknown[]>(
      `/api/documents/${encodeURIComponent(documentId)}/bookmarks`,
    );
    const normalized = Array.isArray(rows)
      ? rows
          .map(normalizeBookmark)
          .filter((row): row is Bookmark => row !== null)
      : [];
    return mergeServerWithPendingBookmarks(documentId, normalized);
  } catch (cause) {
    warnAnnotationFallback("Bookmarks", cause);
    return readLocalBookmarks(documentId);
  }
}

export async function createBookmark(
  id: string,
  payload: { page_number: number; label?: string },
): Promise<Bookmark> {
  const documentId = requireDocumentId(id);
  const pageNumber = Math.max(Math.trunc(payload.page_number) || 1, 1);
  try {
    const row = await request<unknown>(
      `/api/documents/${encodeURIComponent(documentId)}/bookmarks`,
      jsonInit(payload, "POST"),
    );
    const normalized = normalizeBookmark(row);
    if (!normalized) throw new Error("The server returned an invalid bookmark.");
    const localRows = readLocalBookmarks(documentId).filter(
      (item) => item.id !== normalized.id && item.page_number !== normalized.page_number,
    );
    writeLocalBookmarks(
      documentId,
      [...localRows, normalized].sort(
        (left, right) => left.page_number - right.page_number,
      ),
    );
    return normalized;
  } catch (cause) {
    warnAnnotationFallback("Saving a bookmark", cause);
    const existing = readLocalBookmarks(documentId).find(
      (item) => item.page_number === pageNumber,
    );
    if (existing) return existing;
    const local: Bookmark = {
      id: createLocalAnnotationId("bookmark"),
      document_id: documentId,
      page_number: pageNumber,
      label: (payload.label ?? "").trim() || `Page ${pageNumber}`,
      created_at: new Date().toISOString(),
    };
    writeLocalBookmarks(
      documentId,
      [...readLocalBookmarks(documentId), local].sort(
        (left, right) => left.page_number - right.page_number,
      ),
    );
    return local;
  }
}

export async function deleteBookmark(
  id: string,
  bookmarkId: string,
): Promise<void> {
  const documentId = requireDocumentId(id);
  const removeLocal = () => {
    writeLocalBookmarks(
      documentId,
      readLocalBookmarks(documentId).filter((row) => row.id !== bookmarkId),
    );
  };
  try {
    await request<void>(
      `/api/documents/${encodeURIComponent(documentId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
      { method: "DELETE" },
    );
    removeLocal();
  } catch (cause) {
    warnAnnotationFallback("Deleting a bookmark", cause);
    removeLocal();
  }
}

export function getRecap(id: string): Promise<Recap> {
  return request<Recap>(`/api/documents/${encodeURIComponent(id)}/recap`, {
    method: "POST",
  });
}

export function getChats(id: string): Promise<ChatMessage[]> {
  return request<ChatMessage[]>(`/api/documents/${encodeURIComponent(id)}/chats`);
}

export function sendChat(id: string, message: string): Promise<ChatReply> {
  return request<ChatReply>(
    `/api/documents/${encodeURIComponent(id)}/chat`,
    jsonInit({ message }),
  );
}

export function listVoices(): Promise<VoicePreset[]> {
  return request<VoicePreset[]>("/api/voices");
}

export async function cloneVoice(
  name: string,
  file: File,
  language = "en",
): Promise<VoiceProfile> {
  const form = new FormData();
  form.append("name", name);
  form.append("file", file);
  form.append("language", language);
  return request<VoiceProfile>("/api/voices/clone", {
    method: "POST",
    body: form,
  });
}

/** Honest cloning-readiness report; never calls the Space, never fakes success. */
export function getCloneStatus(): Promise<VoiceCloneStatus> {
  return request<VoiceCloneStatus>("/api/voices/clone/status");
}

/** Stored clone profiles the user can audition or delete. */
export function listClonedVoices(): Promise<ClonedVoice[]> {
  return request<ClonedVoice[]>("/api/voices/clone");
}

export async function deleteClonedVoice(id: string): Promise<void> {
  await request<void>(`/api/voices/clone/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// ---------------------------------------------------------------------------
// Cloud Neural TTS proxy (optional TTS_API_URL on the backend)
// ---------------------------------------------------------------------------

/** Client budget for the honest status probe; keeps mobile fallback instant. */
export const CLOUD_TTS_STATUS_TIMEOUT_MS = 3_200;
/** Client budget for one sentence of cloud audio (backend read timeout: 12s). */
export const CLOUD_TTS_SYNTH_TIMEOUT_MS = 15_000;

function cloudHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers(extra);
  for (const [name, value] of Object.entries(getRequestHeaders())) {
    headers.set(name, value);
  }
  return headers;
}

/**
 * Fetch ``GET /api/tts/status`` with a hard ~3s client timeout.
 *
 * A sleeping backend/cloud endpoint must never hold playback hostage: callers
 * treat any failure or timeout as "cloud unavailable" and use browser TTS.
 */
export async function getCloudTtsStatus(options: {
  timeoutMs?: number;
} = {}): Promise<CloudTtsStatus> {
  const timeoutMs = options.timeoutMs ?? CLOUD_TTS_STATUS_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(`${API_URL}/api/tts/status`, {
        method: "GET",
        headers: cloudHeaders(),
        cache: "no-store",
        signal: controller.signal,
      });
    } catch (cause) {
      throw new ApiError(
        `GET /api/tts/status network error: ${describeFetchError(cause)}`,
        0,
      );
    }
    if (!response.ok) {
      const detail = await readError(response);
      throw new ApiError(
        `GET /api/tts/status → HTTP ${response.status}: ${detail}`,
        response.status,
      );
    }
    let data: Partial<CloudTtsStatus> | null = null;
    try {
      data = (await response.json()) as Partial<CloudTtsStatus>;
    } catch {
      data = null;
    }
    const configured = data?.configured === true;
    const reachable = configured && data?.reachable === true;
    const provider =
      configured && data?.provider !== "none" ? "cloud_kokoro" : "none";
    const voices = Array.isArray(data?.voices)
      ? data.voices.filter((voice): voice is string => typeof voice === "string")
      : [];
    return {
      configured,
      reachable,
      provider: configured ? provider : "none",
      voices: configured ? voices : [],
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch one sentence of cloud audio from ``POST /api/tts``.
 *
 * Returns the audio ``Blob`` with an audio MIME type. Non-2xx responses
 * (including a clean 503 when the cloud endpoint is unconfigured/sleeping)
 * throw an ``ApiError`` carrying the HTTP status so callers can immediately
 * mark cloud unavailable and fall back to ``window.speechSynthesis``.
 */
export async function synthesizeCloudTts(
  body: CloudTtsRequest,
  options: { timeoutMs?: number } = {},
): Promise<Blob> {
  const timeoutMs = options.timeoutMs ?? CLOUD_TTS_SYNTH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(`${API_URL}/api/tts`, {
        method: "POST",
        headers: cloudHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (cause) {
      throw new ApiError(
        `POST /api/tts network error: ${describeFetchError(cause)}`,
        0,
      );
    }
    if (!response.ok) {
      const detail = await readError(response);
      throw new ApiError(
        `POST /api/tts → HTTP ${response.status}: ${detail}`,
        response.status,
      );
    }
    let blob: Blob;
    try {
      blob = await response.blob();
    } catch (cause) {
      throw new ApiError(
        `POST /api/tts could not read audio: ${describeFetchError(cause)}`,
        response.status,
      );
    }
    if (!blob || blob.size === 0) {
      throw new ApiError("POST /api/tts returned empty audio.", 503);
    }
    const headerType = (response.headers.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const blobType = blob.type.split(";")[0].trim().toLowerCase();
    const type = headerType.startsWith("audio/")
      ? headerType
      : blobType.startsWith("audio/")
        ? blobType
        : "";
    if (!type && headerType && headerType !== "application/octet-stream") {
      throw new ApiError(
        `POST /api/tts returned ${headerType} instead of audio.`,
        503,
      );
    }
    const resolvedType = type || "audio/mpeg";
    return blob.type === resolvedType
      ? blob
      : blob.slice(0, blob.size, resolvedType);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Usage analytics (active/passive heartbeats, dashboard, statistics, books)
// ---------------------------------------------------------------------------
function usageNumber(value: unknown): number {
  return firstNumber(value) ?? 0;
}

function usageMode(value: unknown): UsageMode {
  return value === "passive" ? "passive" : "active";
}

function normalizeUsageSession(value: unknown): UsageSession {
  const row = asRecord(value) ?? {};
  return {
    id: firstString(row.id) ?? "",
    document_id: firstString(row.document_id) ?? null,
    mode: usageMode(row.mode),
    seconds: usageNumber(row.seconds),
    words_processed: usageNumber(row.words_processed),
    recorded_at: firstString(row.recorded_at) ?? "",
  };
}

function normalizeInputStats(value: unknown): InputStats {
  const row = asRecord(value) ?? {};
  return {
    documents: usageNumber(row.documents),
    words: usageNumber(row.words),
  };
}

function normalizeHighlightBook(value: unknown): HighlightBook | null {
  const row = asRecord(value);
  if (!row) return null;
  const documentId = firstString(row.document_id);
  if (!documentId) return null;
  return {
    document_id: documentId,
    title: firstString(row.title) ?? "Untitled document",
    total_seconds: usageNumber(row.total_seconds),
    active_seconds: usageNumber(row.active_seconds),
    passive_seconds: usageNumber(row.passive_seconds),
  };
}

function normalizeUsageBreakdown(value: unknown): UsageBreakdown {
  const row = asRecord(value) ?? {};
  return {
    active_seconds: usageNumber(row.active_seconds),
    passive_seconds: usageNumber(row.passive_seconds),
    total_seconds: usageNumber(row.total_seconds),
    active_words: usageNumber(row.active_words),
    passive_words: usageNumber(row.passive_words),
    active_percent: usageNumber(row.active_percent),
    passive_percent: usageNumber(row.passive_percent),
  };
}

function normalizeBookUsageStats(value: unknown): BookUsageStats | null {
  const row = asRecord(value);
  if (!row) return null;
  const documentId = firstString(row.document_id);
  if (!documentId) return null;
  return {
    document_id: documentId,
    title: firstString(row.title) ?? "Untitled document",
    active_seconds: usageNumber(row.active_seconds),
    passive_seconds: usageNumber(row.passive_seconds),
    total_seconds: usageNumber(row.total_seconds),
    active_words: usageNumber(row.active_words),
    passive_words: usageNumber(row.passive_words),
  };
}

export async function recordUsageSession(
  payload: UsageSessionInput,
): Promise<UsageSession> {
  const result = await request<unknown>(
    "/api/usage/sessions",
    jsonInit(payload),
  );
  return normalizeUsageSession(result);
}

export async function getUsageDashboard(
  tzOffsetMinutes = 0,
): Promise<UsageDashboard> {
  const query = new URLSearchParams({
    tz_offset_minutes: String(Math.round(tzOffsetMinutes) || 0),
  });
  const payload = await request<unknown>(`/api/usage/dashboard?${query}`);
  const root = asRecord(payload) ?? {};
  const todayInput = asRecord(root.today_input) ?? {};
  return {
    today_input: {
      today: normalizeInputStats(todayInput.today),
      previous: normalizeInputStats(todayInput.previous),
    } satisfies InputComparison,
    highlight_of_week: normalizeHighlightBook(root.highlight_of_week),
  };
}

export async function getUsageStatistics(
  tzOffsetMinutes = 0,
): Promise<UsageStatistics> {
  const query = new URLSearchParams({
    tz_offset_minutes: String(Math.round(tzOffsetMinutes) || 0),
  });
  const payload = await request<unknown>(`/api/usage/statistics?${query}`);
  const root = asRecord(payload) ?? {};
  const rawBooks = Array.isArray(root.books) ? root.books : [];
  const books = rawBooks
    .map(normalizeBookUsageStats)
    .filter((book): book is BookUsageStats => book !== null);
  return {
    daily: normalizeUsageBreakdown(root.daily),
    weekly: normalizeUsageBreakdown(root.weekly),
    monthly: normalizeUsageBreakdown(root.monthly),
    yearly: normalizeUsageBreakdown(root.yearly),
    books,
  };
}

export async function getBookUsageStats(
  id: string,
): Promise<BookUsageStats> {
  const documentId = requireDocumentId(id);
  const payload = await request<unknown>(
    `/api/usage/books/${encodeURIComponent(documentId)}`,
  );
  const stats = normalizeBookUsageStats(payload);
  if (!stats) {
    throw new ApiError("The book statistics response was unreadable.", 502);
  }
  return stats;
}

function normalizeSupportReportResponse(
  value: unknown,
): SupportReportResponse {
  const row = asRecord(value) ?? {};
  const delivery =
    row.delivery === "resend" || row.delivery === "smtp"
      ? row.delivery
      : "mailto";
  const mailtoUrl = firstString(row.mailto_url) ?? null;
  return {
    delivered: row.delivered === true,
    delivery,
    message:
      firstString(row.message) ??
      (row.delivered === true
        ? "Your report was sent."
        : "Use the email fallback to send your report."),
    mailto_url: mailtoUrl,
  };
}

export async function submitSupportReport(
  input: SupportReportInput,
): Promise<SupportReportResponse> {
  const payload = await request<unknown>(
    "/api/support/report",
    jsonInit(input),
  );
  return normalizeSupportReportResponse(payload);
}
