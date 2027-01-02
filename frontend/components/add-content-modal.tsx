"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";

import {
  BookIcon,
  CheckIcon,
  LinkIcon,
  PlusIcon,
  ScanTextIcon,
  UploadIcon,
  XIcon,
} from "@/components/icons";
import { PrepareChapterModal } from "@/components/prepare-chapter-modal";
import {
  createImageDocument,
  errorMessage,
  ingestText,
  ingestUrl,
  uploadDocument,
  type ImageDocumentPageInput,
} from "@/lib/api";
import { savePdfBlob } from "@/lib/pdf-blob-cache";
import {
  DEFAULT_OCR_LANGUAGE,
  OCR_LANGUAGES,
  OCR_LANGUAGE_DOWNLOAD_NOTE,
  encodeOcrBoxes,
  hasReadableOcrText,
  validateImageUpload,
} from "@/lib/ocr-engine";
import { createOcrClient } from "@/lib/ocr-client";
import { preprocessImage } from "@/lib/ocr-image";
import {
  cachePageImage,
  readOcrLanguagePreference,
  writeOcrLanguagePreference,
} from "@/lib/ocr-store";
import type { DocumentSummary } from "@/lib/types";

type Mode = "pdf" | "document" | "url" | "paste" | "images";
type FormatMode = "classic" | "ai";

/** Mirrors the backend's per-document page cap. */
const MAX_IMAGE_FILES = 60;

const STAGES = [
  "Uploading...",
  "Extracting text...",
  "Formatting blocks...",
  "Generating cover...",
] as const;

interface AddContentModalProps {
  open: boolean;
  onClose: () => void;
  onAdded: (message: string, document?: DocumentSummary) => void;
}

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

const MODES: Array<{
  id: Mode;
  label: string;
  hint: string;
  icon: typeof BookIcon;
}> = [
  { id: "pdf", label: "Upload PDF", hint: "Books and long reads", icon: BookIcon },
  { id: "document", label: "Upload document", hint: ".docx · .txt · .md", icon: UploadIcon },
  { id: "url", label: "Article URL", hint: "Clean web text", icon: LinkIcon },
  { id: "paste", label: "Paste text", hint: "Notes and snippets", icon: PlusIcon },
  {
    id: "images",
    label: "Photos / scans",
    hint: "OCR on this device",
    icon: ScanTextIcon,
  },
];

/**
 * Confirm button that morphs into the inline staged progress bar. The fill is
 * a scaled transform; stage labels swap without re-mounting the button.
 */
function ConfirmProgressButton({
  label,
  disabled,
  busy,
  stageIndex,
  complete,
  submit = false,
  onSubmit,
}: {
  label: string;
  disabled?: boolean;
  busy: boolean;
  stageIndex: number;
  complete: boolean;
  submit?: boolean;
  onSubmit?: () => void;
}) {
  const stageLabel = complete
    ? "Added!"
    : busy
      ? STAGES[Math.min(stageIndex, STAGES.length - 1)]
      : label;
  const fill = complete ? 1 : busy ? Math.min((stageIndex + 1) / STAGES.length, 0.92) : 0;

  return (
    <button
      type={submit ? "submit" : "button"}
      className={`add-confirm-button ${busy ? "is-busy" : ""} ${complete ? "is-complete" : ""}`.trim()}
      disabled={disabled || busy}
      data-add-stage={complete ? "added" : busy ? String(stageIndex) : "idle"}
      onClick={onSubmit}
    >
      <span
        className="add-confirm-fill"
        style={{ transform: `scaleX(${fill})` }}
        aria-hidden="true"
      />
      <span className="relative z-10 flex items-center justify-center gap-2">
        {complete ? (
          <CheckIcon className="h-4 w-4" />
        ) : (
          <span className="truncate">{stageLabel}</span>
        )}
      </span>
    </button>
  );
}

