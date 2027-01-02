export type SourceType = "pdf" | "txt" | "url" | "docx" | "image";

export type SemanticBlockType =
  | "heading"
  | "paragraph"
  | "unordered_list"
  | "ordered_list"
  | "blockquote"
  | "table"
  | "header"
  | "footer"
  | "footnote"
  | "formula"
  | "citation";

export interface SemanticBlock {
  block_type: SemanticBlockType | string;
  text: string;
  level?: number;
  rows?: string[][];
  html?: string;
  markdown?: string;
  source?: string;
}

export interface PageText {
  page: number;
  text: string;
  /** Legacy/alternate API field normalised into ``text`` on read. */
  content?: string | null;
  /** Batch 18: which engine produced this page's text (null = native). */
  ocr_source?: "none" | "tesseract" | string | null;
  /** Batch 18: traineddata language code for the OCR text. */
  ocr_language?: string | null;
  /** Batch 18: average OCR confidence, 0..1. */
  ocr_confidence?: number | null;
  /**
   * Batch 18: compact normalized OCR boxes `{ l: [[text,x,y,w,h]], w: [...] }`
   * (0..1 ratios) used by the Document View highlight overlay.
   */
  ocr_boxes?: {
    l?: Array<[string, number, number, number, number]>;
    w?: Array<[string, number, number, number, number]>;
  } | null;
  /** Structured semantic blocks with block_type tags. */
  blocks?: SemanticBlock[];
  /** Clean formatted HTML built from the semantic blocks. */
  clean_html?: string;
  /** Markdown rendering of the page blocks. */
  markdown?: string;
}

export interface TocEntry {
  title: string;
  page: number;
  level: number;
}

export interface DocumentSummary {
  id: string;
  /** Legacy alias emitted by older caches; normalized into ``id`` on read. */
  document_id?: string | null;
  title: string;
  source_type: SourceType | string;
  source_url: string | null;
  total_pages: number;
  word_count?: number;
  created_at: string | null;
  updated_at?: string | null;
  last_opened_at?: string | null;
  /** Rendered page-1 WebP cover when the server has one stored. */
  cover_url?: string | null;
  /** Object path of the original PDF inside the private Storage bucket. */
  storage_path?: string | null;
  /** Whether the original PDF bytes are expected in persistent Storage. */
  file_available?: boolean;
  /**
   * First heading of a .docx/.md upload (Heading 1 / `#`), captured at import
   * time for the compact library tile. Falls back to the title when absent.
   */
  first_heading?: string | null;
}

/** Result of re-attaching a replacement PDF to an existing document id. */
export interface RestorePdfResponse {
  document_id: string;
  storage_path: string | null;
  file_available: boolean;
  pdf_url: string | null;
}

export interface Progress {
  document_id: string;
  current_page: number;
  current_paragraph: number;
  /** 0-based index of the sentence inside ``current_page``. */
  sentence_index: number;
  updated_at: string | null;
}

export interface DocumentDetail extends DocumentSummary {
  pages: PageText[];
  progress: Progress | null;
  /** Retrieval URL for the original PDF (signed Storage URL or API proxy). */
  pdf_url?: string | null;
  /** Embedded PDF outline; empty for text/URL documents. */
  toc?: TocEntry[];
}

export interface UploadResponse {
  filename: string;
  kind: string;
  page_count: number;
  pages: PageText[];
  text: string;
  char_count: number;
  document_id: string | null;
  persisted: boolean;
  /** First heading block text (DOCX Heading 1 / Markdown `#`), when present. */
  first_heading?: string | null;
  /** Background enhancement state; page 1 is readable regardless. */
  processing_status?: "ready" | "enhancing" | null;
}

export interface ArticleResponse {
  url: string;
  title: string;
  authors: string[];
  text: string;
  char_count: number;
  document_id: string | null;
  persisted: boolean;
}

export interface TextIngestResponse {
  document_id: string | null;
  persisted: boolean;
  title: string;
  word_count: number;
  char_count: number;
}

export interface ChatMessage {
  id: string;
  document_id: string;
  role: "system" | "user" | "assistant";
  content: string;
  created_at: string | null;
}

export interface ChatReply {
  document_id: string;
  answer: string;
  citations: number[];
  provider: string;
  model: string;
}

export interface Recap {
  document_id: string;
  from_page: number;
  to_page: number;
  markdown: string;
  narration: string;
  provider: string;
  model: string;
}

export type VoiceKokoroSupport = "full" | "device";

/**
 * A curated, copyright-clean Shaberu voice.
 *
 * `voice_id` is the underlying engine voice: a Kokoro-82M voice id
 * (Apache-2.0) for `engine: "kokoro"`, or a BCP-47 locale for on-device Web
 * Speech presets.
 */
