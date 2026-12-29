"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { MobileMoreSheet } from "@/components/mobile-more-sheet";
import { Toggle } from "@/components/toggle";
import { usePlayer } from "@/components/player-provider";
import { createScreenWakeLock, type ScreenWakeLock } from "@/lib/dual-audio-player";
import { errorMessage, getDocument } from "@/lib/api";
import {
  getCloudPrepStatus,
  queueCloudPrep,
} from "@/lib/cloud-prep";
import { flattenParagraphs, buildParagraphs } from "@/lib/audio";
import { prepareKittenPage } from "@/lib/kitten-tts";
import { findVoice } from "@/lib/voices";
import { resolveSentenceEngine } from "@/lib/local-tts";

/**
 * Batch 17 — phone-specific "Prepare chapter before opening" entry.
 *
 * Mobile (<md) library cards, the post-upload prompt, and a subtle link in
 * the reader sheet's Audio tab open this sheet so a reader can pick a
 * chapter/page range BEFORE opening the PDF:
 *
 * - If `/api/tts/cloud-prep/status` reports `configured: true`, the range is
 *   queued on the server-side background worker and the phone can close
 *   completely.
 * - Otherwise (the current fallback until the Azure worker activates) a
 *   resumable IndexedDB chapter pre-renderer runs on the active local neural
 *   engine with an explicit Screen Wake Lock toggle and honest copy —
 *   already-cached chunks/chapters are NEVER re-prepared (the speed-agnostic
 *   TTS audio cache skips them).
 *
 * Desktop stays uncluttered: this surface is only reachable from the mobile
 * entry points (and the sheet's subtle Audio-tab link).
 */

type PrepMode = "checking" | "cloud" | "local";

export interface PrepareChapterModalProps {
  open: boolean;
  onClose: () => void;
  bookId: string;
  title: string;
  totalPages: number;
}

