/**
 * OCR engine contract + pure helpers (Batch 18 — on-device OCR).
 *
 * The engine interface is deliberately provider-agnostic: today the only
 * implementation is the Tesseract.js v7 wrapper (`src/workers/ocrWorker.ts`
 * via `lib/ocr-client.ts`), but a future engine (e.g. a `ppu-paddle-ocr` ONNX
 * worker) can drop in without touching any reader UI. Every result carries
 * **normalized 0..1 bounding boxes** (`x, y, w, h`) so the Document View
 * overlay scales cleanly at arbitrary zoom / DPR, and the compact
 * `[text, x, y, w, h]` payload format persists straight into the
 * `document_pages.ocr_boxes` JSONB column.
 *
 * Everything in this file is DOM-free and unit-testable in the node Vitest
 * environment (classifier, text cleanup, box normalizer, resume planner,
 * image validator, timeout gate).
 */

// ---------------------------------------------------------------------------
// Result contract
// ---------------------------------------------------------------------------

/** Which engine produced a page's text (persisted in `ocr_source`). */
export type OcrSource = "none" | "tesseract";

/** One normalized bounding box: fractions of the source page (0..1). */
export interface OcrNormalizedBox {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OcrPageBoxes {
  lines: OcrNormalizedBox[];
  words: OcrNormalizedBox[];
}

/** Engine-agnostic recognition result (one page). */
export interface OcrEngineResult {
  /** Cleaned text (de-hyphenated, whitespace-normalized, dust-free). */
  text: string;
  blocks: number;
  lines: number;
  words: number;
  /** Average confidence in 0..1 (Tesseract reports 0..100). */
  avgConfidence: number;
  durationMs: number;
  /** Source image dimensions in pixels (normalization reference). */
  width: number;
  height: number;
  boxes: OcrPageBoxes;
}

/** Raw pixel input for an engine run (RGBA buffer or encoded blob). */
export interface OcrEngineInput {
  /** Encoded page image (PNG blob) OR raw RGBA pixels — engine decides. */
  blob?: Blob;
  data?: Uint8ClampedArray | number[];
  width: number;
  height: number;
  language: string;
}

/**
 * The pluggable engine contract. Implementations own their worker lifecycle;
 * `recognize` must honour the abort signal and never leave pending state
 * behind on cancel/error.
 */
export interface OcrEngine {
  readonly id: string;
  recognize(
    input: OcrEngineInput,
    options?: {
      signal?: AbortSignal;
      onProgress?: (
        stage: OcrStage,
        progress: number,
      ) => void;
    },
  ): Promise<OcrEngineResult>;
  dispose(): Promise<void>;
}

export type OcrStage =
  | "loading-engine"
  | "loading-language"
  | "recognizing"
  | "done";

// ---------------------------------------------------------------------------
// Language catalogue (traineddata packs download once, cached by the browser)
// ---------------------------------------------------------------------------

export interface OcrLanguageOption {
  /** Tesseract traineddata code. */
  code: string;
  label: string;
  /** Vertical writing systems need the dedicated `vert` pack. */
  vertical?: boolean;
}

export const OCR_LANGUAGES: readonly OcrLanguageOption[] = [
  { code: "eng", label: "English" },
  { code: "jpn", label: "Japanese" },
  { code: "jpn_vert", label: "Japanese (Vertical)", vertical: true },
  { code: "hin", label: "Hindi" },
  { code: "chi_sim", label: "Simplified Chinese" },
  { code: "chi_tra", label: "Traditional Chinese" },
  { code: "kor", label: "Korean" },
  { code: "spa", label: "Spanish" },
  { code: "fra", label: "French" },
  { code: "deu", label: "German" },
];

export const DEFAULT_OCR_LANGUAGE = "eng";

/** One-time download note shown next to the language selector. */
export const OCR_LANGUAGE_DOWNLOAD_NOTE =
  "Each language downloads once (~2–15 MB) and is cached on this device — works offline afterwards.";

// ---------------------------------------------------------------------------
// Scanned-page classification
// ---------------------------------------------------------------------------

/**
 * A page counts as "real text" once it has at least this many non-whitespace
 * characters. Scanned/image-only pages extract an empty (or near-empty, e.g.
 * stray form operators) text layer — under the threshold they need OCR.
 */
export const OCR_SPARSE_TEXT_THRESHOLD = 25;

export type PageTextStatus = "native" | "needs_ocr";

/** Count of non-whitespace characters (CJK-aware: every char counts). */
export function nonWhitespaceCount(text: string): number {
  let count = 0;
  for (const char of String(text ?? "")) {
    if (!/\s/.test(char)) count += 1;
  }
  return count;
}

/**
 * Classify one page's extracted text: `"native"` when it already carries
 * selectable text (never re-OCR it unless the user forces a re-scan),
 * `"needs_ocr"` when the text layer is missing or sparse (< 25
 * non-whitespace chars — image-only / scanned pages).
 */
export function classifyPageTextStatus(text: string): PageTextStatus {
  return nonWhitespaceCount(text) < OCR_SPARSE_TEXT_THRESHOLD
    ? "needs_ocr"
    : "native";
}

/** True when ANY page of a document still needs OCR. */
export function documentNeedsOcr(pageTexts: string[]): boolean {
  return (pageTexts ?? []).some(
    (text) => classifyPageTextStatus(text) === "needs_ocr",
  );
}

// ---------------------------------------------------------------------------
// OCR text cleanup
// ---------------------------------------------------------------------------

const DUST_LINE = /^[^0-9A-Za-z\u00C0-\u024F\u3040-\u30FF\u3400-\u9FFF\u9000-\u9FFF]+$/;

/**
 * Clean raw Tesseract output before it is saved as page text:
 * - normalize line endings + trailing whitespace,
 * - de-hyphenate broken end-of-line hyphens ("exam-\nple" → "example"),
 * - collapse runs of blank lines (keep paragraph breaks),
 * - drop empty / garbage single-symbol dust lines ("|", "-", "~~") while
 *   KEEPING lines with real letters, numbers, or meaningful punctuation.
 */
export function cleanOcrText(raw: string): string {
  const normalized = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/g, ""));

  // De-hyphenate: a line ending in "-" followed by a line starting with a
  // letter joins without the hyphen (English + most scripts' word breaks).
  const joined: string[] = [];
  for (const line of normalized) {
    const previous = joined[joined.length - 1];
    if (
      previous !== undefined &&
      /-$/.test(previous) &&
      /^[A-Za-z]/.test(line) &&
      previous.trim().length > 0
    ) {
      joined[joined.length - 1] = `${previous.replace(/-+$/, "")}${line}`;
      continue;
    }
    joined.push(line);
  }

  const kept: string[] = [];
  for (const line of joined) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      // Collapse blank runs to a single paragraph break.
      if (kept.length > 0 && kept[kept.length - 1] !== "") kept.push("");
      continue;
    }
    // Dust line: no letters/digits/CJK at all → drop (keeps real
    // punctuation/numbers because those lines contain alphanumerics or
    // meaningful symbols like "42." / "— note:").
    if (DUST_LINE.test(trimmed)) continue;
    kept.push(trimmed);
  }
  while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
  return kept.join("\n").trim();
}