export interface VoicePreset {
  id: string;
  name: string;
  language: string;
  gender: string;
  voice_id: string;
  description: string;
  engine: string;
  category?: string;
  /** Style badge shown in the voice picker, e.g. "Warm". */
  style?: string;
  /** License tag shown in the voice picker, e.g. "Apache-2.0". */
  license?: string;
  /** Whether in-browser Kokoro-82M can narrate this locale directly. */
  kokoro_support?: VoiceKokoroSupport;
  /** Locales tried on the native Web Speech engine as a fallback. */
  web_speech_locales?: string[];
}

export interface VoiceProfile {
  id: string;
  name: string;
  engine: string;
  voice_id: string;
  language: string;
  sample_url: string;
  preview_url: string;
}

/** Honest backend report of zero-shot cloning readiness (never faked). */
export interface VoiceCloneStatus {
  configured: boolean;
  space: string | null;
  api_name: string;
  storage_bucket: string;
  message: string;
}

/** Honest backend report for the optional Cloud Neural TTS proxy. */
export interface CloudTtsStatus {
  /** True only when the backend has ``TTS_API_URL`` configured. */
  configured: boolean;
  /** True only when the remote TTS endpoint answered the bounded probe. */
  reachable: boolean;
  provider: "cloud_kokoro" | "none";
  /** Real Kokoro-82M voice ids the endpoint can narrate. */
  voices: string[];
}

/** Body for ``POST /api/tts`` (one sentence or short passage). */
export interface CloudTtsRequest {
  text: string;
  voice_id: string;
  speed: number;
}

/** A stored clone profile returned by ``GET /api/voices/clone``. */
export interface ClonedVoice {
  id: string;
  name: string;
  engine: string;
  voice_id: string;
  language: string;
  sample_url: string | null;
}

export interface WordBoundary {
  text: string;
  /** Word start in milliseconds from the beginning of the audio clip. */
  offset_ms: number;
  duration_ms: number;
}

export interface Passage {
  page_number: number;
  chunk_text: string;
  similarity: number;
}

export type HighlightColor = "yellow" | "blue" | "green" | "pink" | "purple";

export interface Highlight {
  id: string;
  document_id: string;
  page_number: number;
  text: string;
  color: HighlightColor;
  offsets: Record<string, unknown>;
  created_at: string | null;
}

export interface Bookmark {
  id: string;
  document_id: string;
  page_number: number;
  label: string;
  created_at: string | null;
}

export type AutoSkipMode = "classic" | "ai";

export interface AutoSkipOverrides {
  mode: AutoSkipMode;
  skipHeaders: boolean;
  skipFooters: boolean;
  skipFootnotes: boolean;
  skipTables: boolean;
  skipFormulas: boolean;
  skipCitations: boolean;
  skipUrls: boolean;
  skipParentheses: boolean;
  skipBrackets: boolean;
  skipBraces: boolean;
  // Legacy/reader layout options kept for persisted compatibility.
  skipPageNumbers: boolean;
  skipRepeatedHeadersFooters: boolean;
  skipFrontMatter: boolean;
  frontMatterPages: number;
}

export type UsageMode = "active" | "passive";

export interface UsageSessionInput {
  document_id?: string | null;
  mode: UsageMode;
  seconds: number;
  words_processed: number;
  recorded_at?: string;
}

export interface UsageSession {
  id: string;
  document_id: string | null;
  mode: UsageMode;
  seconds: number;
  words_processed: number;
  recorded_at: string;
}

export interface InputStats {
  documents: number;
  words: number;
}

export interface InputComparison {
  today: InputStats;
  previous: InputStats;
}

export interface HighlightBook {
  document_id: string;
  title: string;
  total_seconds: number;
  active_seconds: number;
  passive_seconds: number;
}

export interface UsageDashboard {
  today_input: InputComparison;
  highlight_of_week: HighlightBook | null;
}

export interface UsageBreakdown {
  active_seconds: number;
  passive_seconds: number;
  total_seconds: number;
  active_words: number;
  passive_words: number;
  active_percent: number;
  passive_percent: number;
}

export interface BookUsageStats {
  document_id: string;
  title: string;
  active_seconds: number;
  passive_seconds: number;
  total_seconds: number;
  active_words: number;
  passive_words: number;
}

export interface UsageStatistics {
  daily: UsageBreakdown;
  weekly: UsageBreakdown;
  monthly: UsageBreakdown;
  yearly: UsageBreakdown;
  books: BookUsageStats[];
}

/**
 * `GET /health` payload. ``storage_mode`` is ``"supabase"`` when documents are
 * persisted, ``"memory"`` when the backend fell back to ephemeral RAM (Supabase
 * env vars missing/unreachable), or ``"storage_error"`` with a reason.
 */
export interface HealthStatus {
  status: string;
  storage_mode: string;
  storage_error: string | null;
}

export type SupportReportCategory = "bug" | "feature" | "audio";

export interface SupportReportInput {
  category: SupportReportCategory;
  description: string;
  email?: string | null;
  metadata?: Record<string, string>;
}

export interface SupportReportResponse {
  delivered: boolean;
  delivery: "resend" | "smtp" | "mailto";
  message: string;
  mailto_url: string | null;
}
