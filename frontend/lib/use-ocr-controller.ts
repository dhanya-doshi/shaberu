"use client";

/**
 * useOcrController — the reader's single OCR run engine (Batch 18).
 *
 * Owns one whole on-device OCR run: page targeting (resume-aware), image
 * preparation (photo preprocess / PDF render), Tesseract.js recognition via
 * the worker client, per-page commits (IndexedDB mirror ALWAYS + backend),
 * pause/cancel, wake lock, and honest blank/low-confidence reporting.
 *
 * Resume contract: EVERY committed page is marked done immediately, so
 * canceling at page 4 of 12 keeps pages 1–4 permanently converted and a
 * resumed run starts at page 5 (`nextPendingOcrPage`).
 *
 * The UI is presentation-only: the inline banner and the More-sheet modal
 * both render the same controller state returned here.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  fetchDocumentPdfBlob,
  fetchDocumentPageImageBlob,
  savePageOcr,
} from "@/lib/api";
import {
  DEFAULT_OCR_LANGUAGE,
  classifyPageTextStatus,
  encodeOcrBoxes,
  hasReadableOcrText,
  type OcrPageBoxes,
  type OcrStage,
} from "@/lib/ocr-engine";
import { createOcrClient, isOcrCancelled, type OcrClient } from "@/lib/ocr-client";
import { preprocessImage } from "@/lib/ocr-image";
import { fetchPdfBytesForOcr, renderPdfPageToBlob } from "@/lib/ocr-pdf";
import {
  cachePageImage,
  cachePageOcrBoxes,
  clearOcrDonePages,
  getPageImage,
  markOcrDonePage,
  readOcrDonePages,
  readOcrLanguagePreference,
  writeOcrLanguagePreference,
} from "@/lib/ocr-store";

/** One page of the source document, as the controller sees it. */
export interface OcrControllerPage {
  page: number;
  text: string;
}

/** A page whose OCR finished and was committed. */
export interface OcrCommit {
  page: number;
  text: string;
  boxes: OcrPageBoxes | null;
  confidence: number;
  language: string;
  /** True when the image produced no readable text (blank/unreadable). */
  blank: boolean;
}

export interface OcrRunProgress {
  /** 1-based index of the page currently being processed. */
  page: number;
  /** Total pages in THIS run. */
  total: number;
  /** Overall run completion, 0..100. */
  percent: number;
  stage: OcrStage;
  /** Recognition progress within the current page, 0..1. */
  stageProgress: number;
}

export interface OcrControllerOptions {
  documentId: string;
  isImageDocument: boolean;
  /** Current page texts (live overrides already applied). */
  pages: OcrControllerPage[];
  /** Live-apply each committed page (no full reload mid-run). */
  onCommitted: (commit: OcrCommit) => void;
  /** Called once when a run ends (success, cancel or error). */
  onRunComplete: (summary: { committed: number; blank: number }) => void;
  /** Calm error surface (banner + modal). */
  onNotice?: (message: string, tone: "error" | "warning") => void;
}

/** Per-stage share of one page's budget (for the overall percent). */
const STAGE_FRACTIONS: Record<OcrStage, number> = {
  "loading-engine": 0.05,
  "loading-language": 0.2,
  recognizing: 0.6,
  done: 1,
};

function stageFraction(stage: OcrStage, progress: number): number {
  const base = STAGE_FRACTIONS[stage] ?? 0;
  const bounded = Math.min(Math.max(Number(progress) || 0, 0), 1);
  if (stage === "recognizing") return base * bounded;
  return stage === "done" ? 1 : base;
}