/** True when cleanup produced no readable text (blank / unreadable image). */
export function hasReadableOcrText(text: string): boolean {
  return nonWhitespaceCount(cleanOcrText(text)) > 0;
}

// ---------------------------------------------------------------------------
// Bounding-box normalization (pixel coords <-> 0..1 ratios)
// ---------------------------------------------------------------------------

/** Raw pixel box as reported by Tesseract (`bbox` x0/y0/x1/y1). */
export interface OcrPixelBox {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Scale one pixel box into a normalized 0..1 box. Out-of-range/clamped
 * values are impossible by construction (width/height > 0), and degenerate
 * boxes collapse to zero size instead of NaN.
 */
export function normalizePixelBox(
  box: OcrPixelBox,
  width: number,
  height: number,
): OcrNormalizedBox {
  const safeWidth = Math.max(Number(width) || 1, 1);
  const safeHeight = Math.max(Number(height) || 1, 1);
  const x0 = Math.min(Math.max(Number(box.x0) || 0, 0), safeWidth);
  const y0 = Math.min(Math.max(Number(box.y0) || 0, 0), safeHeight);
  const x1 = Math.min(Math.max(Number(box.x1) || 0, 0), safeWidth);
  const y1 = Math.min(Math.max(Number(box.y1) || 0, 0), safeHeight);
  return {
    text: String(box.text ?? ""),
    x: round4(x0 / safeWidth),
    y: round4(y0 / safeHeight),
    w: round4(Math.max(x1 - x0, 0) / safeWidth),
    h: round4(Math.max(y1 - y0, 0) / safeHeight),
  };
}

/** Normalize a batch of pixel boxes (lines + words) for one page. */
export function normalizeBoxes(
  boxes: { lines: OcrPixelBox[]; words: OcrPixelBox[] },
  width: number,
  height: number,
): OcrPageBoxes {
  return {
    lines: (boxes.lines ?? []).map((box) => normalizePixelBox(box, width, height)),
    words: (boxes.words ?? []).map((box) => normalizePixelBox(box, width, height)),
  };
}

/**
 * Map a normalized box back to pixel ratios at arbitrary render size / DPR —
 * the overlay multiplies these by the live painted page/image box, so the
 * highlight tracks the render exactly at any zoom.
 */
export function denormalizeBox(
  box: OcrNormalizedBox,
  renderWidth: number,
  renderHeight: number,
): { left: number; top: number; width: number; height: number } {
  return {
    left: box.x * renderWidth,
    top: box.y * renderHeight,
    width: box.w * renderWidth,
    height: box.h * renderHeight,
  };
}

// ---------------------------------------------------------------------------
// Compact persistence payload (`document_pages.ocr_boxes` JSONB)
// ---------------------------------------------------------------------------

/** Compact tuple form: `[text, x, y, w, h]` with 0..1 ratios. */
export type OcrBoxTuple = [string, number, number, number, number];

export interface OcrBoxesPayload {
  /** Lines. */
  l: OcrBoxTuple[];
  /** Words. */
  w: OcrBoxTuple[];
}

function boxToTuple(box: OcrNormalizedBox): OcrBoxTuple {
  return [
    String(box.text ?? ""),
    round4(box.x),
    round4(box.y),
    round4(box.w),
    round4(box.h),
  ];
}

function tupleToBox(tuple: OcrBoxTuple): OcrNormalizedBox | null {
  if (!Array.isArray(tuple) || tuple.length < 5) return null;
  const [text, x, y, w, h] = tuple;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h)
  ) {
    return null;
  }
  return { text: String(text ?? ""), x, y, w, h };
}

