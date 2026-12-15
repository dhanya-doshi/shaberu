"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CompanionDrawer } from "@/components/companion-drawer";
import {
  ArrowDownIcon,
  BookIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  HeadphonesIcon,
  ListIcon,
  MicIcon,
  PauseIcon,
  PlayIcon,
  Skip15Icon,
  SparklesIcon,
} from "@/components/icons";
import { DEFAULT_VOICE_ID, usePlayer } from "@/components/player-provider";
import { RecapPanel } from "@/components/recap-panel";
import { SpeedControl } from "@/components/speed-control";
import { TocDrawer } from "@/components/toc-drawer";
import { VoiceStudioModal } from "@/components/voice-studio-modal";
import {
  API_URL,
  errorMessage,
  getRecap,
  listVoices,
  synthesizeSpeech,
  updateProgress,
} from "@/lib/api";
import { buildParagraphs, flattenParagraphs } from "@/lib/audio";
import { detectScript, preferredVoiceForScript } from "@/lib/language";
import {
  getOfflineChapter,
  listOfflinePages,
  saveOfflineChapter,
} from "@/lib/offline";
import type { DocumentDetail, Recap, VoicePreset, VoiceProfile } from "@/lib/types";

const PdfViewer = dynamic(
  () => import("@/components/pdf-viewer").then((module) => module.PdfViewer),
  {
    ssr: false,
    loading: () => (
      <div className="mx-auto flex h-96 w-full max-w-2xl items-center justify-center rounded-xl border border-line bg-white/[0.03]">
        <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/30 border-t-white" />
      </div>
    ),
  },
);

function PageParagraphs({
  text,
  offset,
  activeGlobal,
}: {
  text: string;
  /** Index of this page's first sentence in the whole-book sentence list. */
  offset: number;
  activeGlobal: number;
}) {
  const paragraphs = useMemo(() => buildParagraphs(text), [text]);
  let cursor = offset;

  return (
    <div className="space-y-5">
      {paragraphs.map((paragraph, paragraphIndex) => (
        <p key={paragraphIndex} className="text-[15px] leading-8 text-white/85">
          {paragraph.sentences.map((sentence, sentenceIndex) => {
            const index = cursor;
            cursor += 1;
            const isActive = index === activeGlobal;
            return (
              <span
                key={sentenceIndex}
                data-sentence-global={index}
                className={
                  isActive
                    ? "rounded-sm bg-accent/30 box-decoration-clone text-white"
                    : undefined
                }
              >
                {sentence}{" "}
              </span>
            );
          })}
        </p>
      ))}
    </div>
  );
}

