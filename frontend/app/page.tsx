"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { BookIcon, LinkIcon, PlusIcon, UploadIcon } from "@/components/icons";
import { InstallPrompt } from "@/components/install-prompt";
import {
  errorMessage,
  ingestUrl,
  listDocuments,
  uploadDocument,
} from "@/lib/api";
import { readLibraryCache, writeLibraryCache } from "@/lib/library-cache";
import type { DocumentSummary } from "@/lib/types";

function sourceLabel(source: string): string {
  if (source === "pdf") return "PDF";
  if (source === "url") return "Article";
  if (source === "txt") return "Text";
  return source.toUpperCase();
}

export default function LibraryPage() {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [isUploading, setIsUploading] = useState(false);
  const [isExtracting, setIsExtracting] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastFailedFile, setLastFailedFile] = useState<File | null>(null);
  const [lastFailedUrl, setLastFailedUrl] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const busy = isUploading || isExtracting;

  const refresh = useCallback(async () => {
    try {
      const data = await listDocuments();
      setDocuments(data);
      writeLibraryCache(data);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Paint the last known library immediately, then revalidate silently.
    const cached = readLibraryCache();
    if (cached !== null) {
      setDocuments(cached);
      setLoading(false);
    }
    void refresh();
  }, [refresh]);

  const handleFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      setIsUploading(true);
      setError(null);
      setNotice(null);
      try {
        const result = await uploadDocument(file);
        // The endpoint only resolves on a 201, so the file is now safely
        // stored and can no longer be a retry target.
        setLastFailedFile(null);
        if (result.persisted && result.document_id) {
          setNotice(`Added "${result.filename}" — ${result.page_count} page(s).`);
          await refresh();
        } else if (result.persisted) {
          setNotice(`Added "${result.filename}".`);
          await refresh();
        } else {
          setNotice(
            "Text extracted, but persistent storage is not configured on the server. Add Supabase credentials to save documents.",
          );
        }
      } catch (cause) {
        // Keep the exact same file until a 201 succeeds so Retry re-sends it.
        setLastFailedFile(file);
        setError(errorMessage(cause));
      } finally {
        setIsUploading(false);
        if (fileInput.current) fileInput.current.value = "";
      }
    },
    [refresh],
  );

  const handleUrlRequest = useCallback(
    async (target: string) => {
      setIsExtracting(true);
      setError(null);
      setNotice(null);
      try {
        const article = await ingestUrl(target);
        setLastFailedUrl(null);
        if (article.persisted) {
          setNotice(`Added "${article.title || "Article"}".`);
          setUrl("");
          await refresh();
        } else {
          setNotice(
            "Article extracted, but persistent storage is not configured on the server.",
          );
        }
      } catch (cause) {
        setLastFailedUrl(target);
        setError(errorMessage(cause));
      } finally {
        setIsExtracting(false);
      }
    },
    [refresh],
  );

  const handleUrl = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const target = url.trim();
    if (!target) return;
    void handleUrlRequest(target);
  };

  const handleRetry = () => {
    if (lastFailedFile) {
      void handleFile(lastFailedFile);
    } else if (lastFailedUrl) {
      void handleUrlRequest(lastFailedUrl);
    } else {
      void refresh();
    }
  };

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col px-5 pb-24 pt-8 sm:px-8">
      <header className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-accent/40 bg-accent/10 text-lg font-semibold text-accent">
            喋
          </div>
          <div>
            <p className="text-base font-semibold leading-none tracking-tight">Shaberu</p>
            <p className="mt-1 text-[11px] uppercase tracking-[0.22em] text-white/40">
              喋る · to speak
            </p>
          </div>
        </div>
        <InstallPrompt compact />
      </header>

      <section className="mt-14">
        <p className="text-xs uppercase tracking-[0.28em] text-accent">Your library</p>
        <h1 className="mt-4 max-w-2xl text-4xl font-semibold leading-[1.05] tracking-tight sm:text-5xl">
          Read less.
          <br />
          Remember more.
        </h1>
        <p className="mt-5 max-w-xl text-sm leading-relaxed text-white/60">
          Turn books and articles into clean, narrated reading with lock-screen
          playback, offline chapters, and an AI companion that remembers your place.
        </p>
      </section>

      <section className="mt-10 grid gap-4 lg:grid-cols-[1.15fr_0.85fr]">
        <div className="card p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold">Upload a book</h2>
              <p className="mt-1 text-xs text-white/45">PDF or plain text · parsed into pages</p>
            </div>
            <UploadIcon className="h-5 w-5 text-accent" />
          </div>
          <label className="mt-5 flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line px-4 py-8 text-center transition hover:border-accent/60 hover:bg-accent/5">
            <input
              ref={fileInput}
              type="file"
              accept=".pdf,.txt,application/pdf,text/plain"
              className="sr-only"
              disabled={busy}
              onChange={(event) => void handleFile(event.target.files?.[0])}
            />
            <PlusIcon className="h-5 w-5 text-accent" />
            <span className="text-sm font-medium">
              {busy ? "Working…" : "Choose a PDF or TXT"}
            </span>
            <span className="text-xs text-white/40">Max 25 MB · text-based PDFs</span>
          </label>
        </div>

        <form onSubmit={handleUrl} className="card flex flex-col p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold">Paste an article</h2>
              <p className="mt-1 text-xs text-white/45">Clean text · ads and nav removed</p>
            </div>
            <LinkIcon className="h-5 w-5 text-accent" />
          </div>
          <input
            className="input mt-5"
            placeholder="https://example.com/article"
            inputMode="url"
            value={url}
            disabled={busy}
            onChange={(event) => setUrl(event.target.value)}
          />
          <button type="submit" className="btn-primary mt-auto pt-3" disabled={busy || !url.trim()}>
            {busy ? "Extracting…" : "Add article"}
          </button>
        </form>
      </section>

      {(notice || error) && (
        <div className="mt-4 space-y-2">
          {notice && (
            <p className="rounded-xl border border-accent/30 bg-accent/5 px-4 py-3 text-xs text-accent">
              {notice}
            </p>
          )}
          {error && (
            <p className="rounded-xl border border-line px-4 py-3 text-xs text-white/70">
              {error}{" "}
              <button
                type="button"
                className="text-accent underline-offset-4 hover:underline disabled:opacity-50"
                disabled={busy}
                onClick={handleRetry}
              >
                Retry
              </button>
            </p>
          )}
        </div>
      )}

      <section className="mt-12">
        <div className="flex items-end justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-[0.18em] text-white/50">
            Documents
          </h2>
          <span className="text-xs text-white/35">
            {documents.length} {documents.length === 1 ? "item" : "items"}
          </span>
        </div>

        {loading ? (
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {[0, 1, 2, 3].map((key) => (
              <div key={key} className="h-28 animate-pulse rounded-2xl border border-line bg-white/[0.02]" />
            ))}
          </div>
        ) : documents.length === 0 ? (
          <div className="mt-4 flex flex-col items-center justify-center rounded-2xl border border-line px-6 py-16 text-center">
            <BookIcon className="h-7 w-7 text-white/25" />
            <p className="mt-4 text-sm font-medium">Your library is quiet.</p>
            <p className="mt-1 max-w-xs text-xs text-white/40">
              Upload a PDF or paste an article to start listening.
            </p>
          </div>
        ) : (
          <ul className="mt-4 grid gap-3 sm:grid-cols-2">
            {documents.map((document) => (
              <li key={document.id}>
                <Link
                  href={`/read/${document.id}`}
                  className="group flex h-full flex-col justify-between rounded-2xl border border-line p-5 transition hover:border-accent/60 hover:bg-white/[0.02]"
                >
                  <div>
                    <div className="flex items-center gap-2 text-[10px] uppercase tracking-[0.18em] text-white/40">
                      <span className="rounded-full border border-line px-2 py-0.5 text-accent">
                        {sourceLabel(document.source_type)}
                      </span>
                      <span>
                        {document.word_count && document.word_count > 0
                          ? `${document.word_count.toLocaleString()} words`
                          : `${document.total_pages} pages`}
                      </span>
                    </div>
                    <h3 className="mt-3 text-base font-semibold leading-snug tracking-tight">
                      {document.title}
                    </h3>
                  </div>
                  <div className="mt-6 flex items-center justify-between text-xs text-white/35">
                    <span>
                      {document.created_at
                        ? new Date(document.created_at).toLocaleDateString()
                        : "Just added"}
                    </span>
                    <span className="text-accent opacity-0 transition group-hover:opacity-100">
                      Open →
                    </span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="mt-auto pt-16 text-center text-[11px] text-white/25">
        Shaberu · listen, read, remember. Works offline once chapters are downloaded.
      </footer>
    </main>
  );
}
