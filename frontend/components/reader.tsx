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
import { usePlayback } from "@/components/playback-provider";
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
} from "@/lib/api";
import { buildParagraphs, flattenParagraphs } from "@/lib/audio";
import { detectScript, preferredVoiceForScript } from "@/lib/language";
import {
  getOfflineChapter,
  listOfflinePages,
  saveOfflineChapter,
} from "@/lib/offline";
import {
  readResumePosition,
  type PlaybackPageSentences,
} from "@/lib/playback";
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
  page,
  text,
  offset,
  activeGlobal,
  onSelectSentence,
}: {
  /** 1-based page number this paragraph belongs to. */
  page: number;
  text: string;
  /** Index of this page's first sentence in the whole-book sentence list. */
  offset: number;
  activeGlobal: number;
  onSelectSentence: (page: number, sentence: number) => void;
}) {
  const paragraphs = useMemo(() => buildParagraphs(text), [text]);
  let cursor = 0;

  return (
    <>
      {paragraphs.map((paragraph, paragraphIndex) => (
        <p
          key={paragraphIndex}
          id={paragraphIndex === 0 ? `page-${page}` : undefined}
          className="scroll-mt-24 text-[15px] leading-8 text-white/85"
        >
          {paragraph.sentences.map((sentence, sentenceIndex) => {
            const localIndex = cursor;
            cursor += 1;
            const globalIndex = offset + localIndex;
            const isActive = globalIndex === activeGlobal;
            return (
              <button
                key={sentenceIndex}
                type="button"
                data-page={page}
                data-sentence={localIndex}
                data-sentence-global={globalIndex}
                aria-current={isActive ? "true" : undefined}
                onClick={() => onSelectSentence(page, localIndex)}
                className={`mr-1 inline cursor-pointer rounded-sm text-left align-baseline transition hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
                  isActive
                    ? "bg-accent/30 box-decoration-clone text-white"
                    : "text-white/85"
                }`}
              >
                {sentence}
              </button>
            );
          })}
        </p>
      ))}
    </>
  );
}