export function useOcrController(options: OcrControllerOptions) {
  const { documentId, isImageDocument, pages, onCommitted, onRunComplete } =
    options;
  const onNoticeRef = useRef(options.onNotice);
  onNoticeRef.current = options.onNotice;

  const [language, setLanguageState] = useState<string>(DEFAULT_OCR_LANGUAGE);
  const [running, setRunning] = useState(false);
  const [paused, setPaused] = useState(false);
  const [progress, setProgress] = useState<OcrRunProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  const clientRef = useRef<OcrClient | null>(null);
  const pageAbortRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);
  const pausedRef = useRef(false);
  const pauseWaitersRef = useRef<Array<() => void>>([]);
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  /** Index (in this run's target list) of the page being processed. */
  const pageIndexRef = useRef(0);

  // The preference is read once on mount (SSR-safe: localStorage only exists
  // in the browser; the default matches the server render).
  useEffect(() => {
    setLanguageState(readOcrLanguagePreference());
  }, []);

  useEffect(() => {
    return () => {
      // Unmount: never leave a worker or wake lock behind.
      cancelledRef.current = true;
      pageAbortRef.current?.abort();
      void clientRef.current?.dispose().catch(() => undefined);
      clientRef.current = null;
      void wakeLockRef.current?.release().catch(() => undefined);
      wakeLockRef.current = null;
    };
  }, []);

  const setLanguage = useCallback((next: string) => {
    setLanguageState(next);
    writeOcrLanguagePreference(next);
  }, []);

  const wakeWaiters = useCallback(() => {
    const waiters = pauseWaitersRef.current;
    pauseWaitersRef.current = [];
    for (const resolve of waiters) resolve();
  }, []);

  const requestWakeLock = useCallback(async () => {
    try {
      const nav = navigator as Navigator & {
        wakeLock?: {
          request: (type: "screen") => Promise<{ release: () => Promise<void> }>;
        };
      };
      if (
        nav.wakeLock &&
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        wakeLockRef.current = await nav.wakeLock.request("screen");
      }
    } catch {
      // Wake lock is a nicety (iOS Safari support is partial); never fatal.
      wakeLockRef.current = null;
    }
  }, []);

  const releaseWakeLock = useCallback(() => {
    const lock = wakeLockRef.current;
    wakeLockRef.current = null;
    if (lock) void lock.release().catch(() => undefined);
  }, []);

  /**
   * Prepare one page's pixels: photo documents read the original from the
   * IndexedDB cache (fetch + cache on miss) and preprocess it; PDF documents
   * render the page cache-first from the Batch 12 blob chain.
   */
  const preparePage = useCallback(
    async (
      page: number,
      signal: AbortSignal,
    ): Promise<{ blob: Blob; width: number; height: number }> => {
      if (isImageDocument) {
        let blob = await getPageImage(documentId, page).catch(() => null);
        if (!blob) {
          blob = await fetchDocumentPageImageBlob(documentId, page, signal);
          await cachePageImage(documentId, page, blob).catch(() => undefined);
        }
        return preprocessImage(blob);
      }
      const bytes = await fetchPdfBytesForOcr(documentId, () =>
        fetchDocumentPdfBlob(documentId, { signal }),
      );
      const rendered = await renderPdfPageToBlob(bytes, page);
      return { blob: rendered.blob, width: rendered.width, height: rendered.height };
    },
    [documentId, isImageDocument],
  );

  const pause = useCallback(() => {
    if (!running || pausedRef.current) return;
    pausedRef.current = true;
    setPaused(true);
    // Abort the in-flight page; the loop retries it after resume (the page
    // was NOT committed, so resume never skips or duplicates work).
    pageAbortRef.current?.abort();
  }, [running]);

  const resume = useCallback(() => {
    if (!pausedRef.current) return;
    pausedRef.current = false;
    setPaused(false);
    wakeWaiters();
  }, [wakeWaiters]);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    pausedRef.current = false;
    setPaused(false);
    pageAbortRef.current?.abort();
    wakeWaiters();
  }, [wakeWaiters]);

  const run = useCallback(
    async (request: {
      scope: "pending" | "current";
      currentPage: number;
      /** Re-OCR everything, including pages that already have text. */
      force?: boolean;
    }) => {
      if (running) return;
      setError(null);
      setWarning(null);

      // ---- Target pages (resume-aware) ---------------------------------
      const done = new Set(readOcrDonePages(documentId));
      let targets: number[];
      if (request.scope === "current") {
        targets = [request.currentPage];
      } else if (request.force) {
        clearOcrDonePages(documentId);
        targets = pages.map((entry) => entry.page);
      } else {
        const needs = pages
          .filter((entry) => classifyPageTextStatus(entry.text) === "needs_ocr")
          .map((entry) => entry.page);
        targets = needs.filter((page) => !done.has(page));
      }
      if (targets.length === 0) {
        setError("No pages need OCR right now.");
        return;
      }

      // ---- Run ----------------------------------------------------------
      cancelledRef.current = false;
      pausedRef.current = false;
      setRunning(true);
      setPaused(false);
      void requestWakeLock();

      let client = clientRef.current;
      if (!client) {
        client = createOcrClient({
          onProgress: (stage, stageProgress) => {
            setProgress((current) => {
              if (!current) return current;
              // Overall percent = finished pages + this page's weighted
              // stage progress, so the bar moves smoothly within a page.
              const withinPage = stageFraction(stage, stageProgress);
              return {
                ...current,
                stage,
                stageProgress,
                percent: Math.min(
                  99,
                  Math.round(
                    ((pageIndexRef.current + withinPage) / current.total) * 100,
                  ),
                ),
              };
            });
          },
        });
        clientRef.current = client;
      }

      const committedPages: number[] = [];
      const blankPages: number[] = [];
      let lowestConfidence = 1;
      let index = 0;
      try {
        while (index < targets.length) {
          // Pause gate: wait until resumed or cancelled.
          while (pausedRef.current && !cancelledRef.current) {
            await new Promise<void>((resolve) => {
              pauseWaitersRef.current.push(resolve);
            });
          }
          if (cancelledRef.current) break;

          const page = targets[index];
          pageIndexRef.current = index;
          setProgress({
            page: index + 1,
            total: targets.length,
            percent: Math.round((index / targets.length) * 100),
            stage: "loading-engine",
            stageProgress: 0,
          });

          const pageAbort = new AbortController();
          pageAbortRef.current = pageAbort;
          try {
            const prepared = await preparePage(page, pageAbort.signal);
            const result = await client.recognize(
              {
                blob: prepared.blob,
                width: prepared.width,
                height: prepared.height,
                language,
              },
              pageAbort.signal,
            );
            const blank = !hasReadableOcrText(result.text);
            const commit: OcrCommit = {
              page,
              text: result.text,
              boxes: blank ? null : result.boxes,
              confidence: result.avgConfidence,
              language,
              blank,
            };
            if (blank) blankPages.push(page);
            else lowestConfidence = Math.min(lowestConfidence, result.avgConfidence);

            // 1) Local mirror FIRST: the page is converted on this device
            //    even if the server is asleep or 014 is missing.
            markOcrDonePage(documentId, page);
            await cachePageOcrBoxes(documentId, page, commit.boxes ?? {
              lines: [],
              words: [],
            });
            // 2) Backend commit (per page → cancel keeps finished pages).
            try {
              const saved = await savePageOcr(documentId, [
                {
                  page_number: page,
                  text: commit.text,
                  boxes: commit.boxes ? encodeOcrBoxes(commit.boxes) : null,
                  confidence: commit.confidence,
                  language: commit.language,
                },
              ]);
              if (saved.columns_missing) {
                setWarning(
                  "The server has not run its latest migration yet: OCR text is saved, highlight boxes are kept on this device only.",
                );
              }
            } catch {
              setWarning(
                "Could not reach the server for this page — the result is saved on this device and will sync on the next run.",
              );
            }
            onCommitted(commit);
            committedPages.push(page);
            index += 1;
          } catch (cause) {
            if (cancelledRef.current) break;
            if (pausedRef.current && isOcrCancelled(cause)) {
              // Paused mid-page: retry the SAME page after resume.
              continue;
            }
            if (isOcrCancelled(cause)) break;
            setError(
              cause instanceof Error ? cause.message : "OCR failed on this page.",
            );
            break;
          }
        }
      } finally {
        pageAbortRef.current = null;
        releaseWakeLock();
        setRunning(false);
        setPaused(false);
        setProgress(null);
        void client?.dispose().catch(() => undefined);
        clientRef.current = null;

        if (blankPages.length > 0) {
          setWarning(
            `No readable text detected on page${blankPages.length > 1 ? "s" : ""} ${blankPages.join(", ")}. Straighter, better-lit photos OCR best.`,
          );
        } else if (
          committedPages.length > 0 &&
          lowestConfidence < 0.5
        ) {
          setWarning(
            "Low confidence on some pages — angled or handwritten photos may need a straighter shot.",
          );
        }
        onRunComplete({
          committed: committedPages.length,
          blank: blankPages.length,
        });
      }
    },
    [
      documentId,
      language,
      onCommitted,
      onRunComplete,
      pages,
      preparePage,
      releaseWakeLock,
      requestWakeLock,
      running,
    ],
  );

  return {
    language,
    setLanguage,
    running,
    paused,
    progress,
    error,
    warning,
    setError,
    setWarning,
    modalOpen,
    openModal: () => setModalOpen(true),
    closeModal: () => setModalOpen(false),
    run,
    pause,
    resume,
    cancel,
  };
}

export type OcrController = ReturnType<typeof useOcrController>;