export function AddContentModal({ open, onClose, onAdded }: AddContentModalProps) {
  const [mode, setMode] = useState<Mode>("pdf");
  const [formatMode, setFormatMode] = useState<FormatMode>("classic");
  const [busy, setBusy] = useState(false);
  const [stageIndex, setStageIndex] = useState(0);
  const [complete, setComplete] = useState(false);
  const [pendingFinish, setPendingFinish] = useState<{
    message: string;
    document?: DocumentSummary;
  } | null>(null);
  const [prepareFromUpload, setPrepareFromUpload] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const pdfInput = useRef<HTMLInputElement | null>(null);
  const documentInput = useRef<HTMLInputElement | null>(null);
  const stageTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  // Batch 18: photos / scans mode — on-device OCR before upload.
  const [imageFiles, setImageFiles] = useState<File[]>([]);
  const [ocrLanguage, setOcrLanguage] = useState(DEFAULT_OCR_LANGUAGE);
  const [imageProgress, setImageProgress] = useState<{
    current: number;
    total: number;
    label: string;
  } | null>(null);
  const [imageDragActive, setImageDragActive] = useState(false);
  const imageInput = useRef<HTMLInputElement | null>(null);

  const clearTimers = () => {
    if (stageTimerRef.current !== null) window.clearInterval(stageTimerRef.current);
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    stageTimerRef.current = null;
    closeTimerRef.current = null;
  };

  useEffect(() => {
    if (!open) {
      clearTimers();
      setError(null);
      setBusy(false);
      setStageIndex(0);
      setComplete(false);
      setPendingFinish(null);
      setPrepareFromUpload(false);
      setSelectedFile(null);
      setImageFiles([]);
      setImageProgress(null);
      setImageDragActive(false);
      return;
    }
    // Sync the persisted OCR language once the modal opens (SSR-safe: the
    // default renders on the server, the preference hydrates here).
    setOcrLanguage(readOcrLanguagePreference());
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose, open]);

  useEffect(() => clearTimers, []);

  /**
   * Batch 18: clipboard paste (Ctrl+V) adds screenshots/photos while the
   * Photos / scans mode is open — the same validation path as the picker.
   */
  const appendImageFiles = useCallback((incoming: File[]) => {
    const accepted: File[] = [];
    const rejected: string[] = [];
    for (const file of incoming) {
      const validation = validateImageUpload(file);
      if (validation.ok) accepted.push(file);
      else {
        rejected.push(
          `${file.name || "pasted image"}: ${validation.reason ?? "unsupported"}`,
        );
      }
    }
    if (accepted.length > 0) {
      setImageFiles((current) => [...current, ...accepted].slice(0, MAX_IMAGE_FILES));
      setError(null);
    }
    if (rejected.length > 0) setError(rejected.join(" · "));
  }, []);

  useEffect(() => {
    if (!open || mode !== "images" || busy) return;
    const onPaste = (event: ClipboardEvent) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      appendImageFiles(files);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [appendImageFiles, busy, mode, open]);

  if (!open) return null;

  // Batch 17: post-upload prompt — instead of auto-closing, ask whether the
  // reader wants to prepare the chapter audio BEFORE opening (mobile-first
  // entry; cloud worker when connected, resumable local prep otherwise).
  const finish = (message: string, document?: DocumentSummary) => {
    setComplete(true);
    setPendingFinish({ message, document });
  };

  const finishClose = () => {
    const pending = pendingFinish;
    setPendingFinish(null);
    setPrepareFromUpload(false);
    setComplete(false);
    onAdded(pending?.message ?? "Added.", pending?.document);
    setUrl("");
    setTitle("");
    setText("");
    setSelectedFile(null);
    setImageFiles([]);
    onClose();
  };

  const runStaged = async (
    task: () => Promise<{ message: string; document?: DocumentSummary } | null>,
  ) => {
    setBusy(true);
    setComplete(false);
    setStageIndex(0);
    setError(null);
    stageTimerRef.current = window.setInterval(() => {
      setStageIndex((current) =>
        current >= STAGES.length - 1 ? current : current + 1,
      );
    }, 850);
    try {
      const result = await task();
      if (result) finish(result.message, result.document);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
      setStageIndex(0);
    } finally {
      if (stageTimerRef.current !== null) {
        window.clearInterval(stageTimerRef.current);
        stageTimerRef.current = null;
      }
      if (pdfInput.current) pdfInput.current.value = "";
      if (documentInput.current) documentInput.current.value = "";
    }
  };

  const submitFile = () => {
    if (!selectedFile) return;
    void runStaged(async () => {
      const result = await uploadDocument(selectedFile, formatMode);
      if (!result.persisted) {
        setError(
          "Text was extracted but storage is not configured on the server. Add Supabase credentials to save documents.",
        );
        setBusy(false);
        return null;
      }
      const isPdfUpload =
        result.kind === "pdf" ||
        selectedFile.name.toLowerCase().endsWith(".pdf") ||
        selectedFile.type === "application/pdf";
      if (isPdfUpload && result.document_id) {
        // Persist the raw PDF bytes on this device immediately so Document View
        // opens instantly (even offline / while Render is cold-starting).
        await savePdfBlob(result.document_id, selectedFile);
      }
      return {
        message: `Added “${result.filename}” — ${result.page_count} page(s).`,
        document: result.document_id
          ? {
              id: result.document_id,
              document_id: result.document_id,
              title: result.filename,
              source_type: result.kind,
              source_url: null,
              total_pages: result.page_count,
              word_count: countWords(result.text),
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              last_opened_at: null,
              cover_url: `/api/documents/${result.document_id}/cover`,
              first_heading: result.first_heading ?? null,
              file_available: isPdfUpload ? true : undefined,
            }
          : undefined,
      };
    });
  };

  const submitUrl = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const target = url.trim();
    if (!target) return;
    void runStaged(async () => {
      const article = await ingestUrl(target, formatMode);
      if (!article.persisted) {
        setError("Article extracted, but persistent storage is not configured on the server.");
        setBusy(false);
        return null;
      }
      return {
        message: `Added “${article.title || "Article"}”.`,
        document: article.document_id
          ? {
              id: article.document_id,
              document_id: article.document_id,
              title: article.title || "Untitled article",
              source_type: "url",
              source_url: article.url || null,
              total_pages: 1,
              word_count: countWords(article.text),
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              last_opened_at: null,
            }
          : undefined,
      };
    });
  };

  /**
   * Batch 18: OCR the picked photos entirely on this device (ONE Tesseract
   * worker, sequential pages), then persist the results + the ORIGINAL image
   * bytes (Batch 12 Storage pattern) as one multi-page image document.
   */
  const submitImages = () => {
    if (imageFiles.length === 0 || busy) return;
    void (async () => {
      setBusy(true);
      setComplete(false);
      setError(null);
      let client: ReturnType<typeof createOcrClient> | null = null;
      try {
        client = createOcrClient();
        const pages: ImageDocumentPageInput[] = [];
        const blankPages: number[] = [];
        for (let index = 0; index < imageFiles.length; index += 1) {
          const file = imageFiles[index];
          setImageProgress({
            current: index + 1,
            total: imageFiles.length,
            label: "Preparing photo…",
          });
          const prepared = await preprocessImage(file);
          setImageProgress({
            current: index + 1,
            total: imageFiles.length,
            label: "Recognizing…",
          });
          const result = await client.recognize({
            blob: prepared.blob,
            width: prepared.width,
            height: prepared.height,
            language: ocrLanguage,
          });
          if (!hasReadableOcrText(result.text)) blankPages.push(index + 1);
          pages.push({
            page_number: index + 1,
            text: result.text,
            boxes: encodeOcrBoxes(result.boxes),
            confidence: result.avgConfidence,
            language: ocrLanguage,
          });
        }
        if (pages.every((page) => !page.text.trim())) {
          setError(
            "No readable text detected in these images. Straighter, better-lit photos OCR best.",
          );
          setBusy(false);
          return;
        }
        writeOcrLanguagePreference(ocrLanguage);
        const firstBaseName =
          imageFiles[0].name.replace(/\.[^.]+$/, "").trim() || "Photo scan";
        const titleText =
          title.trim() ||
          (imageFiles.length === 1
            ? firstBaseName
            : `Photo scan · ${new Date().toLocaleDateString()}`);
        const created = await createImageDocument({
          title: titleText,
          pages,
          files: imageFiles,
        });
        if (!created.persisted || !created.document_id) {
          setError(
            "OCR finished, but storage is not configured on the server. Add Supabase credentials to save documents.",
          );
          setBusy(false);
          return;
        }
        // Cache the originals on this device so Document View opens instantly
        // (even offline / while the server sleeps) — Batch 12 pattern.
        for (let index = 0; index < imageFiles.length; index += 1) {
          await cachePageImage(created.document_id, index + 1, imageFiles[index]).catch(
            () => undefined,
          );
        }
        finish(
          blankPages.length > 0
            ? `Added “${titleText}” — ${created.page_count} page(s). No readable text on page${blankPages.length > 1 ? "s" : ""} ${blankPages.join(", ")}.`
            : `Added “${titleText}” — ${created.page_count} page(s), OCR'd on this device.`,
          {
            id: created.document_id,
            document_id: created.document_id,
            title: titleText,
            source_type: "image",
            source_url: null,
            total_pages: created.page_count,
            word_count: countWords(pages.map((page) => page.text).join("\n")),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            last_opened_at: null,
            cover_url: null,
            file_available: false,
          },
        );
      } catch (cause) {
        setError(errorMessage(cause));
        setBusy(false);
      } finally {
        await client?.dispose().catch(() => undefined);
        setImageProgress(null);
        if (imageInput.current) imageInput.current.value = "";
      }
    })();
  };

  const submitPaste = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!text.trim()) return;
    void runStaged(async () => {
      const result = await ingestText(
        title.trim() || "Untitled note",
        text,
        formatMode,
      );
      if (!result.persisted) {
        setError("Text parsed, but persistent storage is not configured on the server.");
        setBusy(false);
        return null;
      }
      return {
        message: `Added “${result.title}” — ${result.word_count.toLocaleString()} words.`,
        document: result.document_id
          ? {
              id: result.document_id,
              document_id: result.document_id,
              title: result.title,
              source_type: "txt",
              source_url: null,
              total_pages: 1,
              word_count: result.word_count,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              last_opened_at: null,
            }
          : undefined,
      };
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 backdrop-blur-sm sm:items-center">
      <button
        type="button"
        aria-label="Close add content"
        className="absolute inset-0 cursor-default"
        onClick={() => !busy && onClose()}
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-content-title"
        className="relative flex max-h-[90vh] w-full max-w-2xl flex-col overflow-y-auto rounded-3xl border border-line bg-black p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-[11px] uppercase tracking-[0.24em] text-accent">Add content</p>
            <h2 id="add-content-title" className="mt-2 text-xl font-semibold tracking-tight">
              What are you listening to?
            </h2>
          </div>
          <button
            type="button"
            className="rounded-full p-1 text-white/50 transition hover:text-white"
            onClick={() => !busy && onClose()}
            aria-label="Close"
          >
            <XIcon className="h-5 w-5" />
          </button>
        </div>

        {complete && pendingFinish && (
          <div
            data-post-upload-prompt=""
            className="mt-4 rounded-2xl border border-accent/40 bg-accent/10 p-4"
          >
            <p className="text-sm font-medium text-white">
              {pendingFinish.message}
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-white/60">
              Prepare the chapter audio before opening so listening starts
              instantly — on phones this runs while the app is closed once the
              cloud worker is connected, or locally with this tab open.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                data-prepare-after-upload=""
                className="btn-primary rounded-full px-4 py-2 text-xs"
                onClick={() => setPrepareFromUpload(true)}
              >
                Prepare chapter before opening
              </button>
              <button
                type="button"
                className="rounded-full border border-line px-4 py-2 text-xs text-white/70 transition hover:text-white motion-reduce:transition-none"
                onClick={finishClose}
              >
                Done
              </button>
            </div>
          </div>
        )}

        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          {MODES.map((entry) => {
            const Icon = entry.icon;
            const active = entry.id === mode;
            return (
              <button
                key={entry.id}
                type="button"
                disabled={busy}
                onClick={() => {
                  setMode(entry.id);
                  setSelectedFile(null);
                  setError(null);
                }}
                className={`flex items-center gap-3 rounded-2xl border px-4 py-3 text-left transition ${
                  active
                    ? "border-accent/60 bg-accent/10"
                    : "border-line hover:border-white/25 hover:bg-white/[0.02]"
                }`}
              >
                <Icon className={`h-5 w-5 ${active ? "text-accent" : "text-white/40"}`} />
                <span>
                  <span className="block text-sm font-medium">{entry.label}</span>
                  <span className="block text-[11px] text-white/40">{entry.hint}</span>
                </span>
              </button>
            );
          })}
        </div>

        {mode !== "images" && (
        <div className="mt-4 rounded-2xl border border-line bg-white/[0.02] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[11px] font-semibold text-white/75">
                Extraction formatting
              </p>
              <p className="mt-0.5 text-[10px] leading-relaxed text-white/40">
                {formatMode === "ai"
                  ? "Repairs line wraps, tags headings, tables, appendices and citations with AI."
                  : "Fast deterministic heading, table and margin detection on device."}
              </p>
            </div>
            <div
              className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-black/40 p-1"
              role="group"
              aria-label="Extraction formatting mode"
            >
              <button
                type="button"
                disabled={busy}
                aria-pressed={formatMode === "classic"}
                onClick={() => setFormatMode("classic")}
                className={`rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition ${
                  formatMode === "classic"
                    ? "bg-accent text-white"
                    : "text-white/55 hover:text-white"
                }`}
              >
                Classic
              </button>
              <button
                type="button"
                disabled={busy}
                aria-pressed={formatMode === "ai"}
                onClick={() => setFormatMode("ai")}
                className={`rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition ${
                  formatMode === "ai"
                    ? "bg-accent text-white"
                    : "text-white/55 hover:text-white"
                }`}
              >
                AI-Enhanced
              </button>
            </div>
          </div>
        </div>
        )}

        <div className="mt-5 rounded-2xl border border-line p-5">
          {mode === "pdf" && (
            <div className="space-y-4">
              <div>
                <p className="text-sm font-medium">Upload a PDF</p>
                <p className="mt-1 text-xs text-white/45">Text-based PDFs up to 50 MB.</p>
              </div>
              <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line px-4 py-8 text-center transition hover:border-accent/60 hover:bg-accent/5">
                <input
                  ref={pdfInput}
                  type="file"
                  accept=".pdf,application/pdf"
                  className="sr-only"
                  disabled={busy}
                  onChange={(event) => setSelectedFile(event.target.files?.[0] ?? null)}
                />
                <BookIcon className="h-5 w-5 text-accent" />
                <span className="text-sm font-medium">
                  {selectedFile ? selectedFile.name : "Choose a PDF"}
                </span>
                <span className="text-xs text-white/40">
                  {selectedFile ? "Ready to confirm" : "Parsed into pages automatically"}
                </span>
              </label>
              <ConfirmProgressButton
                label="Confirm"
                busy={busy}
                complete={complete}
                stageIndex={stageIndex}
                disabled={!selectedFile}
                onSubmit={submitFile}
              />
            </div>
          )}

          {mode === "document" && (
            <div className="space-y-4">
              <div>
                <p className="text-sm font-medium">Upload a document</p>
                <p className="mt-1 text-xs text-white/45">
                  Word (.docx), plain text (.txt), or Markdown (.md).
                </p>
              </div>
              <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line px-4 py-8 text-center transition hover:border-accent/60 hover:bg-accent/5">
                <input
                  ref={documentInput}
                  type="file"
                  accept=".docx,.txt,.md,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown"
                  className="sr-only"
                  disabled={busy}
                  onChange={(event) => setSelectedFile(event.target.files?.[0] ?? null)}
                />
                <UploadIcon className="h-5 w-5 text-accent" />
                <span className="text-sm font-medium">
                  {selectedFile ? selectedFile.name : "Choose a document"}
                </span>
                <span className="text-xs text-white/40">
                  {selectedFile ? "Ready to confirm" : "Word, text or Markdown"}
                </span>
              </label>
              <ConfirmProgressButton
                label="Confirm"
                busy={busy}
                complete={complete}
                stageIndex={stageIndex}
                disabled={!selectedFile}
                onSubmit={submitFile}
              />
            </div>
          )}

          {mode === "url" && (
            <form onSubmit={submitUrl} className="space-y-4">
              <div>
                <p className="text-sm font-medium">Paste an article URL</p>
                <p className="mt-1 text-xs text-white/45">
                  Ads, navigation and boilerplate are removed.
                </p>
              </div>
              <input
                className="input"
                placeholder="https://example.com/article"
                inputMode="url"
                value={url}
                disabled={busy}
                onChange={(event) => setUrl(event.target.value)}
              />
              <ConfirmProgressButton
                label="Confirm"
                busy={busy}
                complete={complete}
                stageIndex={stageIndex}
                disabled={!url.trim()}
                submit
              />
            </form>
          )}

          {mode === "paste" && (
            <form onSubmit={submitPaste} className="space-y-4">
              <div>
                <p className="text-sm font-medium">Paste text</p>
                <p className="mt-1 text-xs text-white/45">
                  Paste an excerpt, note, or transcript and give it a title.
                </p>
              </div>
              <input
                className="input"
                placeholder="Title"
                maxLength={300}
                value={title}
                disabled={busy}
                onChange={(event) => setTitle(event.target.value)}
              />
              <textarea
                className="input min-h-[10rem] resize-y"
                placeholder="Paste your text here…"
                value={text}
                disabled={busy}
                onChange={(event) => setText(event.target.value)}
              />
              <ConfirmProgressButton
                label="Confirm"
                busy={busy}
                complete={complete}
                stageIndex={stageIndex}
                disabled={!text.trim()}
                submit
              />
            </form>
          )}

          {mode === "images" && (
            <div className="space-y-4" data-images-mode="true">
              <div>
                <p className="text-sm font-medium">Photos, screenshots & scans</p>
                <p className="mt-1 text-xs text-white/45">
                  PNG, JPG, JPEG, WEBP or BMP — text is recognized on this
                  device, then the photos are stored permanently.
                </p>
              </div>

              <div
                onDragOver={(event) => {
                  event.preventDefault();
                  setImageDragActive(true);
                }}
                onDragLeave={() => setImageDragActive(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setImageDragActive(false);
                  appendImageFiles(Array.from(event.dataTransfer.files));
                }}
                className={`rounded-xl border border-dashed px-4 transition ${
                  imageDragActive
                    ? "border-accent bg-accent/10"
                    : "border-line hover:border-accent/60"
                }`}
              >
                <label className="flex cursor-pointer flex-col items-center justify-center gap-2 py-7 text-center">
                  <input
                    ref={imageInput}
                    type="file"
                    multiple
                    accept=".png,.jpg,.jpeg,.webp,.bmp,image/png,image/jpeg,image/webp,image/bmp"
                    className="sr-only"
                    disabled={busy}
                    onChange={(event) => {
                      appendImageFiles(Array.from(event.target.files ?? []));
                      event.target.value = "";
                    }}
                  />
                  <ScanTextIcon className="h-5 w-5 text-accent" />
                  <span className="text-sm font-medium">
                    Choose images, drop them here, or press Ctrl+V
                  </span>
                  <span className="text-xs text-white/40">
                    Multiple photos are combined, in order, into one document
                  </span>
                </label>
              </div>

              {imageFiles.length > 0 && (
                <ul className="space-y-1.5" data-image-file-list="true">
                  {imageFiles.map((file, index) => (
                    <li
                      key={`${file.name}-${file.size}-${index}`}
                      className="flex items-center gap-2 rounded-lg border border-line bg-black/30 px-3 py-2"
                    >
                      <span className="font-mono text-[10px] text-white/40">
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-xs">
                        {file.name}
                      </span>
                      <span className="shrink-0 text-[10px] text-white/40">
                        {(file.size / (1024 * 1024)).toFixed(1)} MB
                      </span>
                      <button
                        type="button"
                        aria-label={`Remove ${file.name}`}
                        disabled={busy}
                        onClick={() =>
                          setImageFiles((current) =>
                            current.filter((_, position) => position !== index),
                          )
                        }
                        className="shrink-0 text-white/40 transition hover:text-red-300 disabled:opacity-40"
                      >
                        <XIcon className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <input
                  className="input min-w-0 flex-1"
                  placeholder="Title (optional)"
                  maxLength={300}
                  value={title}
                  disabled={busy}
                  onChange={(event) => setTitle(event.target.value)}
                />
                <label className="flex min-h-11 items-center gap-2 rounded-xl border border-line bg-black/40 px-3">
                  <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-white/40">
                    Language
                  </span>
                  <select
                    value={ocrLanguage}
                    disabled={busy}
                    aria-label="OCR language"
                    onChange={(event) => setOcrLanguage(event.target.value)}
                    className="bg-transparent py-2 text-xs text-white focus:outline-none disabled:opacity-50"
                  >
                    {OCR_LANGUAGES.map((lang) => (
                      <option key={lang.code} value={lang.code} className="bg-neutral-900">
                        {lang.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p className="text-[10px] leading-snug text-white/40">
                {OCR_LANGUAGE_DOWNLOAD_NOTE}
              </p>

              {busy ? (
                <div className="space-y-2" data-ocr-upload-progress="true">
                  <div className="flex items-center justify-between text-xs text-white/70">
                    <span className="font-mono tabular-nums">
                      Page {imageProgress?.current ?? 1} /{" "}
                      {imageProgress?.total ?? imageFiles.length}
                    </span>
                    <span className="text-white/45">
                      {imageProgress?.label ?? "Working…"}
                    </span>
                  </div>
                  <div
                    className="h-1.5 overflow-hidden rounded-full bg-white/10"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(
                      ((imageProgress?.current ?? 1) /
                        Math.max(imageProgress?.total ?? 1, 1)) *
                        100,
                    )}
                  >
                    <div
                      className="h-full rounded-full bg-accent transition-[width] duration-200 motion-reduce:transition-none"
                      style={{
                        width: `${
                          ((imageProgress?.current ?? 1) /
                            Math.max(imageProgress?.total ?? 1, 1)) *
                          100
                        }%`,
                      }}
                    />
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={imageFiles.length === 0}
                  onClick={submitImages}
                  className="btn-primary w-full disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ScanTextIcon className="h-4 w-4" />
                  Add & OCR on this device
                </button>
              )}
            </div>
          )}
        </div>

        {error && (
          <p className="mt-4 rounded-xl border border-red-400/30 bg-red-400/10 px-4 py-3 text-xs text-red-200">
            {error}
          </p>
        )}
      </section>

      {/* Batch 17: post-upload "Prepare chapter before opening" sheet. */}
      {prepareFromUpload &&
        pendingFinish?.document &&
        (pendingFinish.document.id || pendingFinish.document.document_id) && (
          <PrepareChapterModal
            open={prepareFromUpload}
            onClose={() => {
              setPrepareFromUpload(false);
              finishClose();
            }}
            bookId={
              pendingFinish.document.id ||
              pendingFinish.document.document_id ||
              ""
            }
            title={pendingFinish.document.title}
            totalPages={pendingFinish.document.total_pages ?? 1}
          />
        )}
    </div>
  );
}
