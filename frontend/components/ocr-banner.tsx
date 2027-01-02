"use client";

/**
 * OCR surface for scanned / image-only pages (Batch 18).
 *
 * Two presentations of ONE controller (``useOcrController``):
 * - ``OcrBanner`` — the calm INLINE banner above the document when pages are
 *   detected as scans (never a blocking modal);
 * - ``OcrModal`` — the same controls in a dialog, opened from the unified
 *   More sheet's "OCR / Re-scan image pages" entry (zero duplicate logic).
 *
 * Both show the language selector (with the one-time download note), the
 * run-scope buttons, and live resumable progress
 * (``Page 3 / 12 · 48% · Pause/Cancel``).
 */

import { useState } from "react";

import { ScanTextIcon, XIcon } from "@/components/icons";
import {
  OCR_LANGUAGES,
  OCR_LANGUAGE_DOWNLOAD_NOTE,
  type OcrStage,
} from "@/lib/ocr-engine";
import type { OcrController } from "@/lib/use-ocr-controller";

const STAGE_LABELS: Record<OcrStage, string> = {
  "loading-engine": "Starting the on-device OCR engine…",
  "loading-language": "Loading the language pack (one-time download)…",
  recognizing: "Recognizing text…",
  done: "Finishing…",
};

interface OcrControlsProps {
  controller: OcrController;
  /** Pages currently detected as needing OCR (drives the run buttons). */
  pendingPages: number[];
  currentPage: number;
  /** Force re-scan also covers pages that already have text. */
  force: boolean;
  onForceChange: (next: boolean) => void;
  /** Banner mode hides the force toggle (More-sheet modal owns it). */
  showForce?: boolean;
}

function OcrControls({
  controller,
  pendingPages,
  currentPage,
  force,
  onForceChange,
  showForce = true,
}: OcrControlsProps) {
  const {
    language,
    setLanguage,
    running,
    paused,
    progress,
    error,
    warning,
    run,
    pause,
    resume,
    cancel,
  } = controller;

  return (
    <div className="space-y-3" data-ocr-controls="true">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-h-9 items-center gap-2 rounded-lg border border-line bg-black/30 px-2.5">
          <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-white/40">
            Language
          </span>
          <select
            value={language}
            disabled={running}
            aria-label="OCR language"
            onChange={(event) => setLanguage(event.target.value)}
            className="bg-transparent py-1.5 text-xs text-white focus:outline-none disabled:opacity-50"
          >
            {OCR_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code} className="bg-neutral-900">
                {lang.label}
              </option>
            ))}
          </select>
        </label>
        {showForce && (
          <label className="flex min-h-9 items-center gap-2 rounded-lg border border-line bg-black/30 px-2.5 text-xs text-white/70">
            <input
              type="checkbox"
              checked={force}
              disabled={running}
              onChange={(event) => onForceChange(event.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--reader-cursor)]"
            />
            Force re-scan (include pages that already have text)
          </label>
        )}
      </div>

      <p className="px-0.5 text-[10px] leading-snug text-white/40">
        {OCR_LANGUAGE_DOWNLOAD_NOTE}
      </p>

      {!running ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={pendingPages.length === 0 && !force}
            onClick={() => void run({ scope: "pending", currentPage, force })}
            className="inline-flex min-h-9 items-center gap-2 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ScanTextIcon className="h-4 w-4" aria-hidden="true" />
            {force
              ? "Re-scan all pages"
              : pendingPages.length > 0
                ? `Run OCR on ${pendingPages.length} image page${pendingPages.length > 1 ? "s" : ""}`
                : "Run OCR"}
          </button>
          <button
            type="button"
            onClick={() => void run({ scope: "current", currentPage })}
            className="inline-flex min-h-9 items-center rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-white/80 transition hover:border-accent/60 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
          >
            Current page only
          </button>
        </div>
      ) : (
        <div className="space-y-2" data-ocr-progress="true">
          <div className="flex items-center justify-between gap-2 text-xs text-white/80">
            <span className="font-mono tabular-nums">
              Page {progress?.page ?? 1} / {progress?.total ?? pendingPages.length} ·{" "}
              {progress?.percent ?? 0}%
            </span>
            <span className="truncate text-white/50">
              {STAGE_LABELS[progress?.stage ?? "recognizing"]}
            </span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-white/10"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress?.percent ?? 0}
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-200 motion-reduce:transition-none"
              style={{ width: `${progress?.percent ?? 0}%` }}
            />
          </div>
          <div className="flex gap-2">
            {paused ? (
              <button
                type="button"
                onClick={resume}
                className="inline-flex min-h-9 items-center rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-accent-strong"
              >
                Resume
              </button>
            ) : (
              <button
                type="button"
                onClick={pause}
                className="inline-flex min-h-9 items-center rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-white/80 transition hover:border-accent/60 hover:text-accent"
              >
                Pause
              </button>
            )}
            <button
              type="button"
              onClick={cancel}
              className="inline-flex min-h-9 items-center rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-white/80 transition hover:border-red-400/60 hover:text-red-300"
            >
              Cancel
            </button>
            <span className="self-center text-[10px] text-white/40">
              Finished pages stay converted — resume picks up where it stopped.
            </span>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="px-0.5 text-[11px] leading-snug text-red-300">
          {error}
        </p>
      )}
      {warning && !error && (
        <p role="status" className="px-0.5 text-[11px] leading-snug text-ochre">
          {warning}
        </p>
      )}
    </div>
  );
}

