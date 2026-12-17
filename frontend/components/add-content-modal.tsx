"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

import { BookIcon, LinkIcon, PlusIcon, UploadIcon, XIcon } from "@/components/icons";
import {
  errorMessage,
  ingestText,
  ingestUrl,
  uploadDocument,
} from "@/lib/api";
import type { DocumentSummary } from "@/lib/types";

type Mode = "pdf" | "document" | "url" | "paste";
type FormatMode = "classic" | "ai";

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

export function AddContentModal({ open, onClose, onAdded }: AddContentModalProps) {
  const [mode, setMode] = useState<Mode>("pdf");
  const [formatMode, setFormatMode] = useState<FormatMode>("classic");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const pdfInput = useRef<HTMLInputElement | null>(null);
  const documentInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setError(null);
      setBusy(false);
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const finish = (message: string, document?: DocumentSummary) => {
    onAdded(message, document);
    setUrl("");
    setTitle("");
    setText("");
    onClose();
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const result = await uploadDocument(file, formatMode);
      if (!result.persisted) {
        setError(
          "Text was extracted but storage is not configured on the server. Add Supabase credentials to save documents.",
        );
        return;
      }
      finish(
        `Added “${result.filename}” — ${result.page_count} page(s).`,
        result.document_id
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
            }
          : undefined,
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
      if (pdfInput.current) pdfInput.current.value = "";
      if (documentInput.current) documentInput.current.value = "";
    }
  };

  const handleUrl = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const target = url.trim();
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      const article = await ingestUrl(target, formatMode);
      if (!article.persisted) {
        setError("Article extracted, but persistent storage is not configured on the server.");
        return;
      }
      finish(
        `Added “${article.title || "Article"}”.`,
        article.document_id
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
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const handlePaste = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const result = await ingestText(
        title.trim() || "Untitled note",
        text,
        formatMode,
      );
      if (!result.persisted) {
        setError("Text parsed, but persistent storage is not configured on the server.");
        return;
      }
      finish(
        `Added “${result.title}” — ${result.word_count.toLocaleString()} words.`,
        result.document_id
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
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 backdrop-blur-sm sm:items-center">
      <button
        type="button"
        aria-label="Close add content"
        className="absolute inset-0 cursor-default"
        onClick={onClose}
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
            onClick={onClose}
            aria-label="Close"
          >
            <XIcon className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          {MODES.map((entry) => {
            const Icon = entry.icon;
            const active = entry.id === mode;
            return (
              <button
                key={entry.id}
                type="button"
                onClick={() => {
                  setMode(entry.id);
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
            <>
              <p className="text-sm font-medium">Upload a PDF</p>
              <p className="mt-1 text-xs text-white/45">Text-based PDFs up to 25 MB.</p>
              <label className="mt-4 flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line px-4 py-8 text-center transition hover:border-accent/60 hover:bg-accent/5">
                <input
                  ref={pdfInput}
                  type="file"
                  accept=".pdf,application/pdf"
                  className="sr-only"
                  disabled={busy}
                  onChange={(event) => void handleFile(event.target.files?.[0])}
                />
                <BookIcon className="h-5 w-5 text-accent" />
                <span className="text-sm font-medium">{busy ? "Working…" : "Choose a PDF"}</span>
                <span className="text-xs text-white/40">Parsed into pages automatically</span>
              </label>
            </>
          )}

          {mode === "document" && (
            <>
              <p className="text-sm font-medium">Upload a document</p>
              <p className="mt-1 text-xs text-white/45">
                Word (.docx), plain text (.txt), or Markdown (.md).
              </p>
              <label className="mt-4 flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line px-4 py-8 text-center transition hover:border-accent/60 hover:bg-accent/5">
                <input
                  ref={documentInput}
                  type="file"
                  accept=".docx,.txt,.md,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown"
                  className="sr-only"
                  disabled={busy}
                  onChange={(event) => void handleFile(event.target.files?.[0])}
                />
                <UploadIcon className="h-5 w-5 text-accent" />
                <span className="text-sm font-medium">
                  {busy ? "Working…" : "Choose a document"}
                </span>
                <span className="text-xs text-white/40">Word, text or Markdown</span>
              </label>
            </>
          )}

          {mode === "url" && (
            <form onSubmit={handleUrl}>
              <p className="text-sm font-medium">Paste an article URL</p>
              <p className="mt-1 text-xs text-white/45">
                Ads, navigation and boilerplate are removed.
              </p>
              <input
                className="input mt-4"
                placeholder="https://example.com/article"
                inputMode="url"
                value={url}
                disabled={busy}
                onChange={(event) => setUrl(event.target.value)}
              />
              <button
                type="submit"
                className="btn-primary mt-4 w-full"
                disabled={busy || !url.trim()}
              >
                {busy ? "Extracting…" : "Add article"}
              </button>
            </form>
          )}

          {mode === "paste" && (
            <form onSubmit={handlePaste}>
              <p className="text-sm font-medium">Paste text</p>
              <p className="mt-1 text-xs text-white/45">
                Paste an excerpt, note, or transcript and give it a title.
              </p>
              <input
                className="input mt-4"
                placeholder="Title"
                maxLength={300}
                value={title}
                disabled={busy}
                onChange={(event) => setTitle(event.target.value)}
              />
              <textarea
                className="input mt-2 min-h-[10rem] resize-y"
                placeholder="Paste your text here…"
                value={text}
                disabled={busy}
                onChange={(event) => setText(event.target.value)}
              />
              <button
                type="submit"
                className="btn-primary mt-4 w-full"
                disabled={busy || !text.trim()}
              >
                {busy ? "Saving…" : "Add text"}
              </button>
            </form>
          )}
        </div>

        {error && (
          <p className="mt-4 rounded-xl border border-red-400/30 bg-red-400/10 px-4 py-3 text-xs text-red-200">
            {error}
          </p>
        )}
      </section>
    </div>
  );
}