export function Reader({ book }: { book: DocumentDetail }) {
  const player = usePlayer();
  const totalPages = book.pages.length;
  const initialPage = book.progress?.current_page ?? 0;
  const resumePage = initialPage > 0 ? Math.min(initialPage, Math.max(totalPages, 1)) : 0;

  const [mode, setMode] = useState<"clean" | "page">(book.pdf_url ? "page" : "clean");
  const [currentPage, setCurrentPage] = useState(resumePage > 0 ? resumePage : 1);
  const [voiceId, setVoiceId] = useState(DEFAULT_VOICE_ID);
  const [voices, setVoices] = useState<VoicePreset[]>([]);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [autoDetect, setAutoDetect] = useState(true);
  const [companionOpen, setCompanionOpen] = useState(false);
  const [recap, setRecap] = useState<Recap | null>(null);
  const [recapOpen, setRecapOpen] = useState(false);
  const [recapLoading, setRecapLoading] = useState(false);
  const [recapError, setRecapError] = useState<string | null>(null);
  const [offlinePages, setOfflinePages] = useState<number[]>([]);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [tocOpen, setTocOpen] = useState(false);
  const [pdfPageCount, setPdfPageCount] = useState(0);
  const [bookPlayback, setBookPlayback] = useState(false);
  const [playbackStart, setPlaybackStart] = useState(0);

  const pageSentenceLists = useMemo(
    () => book.pages.map((entry) => flattenParagraphs(buildParagraphs(entry.text))),
    [book.pages],
  );
  const sentenceOffsets = useMemo(() => {
    const offsets: number[] = [];
    let running = 0;
    for (const list of pageSentenceLists) {
      offsets.push(running);
      running += list.length;
    }
    return offsets;
  }, [pageSentenceLists]);

  const page = book.pages.find((entry) => entry.page === currentPage) ?? book.pages[0];
  const pageText = page?.text ?? "";
  const sentences = useMemo(
    () => flattenParagraphs(buildParagraphs(pageText)),
    [pageText],
  );
  const offline = offlinePages.includes(currentPage);

  const globalSentence = useMemo(() => {
    if (!bookPlayback || player.sentenceIndex < 0) return -1;
    return playbackStart + player.sentenceIndex;
  }, [bookPlayback, playbackStart, player.sentenceIndex]);

  const activePage = useMemo(() => {
    if (!bookPlayback || !player.playing || globalSentence < 0) return currentPage;
    let candidate = currentPage;
    sentenceOffsets.forEach((offset, index) => {
      if (globalSentence >= offset) candidate = book.pages[index]?.page ?? candidate;
    });
    return candidate;
  }, [book.pages, bookPlayback, currentPage, globalSentence, player.playing, sentenceOffsets]);

  const activePdfSentence = useMemo(() => {
    if (globalSentence < 0) return null;
    const index = book.pages.findIndex((entry) => entry.page === currentPage);
    if (index < 0) return null;
    return pageSentenceLists[index]?.[globalSentence - sentenceOffsets[index]] ?? null;
  }, [book.pages, currentPage, globalSentence, pageSentenceLists, sentenceOffsets]);

  const maxPage = Math.max(totalPages, pdfPageCount, 1);
  const pdfUrl = book.pdf_url ?? null;
  const pdfSource = pdfUrl
    ? pdfUrl.startsWith("/")
      ? `${API_URL}${pdfUrl}`
      : pdfUrl
    : null;
  const toc = book.toc ?? [];

  const refreshOffline = useCallback(async () => {
    try {
      setOfflinePages(await listOfflinePages(book.id));
    } catch {
      setOfflinePages([]);
    }
  }, [book.id]);

  useEffect(() => {
    void refreshOffline();
    void listVoices()
      .then(setVoices)
      .catch(() => setVoices([]));
    const saved = window.localStorage.getItem("shaberu.voice");
    if (saved) setVoiceId(saved);
    const savedAutoDetect = window.localStorage.getItem("shaberu.autodetect");
    if (savedAutoDetect !== null) setAutoDetect(savedAutoDetect === "true");
    const savedAutoScroll = window.localStorage.getItem("shaberu.autoscroll");
    if (savedAutoScroll !== null) setAutoScroll(savedAutoScroll !== "false");
  }, [refreshOffline]);

  useEffect(() => {
    void updateProgress(book.id, currentPage, 0).catch(() => {
      // Progress sync is best-effort.
    });
  }, [book.id, currentPage]);

  // Advance the visible page with the audio so the reader never has to scroll.
  useEffect(() => {
    if (activePage !== currentPage) setCurrentPage(activePage);
  }, [activePage, currentPage]);

  // Keep the spoken sentence centered in Clean Text View.
  useEffect(() => {
    if (!autoScroll || mode !== "clean" || globalSentence < 0) return;
    const element = document.querySelector<HTMLElement>(
      `[data-sentence-global="${globalSentence}"]`,
    );
    element?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [autoScroll, globalSentence, mode]);

  const selectVoice = (next: string) => {
    setVoiceId(next);
    window.localStorage.setItem("shaberu.voice", next);
  };

  const toggleAutoDetect = (next: boolean) => {
    setAutoDetect(next);
    window.localStorage.setItem("shaberu.autodetect", String(next));
  };

  const toggleAutoScroll = () => {
    setAutoScroll((previous) => {
      window.localStorage.setItem("shaberu.autoscroll", String(!previous));
      return !previous;
    });
  };

  const autoVoiceFor = useCallback(
    (sentence: string) => {
      if (!autoDetect) return undefined;
      const script = detectScript(sentence);
      if (script === "latin") return undefined;
      return preferredVoiceForScript(voices, script);
    },
    [autoDetect, voices],
  );

  const startBookPlayback = useCallback(
    async (startPage: number) => {
      const pageIndex = book.pages.findIndex((entry) => entry.page === startPage);
      const firstIndex = pageIndex >= 0 ? pageIndex : 0;
      const text = book.pages
        .slice(firstIndex)
        .map((entry) => entry.text)
        .join("\n\n");
      if (!text.trim()) return;

      const startOffset = sentenceOffsets[firstIndex] ?? 0;
      setPlaybackStart(startOffset);
      setBookPlayback(true);
      setCurrentPage(startPage);

      await player.playText(text, {
        voiceId,
        autoVoice: autoVoiceFor,
        meta: {
          title: `${book.title} — Page ${startPage}`,
          docTitle: book.title,
        },
      });
    },
    [autoVoiceFor, book.pages, book.title, player, sentenceOffsets, voiceId],
  );

  const goToPage = (next: number) => {
    const clamped = Math.min(Math.max(next, 1), maxPage);
    setCurrentPage(clamped);
    if (mode === "clean") {
      window.setTimeout(() => {
        document.getElementById(`page-${clamped}`)?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      }, 50);
    }
    if (player.playing) {
      void startBookPlayback(clamped);
    }
  };

  const handlePlay = async () => {
    if (player.loading) return;
    if (player.playing) {
      player.toggle();
      return;
    }
    if (!pageText.trim()) return;
    setError(null);
    try {
      const cached = offline ? await getOfflineChapter(book.id, currentPage) : null;
      if (cached) {
        const pageIndex = book.pages.findIndex((entry) => entry.page === currentPage);
        const startOffset = sentenceOffsets[Math.max(pageIndex, 0)] ?? 0;
        setPlaybackStart(startOffset);
        setBookPlayback(true);
        await player.playBlob(cached.blob, {
          meta: { title: `${book.title} — Page ${currentPage}`, docTitle: book.title },
          sentences,
        });
        return;
      }
      await startBookPlayback(currentPage);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  const downloadChapter = async () => {
    if (!pageText.trim() || downloading) return;
    setDownloading(true);
    setError(null);
    try {
      const blob = await synthesizeSpeech(pageText, voiceId);
      await saveOfflineChapter(book.id, currentPage, blob, book.title);
      await refreshOffline();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setDownloading(false);
    }
  };

  const playNarration = async (data: Recap) => {
    setBookPlayback(false);
    setPlaybackStart(0);
    try {
      await player.playText(data.narration, {
        voiceId,
        autoVoice: autoVoiceFor,
        meta: { title: `Recap — ${book.title}`, docTitle: book.title },
      });
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  const openRecap = async (autoplay: boolean) => {
    setRecapOpen(true);
    setRecapError(null);
    if (recap) {
      if (autoplay) await playNarration(recap);
      return;
    }
    setRecapLoading(true);
    try {
      const data = await getRecap(book.id);
      setRecap(data);
      if (autoplay) await playNarration(data);
    } catch (cause) {
      setRecapError(errorMessage(cause));
    } finally {
      setRecapLoading(false);
    }
  };

  const handleCloned = (profile: VoiceProfile) => {
    if (/Neural$/.test(profile.voice_id)) {
      selectVoice(profile.voice_id);
    }
  };

  return (
    <div className="min-h-screen bg-black pb-48">
      <header className="sticky top-0 z-30 border-b border-line bg-black/95 backdrop-blur">
        <div className="mx-auto flex max-w-3xl items-center gap-2 px-4 py-3">
          <Link href="/" className="icon-button shrink-0" aria-label="Back to library">
            <ChevronLeftIcon className="h-4 w-4" />
          </Link>
          <div className="min-w-0 flex-1 px-1">
            <p className="truncate text-sm font-semibold">{book.title}</p>
            <p className="truncate text-[11px] text-white/40">
              {maxPage} pages ·{" "}
              {mode === "clean" ? "Clean Text View" : `Document View · Page ${currentPage}`}
            </p>
          </div>
          {toc.length > 0 && (
            <button
              type="button"
              className="icon-button shrink-0"
              aria-label="Table of contents"
              onClick={() => setTocOpen(true)}
            >
              <ListIcon className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            className="icon-button shrink-0"
            aria-label="Open recap"
            onClick={() => void openRecap(false)}
          >
            <HeadphonesIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="icon-button shrink-0"
            aria-label="Voice studio"
            onClick={() => setVoiceOpen(true)}
          >
            <MicIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="icon-button shrink-0"
            aria-label="AI Companion"
            onClick={() => setCompanionOpen(true)}
          >
            <SparklesIcon className="h-4 w-4" />
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4">
        {resumePage > 0 && (
          <section className="mt-5 overflow-hidden rounded-2xl border border-accent/40 bg-gradient-to-r from-accent/15 via-black to-black p-5">
            <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-accent">
              Welcome back
            </p>
            <h1 className="mt-2 text-lg font-semibold tracking-tight">
              Recap Pages 1–{resumePage}
            </h1>
            <p className="mt-1 text-xs leading-relaxed text-white/55">
              You stopped on page {resumePage}. Catch up with key events, lessons, and
              exactly where you left off.
            </p>
            <button
              type="button"
              className="btn-primary mt-4 px-4 py-2.5 text-xs"
              onClick={() => void openRecap(true)}
            >
              <HeadphonesIcon className="h-4 w-4" />
              Listen to Recap
            </button>
          </section>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 py-5">
          <div className="inline-flex rounded-xl border border-line p-1">
            {pdfSource && (
              <button
                type="button"
                onClick={() => setMode("page")}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  mode === "page" ? "bg-accent text-white" : "text-white/60 hover:text-white"
                }`}
              >
                Document View
              </button>
            )}
            <button
              type="button"
              onClick={() => setMode("clean")}
              className={`inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === "clean" ? "bg-accent text-white" : "text-white/60 hover:text-white"
              }`}
            >
              <BookIcon className="h-3.5 w-3.5" />
              Clean Text View
            </button>
          </div>

          <div className="flex items-center gap-2">
            {toc.length > 0 && (
              <button
                type="button"
                onClick={() => setTocOpen(true)}
                className="chip"
                aria-label="Open table of contents"
              >
                <ListIcon className="h-3.5 w-3.5" />
                TOC
              </button>
            )}
            <button
              type="button"
              onClick={toggleAutoScroll}
              aria-pressed={autoScroll}
              className={`chip ${
                autoScroll ? "border-accent/60 text-accent" : "text-white/60"
              }`}
            >
              <ArrowDownIcon className="h-3.5 w-3.5" />
              Auto-scroll
            </button>
          </div>
        </div>

        {error && (
          <p className="mb-4 rounded-xl border border-line px-4 py-3 text-xs text-white/70">
            {error}
          </p>
        )}

        {mode === "clean" ? (
          <div>
            {book.pages.map((entry, index) => (
              <article
                key={entry.page}
                id={`page-${entry.page}`}
                className={`scroll-mt-24 border-b border-line/70 py-6 last:border-0 ${
                  entry.page === currentPage ? "border-l-2 border-l-accent pl-4" : ""
                }`}
              >
                <div className="mb-3 flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/30">
                    Page {entry.page}
                  </span>
                  {entry.page === currentPage && (
                    <span className="text-[10px] uppercase tracking-[0.16em] text-accent">
                      Listening here
                    </span>
                  )}
                </div>
                <PageParagraphs
                  text={entry.text}
                  offset={sentenceOffsets[index] ?? 0}
                  activeGlobal={globalSentence}
                />
              </article>
            ))}
          </div>
        ) : pdfSource ? (
          <article className="pb-8 pt-2">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/30">
                Page {currentPage} of {maxPage}
              </span>
              <span className="text-[10px] uppercase tracking-[0.16em] text-accent">
                {player.sentenceCount > 0
                  ? `Sentence ${Math.max(player.sentenceIndex + 1, 1)} / ${player.sentenceCount}`
                  : "Ready to play"}
              </span>
            </div>
            <PdfViewer
              url={pdfSource}
              withAuth={pdfUrl?.startsWith("/") ?? false}
              pageNumber={currentPage}
              activeSentence={activePdfSentence}
              autoScroll={autoScroll}
              onPageCount={setPdfPageCount}
            />
          </article>
        ) : (
          <article className="pb-8 pt-2">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/30">
                Page {currentPage} of {maxPage}
              </span>
              <span className="text-[10px] uppercase tracking-[0.16em] text-accent">
                {player.sentenceCount > 0
                  ? `Sentence ${Math.max(player.sentenceIndex + 1, 1)} / ${player.sentenceCount}`
                  : "Ready to play"}
              </span>
            </div>
            <PageParagraphs
              text={pageText}
              offset={
                sentenceOffsets[
                  Math.max(
                    book.pages.findIndex((entry) => entry.page === currentPage),
                    0,
                  )
                ] ?? 0
              }
              activeGlobal={globalSentence}
            />
          </article>
        )}
      </main>

      <div className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-black/95 backdrop-blur safe-bottom">
        <div className="mx-auto max-w-3xl px-4 pb-3 pr-24 pt-3">
          <div className="flex items-center justify-between gap-4">
            <button
              type="button"
              className="icon-button h-11 w-11"
              aria-label="Skip back 15 seconds"
              onClick={() => player.skip(-15)}
            >
              <Skip15Icon back className="h-6 w-6" />
            </button>

            <button
              type="button"
              onClick={() => void handlePlay()}
              disabled={player.loading}
              aria-label={player.playing ? "Pause" : "Play"}
              className="flex h-14 w-14 items-center justify-center rounded-full bg-accent text-white shadow-glow transition hover:bg-accent-strong disabled:opacity-50"
            >
              {player.loading ? (
                <span className="h-5 w-5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
              ) : player.playing ? (
                <PauseIcon className="h-6 w-6" />
              ) : (
                <PlayIcon className="ml-0.5 h-6 w-6" />
              )}
            </button>

            <button
              type="button"
              className="icon-button h-11 w-11"
              aria-label="Skip forward 15 seconds"
              onClick={() => player.skip(15)}
            >
              <Skip15Icon className="h-6 w-6" />
            </button>
          </div>

          <div className="mt-3 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => void downloadChapter()}
              disabled={downloading || offline}
              className="inline-flex min-w-0 items-center gap-2 rounded-lg border border-line px-2.5 py-2 text-[11px] font-medium text-white/75 transition hover:border-accent/60 hover:text-accent disabled:opacity-60"
            >
              {offline ? (
                <CheckIcon className="h-3.5 w-3.5 text-accent" />
              ) : (
                <DownloadIcon className="h-3.5 w-3.5" />
              )}
              <span className="truncate">
                {downloading ? "Saving…" : offline ? "Chapter saved offline" : "Download Chapter for Offline"}
              </span>
            </button>

            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                className="icon-button h-9 w-9"
                aria-label="Previous page"
                disabled={currentPage <= 1}
                onClick={() => goToPage(currentPage - 1)}
              >
                <ChevronLeftIcon className="h-4 w-4" />
              </button>
              <span className="w-14 text-center text-[11px] text-white/50">
                {currentPage} / {maxPage}
              </span>
              <button
                type="button"
                className="icon-button h-9 w-9"
                aria-label="Next page"
                disabled={currentPage >= maxPage}
                onClick={() => goToPage(currentPage + 1)}
              >
                <ChevronRightIcon className="h-4 w-4" />
              </button>
            </div>
          </div>

          {player.label && (
            <p className="mt-2 truncate text-center text-[10px] text-white/30">
              {player.label}
            </p>
          )}
        </div>
      </div>

      <SpeedControl rate={player.rate} onChange={player.setRate} />

      <TocDrawer
        open={tocOpen}
        entries={toc}
        currentPage={currentPage}
        onClose={() => setTocOpen(false)}
        onSelect={(target) => goToPage(target)}
      />

      <RecapPanel
        open={recapOpen}
        loading={recapLoading}
        recap={recap}
        error={recapError}
        onClose={() => setRecapOpen(false)}
        onPlay={() => {
          if (recap) void playNarration(recap);
        }}
      />

      <CompanionDrawer
        open={companionOpen}
        documentId={book.id}
        title={book.title}
        voiceId={voiceId}
        onClose={() => setCompanionOpen(false)}
      />

      <VoiceStudioModal
        open={voiceOpen}
        voices={voices}
        selectedId={voiceId}
        autoDetect={autoDetect}
        onToggleAutoDetect={toggleAutoDetect}
        onClose={() => {
          setVoiceOpen(false);
          void refreshOffline();
        }}
        onSelect={selectVoice}
        onCloned={handleCloned}
      />
    </div>
  );
}