export function Reader({ book }: { book: DocumentDetail }) {
  const player = usePlayback();
  const totalPages = book.pages.length;
  const progressPage = book.progress?.current_page ?? 0;
  const progressSentence = Math.max(book.progress?.sentence_index ?? 0, 0);
  // Server render only knows the API progress; localStorage and the
  // ``?page=&sentence=`` deep link are applied after hydration below.
  const [resume, setResume] = useState(() => ({
    page: progressPage > 0 ? Math.min(progressPage, Math.max(totalPages, 1)) : 0,
    sentence: progressSentence,
  }));
  const resumePage = resume.page;

  const [mode, setMode] = useState<"clean" | "page">(book.pdf_url ? "page" : "clean");
  const [currentPage, setCurrentPage] = useState(resumePage > 0 ? resumePage : 1);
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
  const [resumeReady, setResumeReady] = useState(false);

  const pageSentenceLists = useMemo<PlaybackPageSentences[]>(
    () =>
      book.pages.map((entry) => ({
        page: entry.page,
        sentences: flattenParagraphs(buildParagraphs(entry.text)),
      })),
    [book.pages],
  );
  const sentenceOffsets = useMemo(() => {
    const offsets: number[] = [];
    let running = 0;
    for (const entry of pageSentenceLists) {
      offsets.push(running);
      running += entry.sentences.length;
    }
    return offsets;
  }, [pageSentenceLists]);

  const providerActive = player.activeDocument?.id === book.id;
  const displayPage = providerActive ? player.currentPage : currentPage;
  const pageIndex = book.pages.findIndex((entry) => entry.page === displayPage);
  const page = book.pages[pageIndex] ?? book.pages[0];
  const pageText = page?.text ?? "";
  const sentences = useMemo(
    () => flattenParagraphs(buildParagraphs(pageText)),
    [pageText],
  );
  const offline = offlinePages.includes(displayPage);

  const spokenSentence =
    providerActive && player.sentenceIndex >= 0 ? player.currentSentenceIndex : -1;
  const globalSentence =
    spokenSentence >= 0 && pageIndex >= 0
      ? (sentenceOffsets[pageIndex] ?? 0) + spokenSentence
      : -1;

  const startSentenceFor = useCallback(
    (targetPage: number) => (targetPage === resume.page ? resume.sentence : 0),
    [resume.page, resume.sentence],
  );

  const activePdfSentence =
    spokenSentence >= 0 && pageIndex >= 0
      ? (pageSentenceLists[pageIndex]?.sentences[spokenSentence] ?? null)
      : null;

  const maxPage = Math.max(totalPages, pdfPageCount, 1);
  const pdfUrl = book.pdf_url ?? null;
  const pdfSource = pdfUrl
    ? pdfUrl.startsWith("/")
      ? `${API_URL}${pdfUrl}`
      : pdfUrl
    : null;
  const toc = book.toc ?? [];
  const voiceId = player.voiceId;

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
    const savedAutoDetect = window.localStorage.getItem("shaberu.autodetect");
    if (savedAutoDetect !== null) setAutoDetect(savedAutoDetect === "true");
    const savedAutoScroll = window.localStorage.getItem("shaberu.autoscroll");
    if (savedAutoScroll !== null) setAutoScroll(savedAutoScroll !== "false");
  }, [refreshOffline]);

  // Merge server progress, the local sentence cache, and ?page=&sentence= links
  // after hydration so the first render matches the server HTML.
  useEffect(() => {
    let page = progressPage;
    let sentence = progressSentence;
    const stored = readResumePosition(book.id);
    if (stored) {
      page = stored.page;
      sentence = stored.sentence;
    }
    const params = new URLSearchParams(window.location.search);
    const queryPage = Number(params.get("page"));
    const querySentence = Number(params.get("sentence"));
    if (Number.isFinite(queryPage) && queryPage >= 1) {
      page = queryPage;
      sentence =
        Number.isFinite(querySentence) && querySentence >= 0 ? querySentence : 0;
    }
    const resolvedPage = page > 0 ? Math.min(page, Math.max(totalPages, 1)) : 0;
    setResume({ page: resolvedPage, sentence: Math.max(sentence, 0) });
    if (resolvedPage > 0) setCurrentPage(resolvedPage);
    setResumeReady(true);
  }, [book.id, progressPage, progressSentence, totalPages]);

  // Follow the global player when it is speaking this book.
  useEffect(() => {
    if (providerActive) setCurrentPage(player.currentPage);
  }, [player.currentPage, providerActive]);

  // Manual navigation while idle still writes sentence-level progress.
  const reportPosition = player.reportPosition;
  useEffect(() => {
    if (providerActive || !resumeReady) return;
    reportPosition(book.id, currentPage, startSentenceFor(currentPage));
  }, [
    book.id,
    currentPage,
    providerActive,
    reportPosition,
    resumeReady,
    startSentenceFor,
  ]);

  // Keep the spoken sentence centered in Clean Text View.
  useEffect(() => {
    if (!autoScroll || mode !== "clean" || globalSentence < 0) return;
    const element = document.querySelector<HTMLElement>(
      `[data-sentence-global="${globalSentence}"]`,
    );
    element?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [autoScroll, globalSentence, mode]);

  const selectVoice = (next: string) => {
    player.setVoiceId(next);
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
    async (startPage: number, startSentence: number, autoplay = true) => {
      if (pageSentenceLists.every((entry) => entry.sentences.length === 0)) return;

      setCurrentPage(startPage);
      await player.playTrack(
        {
          document: { id: book.id, title: book.title },
          pages: pageSentenceLists,
          startPage,
          startSentence,
          voiceId: player.voiceId,
          resolveVoice: autoVoiceFor,
        },
        { autoplay },
      );
    },
    [autoVoiceFor, book.id, book.title, pageSentenceLists, player],
  );

  const jumpToSentence = useCallback(
    (targetPage: number, sentenceIndex: number) => {
      setError(null);
      setCurrentPage(targetPage);
      void startBookPlayback(targetPage, sentenceIndex, true).catch((cause) => {
        setError(errorMessage(cause));
      });
    },
    [startBookPlayback],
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

    if (providerActive) {
      // Jump within the same book: keep playing if it was playing, otherwise
      // prime the new page and stay paused at its first sentence.
      void startBookPlayback(clamped, 0, player.playing);
      return;
    }
    if (player.playing) {
      void startBookPlayback(clamped, 0, true);
      return;
    }
    reportPosition(book.id, clamped, startSentenceFor(clamped));
  };

  const handlePlay = async () => {
    if (player.loading) return;
    if (providerActive) {
      // Pause keeps both the sentence index and audio.currentTime, so Play
      // resumes exactly where the user stopped instead of line 0.
      player.toggle();
      return;
    }
    if (!pageText.trim()) return;
    setError(null);
    try {
      const cached = offline ? await getOfflineChapter(book.id, displayPage) : null;
      if (cached) {
        await player.playBlob(cached.blob, {
          meta: {
            title: `${book.title} — Page ${displayPage}`,
            docTitle: book.title,
          },
          sentences,
          document: { id: book.id, title: book.title },
          page: displayPage,
          startSentence: startSentenceFor(displayPage),
        });
        return;
      }
      await startBookPlayback(displayPage, startSentenceFor(displayPage), true);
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
      await saveOfflineChapter(book.id, displayPage, blob, book.title);
      await refreshOffline();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setDownloading(false);
    }
  };

  const playNarration = async (data: Recap) => {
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
              {mode === "clean" ? "Clean Text View" : `Document View · Page ${displayPage}`}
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
          <div className="space-y-5 pb-8 pt-2">
            {book.pages.map((entry, index) => (
              <PageParagraphs
                key={entry.page}
                page={entry.page}
                text={entry.text}
                offset={sentenceOffsets[index] ?? 0}
                activeGlobal={globalSentence}
                onSelectSentence={jumpToSentence}
              />
            ))}
          </div>
        ) : pdfSource ? (
          <article className="pb-8 pt-2">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/30">
                Page {displayPage} of {maxPage}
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
              pageNumber={displayPage}
              activeSentence={activePdfSentence}
              autoScroll={autoScroll}
              onPageCount={setPdfPageCount}
            />
          </article>
        ) : (
          <article className="pb-8 pt-2">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/30">
                Page {displayPage} of {maxPage}
              </span>
              <span className="text-[10px] uppercase tracking-[0.16em] text-accent">
                {player.sentenceCount > 0
                  ? `Sentence ${Math.max(player.sentenceIndex + 1, 1)} / ${player.sentenceCount}`
                  : "Ready to play"}
              </span>
            </div>
            <div className="space-y-5">
              <PageParagraphs
                page={page?.page ?? displayPage}
                text={pageText}
                offset={
                  sentenceOffsets[
                    Math.max(
                      book.pages.findIndex((entry) => entry.page === displayPage),
                      0,
                    )
                  ] ?? 0
                }
                activeGlobal={globalSentence}
                onSelectSentence={jumpToSentence}
              />
            </div>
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
                disabled={displayPage <= 1}
                onClick={() => goToPage(displayPage - 1)}
              >
                <ChevronLeftIcon className="h-4 w-4" />
              </button>
              <span className="w-14 text-center text-[11px] text-white/50">
                {displayPage} / {maxPage}
              </span>
              <button
                type="button"
                className="icon-button h-9 w-9"
                aria-label="Next page"
                disabled={displayPage >= maxPage}
                onClick={() => goToPage(displayPage + 1)}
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
