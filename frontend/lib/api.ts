import type {
  ArticleResponse,
  ChatMessage,
  ChatReply,
  DocumentDetail,
  DocumentSummary,
  PageText,
  Progress,
  Recap,
  UploadResponse,
  VoicePreset,
  VoiceProfile,
} from "./types";

export const API_URL = (
  process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000"
).replace(/\/$/, "");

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
    pages.push({ page, text });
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

function normalizeProgress(value: unknown): Progress | null {
  const row = asRecord(value);
  if (!row) return null;
  return {
    document_id: firstString(row.document_id) ?? "",
    current_page: firstNumber(row.current_page) ?? 1,
    current_paragraph: firstNumber(row.current_paragraph) ?? 0,
    updated_at: firstString(row.updated_at) ?? null,
  };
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
    created_at: firstString(nested.created_at, root.created_at) ?? null,
    pages,
    progress: normalizeProgress(root.progress ?? nested.progress),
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

  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, init);
  } catch (cause) {
    // A rejected fetch() is a transport problem, never a server response.
    console.error(`[shaberu] ${method} ${path} network error`, cause);
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new ApiError(
      `Could not reach the Shaberu API at ${API_URL}. ${detail}`,
      0,
    );
  }

  if (!response.ok) {
    const detail = await readError(response);
    console.error(`[shaberu] ${method} ${path} failed with ${response.status}`, detail);
    throw new ApiError(detail, response.status);
  }

  if (response.status === 204 || response.headers.get("content-length") === "0") {
    return undefined as T;
  }

  try {
    return (await response.json()) as T;
  } catch (cause) {
    console.error(`[shaberu] ${method} ${path} returned invalid JSON`, cause);
    throw new ApiError(
      `The server returned an unreadable response (HTTP ${response.status}).`,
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

export function listDocuments(): Promise<DocumentSummary[]> {
  return request<DocumentSummary[]>("/api/documents");
}

export async function getDocument(id: string): Promise<DocumentDetail> {
  const payload = await request<unknown>(`/api/documents/${encodeURIComponent(id)}`);
  const document = normalizeDocumentDetail(payload, id);
  if (document.pages.length === 0) {
    console.warn(
      `[shaberu] document ${id} returned no pages; the reader will show an empty state`,
    );
  }
  return document;
}

export function updateProgress(
  id: string,
  currentPage: number,
  currentParagraph = 0,
): Promise<unknown> {
  return request(`/api/documents/${encodeURIComponent(id)}/progress`, {
    ...jsonInit({ current_page: currentPage, current_paragraph: currentParagraph }, "PUT"),
  });
}

export async function uploadDocument(file: File): Promise<UploadResponse> {
  const form = new FormData();
  form.append("file", file);
  const payload = await request<unknown>("/api/documents/upload", {
    method: "POST",
    body: form,
  });
  return normalizeUploadResponse(payload);
}

export async function ingestUrl(url: string): Promise<ArticleResponse> {
  const payload = await request<unknown>("/api/documents/url", jsonInit({ url }));
  return normalizeArticleResponse(payload);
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

export async function synthesizeSpeech(
  text: string,
  voiceId: string,
  options?: { rate?: string; pitch?: string },
): Promise<Blob> {
  const body: Record<string, string> = { text, voice_id: voiceId };
  if (options?.rate) body.rate = options.rate;
  if (options?.pitch) body.pitch = options.pitch;
  const response = await fetch(`${API_URL}/api/tts/speak`, {
    ...jsonInit(body),
  });
  if (!response.ok) {
    throw new ApiError(await readError(response), response.status);
  }
  return response.blob();
}
