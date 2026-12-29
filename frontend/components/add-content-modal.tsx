"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

import {
  BookIcon,
  CheckIcon,
  LinkIcon,
  PlusIcon,
  UploadIcon,
  XIcon,
} from "@/components/icons";
import { PrepareChapterModal } from "@/components/prepare-chapter-modal";
import {
  errorMessage,
  ingestText,
  ingestUrl,
  uploadDocument,
} from "@/lib/api";
import { savePdfBlob } from "@/lib/pdf-blob-cache";
import type { DocumentSummary } from "@/lib/types";

type Mode = "pdf" | "document" | "url" | "paste";
type FormatMode = "classic" | "ai";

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
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose, open]);

  useEffect(() => clearTimers, []);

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
