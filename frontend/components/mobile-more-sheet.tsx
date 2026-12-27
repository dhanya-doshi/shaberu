"use client";

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { useAppearance } from "@/components/appearance-provider";
import {
  ArrowDownIcon,
  BookmarkIcon,
  CheckIcon,
  DownloadIcon,
  FocusIcon,
  HighlightIcon,
  ListIcon,
  SearchIcon,
  SparklesIcon,
  TimerIcon,
  TrashIcon,
  XIcon,
} from "@/components/icons";
import { KittenAutoRetryToggle } from "@/components/kitten-auto-retry-toggle";
import { SleepTimerPanel } from "@/components/sleep-timer-control";
import { Toggle } from "@/components/toggle";
import { usePlayback } from "@/components/playback-provider";
import {
  getKittenStatus,
  describeKittenDiagnostics,
  setKittenForceOverride,
  setKittenThreadPreference,
  subscribeKittenTts,
} from "@/lib/kitten-tts";
import { KITTEN_THREAD_OPTIONS } from "@/lib/kitten-runtime";
import {
  getNeuralOnlyPreference,
  setNeuralOnlyPreference,
} from "@/lib/neural-only";
import {
  clearTtsAudioCache,
  getTtsAudioCacheSize,
} from "@/lib/tts-audio-cache";
import {
  clearPdfBlobCache,
  getPdfBlobCacheStats,
} from "@/lib/pdf-blob-cache";
import { THEME_OPTIONS, type ThemeId } from "@/lib/appearance";
import type { SearchMatch } from "@/lib/annotations";
import {
  SHEET_MAX_SPEED,
  SHEET_MIN_SPEED,
  sheetSwipeDismisses,
} from "@/lib/mobile-sheet";
import type { PdfViewMode } from "@/lib/pdf-view";
import type { Bookmark, Highlight } from "@/lib/types";

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";



// ---------------------------------------------------------------------------
// Generic 80dvh / 20dvh sheet shell (Batch 14)
// ---------------------------------------------------------------------------

export interface MobileMoreSheetProps {
  open: boolean;
  onClose: () => void;
  /** Grab-strip title (the document/screen name). */
  title: string;
  /** Optional small pill on the grab strip (speed, page position, …). */
  pill?: ReactNode;
  /** Dialog aria-label override. */
  label?: string;
  children: ReactNode;
}

/**
 * Reusable mobile More sheet: an exact 80dvh / 20dvh split rendered in a
 * portal with dynamic viewport units (`dvh`, never `vh` — no Android
 * address-bar jumps).
 *
 * - **Top 20%** — a stationary blurred backdrop (`fixed top-0 inset-x-0
 *   h-[20dvh]`, `backdrop-filter: blur(10px) saturate(1.08)` + subtle
 *   theme-aware tint). It stays completely fixed while the sheet body
 *   scrolls, exists ONLY while the sheet is open (zero blur during normal
 *   reading/scrolling), and tapping anywhere inside it dismisses the sheet.
 * - **Bottom 80%** — the scrollable sheet (`fixed bottom-0 inset-x-0
 *   h-[80dvh]`) with a smooth translateY slide-up, a fixed grab/header
 *   strip (title + X + pill), swipe-down-to-dismiss on the grab handle
 *   (pointer capture + snap-back), and an independently scrollable inner
 *   body (`min-h-0 flex-1 overflow-y-auto overscroll-contain touch-pan-y`
 *   with safe-area bottom padding).
 *
 * Accessibility & safety: `Esc` dismisses, a subtle haptic tick fires on
 * open/dismiss (`navigator.vibrate?.(10)`), focus returns to the trigger on
 * close, and the body scroll-lock is ALWAYS restored in the effect cleanup
 * (close, Back, or route switch) so `document.body` or the PDF viewer's
 * `overflow-y-auto` is never left stuck locked.
 *
 * Theme fidelity: rounded `rounded-t-2xl` top corners and solid matte fills
 * on Black & Blue / Warm; the `globals.css` editorial rules give Editorial
 * Light/Dark a sharp 2px top edge, a 2px border, and zero-blur square
 * controls with `#111110` ink on `#FFD000` accents.
 */