export function PrepareChapterModal({
  open,
  onClose,
  bookId,
  title,
  totalPages,
}: PrepareChapterModalProps) {
  const player = usePlayer();
  const [mode, setMode] = useState<PrepMode>("checking");
  const [fromPage, setFromPage] = useState(1);
  const [toPage, setToPage] = useState(1);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wakeLockOn, setWakeLockOn] = useState(true);
  const abortRef = useRef<AbortController | null>(null);
  const wakeLockRef = useRef<ScreenWakeLock | null>(null);

  // The cache key includes the voice id, so preparation must use the SAME
  // voice playback will use — derive it from the active selection.
  const kittenVoiceId = useMemo(() => {
    const preset = findVoice(player.voiceId);
    return preset && resolveSentenceEngine(preset) === "kitten"
      ? preset.voice_id
      : null;
  }, [player.voiceId]);

  const safeTotal = Math.max(Math.trunc(totalPages) || 1, 1);

  // Reset + honest cloud-status probe on every open.
  useEffect(() => {
    if (!open) return;
    let active = true;
    setMode("checking");
    setNotice(null);
    setError(null);
    setProgress(null);
    setFromPage(1);
    setToPage(Math.min(safeTotal, 12));
    void getCloudPrepStatus().then((status) => {
      if (!active) return;
      setMode(status?.configured ? "cloud" : "local");
    });
    return () => {
      active = false;
    };
  }, [open, safeTotal]);

  // Close/unmount: abort local prep + release the wake lock (never leave it
  // held after the sheet goes away).
  useEffect(() => {
    if (open) return;
    abortRef.current?.abort();
    abortRef.current = null;
    void wakeLockRef.current?.release();
    wakeLockRef.current = null;
  }, [open]);

  useEffect(
    () => () => {
      void wakeLockRef.current?.release();
    },
    [],
  );

  const queueServerPrep = useCallback(async () => {
    setError(null);
    setNotice(null);
    const result = await queueCloudPrep({
      documentId: bookId,
      fromPage,
      toPage,
    });
    if (result.ok) {
      setNotice(result.message);
      return;
    }
    // Honest fallback: the worker is not connected — offer local prep.
    setMode("local");
    setNotice(
      `${result.message} Falling back to local preparation below.`,
    );
  }, [bookId, fromPage, toPage]);

  const startLocalPrep = useCallback(async () => {
    if (!kittenVoiceId || abortRef.current) return;
    setError(null);
    setNotice(null);
    const controller = new AbortController();
    abortRef.current = controller;
    setProgress({ done: 0, total: 0 });
    try {
      if (wakeLockOn && typeof navigator !== "undefined") {
        wakeLockRef.current = createScreenWakeLock({ navigator });
        await wakeLockRef.current.acquire();
      }
      const detail = await getDocument(bookId);
      const sentences: string[] = [];
      for (let page = fromPage; page <= toPage; page += 1) {
        const entry = detail.pages.find(
          (candidate) => candidate.page === page,
        );
        const text = String(entry?.text ?? "").trim();
        if (!text) continue;
        sentences.push(...flattenParagraphs(buildParagraphs(text)));
      }
      if (sentences.length === 0) {
        setError("This page range has no readable text to prepare.");
        return;
      }
      const result = await prepareKittenPage(sentences, kittenVoiceId, {
        signal: controller.signal,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      if (result.cancelled) {
        setNotice(
          "Preparation cancelled — chapters already cached stay cached.",
        );
      } else {
        setNotice(
          `Prepared ${result.done}/${result.total} sentences — cached on this device. Already-cached chunks are never re-prepared.`,
        );
      }
      setProgress(null);
    } catch (cause) {
      setError(errorMessage(cause));
      setProgress(null);
    } finally {
      abortRef.current = null;
      void wakeLockRef.current?.release();
      wakeLockRef.current = null;
    }
  }, [bookId, fromPage, toPage, kittenVoiceId, wakeLockOn]);

  const cancelLocalPrep = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const pageOptions = useMemo(
    () =>
      Array.from({ length: safeTotal }, (_, index) => index + 1),
    [safeTotal],
  );

  return (
    <MobileMoreSheet
      open={open}
      onClose={onClose}
      title="Prepare chapter"
      label="Prepare chapter before opening"
    >
      <p className="px-1 pb-2 font-label text-[11px] leading-relaxed text-white/60">
        Pre-render <span className="text-white">{title}</span> so listening
        starts instantly — pick a chapter or page range before opening.
      </p>

      <div className="flex items-center gap-2 rounded-xl border border-line bg-surface-low px-3 py-2">
        <label className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="font-mono text-[9px] uppercase tracking-wide text-white/40">
            From page
          </span>
          <select
            value={fromPage}
            disabled={progress !== null}
            onChange={(event) => {
              const next = Number(event.target.value);
              setFromPage(next);
              if (toPage < next) setToPage(next);
            }}
            aria-label="From page"
            className="min-w-0 rounded-lg border border-line bg-black px-2 py-1.5 font-mono text-[11px] tabular-nums text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {pageOptions.map((page) => (
              <option key={page} value={page}>
                Page {page}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="font-mono text-[9px] uppercase tracking-wide text-white/40">
            To page
          </span>
          <select
            value={toPage}
            disabled={progress !== null}
            onChange={(event) => setToPage(Number(event.target.value))}
            aria-label="To page"
            className="min-w-0 rounded-lg border border-line bg-black px-2 py-1.5 font-mono text-[11px] tabular-nums text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {pageOptions
              .filter((page) => page >= fromPage)
              .map((page) => (
                <option key={page} value={page}>
                  Page {page}
                </option>
              ))}
          </select>
        </label>
      </div>

      {mode === "checking" && (
        <p
          role="status"
          className="px-1 py-2 font-mono text-[10px] text-white/50"
        >
          Checking cloud prep worker…
        </p>
      )}

      {mode === "cloud" && (
        <div className="rounded-xl border border-accent/40 bg-accent/10 px-3 py-2">
          <p className="font-label text-[11px] leading-relaxed text-white/75">
            The cloud worker will prepare this chapter in the background — you
            can close your phone completely.
          </p>
          <button
            type="button"
            data-cloud-prep-queue=""
            onClick={() => void queueServerPrep()}
            className="mt-2 inline-flex min-h-9 items-center rounded-full bg-accent px-3 py-1.5 font-label text-[11px] font-semibold text-white transition hover:opacity-90 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Queue server prep
          </button>
        </div>
      )}

      {mode === "local" && (
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <p className="font-label text-[11px] leading-relaxed text-white/70">
            Keep this tab open on screen while preparing locally — full
            app-closed prep unlocks once cloud worker is connected.
          </p>
          <p className="mt-1 font-mono text-[9px] leading-snug text-white/45">
            {kittenVoiceId
              ? "Local neural engine: KittenTTS · resumable · cached chunks are never re-prepared."
              : "Local prep needs a KittenTTS voice — install the Local Neural Pack or pick a KittenTTS voice first."}
          </p>
          <div className="mt-2">
            <Toggle
              checked={wakeLockOn}
              onChange={setWakeLockOn}
              aria-label="Keep screen awake while preparing"
              label="Screen Wake Lock"
              hint="Keeps the phone screen on during local preparation"
            />
          </div>
          {progress === null ? (
            <button
              type="button"
              data-local-prep-start=""
              disabled={!kittenVoiceId}
              onClick={() => void startLocalPrep()}
              className="mt-2 inline-flex min-h-9 items-center rounded-full bg-accent px-3 py-1.5 font-label text-[11px] font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              Start preparing
            </button>
          ) : (
            <div className="mt-2 flex items-center gap-2">
              <span
                role="status"
                aria-live="polite"
                className="font-mono text-[10px] tabular-nums text-white/70"
              >
                Preparing… {progress.done} / {progress.total}
              </span>
              <span
                className="h-1 w-20 overflow-hidden rounded-full bg-white/15"
                aria-hidden="true"
              >
                <span
                  className="block h-full rounded-full bg-accent transition-[width] duration-300 motion-reduce:transition-none"
                  style={{
                    width:
                      progress.total > 0
                        ? `${Math.round(
                            (progress.done / progress.total) * 100,
                          )}%`
                        : "0%",
                  }}
                />
              </span>
              <button
                type="button"
                data-local-prep-cancel=""
                onClick={cancelLocalPrep}
                className="rounded-full border border-line px-2.5 py-1 font-label text-[10px] text-white/60 transition hover:border-ochre/50 hover:text-ochre motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}

      {notice && (
        <p role="status" className="px-1 font-mono text-[10px] text-accent">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="px-1 font-mono text-[10px] text-ochre">
          {error}
        </p>
      )}
    </MobileMoreSheet>
  );
}