import type {
  ArticleResponse,
  ChatMessage,
  ChatReply,
  DocumentDetail,
  DocumentSummary,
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
  const response = await fetch(`${API_URL}${path}`, init);
  if (!response.ok) {
    throw new ApiError(await readError(response), response.status);
  }
  if (response.status === 204 || response.headers.get("content-length") === "0") {
    return undefined as T;
  }
  return (await response.json()) as T;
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

export function getDocument(id: string): Promise<DocumentDetail> {
  return request<DocumentDetail>(`/api/documents/${encodeURIComponent(id)}`);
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
  return request<UploadResponse>("/api/documents/upload", {
    method: "POST",
    body: form,
  });
}

export function ingestUrl(url: string): Promise<ArticleResponse> {
  return request<ArticleResponse>("/api/documents/url", jsonInit({ url }));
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