export function MobileMoreSheet({
  open,
  onClose,
  title,
  pill,
  label,
  children,
}: MobileMoreSheetProps) {
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const dragStateRef = useRef<{
    startY: number;
    pointerId: number;
  } | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // Esc-to-dismiss, focus return, and the body scroll-lock. The cleanup runs
  // on close, on unmount, and on route switches — the lock is always undone.
  useEffect(() => {
    if (!open) return undefined;
    restoreFocusRef.current =
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const body = typeof document !== "undefined" ? document.body : null;
    const prevOverflow = body?.style.overflow ?? "";
    const prevOverscroll = body?.style.overscrollBehavior ?? "";
    if (body) {
      body.style.overflow = "hidden";
      body.style.overscrollBehavior = "none";
    }
    navigator.vibrate?.(10);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (body) {
        body.style.overflow = prevOverflow;
        body.style.overscrollBehavior = prevOverscroll;
      }
      const restore = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (restore && document.contains(restore)) {
        restore.focus();
      }
    };
  }, [open, onClose]);

  if (!open || typeof document === "undefined") return null;

  const dismiss = () => {
    navigator.vibrate?.(10);
    onClose();
  };

  const onGrabPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    dragStateRef.current = { startY: event.clientY, pointerId: event.pointerId };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture can be unavailable in older embedded webviews.
    }
  };

  const onGrabPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag) return;
    const delta = event.clientY - drag.startY;
    setDragOffset(delta > 0 ? delta : 0);
  };

  const onGrabPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    dragStateRef.current = null;
    setDragOffset(null);
    if (!drag) return;
    const delta = Math.max(event.clientY - drag.startY, 0);
    if (sheetSwipeDismisses(delta)) dismiss();
    // Otherwise the sheet snaps back (the transform simply resets).
  };

  const onGrabPointerCancel = () => {
    dragStateRef.current = null;
    setDragOffset(null);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[90] lg:hidden"
      role="dialog"
      aria-modal="true"
      aria-label={label ?? "More"}
    >
      {/* Stationary blurred top 20% backdrop: fixed while the sheet scrolls,
          blur applied strictly while open, tap anywhere to dismiss. */}
      <div
        data-sheet-backdrop=""
        className="fixed left-0 right-0 top-0 z-0 h-[20dvh] cursor-pointer"
        style={{
          backdropFilter: "blur(10px) saturate(1.08)",
          WebkitBackdropFilter: "blur(10px) saturate(1.08)",
          backgroundColor: "rgb(var(--shaberu-bg-rgb, 0 0 0) / 0.28)",
        }}
        onClick={dismiss}
        aria-hidden="true"
      />
      {/* Bottom 80% scrollable sheet. */}
      <div
        data-mobile-more-sheet=""
        className={`mobile-more-sheet fixed inset-x-0 bottom-0 z-10 flex h-[80dvh] flex-col overflow-hidden rounded-t-2xl border border-line bg-black shadow-dock ${
          dragOffset === null ? "animate-slide-up" : ""
        }`}
        style={
          dragOffset !== null
            ? { transform: `translateY(${dragOffset}px)` }
            : undefined
        }
      >
        <div
          data-sheet-grab=""
          className="shrink-0 cursor-grab touch-none px-4 pb-1.5 pt-2.5 active:cursor-grabbing"
          onPointerDown={onGrabPointerDown}
          onPointerMove={onGrabPointerMove}
          onPointerUp={onGrabPointerUp}
          onPointerCancel={onGrabPointerCancel}
          onLostPointerCapture={onGrabPointerCancel}
        >
          <div
            className="mx-auto h-1 w-10 rounded-full bg-white/20"
            aria-hidden="true"
          />
          <div className="mt-2 flex items-center justify-between gap-2">
            <h2 className="min-w-0 truncate font-title text-[13px] font-semibold text-white">
              {title}
            </h2>
            <div className="flex shrink-0 items-center gap-2">
              {pill && (
                <span
                  data-sheet-pill=""
                  className="rounded-full border border-line bg-surface-low px-2 py-0.5 font-mono text-[9px] tabular-nums text-white/60"
                >
                  {pill}
                </span>
              )}
              <button
                type="button"
                className={`icon-button h-8 w-8 shrink-0 ${FOCUS_RING}`}
                aria-label="Close"
                onClick={dismiss}
              >
                <XIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
        {/* Independently scrollable inner body. */}
        <div
          data-sheet-body=""
          className="hide-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain touch-pan-y px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-1"
        >
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Reader-specific sections
// ---------------------------------------------------------------------------

function SheetSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-4 first:mt-2" aria-label={title}>
      <h3 className="px-1 pb-1.5 font-mono text-[9px] uppercase tracking-[0.18em] text-white/40">
        {title}
      </h3>
      <div className="flex flex-col gap-1.5">{children}</div>
    </section>
  );
}