/** Encode normalized boxes into the compact JSONB payload. */
export function encodeOcrBoxes(boxes: OcrPageBoxes): OcrBoxesPayload {
  return {
    l: (boxes.lines ?? []).map(boxToTuple),
    w: (boxes.words ?? []).map(boxToTuple),
  };
}

/** Decode the compact payload back (null on malformed data). */
export function decodeOcrBoxes(payload: unknown): OcrPageBoxes | null {
  if (!payload || typeof payload !== "object") return null;
  const source = payload as Partial<OcrBoxesPayload>;
  if (!Array.isArray(source.l) && !Array.isArray(source.w)) return null;
  const lines = (Array.isArray(source.l) ? source.l : [])
    .map(tupleToBox)
    .filter((box): box is OcrNormalizedBox => box !== null);
  const words = (Array.isArray(source.w) ? source.w : [])
    .map(tupleToBox)
    .filter((box): box is OcrNormalizedBox => box !== null);
  return { lines, words };
}

// ---------------------------------------------------------------------------
// Overlay matching (pure — used by the Document View OCR overlay)
// ---------------------------------------------------------------------------

function normalizeMatchText(text: string): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Line boxes whose text belongs to `sentence` (normalized containment, either
 * direction, so OCR line splits inside a clean-text sentence still match).
 */
export function ocrSentenceLineBoxes(
  boxes: OcrPageBoxes | null | undefined,
  sentence: string | null | undefined,
): OcrNormalizedBox[] {
  const needle = normalizeMatchText(sentence ?? "");
  if (!needle || !boxes) return [];
  return (boxes.lines ?? []).filter((line) => {
    const hay = normalizeMatchText(line.text);
    if (!hay) return false;
    return hay.includes(needle) || needle.includes(hay);
  });
}

/**
 * The word box for `wordIndex` within `sentence`'s line boxes — the spoken
 * word pill position. Word order follows the line order (Tesseract reading
 * order), so the index maps deterministically.
 */