export interface OcrBannerProps {
  controller: OcrController;
  pendingPages: number[];
  currentPage: number;
}

/**
 * The calm inline banner: rendered above the document view only while the
 * document still has image-only pages (or an OCR run is in flight). Never a
 * blocking modal, never nags once every page is converted.
 */
export function OcrBanner({
  controller,
  pendingPages,
  currentPage,
}: OcrBannerProps) {
  const { running, progress, error, warning } = controller;
  const [force, setForce] = useState(false);

  if (!running && pendingPages.length === 0 && !error && !warning) {
    return null;
  }

  return (
    <div
      data-ocr-banner="true"
      className="mb-4 rounded-xl border border-accent/25 bg-accent/[0.06] px-4 py-3"
    >
      <div className="mb-2 flex items-center gap-2">
        <ScanTextIcon className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <p className="text-xs font-medium text-white/85">
          {running
            ? runningLabel(progress)
            : `${pendingPages.length} page${pendingPages.length > 1 ? "s" : ""} look${pendingPages.length > 1 ? "" : "s"} like scan${pendingPages.length > 1 ? "s" : ""} — convert them to readable text on this device.`}
        </p>
      </div>
      <OcrControls
        controller={controller}
        pendingPages={pendingPages}
        currentPage={currentPage}
        force={force}
        onForceChange={setForce}
        showForce={false}
      />
    </div>
  );
}

function runningLabel(progress: OcrController["progress"]): string {
  if (!progress) return "Running on-device OCR…";
  return `On-device OCR — page ${progress.page} of ${progress.total}`;
}

export interface OcrModalProps {
  controller: OcrController;
  pendingPages: number[];
  currentPage: number;
}

/**
 * The More-sheet entry point: the SAME controls in a dialog, plus the force
 * re-scan toggle. Opened by "OCR / Re-scan image pages"; closes on Escape /
 * backdrop / X (never while a run is in flight — cancel first).
 */
export function OcrModal({
  controller,
  pendingPages,
  currentPage,
}: OcrModalProps) {
  const { modalOpen, closeModal, running } = controller;
  const [force, setForce] = useState(false);

  if (!modalOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 backdrop-blur-sm sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="OCR / Re-scan image pages"
      data-ocr-modal="true"
    >
      <button
        type="button"
        aria-label="Close OCR panel"
        className="absolute inset-0 cursor-default"
        onClick={() => {
          if (!running) closeModal();
        }}
      />
      <div className="relative z-10 w-full max-w-md rounded-2xl border border-line bg-surface-low p-4 shadow-2xl">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
            <ScanTextIcon className="h-4 w-4 text-accent" aria-hidden="true" />
            OCR / Re-scan image pages
          </h2>
          <button
            type="button"
            aria-label="Close"
            disabled={running}
            onClick={closeModal}
            className="icon-button h-8 w-8 disabled:opacity-40"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>
        <p className="mb-3 text-[11px] leading-snug text-white/50">
          Recognition runs entirely on this device — nothing is uploaded for
          processing. Original photos are stored permanently; only the text
          and highlight boxes sync.
        </p>
        <OcrControls
          controller={controller}
          pendingPages={pendingPages}
          currentPage={currentPage}
          force={force}
          onForceChange={setForce}
        />
      </div>
    </div>
  );
}