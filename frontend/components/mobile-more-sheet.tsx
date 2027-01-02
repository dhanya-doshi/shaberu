"use client";

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";

import { useAppearance } from "@/components/appearance-provider";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  ListIcon,
  MicIcon,
  ScanTextIcon,
  SearchIcon,
  SparklesIcon,
  TrashIcon,
  XIcon,
} from "@/components/icons";
import { AutoSkipSettingsPanel } from "@/components/auto-skip-settings";
import { HoldToConfirmButton } from "@/components/hold-to-confirm-button";
import { KittenAutoRetryToggle } from "@/components/kitten-auto-retry-toggle";
import { SleepTimerPanel } from "@/components/sleep-timer-control";
import { Toggle } from "@/components/toggle";
import { usePlayback } from "@/components/playback-provider";
import {
  ApiError,
  deleteDocument,
  errorMessage,
  getBookUsageStats,
  renameDocument,
} from "@/lib/api";
import {
  describeKittenDiagnostics,
  getKittenStatus,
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
import { removeCachedDocument, updateCachedDocument } from "@/lib/library-cache";
import {
  CURSOR_COLOR_PRESETS,
  MAX_READER_FONT_SIZE,
  MIN_READER_FONT_SIZE,
  READER_FONTS,
  THEME_OPTIONS,
  clampReaderFontSize,
  type ThemeId,
} from "@/lib/appearance";
import {
  HIGHLIGHT_COLORS,
  filterHighlights,
  type SearchMatch,
} from "@/lib/annotations";
import {
  formatUsageDuration,
  formatUsageWords,
} from "@/lib/usage-analytics";
import {
  SHEET_MAX_SPEED,
  SHEET_MIN_SPEED,
  sheetSwipeDismisses,
} from "@/lib/mobile-sheet";
import type { PdfViewMode } from "@/lib/pdf-view";
import type {
  AutoSkipOverrides,
  BookUsageStats,
  Bookmark,
  Highlight,
  HighlightColor,
} from "@/lib/types";

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** Quick-strip speed presets (0.75x – 2.00x band). */
const SPEED_PRESETS = [0.75, 1, 1.25, 1.5, 1.75, 2];

// ---------------------------------------------------------------------------
// Generic 80dvh / 20dvh sheet shell (Batch 14, unchanged contract)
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
      className="fixed inset-0 z-[90]"
      role="dialog"
      aria-modal="true"
      aria-label={label ?? "More"}
    >
      {/* Mobile (<768px): stationary blurred top 20% backdrop — fixed while
          the sheet scrolls, blur applied strictly while open, tap anywhere
          to dismiss. */}
      <div
        data-sheet-backdrop=""
        className="fixed left-0 right-0 top-0 z-0 h-[20dvh] cursor-pointer md:hidden"
        style={{
          backdropFilter: "blur(10px) saturate(1.08)",
          WebkitBackdropFilter: "blur(10px) saturate(1.08)",
          backgroundColor: "rgb(var(--shaberu-bg-rgb, 0 0 0) / 0.28)",
        }}
        onClick={dismiss}
        aria-hidden="true"
      />
      {/* PC / tablet (md:+): blurred dimmed backdrop behind the centered
          floating modal — click outside or Esc closes cleanly. */}
      <div
        data-sheet-backdrop-desktop=""
        className="fixed inset-0 z-0 hidden cursor-pointer bg-black/45 backdrop-blur-md md:block"
        onClick={dismiss}
        aria-hidden="true"
      />
      {/* Bottom 80% scrollable sheet on mobile; the SAME panel becomes a
          narrow centered floating modal (max-w-[560px] w-[92vw]
          max-h-[82dvh]) on md:+ — sharp corners on Editorial themes via the
          globals.css rules. */}
      <div
        data-mobile-more-sheet=""
        className={`mobile-more-sheet fixed inset-x-0 bottom-0 z-10 flex h-[80dvh] flex-col overflow-hidden rounded-t-2xl border border-line bg-black shadow-dock md:inset-0 md:m-auto md:h-auto md:max-h-[82dvh] md:w-[92vw] md:max-w-[560px] md:rounded-xl ${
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
// Unified reader sheet (Batch 16): ONE 80/20 sheet, six sticky tabs
// ---------------------------------------------------------------------------

export type MoreTabId = "quick" | "look" | "study" | "skip" | "audio" | "file";

const MORE_TABS: Array<{ id: MoreTabId; label: string }> = [
  { id: "quick", label: "Quick" },
  { id: "look", label: "Look" },
  { id: "study", label: "Study" },
  { id: "skip", label: "Skip" },
  { id: "audio", label: "Audio" },
  { id: "file", label: "File" },
];

/** Last-opened tab persistence (brief; defaults to Quick). */
const MORE_TAB_STORAGE_KEY = "shaberu_more_tab";

function readStoredMoreTab(): MoreTabId {
  if (typeof window === "undefined") return "quick";
  try {
    const stored = window.localStorage.getItem(MORE_TAB_STORAGE_KEY);
    return MORE_TABS.some((tab) => tab.id === stored)
      ? (stored as MoreTabId)
      : "quick";
  } catch {
    return "quick";
  }
}

function writeStoredMoreTab(tab: MoreTabId): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MORE_TAB_STORAGE_KEY, tab);
  } catch {
    // Best effort.
  }
}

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
  bookId: string;
  page: number;
  pageCount: number;
  /** Tab to open on (quick actions / deep links); defaults to the last tab. */
  openTab?: MoreTabId;
  /**
   * Batch 17: temporary / document-less surfaces (Pasted Text). Hides every
   * document-only control — the Skip (Auto-Skip) tab, Bookmarks, Highlights,
   * TOC / Pages, Apply theme to PDF, and the offline PDF file tools. Real
   * PDF/document views keep all of them.
   */
  ephemeral?: boolean;
  // Quick
  onOpenToc: () => void;
  autoScroll: boolean;
  onToggleAutoScroll: () => void;
  focusMode: boolean;
  onToggleFocus: () => void;
  mode: "clean" | "page";
  onModeChange: (mode: "clean" | "page") => void;
  hasPdf: boolean;
  pdfViewMode: PdfViewMode;
  onPdfViewModeChange: (mode: PdfViewMode) => void;
  quickStripVisible: boolean;
  onQuickStripChange: (next: boolean) => void;
  // Study
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  searchMatches: SearchMatch[];
  activeMatchIndex: number;
  onSelectMatch: (index: number) => void;
  bookmarks: Bookmark[];
  currentBookmarkPage: number | null;
  onToggleBookmark: () => void;
  onJumpToBookmark: (bookmark: Bookmark) => void;
  onRemoveBookmark: (bookmark: Bookmark) => void;
  highlights: Highlight[];
  onJumpToHighlight: (highlight: Highlight) => void;
  onRemoveHighlight: (highlightId: string) => void;
  onOpenRecap: () => void;
  onOpenCompanion: () => void;
  onOpenVoiceStudio: () => void;
  // Skip
  autoSkipOverrides: AutoSkipOverrides;
  onAutoSkipChange: (overrides: AutoSkipOverrides) => void;
  onAutoSkipReset?: () => void;
  // Audio
  kittenVoiceSelected: boolean;
  pagePrep: { done: number; total: number } | null;
  onPreparePage: () => void;
  onCancelPagePrep: () => void;
  /**
   * Batch 17: subtle desktop link inside Audio — "Prepare chapter before
   * opening…" (the prominent phone entries live on library cards and the
   * post-upload prompt).
   */
  onPrepareChapter?: () => void;
  // File
  onTitleChange: (title: string) => void;
  offline: boolean;
  downloading: boolean;
  onDownloadChapter: () => void;
  fileAvailable: boolean;
  onRestoreFile: (file: File) => void;
  onDeleted: () => void;
  /**
   * Batch 18: opens the shared on-device OCR run panel (the same controller
   * as the inline scanned-pages banner — zero duplicate controls). Shown on
   * the File tab only when the document actually has OCR-able pages.
   */
  onOpenOcr?: () => void;
  /** Pages currently detected as needing OCR (drives the entry's label). */
  ocrPendingPages?: number;
}

/**
 * The ONE unified reader More sheet (Batch 16): six sticky category tabs —
 * Quick / Look / Study / Skip / Audio / File — so every tool is reachable in
 * one tap with zero duplicates and NO separate document-tools screen. The
 * old full-screen drawer is retired; its rename / delete / offline / stats /
 * search / annotation flows live here as tabs.
 */
export function ReaderMoreSheet(props: ReaderMoreSheetProps) {
  const player = usePlayback();
  const appearance = useAppearance();
  const router = useRouter();
  const kitten = useSyncExternalStore(
    subscribeKittenTts,
    getKittenStatus,
    getKittenStatus,
  );
  const [tab, setTab] = useState<MoreTabId>("quick");
  const [neuralOnly, setNeuralOnly] = useState(false);
  const [neuralCacheBytes, setNeuralCacheBytes] = useState(0);
  const [pdfCacheBytes, setPdfCacheBytes] = useState(0);
  const [highlightFilter, setHighlightFilter] = useState<
    HighlightColor | "all"
  >("all");
  const [titleDraft, setTitleDraft] = useState(props.title);
  const [renaming, setRenaming] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileNotice, setFileNotice] = useState<string | null>(null);
  const [bookStats, setBookStats] = useState<BookUsageStats | null>(null);
  const [bookStatsLoading, setBookStatsLoading] = useState(false);
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  // Restore the briefly-persisted last tab (or an explicit deep-link tab)
  // whenever the sheet opens. Ephemeral surfaces never land on the retired
  // document-only Skip tab.
  useEffect(() => {
    if (!props.open) return;
    const initial = props.openTab ?? readStoredMoreTab();
    setTab(props.ephemeral && initial === "skip" ? "quick" : initial);
    setNeuralOnly(getNeuralOnlyPreference());
    setTitleDraft(props.title);
    setFileError(null);
    setFileNotice(null);
    setQueueNotice(null);
  }, [props.open, props.openTab, props.ephemeral, props.title]);

  const changeTab = (next: MoreTabId) => {
    setTab(next);
    writeStoredMoreTab(next);
  };

  // Cache sizes for the two clear buttons (Audio + File tabs).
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

  // Book stats (Active / Passive) for the Study tab.
  useEffect(() => {
    if (!props.open || tab !== "study") return;
    let cancelled = false;
    setBookStatsLoading(true);
    getBookUsageStats(props.bookId)
      .then((stats) => {
        if (!cancelled) setBookStats(stats);
      })
      .catch(() => {
        if (!cancelled) setBookStats(null);
      })
      .finally(() => {
        if (!cancelled) setBookStatsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [props.open, props.bookId, tab]);

  const visibleHighlights = filterHighlights(props.highlights, highlightFilter);

  const submitRename = async () => {
    const next = titleDraft.trim();
    if (!next || next === props.title || renaming) return;
    setRenaming(true);
    setFileError(null);
    setFileNotice(null);
    try {
      await renameDocument(props.bookId, next);
      updateCachedDocument(props.bookId, { title: next });
      props.onTitleChange(next);
      setFileNotice("Book renamed.");
    } catch (cause) {
      setFileError(errorMessage(cause));
    } finally {
      setRenaming(false);
    }
  };

  const confirmDeleteBook = async () => {
    setFileError(null);
    try {
      try {
        await deleteDocument(props.bookId);
      } catch (cause) {
        if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
      }
      removeCachedDocument(props.bookId);
      props.onClose();
      props.onDeleted();
      router.push("/");
    } catch (cause) {
      setFileError(errorMessage(cause));
      throw cause;
    }
  };

  const addToQueue = () => {
    const added = player.addToQueue({
      title: props.title,
      documentId: props.bookId,
    });
    setQueueNotice(added ? "Added to the playback queue." : "Already queued.");
  };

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
      {/* Sticky compact category tab bar: pinned right beneath the sheet
          header so every tool is one tap away — zero endless scrolling.
          Ephemeral (Pasted Text) surfaces drop the document-only Skip tab. */}
      <div
        data-sheet-tabs=""
        className="sticky top-0 z-20 -mx-4 mb-1 border-b border-line bg-black/95 px-4 py-1.5"
      >
        <div
          role="tablist"
          aria-label="More sheet categories"
          className="hide-scrollbar flex items-center gap-1 overflow-x-auto"
        >
          {(props.ephemeral
            ? MORE_TABS.filter((entry) => entry.id !== "skip")
            : MORE_TABS
          ).map((entry) => {
            const active = tab === entry.id;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-more-tab={entry.id}
                onClick={() => changeTab(entry.id)}
                className={`shrink-0 rounded-full px-3 py-1 font-label text-[10px] font-semibold transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                  active
                    ? "bg-accent text-black"
                    : "border border-line text-white/60 hover:text-white"
                }`}
              >
                {entry.label}
              </button>
            );
          })}
        </div>
      </div>

      {tab === "quick" && (
        <QuickTab
          player={player}
          props={props}
          onClose={onClose}
        />
      )}
      {tab === "look" && (
        <LookTab
          appearance={appearance}
          ephemeral={Boolean(props.ephemeral)}
        />
      )}
      {tab === "study" && (
        <StudyTab
          props={props}
          visibleHighlights={visibleHighlights}
          highlightFilter={highlightFilter}
          onHighlightFilterChange={setHighlightFilter}
          bookStats={bookStats}
          bookStatsLoading={bookStatsLoading}
          queueNotice={queueNotice}
          onAddToQueue={addToQueue}
          onOpenQueue={player.openQueue}
        />
      )}
      {tab === "skip" && (
        <SheetSection title="Auto-skip rules">
          <AutoSkipSettingsPanel
            overrides={props.autoSkipOverrides}
            onChange={props.onAutoSkipChange}
          />
          {props.onAutoSkipReset && (
            <SheetButton onClick={props.onAutoSkipReset}>
              Use global defaults
            </SheetButton>
          )}
        </SheetSection>
      )}
      {tab === "audio" && (
        <AudioTab
          props={props}
          kitten={kitten}
          neuralOnly={neuralOnly}
          onNeuralOnlyChange={(next) => {
            setNeuralOnly(next);
            setNeuralOnlyPreference(next);
          }}
          neuralCacheBytes={neuralCacheBytes}
          onNeuralCacheCleared={setNeuralCacheBytes}
        />
      )}
      {tab === "file" && (
        <FileTab
          props={props}
          titleDraft={titleDraft}
          onTitleDraftChange={setTitleDraft}
          renaming={renaming}
          onSubmitRename={() => void submitRename()}
          fileError={fileError}
          fileNotice={fileNotice}
          pdfCacheBytes={pdfCacheBytes}
          onPdfCacheCleared={setPdfCacheBytes}
          onConfirmDelete={() => void confirmDeleteBook()}
          restoreInputRef={restoreInputRef}
        />
      )}
    </MobileMoreSheet>
  );
}

// ---------------------------------------------------------------------------
// Tab: Quick
// ---------------------------------------------------------------------------

function QuickTab({
  player,
  props,
  onClose,
}: {
  player: ReturnType<typeof usePlayback>;
  props: ReaderMoreSheetProps;
  onClose: () => void;
}) {
  return (
    <>
      <SheetSection title="Speed">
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
          <div className="mt-1 flex flex-wrap gap-1">
            {SPEED_PRESETS.map((preset) => {
              const active = Math.abs(player.rate - preset) < 0.001;
              return (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={active}
                  onClick={() => player.setRate(preset)}
                  className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] tabular-nums transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                    active
                      ? "border-accent bg-accent/15 text-accent"
                      : "border-line text-white/60 hover:text-white"
                  }`}
                >
                  {preset.toFixed(2)}x
                </button>
              );
            })}
          </div>
        </div>
      </SheetSection>

      <SheetSection title="Reading">
        <div className="flex items-center gap-1" role="group" aria-label="Reading view">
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
          className="grid grid-cols-3 gap-1"
          role="group"
          aria-label="PDF layout mode"
        >
          {(
            [
              { id: "single", label: "Single" },
              { id: "vertical", label: "Vertical" },
              { id: "swipe", label: "Horizontal" },
            ] as Array<{ id: PdfViewMode; label: string }>
          ).map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={props.pdfViewMode === option.id}
              onClick={() => props.onPdfViewModeChange(option.id)}
              className={`min-h-10 rounded-xl border px-2 text-[10px] font-medium transition ${FOCUS_RING} ${
                props.pdfViewMode === option.id
                  ? "border-accent bg-accent/10 text-accent"
                  : "border-line text-white/70"
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <SheetButton onClick={props.onToggleAutoScroll} pressed={props.autoScroll}>
          Auto-scroll
        </SheetButton>
        <SheetButton onClick={props.onToggleFocus} pressed={props.focusMode}>
          Focus mode
        </SheetButton>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <Toggle
            checked={props.quickStripVisible}
            onChange={props.onQuickStripChange}
            aria-label="Show quick actions"
            label="Show quick actions"
            hint="Floating pill strip above the player (hidden in Focus Mode)"
          />
        </div>
      </SheetSection>

      {/* TOC / Pages is a document-only tool: hidden on ephemeral surfaces. */}
      {!props.ephemeral && (
        <SheetSection title="TOC / Pages">
          <SheetButton
            onClick={() => {
              onClose();
              props.onOpenToc();
            }}
          >
            <ListIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
            Open TOC / Pages
          </SheetButton>
        </SheetSection>
      )}

      <SheetSection title="Sleep timer">
        <SleepTimerPanel />
      </SheetSection>
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab: Look (the single canonical theme set + typography + cursor)
// ---------------------------------------------------------------------------

function LookTab({
  appearance,
  ephemeral,
}: {
  appearance: ReturnType<typeof useAppearance>;
  ephemeral: boolean;
}) {
  const { settings, updateSettings } = appearance;
  return (
    <>
      <SheetSection title="Theme">
        <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Theme">
          {THEME_OPTIONS.map((option) => {
            const active = settings.theme === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                data-theme-card={option.id}
                onClick={() => updateSettings({ theme: option.id as ThemeId })}
                className={`flex min-h-11 flex-col items-start gap-1 rounded-xl border px-3 py-2 text-left transition ${FOCUS_RING} ${
                  active
                    ? "border-accent bg-accent/10"
                    : "border-line hover:border-accent/50"
                }`}
              >
                <span className="flex items-center gap-1" aria-hidden="true">
                  {option.swatches.map((swatch) => (
                    <span
                      key={swatch}
                      className="h-2.5 w-2.5 rounded-full border border-white/20"
                      style={{ backgroundColor: swatch }}
                    />
                  ))}
                </span>
                <span
                  className={`text-[11px] font-semibold ${
                    active ? "text-accent" : "text-white/80"
                  }`}
                >
                  {option.label}
                </span>
              </button>
            );
          })}
        </div>
        {/* PDF theming is a document-only tool. */}
        {!ephemeral && (
          <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
            <Toggle
              checked={settings.applyThemeToPdf}
              onChange={(next) => updateSettings({ applyThemeToPdf: next })}
              aria-label="Apply theme to PDF"
              label="Apply theme to PDF"
              hint="Tint the document surface with the active theme"
            />
          </div>
        )}
      </SheetSection>

      <SheetSection title="Reader typography">
        <label className="flex min-h-11 items-center gap-2 rounded-xl border border-line bg-surface-low px-3">
          <span className="shrink-0 font-mono text-[9px] uppercase tracking-wide text-white/40">
            Font
          </span>
          <select
            value={settings.font}
            onChange={(event) =>
              updateSettings({
                font: event.target.value as (typeof READER_FONTS)[number]["id"],
              })
            }
            aria-label="Reader font family"
            className={`min-w-0 flex-1 bg-transparent py-2 text-[12px] text-white focus:outline-none ${FOCUS_RING}`}
          >
            {READER_FONTS.map((font) => (
              <option key={font.id} value={font.id} className="bg-black">
                {font.label}
              </option>
            ))}
          </select>
        </label>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[9px] uppercase tracking-wide text-white/40">
              Font size
            </span>
            <span className="font-mono text-[11px] tabular-nums text-white">
              {settings.fontSize}px
            </span>
          </div>
          <input
            type="range"
            min={MIN_READER_FONT_SIZE}
            max={MAX_READER_FONT_SIZE}
            step={1}
            value={settings.fontSize}
            onChange={(event) =>
              updateSettings({
                fontSize: clampReaderFontSize(Number(event.target.value)),
              })
            }
            className="mt-2 h-6 w-full accent-accent"
            aria-label="Reader font size"
          />
        </div>
      </SheetSection>

      <SheetSection title="Cursor highlight style">
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label="Cursor highlight color"
        >
          {CURSOR_COLOR_PRESETS.map((color) => {
            const active = settings.cursorColor.toLowerCase() === color.toLowerCase();
            return (
              <button
                key={color}
                type="button"
                aria-pressed={active}
                aria-label={`Cursor color ${color}`}
                onClick={() => updateSettings({ cursorColor: color })}
                className={`flex h-8 w-8 items-center justify-center rounded-full border transition ${FOCUS_RING} ${
                  active
                    ? "border-accent ring-2 ring-accent"
                    : "border-line hover:border-accent/50"
                }`}
              >
                <span
                  className="h-4 w-4 rounded-full"
                  style={{ backgroundColor: color }}
                  aria-hidden="true"
                />
              </button>
            );
          })}
        </div>
      </SheetSection>
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab: Study
// ---------------------------------------------------------------------------

function StudyTab({
  props,
  visibleHighlights,
  highlightFilter,
  onHighlightFilterChange,
  bookStats,
  bookStatsLoading,
  queueNotice,
  onAddToQueue,
  onOpenQueue,
}: {
  props: ReaderMoreSheetProps;
  visibleHighlights: Highlight[];
  highlightFilter: HighlightColor | "all";
  onHighlightFilterChange: (next: HighlightColor | "all") => void;
  bookStats: BookUsageStats | null;
  bookStatsLoading: boolean;
  queueNotice: string | null;
  onAddToQueue: () => void;
  onOpenQueue: () => void;
}) {
  const stepMatch = (delta: number) => {
    if (props.searchMatches.length === 0) return;
    const next =
      (props.activeMatchIndex + delta + props.searchMatches.length) %
      props.searchMatches.length;
    props.onSelectMatch(next);
  };

  return (
    <>
      <SheetSection title="Search in document">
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
          <button
            type="button"
            aria-label="Previous match"
            onClick={() => stepMatch(-1)}
            className={`shrink-0 rounded-full p-1 text-white/55 transition hover:text-accent ${FOCUS_RING}`}
          >
            <ChevronLeftIcon className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Next match"
            onClick={() => stepMatch(1)}
            className={`shrink-0 rounded-full p-1 text-white/55 transition hover:text-accent ${FOCUS_RING}`}
          >
            <ChevronRightIcon className="h-3.5 w-3.5" />
          </button>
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
      </SheetSection>

      {/* Bookmarks + Highlights are document-only tools: Pasted Text (which
          has no pages) and the temporary surfaces never show them. */}
      {!props.ephemeral && (
      <>
      <SheetSection title="Bookmarks">
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="font-mono text-[9px] uppercase tracking-[0.16em] text-white/45">
            {props.bookmarks.length} saved
          </span>
          <button
            type="button"
            onClick={props.onToggleBookmark}
            className={`rounded-full border border-line px-2.5 py-1 font-label text-[10px] text-white/65 transition hover:border-accent/50 hover:text-white motion-reduce:transition-none ${FOCUS_RING}`}
          >
            {props.currentBookmarkPage !== null
              ? "Remove page bookmark"
              : "Bookmark current page"}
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
      </SheetSection>

      <SheetSection title="Highlights">
        <div
          className="flex flex-wrap gap-1"
          role="group"
          aria-label="Filter highlights by color"
        >
          {(["all", ...HIGHLIGHT_COLORS] as Array<HighlightColor | "all">).map(
            (color) => {
              const active = highlightFilter === color;
              return (
                <button
                  key={color}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onHighlightFilterChange(color)}
                  className={`rounded-full border px-2.5 py-0.5 font-label text-[10px] capitalize transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                    active
                      ? "border-accent bg-accent/15 text-accent"
                      : "border-line text-white/60 hover:text-white"
                  }`}
                >
                  {color}
                </button>
              );
            },
          )}
        </div>
        {visibleHighlights.length === 0 ? (
          <p className="px-1 text-[10px] text-white/35">
            No highlights yet — select text to highlight.
          </p>
        ) : (
          visibleHighlights.slice(0, 8).map((highlight) => (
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
      </SheetSection>
      </>
      )}

      <SheetSection title="AI tools">
        <SheetButton onClick={props.onOpenRecap}>
          <SparklesIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Quick Recap
        </SheetButton>
        <SheetButton onClick={props.onOpenCompanion}>
          <SparklesIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          AI Companion
        </SheetButton>
        <SheetButton onClick={props.onOpenVoiceStudio}>
          <MicIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Voice Studio
        </SheetButton>
      </SheetSection>

      <SheetSection title="Playback queue">
        <div className="flex items-center gap-1.5">
          <SheetButton onClick={onAddToQueue} className="flex-1">
            Add to Queue
          </SheetButton>
          <SheetButton onClick={onOpenQueue} className="flex-1">
            Open Queue
          </SheetButton>
        </div>
        {queueNotice && (
          <p role="status" className="px-1 font-mono text-[9px] text-white/50">
            {queueNotice}
          </p>
        )}
      </SheetSection>

      <SheetSection title="Book stats">
        {bookStatsLoading ? (
          <p className="px-1 text-[10px] text-white/40">Loading stats…</p>
        ) : bookStats ? (
          <div className="grid grid-cols-2 gap-1.5">
            <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
              <p className="font-mono text-[9px] uppercase tracking-wide text-white/40">
                Active
              </p>
              <p className="font-mono text-[13px] tabular-nums text-white">
                {formatUsageDuration(bookStats.active_seconds)}
              </p>
              <p className="font-mono text-[9px] text-white/40">
                {formatUsageWords(bookStats.active_words)} words
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
              <p className="font-mono text-[9px] uppercase tracking-wide text-white/40">
                Passive
              </p>
              <p className="font-mono text-[13px] tabular-nums text-white">
                {formatUsageDuration(bookStats.passive_seconds)}
              </p>
            </div>
          </div>
        ) : (
          <p className="px-1 text-[10px] text-white/35">
            No usage recorded for this book yet.
          </p>
        )}
      </SheetSection>
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab: Audio
// ---------------------------------------------------------------------------

function AudioTab({
  props,
  kitten,
  neuralOnly,
  onNeuralOnlyChange,
  neuralCacheBytes,
  onNeuralCacheCleared,
}: {
  props: ReaderMoreSheetProps;
  kitten: ReturnType<typeof getKittenStatus>;
  neuralOnly: boolean;
  onNeuralOnlyChange: (next: boolean) => void;
  neuralCacheBytes: number;
  onNeuralCacheCleared: (bytes: number) => void;
}) {
  return (
    <>
      <SheetSection title="Voices">
        <SheetButton onClick={props.onOpenVoiceStudio}>
          <MicIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Choose a voice
        </SheetButton>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <Toggle
            checked={neuralOnly}
            onChange={onNeuralOnlyChange}
            aria-label="Neural voices only (no browser fallback)"
            label="Neural voices only"
            hint="No browser fallback — playback pauses and buffers instead"
          />
        </div>
      </SheetSection>

      <SheetSection title="Offline & preparation">
        {props.kittenVoiceSelected && (
          <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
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
        {/* Batch 17: subtle chapter-prep link (desktop; phones get the
            prominent library-card + post-upload entries). */}
        {props.onPrepareChapter && (
          <button
            type="button"
            data-prepare-chapter-link=""
            onClick={props.onPrepareChapter}
            className={`self-start rounded-full border border-line px-2.5 py-1 font-label text-[10px] text-white/50 transition hover:border-accent/50 hover:text-accent motion-reduce:transition-none ${FOCUS_RING}`}
          >
            Prepare chapter before opening…
          </button>
        )}
        {/* Offline chapter saving is a document-only tool. */}
        {!props.ephemeral &&
          (!props.offline ? (
            <SheetButton onClick={props.onDownloadChapter}>
              <DownloadIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
              {props.downloading
                ? "Saving page…"
                : "Download chapter for offline"}
            </SheetButton>
          ) : (
            <p className="flex items-center gap-1.5 px-1 font-mono text-[9px] text-tertiary">
              <CheckIcon className="h-3 w-3" aria-hidden="true" />
              Offline cached
            </p>
          ))}
      </SheetSection>

      <SheetSection title="Engine">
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
                .then(onNeuralCacheCleared)
                .catch(() => undefined);
            });
          }}
        >
          <TrashIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          Clear neural audio cache ({formatCacheMb(neuralCacheBytes)})
        </SheetButton>
      </SheetSection>
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab: File (rename / offline / restore / delete — no separate modal)
// ---------------------------------------------------------------------------

function FileTab({
  props,
  titleDraft,
  onTitleDraftChange,
  renaming,
  onSubmitRename,
  fileError,
  fileNotice,
  pdfCacheBytes,
  onPdfCacheCleared,
  onConfirmDelete,
  restoreInputRef,
}: {
  props: ReaderMoreSheetProps;
  titleDraft: string;
  onTitleDraftChange: (next: string) => void;
  renaming: boolean;
  onSubmitRename: () => void;
  fileError: string | null;
  fileNotice: string | null;
  pdfCacheBytes: number;
  onPdfCacheCleared: (bytes: number) => void;
  onConfirmDelete: () => void;
  restoreInputRef: React.RefObject<HTMLInputElement | null>;
}) {
  return (
    <>
      <SheetSection title="Rename document">
        <label className="flex min-h-11 items-center gap-2 rounded-xl border border-line bg-surface-low px-3">
          <input
            type="text"
            value={titleDraft}
            onChange={(event) => onTitleDraftChange(event.target.value)}
            aria-label="Document title"
            className="min-w-0 flex-1 bg-transparent py-2 text-[12px] text-white focus:outline-none"
          />
          <button
            type="button"
            disabled={renaming || !titleDraft.trim() || titleDraft.trim() === props.title}
            onClick={onSubmitRename}
            className={`shrink-0 rounded-full border border-accent/40 bg-accent/10 px-2.5 py-1 font-label text-[10px] font-semibold text-accent transition hover:bg-accent/20 disabled:opacity-40 motion-reduce:transition-none ${FOCUS_RING}`}
          >
            {renaming ? "Saving…" : "Save"}
          </button>
        </label>
        {fileNotice && (
          <p role="status" className="px-1 font-mono text-[9px] text-accent">
            {fileNotice}
          </p>
        )}
      </SheetSection>

      {/* Batch 18: on-device OCR for scanned / image-only pages. The ONE
          entry — opens the shared run panel; hidden when the document has
          nothing to OCR and on ephemeral surfaces. */}
      {!props.ephemeral && props.onOpenOcr && (
        <SheetSection title="Text recognition (OCR)">
          <SheetButton onClick={props.onOpenOcr}>
            <ScanTextIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
            {props.ocrPendingPages && props.ocrPendingPages > 0
              ? `OCR / Re-scan image pages (${props.ocrPendingPages})`
              : "OCR / Re-scan image pages"}
          </SheetButton>
          <p className="px-1 text-[10px] leading-snug text-white/40">
            Runs entirely on this device — scanned pages become selectable,
            searchable and readable text.
          </p>
        </SheetSection>
      )}

      {/* Offline PDF tools are document-only: hidden on ephemeral surfaces. */}
      {!props.ephemeral && (
        <SheetSection title="Offline & restore">
          {props.fileAvailable === false ? (
            <>
              <p className="px-1 text-[10px] leading-snug text-ochre">
                The original PDF is missing from the server — restore it to
                keep Document View.
              </p>
              <SheetButton onClick={() => restoreInputRef.current?.click()}>
                <DownloadIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
                Restore missing PDF
              </SheetButton>
            </>
          ) : (
            <SheetButton onClick={props.onDownloadChapter}>
              <DownloadIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
              {props.offline
                ? "Re-save PDF for offline"
                : "Save PDF for offline"}
            </SheetButton>
          )}
          <input
            ref={restoreInputRef}
            type="file"
            accept=".pdf,application/pdf"
            className="sr-only"
            aria-label="Choose PDF to restore"
            onChange={(event) => {
              const file = event.target.files?.[0] ?? null;
              event.target.value = "";
              if (file) props.onRestoreFile(file);
            }}
          />
          <SheetButton
            onClick={() => {
              void clearPdfBlobCache().then(() => {
                getPdfBlobCacheStats()
                  .then((stats) => onPdfCacheCleared(stats.totalBytes))
                  .catch(() => undefined);
              });
            }}
          >
            <TrashIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
            Clear offline PDF cache ({formatCacheMb(pdfCacheBytes)})
          </SheetButton>
        </SheetSection>
      )}

      <SheetSection title="Danger zone">
        {fileError && (
          <p role="alert" className="px-1 text-[10px] text-red-300">
            {fileError}
          </p>
        )}
        <HoldToConfirmButton
          onConfirm={onConfirmDelete}
          label="Hold to delete document"
          completeLabel="Document deleted"
          className="w-full"
        />
      </SheetSection>
    </>
  );
}