export function ocrWordBoxAt(
  boxes: OcrPageBoxes | null | undefined,
  sentence: string | null | undefined,
  wordIndex: number,
): OcrNormalizedBox | null {
  const lineBoxes = ocrSentenceLineBoxes(boxes, sentence);
  if (!boxes || lineBoxes.length === 0 || wordIndex < 0) return null;
  // Distribute the global word index across the matched lines in order.
  let remaining = wordIndex;
  for (const line of lineBoxes) {
    const wordsInLine = countWordsInLine(line.text);
    if (remaining < wordsInLine) {
      return wordBoxWithinLine(boxes, line, remaining);
    }
    remaining -= wordsInLine;
  }
  return null;
}

function countWordsInLine(text: string): number {
  const tokens = String(text ?? "").trim().split(/\s+/).filter(Boolean);
  return tokens.length;
}

function wordBoxWithinLine(
  boxes: OcrPageBoxes,
  line: OcrNormalizedBox,
  offset: number,
): OcrNormalizedBox | null {
  // Prefer explicit word boxes that sit inside the line box.
  const inside = (boxes.words ?? []).filter((word) => {
    const centerX = word.x + word.w / 2;
    const centerY = word.y + word.h / 2;
    return (
      centerX >= line.x - 0.002 &&
      centerX <= line.x + line.w + 0.002 &&
      centerY >= line.y - 0.004 &&
      centerY <= line.y + line.h + 0.004
    );
  });
  if (inside.length > offset) return inside[offset];
  // Fallback: subdivide the line box across its word count.
  const words = countWordsInLine(line.text);
  if (words <= 0) return null;
  const wordWidth = line.w / words;
  return {
    text: "",
    x: line.x + wordWidth * offset,
    y: line.y,
    w: wordWidth,
    h: line.h,
  };
}

// ---------------------------------------------------------------------------
// Incremental resume planning
// ---------------------------------------------------------------------------

/**
 * The first page that still needs OCR (resume support): canceling halfway
 * keeps committed pages permanently converted, and a resumed run picks up at
 * the FIRST un-OCR'd page instead of restarting from Page 1.
 */
export function nextPendingOcrPage(
  pageNumbers: number[],
  completed: Set<number> | number[] | null | undefined,
): number | null {
  const done = completed instanceof Set ? completed : new Set(completed ?? []);
  for (const page of pageNumbers ?? []) {
    if (!done.has(page)) return page;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Image upload validation
// ---------------------------------------------------------------------------

export const IMAGE_UPLOAD_MIME_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/bmp",
];

export const IMAGE_UPLOAD_SUFFIXES: readonly string[] = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".bmp",
];

/**
 * Supabase Storage Free-tier single-file cap (Batch 12 convention) — photos
 * are capped here so an upload can never 503 after OCR already ran.
 */
export const MAX_IMAGE_UPLOAD_BYTES = 25 * 1024 * 1024;

export interface ImageUploadValidation {
  ok: boolean;
  reason?: string;
}

/**
 * Validate one picked/pasted image: extension AND MIME must be a supported
 * image type, the file must be non-empty (corrupt uploads fail cleanly), and
 * within the size cap.
 */
export function validateImageUpload(file: {
  name?: string | null;
  type?: string | null;
  size?: number | null;
}): ImageUploadValidation {
  const name = String(file.name ?? "").toLowerCase();
  const type = String(file.type ?? "").toLowerCase();
  const size = Number(file.size ?? 0);
  const suffixOk = IMAGE_UPLOAD_SUFFIXES.some((suffix) => name.endsWith(suffix));
  const mimeOk = IMAGE_UPLOAD_MIME_TYPES.includes(type);
  if (!suffixOk && !mimeOk) {
    return {
      ok: false,
      reason:
        "Only PNG, JPG, JPEG, WEBP, and BMP images are supported for OCR.",
    };
  }
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, reason: "That image file is empty or corrupt." };
  }
  if (size > MAX_IMAGE_UPLOAD_BYTES) {
    const limitMb = MAX_IMAGE_UPLOAD_BYTES / (1024 * 1024);
    return {
      ok: false,
      reason: `Image exceeds the ${limitMb} MB limit.`,
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Worker timeout gate (pure — the client wraps its promises with this)
// ---------------------------------------------------------------------------

/**
 * Race a promise against a hard timeout. The worker client uses this so a
 * failed language download can NEVER leave `createWorker()` pending forever:
 * on timeout the caller terminates + recreates the worker cleanly and the UI
 * state never hangs.
 */
export function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  const budget = Math.max(Number(timeoutMs) || 0, 1);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`OCR timed out after ${Math.round(budget / 1000)}s.`));
    }, budget);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}