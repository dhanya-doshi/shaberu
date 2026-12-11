"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CompanionDrawer } from "@/components/companion-drawer";
import {
  BookIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  HeadphonesIcon,
  MicIcon,
  PauseIcon,
  PlayIcon,
  Skip15Icon,
  SparklesIcon,
  SpeedIcon,
} from "@/components/icons";
import { DEFAULT_VOICE_ID, usePlayer } from "@/components/player-provider";
import { RecapPanel } from "@/components/recap-panel";
import { VoiceStudioModal } from "@/components/voice-studio-modal";
import {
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

function PageParagraphs({
  text,
  active,
  highlight,
}: {
  text: string;
  active: boolean;
  highlight: number;
}) {
  const paragraphs = useMemo(() => buildParagraphs(text), [text]);
  let cursor = 0;

  return (
    <div className="space-y-5">
      {paragraphs.map((paragraph, paragraphIndex) => (
        <p key={paragraphIndex} className="text-[15px] leading-8 text-white/85">
          {paragraph.sentences.map((sentence, sentenceIndex) => {
            const index = cursor;
            cursor += 1;
            const isActive = active && index === highlight;
            return (
              <span
                key={sentenceIndex}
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

  const [mode, setMode] = useState<"clean" | "page">("clean");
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

  const page = book.pages.find((entry) => entry.page === currentPage) ?? book.pages[0];
  const pageText = page?.text ?? "";
  const sentences = useMemo(
    () => flattenParagraphs(buildParagraphs(pageText)),
    [pageText],
  );
  const offline = offlinePages.includes(currentPage);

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
  }, [refreshOffline]);

  useEffect(() => {
    void updateProgress(book.id, currentPage, 0).catch(() => {
      // Progress sync is best-effort.
    });
  }, [book.id, currentPage]);

  const selectVoice = (next: string) => {
    setVoiceId(next);
    window.localStorage.setItem("shaberu.voice", next);
  };

  const toggleAutoDetect = (next: boolean) => {
    setAutoDetect(next);
    window.localStorage.setItem("shaberu.autodetect", String(next));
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

  const goToPage = (next: number) => {
    const clamped = Math.min(Math.max(next, 1), Math.max(totalPages, 1));
    setCurrentPage(clamped);
    if (mode === "clean") {
      window.setTimeout(() => {
        document.getElementById(`page-${clamped}`)?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      }, 50);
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
        await player.playBlob(cached.blob, {
          meta: { title: `${book.title} — Page ${currentPage}`, docTitle: book.title },
          sentences,
        });
        return;
      }
      await player.playText(pageText, {
        voiceId,
        autoVoice: autoVoiceFor,
        meta: { title: `${book.title} — Page ${currentPage}`, docTitle: book.title },
      });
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
              {totalPages} pages ·{" "}
              {mode === "clean" ? "Clean reading mode" : `Page ${currentPage}`}
            </p>
          </div>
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
            <button
              type="button"
              onClick={() => setMode("clean")}
              className={`inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === "clean" ? "bg-accent text-white" : "text-white/60 hover:text-white"
              }`}
            >
              <BookIcon className="h-3.5 w-3.5" />
              Clean Reading Mode
            </button>
            <button
              type="button"
              onClick={() => setMode("page")}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === "page" ? "bg-accent text-white" : "text-white/60 hover:text-white"
              }`}
            >
              Page view
            </button>
          </div>
          <p className="text-[11px] uppercase tracking-[0.16em] text-white/35">
            {offline ? "Offline ready" : "Streaming · 24 kHz MP3"}
          </p>
        </div>

        {error && (
          <p className="mb-4 rounded-xl border border-line px-4 py-3 text-xs text-white/70">
            {error}
          </p>
        )}

        {mode === "clean" ? (
          <div>
            {book.pages.map((entry) => (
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
                  active={entry.page === currentPage}
                  highlight={player.sentenceIndex}
                />
              </article>
            ))}
          </div>
        ) : (
          <article className="pb-8 pt-2">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/30">
                Page {currentPage} of {book.total_pages}
              </span>
              <span className="text-[10px] uppercase tracking-[0.16em] text-accent">
                {player.sentenceCount > 0
                  ? `Sentence ${Math.max(player.sentenceIndex + 1, 1)} / ${player.sentenceCount}`
                  : "Ready to play"}
              </span>
            </div>
            <PageParagraphs
              text={pageText}
              active
              highlight={player.sentenceIndex}
            />
          </article>
        )}
      </main>

      <div className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-black/95 backdrop-blur safe-bottom">
        <div className="mx-auto max-w-3xl px-4 pb-3 pt-3">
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

          <div className="mt-3 flex items-center gap-3">
            <SpeedIcon className="h-4 w-4 shrink-0 text-white/40" />
            <input
              type="range"
              min={0.75}
              max={2.5}
              step={0.05}
              value={player.rate}
              onChange={(event) => player.setRate(Number(event.target.value))}
              className="h-1 w-full accent-[#3B82F6]"
              aria-label="Playback speed"
            />
            <span className="w-12 shrink-0 text-right text-xs font-medium text-white/70">
              {player.rate.toFixed(2)}×
            </span>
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
                {currentPage} / {Math.max(totalPages, 1)}
              </span>
              <button
                type="button"
                className="icon-button h-9 w-9"
                aria-label="Next page"
                disabled={currentPage >= totalPages}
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