function SheetButton({
  onClick,
  children,
  pressed,
  className = "",
}: {
  onClick: () => void;
  children: ReactNode;
  pressed?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={`flex min-h-11 items-center gap-2 rounded-xl border px-3 py-2 text-left text-[11px] font-medium transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
        pressed
          ? "border-accent bg-accent/10 text-accent"
          : "border-line text-white/75 hover:border-accent/50 hover:text-white"
      } ${className}`}
    >
      {children}
    </button>
  );
}

function formatCacheMb(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(0, Math.round(bytes / 1024))} KB`;
}

export interface ReaderMoreSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  page: number;
  pageCount: number;
  onOpenToc: () => void;
  onOpenTimeline: () => void;
  autoScroll: boolean;
  onToggleAutoScroll: () => void;
  focusMode: boolean;
  onToggleFocus: () => void;
  mode: "clean" | "page";
  onModeChange: (mode: "clean" | "page") => void;
  hasPdf: boolean;
  pdfViewMode: PdfViewMode;
  onPdfViewModeChange: (mode: PdfViewMode) => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  searchMatches: SearchMatch[];
  onSelectMatch: (index: number) => void;
  bookmarks: Bookmark[];
  currentBookmarkPage: number | null;
  onToggleBookmark: () => void;
  onJumpToBookmark: (bookmark: Bookmark) => void;
  onRemoveBookmark: (bookmark: Bookmark) => void;
  highlights: Highlight[];
  onJumpToHighlight: (highlight: Highlight) => void;
  onRemoveHighlight: (highlightId: string) => void;
  kittenVoiceSelected: boolean;
  pagePrep: { done: number; total: number } | null;
  onPreparePage: () => void;
  onCancelPagePrep: () => void;
  onOpenVoiceStudio: () => void;
  onOpenDocumentTools: () => void;
  offline: boolean;
  downloading: boolean;
  onDownloadChapter: () => void;
}

/**
 * The five Batch 14 sections inside the 80% sheet: Quick Strip, Reading &
 * Layout, Book & Study, Appearance, and Audio & Storage. Everything the
 * decluttered mobile header/dock shifted into the sheet lives here.
 */
export function ReaderMoreSheet(props: ReaderMoreSheetProps) {
  const player = usePlayback();
  const appearance = useAppearance();
  const kitten = useSyncExternalStore(
    subscribeKittenTts,
    getKittenStatus,
    getKittenStatus,
  );
  const [neuralOnly, setNeuralOnly] = useState(false);
  const [neuralCacheBytes, setNeuralCacheBytes] = useState(0);
  const [pdfCacheBytes, setPdfCacheBytes] = useState(0);

  useEffect(() => {
    setNeuralOnly(getNeuralOnlyPreference());
  }, [props.open]);

  useEffect(() => {
    if (!props.open) return;
    let active = true;
    getTtsAudioCacheSize()
      .then((bytes) => {
        if (active) setNeuralCacheBytes(bytes);
      })
      .catch(() => undefined);
    getPdfBlobCacheStats()
      .then((stats) => {
        if (active) setPdfCacheBytes(stats.totalBytes);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [props.open]);

  const { onClose } = props;
  const pill = (
    <>
      {player.rate.toFixed(2)}x · Page {props.page}/{props.pageCount}
    </>
  );

  return (
    <MobileMoreSheet
      open={props.open}
      onClose={onClose}
      title={props.title}
      pill={pill}
      label="Reader more options"
    >
      {/* 1. Quick Strip -------------------------------------------------- */}
      <SheetSection title="Quick strip">
        {/* Speed selector: 0.75x – 2.00x slider (the comfortable reading
            band; the desktop dock keeps the full 0.5x–3.0x SpeedPopover). */}
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/40">
              Speed
            </span>
            <span className="font-mono text-[12px] font-semibold tabular-nums text-white">
              {player.rate.toFixed(2)}x
            </span>
          </div>
          <input
            type="range"
            min={SHEET_MIN_SPEED}
            max={SHEET_MAX_SPEED}
            step={0.05}
            value={Math.min(
              Math.max(player.rate, SHEET_MIN_SPEED),
              SHEET_MAX_SPEED,
            )}
            onChange={(event) => player.setRate(Number(event.target.value))}
            className="mt-2 h-6 w-full accent-accent"
            aria-label={`Playback speed ${player.rate.toFixed(2)} times`}
          />
          <div className="mt-0.5 flex justify-between font-mono text-[9px] text-white/30">
            <span>{SHEET_MIN_SPEED.toFixed(2)}x</span>
            <span>{SHEET_MAX_SPEED.toFixed(2)}x</span>
          </div>
        </div>
        <SheetButton onClick={props.onOpenToc}>
          <ListIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          TOC / Pages
        </SheetButton>
        <SheetButton onClick={props.onOpenTimeline}>
          <SparklesIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Reading timeline
        </SheetButton>
        <SheetButton
          onClick={props.onToggleAutoScroll}
          pressed={props.autoScroll}
        >
          <ArrowDownIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Auto-scroll
        </SheetButton>
        <SheetButton onClick={props.onToggleFocus} pressed={props.focusMode}>
          <FocusIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Focus mode
        </SheetButton>
      </SheetSection>

      {/* 2. Reading & Layout --------------------------------------------- */}
      <SheetSection title="Reading & layout">
        <div
          className="flex items-center gap-1"
          role="group"
          aria-label="Reading view"
        >
          {props.hasPdf && (
            <button
              type="button"
              aria-pressed={props.mode === "page"}
              onClick={() => props.onModeChange("page")}
              className={`min-h-10 flex-1 rounded-xl border px-3 text-[11px] font-medium transition ${FOCUS_RING} ${
                props.mode === "page"
                  ? "border-accent bg-accent/10 text-accent"
                  : "border-line text-white/70"
              }`}
            >
              Document View
            </button>
          )}
          <button
            type="button"
            aria-pressed={props.mode === "clean"}
            onClick={() => props.onModeChange("clean")}
            className={`min-h-10 flex-1 rounded-xl border px-3 text-[11px] font-medium transition ${FOCUS_RING} ${
              props.mode === "clean"
                ? "border-accent bg-accent/10 text-accent"
                : "border-line text-white/70"
            }`}
          >
            Clean Text
          </button>
        </div>
        <div
          className="flex flex-col gap-1"
          role="group"
          aria-label="PDF layout mode"
        >
          {(
            [
              { id: "single", label: "Single Page" },
              { id: "vertical", label: "Vertical Scroll" },
              { id: "swipe", label: "Horizontal Swipe" },
            ] as Array<{ id: PdfViewMode; label: string }>
          ).map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={props.pdfViewMode === option.id}
              onClick={() => props.onPdfViewModeChange(option.id)}
              className={`min-h-10 rounded-xl border px-3 text-left text-[11px] font-medium transition ${FOCUS_RING} ${
                props.pdfViewMode === option.id
                  ? "border-accent bg-accent/10 text-accent"
                  : "border-line text-white/70"
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <Toggle
            checked={appearance.settings.applyThemeToPdf}
            onChange={(next) =>
              appearance.updateSettings({ applyThemeToPdf: next })
            }
            aria-label="Apply theme to PDF"
            label="Apply theme to PDF"
            hint="Tint the document surface with the active theme"
          />
        </div>
      </SheetSection>

      {/* 3. Book & Study -------------------------------------------------- */}
      <SheetSection title="Book & study">
        <label className="flex min-h-11 items-center gap-2 rounded-xl border border-line bg-surface-low px-3">
          <SearchIcon className="h-4 w-4 shrink-0 text-white/45" aria-hidden="true" />
          <input
            type="search"
            value={props.searchQuery}
            onChange={(event) => props.onSearchQueryChange(event.target.value)}
            placeholder="Search in this document"
            aria-label="Search in this document"
            className="min-w-0 flex-1 bg-transparent py-2 text-[12px] text-white placeholder:text-white/35 focus:outline-none"
          />
        </label>
        {props.searchQuery.trim() && (
          <p className="px-1 font-mono text-[9px] text-white/45" role="status">
            {props.searchMatches.length} match
            {props.searchMatches.length === 1 ? "" : "es"}
          </p>
        )}
        {props.searchMatches.slice(0, 6).map((match, index) => (
          <button
            key={`${match.page}-${match.sentence}-${index}`}
            type="button"
            onClick={() => props.onSelectMatch(index)}
            className={`min-h-10 rounded-xl border border-line px-3 py-1.5 text-left text-[11px] text-white/70 transition hover:border-accent/50 hover:text-white ${FOCUS_RING}`}
          >
            <span className="font-mono text-[9px] text-white/40">
              Page {match.page}
            </span>{" "}
            <span className="line-clamp-1">{match.text}</span>
          </button>
        ))}

        <div className="mt-1 flex items-center justify-between gap-2 px-1">
          <span className="flex items-center gap-1.5 font-mono text-[9px] uppercase tracking-[0.16em] text-white/45">
            <BookmarkIcon className="h-3.5 w-3.5" aria-hidden="true" />
            Bookmarks ({props.bookmarks.length})
          </span>
          <button
            type="button"
            onClick={props.onToggleBookmark}
            className={`rounded-full border border-line px-2.5 py-1 font-label text-[10px] text-white/65 transition hover:border-accent/50 hover:text-white motion-reduce:transition-none ${FOCUS_RING}`}
          >
            {props.currentBookmarkPage !== null
              ? "Remove page bookmark"
              : "Bookmark page"}
          </button>
        </div>
        {props.bookmarks.length === 0 ? (
          <p className="px-1 text-[10px] text-white/35">No bookmarks yet.</p>
        ) : (
          props.bookmarks.slice(0, 8).map((bookmark) => (
            <div
              key={bookmark.id}
              className="flex items-center gap-1.5 rounded-xl border border-line px-2 py-1"
            >
              <button
                type="button"
                onClick={() => props.onJumpToBookmark(bookmark)}
                className={`min-w-0 flex-1 py-1 text-left text-[11px] text-white/75 transition hover:text-accent ${FOCUS_RING}`}
              >
                <span className="font-mono text-[9px] text-white/40">
                  Page {bookmark.page_number}
                </span>{" "}
                <span className="line-clamp-1">{bookmark.label}</span>
              </button>
              <button
                type="button"
                aria-label={`Delete bookmark on page ${bookmark.page_number}`}
                onClick={() => props.onRemoveBookmark(bookmark)}
                className={`shrink-0 rounded-full p-1.5 text-white/45 transition hover:text-ochre ${FOCUS_RING}`}
              >
                <TrashIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          ))
        )}

        <div className="mt-1 flex items-center gap-1.5 px-1 font-mono text-[9px] uppercase tracking-[0.16em] text-white/45">
          <HighlightIcon className="h-3.5 w-3.5" aria-hidden="true" />
          Highlights ({props.highlights.length})
        </div>
        {props.highlights.length === 0 ? (
          <p className="px-1 text-[10px] text-white/35">
            No highlights yet — select text to highlight.
          </p>
        ) : (
          props.highlights.slice(0, 8).map((highlight) => (
            <div
              key={highlight.id}
              className="flex items-center gap-1.5 rounded-xl border border-line px-2 py-1"
            >
              <button
                type="button"
                onClick={() => props.onJumpToHighlight(highlight)}
                className={`min-w-0 flex-1 py-1 text-left text-[11px] text-white/75 transition hover:text-accent ${FOCUS_RING}`}
              >
                <span className="font-mono text-[9px] text-white/40">
                  Page {highlight.page_number}
                </span>{" "}
                <span className="line-clamp-1">{highlight.text}</span>
              </button>
              <button
                type="button"
                aria-label={`Delete highlight on page ${highlight.page_number}`}
                onClick={() => props.onRemoveHighlight(highlight.id)}
                className={`shrink-0 rounded-full p-1.5 text-white/45 transition hover:text-ochre ${FOCUS_RING}`}
              >
                <TrashIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          ))
        )}

        <div className="mt-1 flex items-center gap-1.5 px-1 font-mono text-[9px] uppercase tracking-[0.16em] text-white/45">
          <TimerIcon className="h-3.5 w-3.5" aria-hidden="true" />
          Sleep timer
        </div>
        <SleepTimerPanel />

        {props.kittenVoiceSelected && (
          <div className="mt-1 rounded-xl border border-line bg-surface-low px-3 py-2">
            {props.pagePrep ? (
              <div className="flex items-center justify-between gap-2">
                <span
                  role="status"
                  aria-live="polite"
                  className="font-mono text-[10px] tabular-nums text-white/65"
                >
                  Preparing page… {props.pagePrep.done} / {props.pagePrep.total}
                </span>
                <button
                  type="button"
                  data-cancel-page-prep-sheet
                  onClick={props.onCancelPagePrep}
                  className={`rounded-full border border-line px-2.5 py-1 font-label text-[10px] text-white/60 transition hover:border-ochre/50 hover:text-ochre motion-reduce:transition-none ${FOCUS_RING}`}
                >
                  Cancel
                </button>
                <span
                  className="h-1 w-16 overflow-hidden rounded-full bg-white/15"
                  aria-hidden="true"
                >
                  <span
                    className="block h-full rounded-full bg-accent transition-[width] duration-300 motion-reduce:transition-none"
                    style={{
                      width:
                        props.pagePrep.total > 0
                          ? `${Math.round(
                              (props.pagePrep.done / props.pagePrep.total) *
                                100,
                            )}%`
                          : "0%",
                    }}
                  />
                </span>
              </div>
            ) : (
              <button
                type="button"
                data-prepare-page-sheet
                onClick={props.onPreparePage}
                className={`inline-flex min-h-9 w-full items-center justify-center gap-1.5 rounded-full border border-accent/40 bg-accent/10 px-3 py-1.5 font-label text-[11px] font-semibold text-accent transition hover:bg-accent/20 motion-reduce:transition-none ${FOCUS_RING}`}
              >
                <SparklesIcon className="h-3.5 w-3.5" aria-hidden="true" />
                Prepare this page
              </button>
            )}
          </div>
        )}

        <SheetButton onClick={props.onOpenVoiceStudio}>
          <SparklesIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Voice studio
        </SheetButton>
        <SheetButton onClick={props.onOpenDocumentTools}>
          <BookmarkIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Document tools (rename, delete, offline)
        </SheetButton>
        {!props.offline && (
          <SheetButton onClick={props.onDownloadChapter}>
            <DownloadIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
            {props.downloading ? "Saving page…" : "Save page for offline"}
          </SheetButton>
        )}
        {props.offline && (
          <p className="flex items-center gap-1.5 px-1 font-mono text-[9px] text-tertiary">
            <CheckIcon className="h-3 w-3" aria-hidden="true" />
            Offline cached
          </p>
        )}
      </SheetSection>

      {/* 4. Appearance ---------------------------------------------------- */}
      <SheetSection title="Appearance">
        <div
          className="grid grid-cols-2 gap-1.5"
          role="group"
          aria-label="Theme"
        >
          {THEME_OPTIONS.map((option) => {
            const active = appearance.settings.theme === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  appearance.updateSettings({ theme: option.id as ThemeId })
                }
                className={`min-h-10 rounded-xl border px-3 text-left text-[11px] font-medium transition ${FOCUS_RING} ${
                  active
                    ? "border-accent bg-accent/10 text-accent"
                    : "border-line text-white/70 hover:border-accent/50 hover:text-white"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </SheetSection>

      {/* 5. Audio & Storage ----------------------------------------------- */}
      <SheetSection title="Audio & storage">
        <SheetButton onClick={props.onOpenVoiceStudio}>
          <SparklesIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Choose a voice
        </SheetButton>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <Toggle
            checked={neuralOnly}
            onChange={(next) => {
              setNeuralOnly(next);
              setNeuralOnlyPreference(next);
            }}
            aria-label="Neural voices only (no browser fallback)"
            label="Neural voices only"
            hint="No browser fallback — playback pauses and buffers instead"
          />
        </div>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <span className="font-mono text-[8px] uppercase tracking-wide text-white/40">
            WASM threads
          </span>
          <div
            role="group"
            aria-label="KittenTTS WASM threads"
            className="mt-1 inline-flex items-center gap-0.5 rounded-full border border-line bg-black/30 p-0.5"
          >
            {KITTEN_THREAD_OPTIONS.map((option) => {
              const active = kitten.threadPreference === option;
              return (
                <button
                  key={String(option)}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setKittenThreadPreference(option)}
                  className={`min-h-6 rounded-full px-2 font-mono text-[9px] transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                    active
                      ? "bg-accent text-black"
                      : "text-white/55 hover:text-white"
                  }`}
                >
                  {option === "auto" ? "Auto" : String(option)}
                </button>
              );
            })}
          </div>
        </div>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <KittenAutoRetryToggle />
        </div>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <Toggle
            checked={kitten.forceOverride}
            onChange={(next) => setKittenForceOverride(next)}
            aria-label="Use KittenTTS anyway"
            label="Use KittenTTS Anyway"
            hint="Bypass the slow-engine fallback for this session"
          />
        </div>
        <p
          role="status"
          data-kitten-diagnostics-sheet
          className="px-1 font-mono text-[9px] leading-snug text-white/55"
        >
          {describeKittenDiagnostics(kitten)}
        </p>
        <SheetButton
          onClick={() => {
            void clearTtsAudioCache().then(() => {
              getTtsAudioCacheSize()
                .then(setNeuralCacheBytes)
                .catch(() => undefined);
            });
          }}
        >
          <TrashIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Clear neural audio cache ({formatCacheMb(neuralCacheBytes)})
        </SheetButton>
        <SheetButton
          onClick={() => {
            void clearPdfBlobCache().then(() => {
              getPdfBlobCacheStats()
                .then((stats) => setPdfCacheBytes(stats.totalBytes))
                .catch(() => undefined);
            });
          }}
        >
          <TrashIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Clear offline PDF cache ({formatCacheMb(pdfCacheBytes)})
        </SheetButton>
      </SheetSection>
    </MobileMoreSheet>
  );
}