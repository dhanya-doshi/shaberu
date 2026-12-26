/**
 * Pure view logic for the reader's Document (PDF) View.
 *
 * Everything here is deterministic math or storage access that can be
 * unit-tested without a DOM (matching the `lib/scroll-strip.ts` pattern):
 *
 * - the three layout modes (`single` | `vertical` | `swipe`) and their
 *   per-document localStorage persistence;
 * - the reading band + minimal micro-scroll delta used by Vertical Scroll
 *   mode to keep the spoken line comfortable without ever snapping a page
 *   top to the screen top;
 * - the programmatic-scroll cooldown that stops the browser's own scroll
 *   events from auto-following being misread as "the user scrolled away";
 * - the gesture rule for suspending auto-follow (pointer noise never
 *   suspends; only deliberate wheel / touch / scrollbar / navigation does,
 *   and only when the spoken line actually leaves view);
 * - the virtualization windows for the vertical and horizontal tracks.
 */

// ---------------------------------------------------------------------------
// View modes + per-document persistence
// ---------------------------------------------------------------------------

export type PdfViewMode = "single" | "vertical" | "swipe";

export const PDF_VIEW_MODES: readonly PdfViewMode[] = [
  "single",
  "vertical",
  "swipe",
];

/** Vertical Scroll is the default: a true continuous, virtualized PDF. */
export const DEFAULT_PDF_VIEW_MODE: PdfViewMode = "vertical";

export function isPdfViewMode(value: unknown): value is PdfViewMode {
  return value === "single" || value === "vertical" || value === "swipe";
}

export const PDF_VIEW_MODE_KEY_PREFIX = "shaberu.pdf-view-mode.";

export function pdfViewModeStorageKey(documentId: string): string {
  return `${PDF_VIEW_MODE_KEY_PREFIX}${String(documentId ?? "").trim()}`;
}

export function readPdfViewMode(documentId: string): PdfViewMode | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(pdfViewModeStorageKey(documentId));
    return isPdfViewMode(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function writePdfViewMode(documentId: string, mode: PdfViewMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(pdfViewModeStorageKey(documentId), mode);
  } catch {
    // Caching is best-effort; a full quota must never break the reader.
  }
}

// ---------------------------------------------------------------------------
// Per-document scroll offset persistence
// ---------------------------------------------------------------------------
//
// Scroll offsets are keyed strictly by the document's unique id so opening a
// freshly uploaded PDF can never inherit the scroll position of a previously
// viewed book (the old shared container could leave the reader on page 70).

export const PDF_SCROLL_KEY_PREFIX = "shaberu.pdf-scroll.";

export interface PdfScrollOffset {
  page: number;
  top: number;
}

export interface PdfScrollStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function pdfBrowserStorage(): PdfScrollStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function pdfScrollStorageKey(documentId: string): string {
  return `${PDF_SCROLL_KEY_PREFIX}${String(documentId ?? "").trim()}`;
}

export function readPdfScrollOffset(
  documentId: string,
  storage: PdfScrollStorage | null = pdfBrowserStorage(),
): PdfScrollOffset | null {
  try {
    const raw = storage?.getItem(pdfScrollStorageKey(documentId)) ?? null;
    if (!raw) return null;
    const row = JSON.parse(raw) as Record<string, unknown> | null;
    if (!row || typeof row !== "object") return null;
    const page = Number(row.page);
    const top = Number(row.top);
    if (!Number.isFinite(page) || !Number.isFinite(top)) return null;
    return {
      page: Math.max(Math.trunc(page), 1),
      top: Math.max(top, 0),
    };
  } catch {
    return null;
  }
}

export function writePdfScrollOffset(
  documentId: string,
  offset: PdfScrollOffset,
  storage: PdfScrollStorage | null = pdfBrowserStorage(),
): PdfScrollOffset {
  const next: PdfScrollOffset = {
    page: Math.max(Math.trunc(offset.page) || 1, 1),
    top: Math.max(Number(offset.top) || 0, 0),
  };
  try {
    storage?.setItem(pdfScrollStorageKey(documentId), JSON.stringify(next));
  } catch {
    // Best-effort caching; never break the reader on quota errors.
  }
  return next;
}

export function clearPdfScrollOffset(
  documentId: string,
  storage: PdfScrollStorage | null = pdfBrowserStorage(),
): void {
  try {
    storage?.removeItem?.(pdfScrollStorageKey(documentId));
  } catch {
    // Ignore storage failures.
  }
}

/**
 * Exact scrollTop for the first layout pass of a document. Page 1 (a fresh
 * upload, or a document with no saved offset) always starts at the very top;
 * a resumed page restores its saved offset when it still falls inside that
 * page's measured band, falling back to the page's top edge.
 */
export function resolveInitialScrollTop(
  geometry: PageGeometry[],
  targetPage: number,
  saved: PdfScrollOffset | null,
): number {
  if (!Array.isArray(geometry) || geometry.length === 0) return 0;
  const index = Math.min(
    Math.max(Math.trunc(Number(targetPage) || 1) - 1, 0),
    geometry.length - 1,
  );
  const page = geometry[index];
  const pageTop = Math.max(Number(page?.top) || 0, 0);
  const pageHeight = Math.max(Number(page?.height) || 0, 0);
  if (
    saved &&
    saved.page === index + 1 &&
    Number.isFinite(saved.top) &&
    saved.top >= 0 &&
    (pageHeight <= 0 ||
      (saved.top >= pageTop && saved.top <= pageTop + pageHeight))
  ) {
    return saved.top;
  }
  if (index === 0) return 0;
  return pageTop;
}

// ---------------------------------------------------------------------------
// Reading band + minimal micro-scroll (Vertical Scroll mode)
// ---------------------------------------------------------------------------

/** Comfortable top margin: the band starts 15% down the container. */
export const READING_BAND_TOP_FRACTION = 0.15;
/** Clearance reserved at the bottom (player bar zone): band ends at 78%. */
export const READING_BAND_BOTTOM_CLEARANCE_FRACTION = 0.22;

export interface ReadingBand {
  /** Pixels from the container's top edge to the band's upper edge. */
  top: number;
  /** Pixels from the container's top edge to the band's lower edge. */
  bottom: number;
}

export function readingBand(containerHeight: number): ReadingBand {
  const height = Math.max(Number(containerHeight) || 0, 0);
  return {
    top: height * READING_BAND_TOP_FRACTION,
    bottom: height * (1 - READING_BAND_BOTTOM_CLEARANCE_FRACTION),
  };
}

/**
 * The minimal scroll delta (px) that brings the spoken line into the reading
 * band. ``lineTop`` / ``lineBottom`` are the line's bounding box relative to
 * the scroll container's viewport.
 *
 * Returns ``0`` when the line already sits comfortably inside the band (the
 * common case while a sentence advances line-by-line). Otherwise it returns
 * ONLY the overshoot — positive to scroll down, negative to scroll up — so
 * crossing a page boundary nudges a few pixels instead of calling
 * ``scrollIntoView({ block: "start" })`` and snapping the next page's top to
 * the screen top.
 */
export function microScrollDelta(
  line: { top: number; bottom: number },
  containerHeight: number,
): number {
  const height = Math.max(Number(containerHeight) || 0, 0);
  if (height <= 0) return 0;
  const top = Number(line?.top);
  const bottom = Number(line?.bottom);
  if (!Number.isFinite(top) || !Number.isFinite(bottom) || bottom <= top) {
    return 0;
  }
  const band = readingBand(height);
  if (top >= band.top && bottom <= band.bottom) return 0;
  if (bottom > band.bottom) return bottom - band.bottom;
  return top - band.top;
}

// ---------------------------------------------------------------------------
// Programmatic-scroll cooldown
// ---------------------------------------------------------------------------

/** How long a programmatic scroll suppresses manual-scroll detection. */
export const PROGRAMMATIC_SCROLL_COOLDOWN_MS = 600;

/**
 * True when a user gesture / scroll observation at ``now`` may count as a
 * manual scroll. Auto-following issues its own ``scrollTo`` / ``scrollBy``
 * calls, and the browser then fires scroll (and sometimes wheel-like
 * momentum) events for them; treating those as "the user scrolled away"
 * would suspend the very follow that just moved the view — the freeze /
 * snap-back loop. Within ``cooldownMs`` of a programmatic scroll, manual
 * suppression is ignored.
 */
export function isManualScrollTimestamp(
  now: number,
  lastProgrammaticAt: number | null,
  cooldownMs: number = PROGRAMMATIC_SCROLL_COOLDOWN_MS,
): boolean {
  if (lastProgrammaticAt === null || lastProgrammaticAt === undefined) {
    return true;
  }
  const last = Number(lastProgrammaticAt);
  if (!Number.isFinite(last)) return true;
  const cooldown = Math.max(Number(cooldownMs) || 0, 0);
  return Number(now) - last > cooldown;
}

// ---------------------------------------------------------------------------
// Follow-suspension gesture rule
// ---------------------------------------------------------------------------

export type FollowGestureKind =
  | "mousemove"
  | "pointermove"
  | "hover"
  | "click"
  | "wheel"
  | "touchmove"
  | "scrollbar-drag"
  | "page-navigation";

const FOLLOW_SUSPENDING_GESTURES: ReadonlySet<FollowGestureKind> = new Set([
  "wheel",
  "touchmove",
  "scrollbar-drag",
  "page-navigation",
]);

/**
 * Only deliberate scroll / navigation gestures can suspend auto-follow.
 * Mousemove, pointermove, hover, and plain clicks NEVER disable auto-scroll:
 * a hand resting on a trackpad or a click on empty space must not freeze the
 * reader mid-sentence.
 */
export function gestureCanSuspendFollow(kind: FollowGestureKind): boolean {
  return FOLLOW_SUSPENDING_GESTURES.has(kind);
}

/**
 * The full suspension rule: a suspending gesture only pauses auto-follow when
 * the spoken sentence has actually left view (or the gesture is an explicit
 * page navigation, which always moves the view away from the spoken page).
 */
export function shouldSuspendFollow(
  kind: FollowGestureKind,
  spokenLineVisible: boolean,
): boolean {
  if (!gestureCanSuspendFollow(kind)) return false;
  if (kind === "page-navigation") return true;
  return !spokenLineVisible;
}

// ---------------------------------------------------------------------------
// Page fitting + virtualization windows
// ---------------------------------------------------------------------------

export interface PageViewportSize {
  width: number;
  height: number;
}

/** Minimum rendered page width (px) before a page becomes unusable. */
export const MIN_PAGE_WIDTH = 240;
/** Hard cap on rendered page width (px) — matches the reader's old cap. */
export const MAX_PAGE_WIDTH = 760;

/**
 * Width (px) at which a page of ``size`` fits cleanly inside the available
 * box (``containerWidth`` × ``containerHeight``), never below
 * ``MIN_PAGE_WIDTH`` and never above ``MAX_PAGE_WIDTH``.
 */
export function fitPageWidth(
  size: PageViewportSize,
  containerWidth: number,
  containerHeight: number,
): number {
  const vw = Number(size?.width) || 0;
  const vh = Number(size?.height) || 0;
  const availW = Math.max(Number(containerWidth) || 0, 0);
  const availH = Math.max(Number(containerHeight) || 0, 0);
  if (vw <= 0 || vh <= 0 || availW <= 0) return MIN_PAGE_WIDTH;
  const byHeight = availH > 0 ? availH * (vw / vh) : Number.POSITIVE_INFINITY;
  const width = Math.min(availW, MAX_PAGE_WIDTH, byHeight);
  return Math.max(Math.round(width), Math.min(MIN_PAGE_WIDTH, availW || vw));
}

export interface PageGeometry {
  /** Offset (px) of the page's top edge within the scroll content. */
  top: number;
  /** Rendered height (px) of the page. */
  height: number;
}

export interface WindowRange {
  /** First mounted index (inclusive). */
  start: number;
  /** Last mounted index (inclusive). */
  end: number;
}

/**
 * Inclusive page-index range to mount for the current scroll position: every
 * page intersecting the viewport plus ``buffer`` pages above and below.
 *
 * Zero-height entries (unmounted / placeholder pages whose geometry has not
 * been measured yet) are skipped, so fast scrolling can never resolve to a
 * phantom page and snap back to Page 1. Returns ``null`` when there is
 * nothing measurable to mount.
 */
export function computeWindowRange(
  scrollTop: number,
  viewportHeight: number,
  geometry: PageGeometry[],
  buffer: number,
): WindowRange | null {
  if (!Array.isArray(geometry) || geometry.length === 0) return null;
  const top = Math.max(Number(scrollTop) || 0, 0);
  const height = Math.max(Number(viewportHeight) || 0, 0);
  const pad = Math.max(Math.trunc(Number(buffer) || 0), 0);
  let start = -1;
  let end = -1;
  let nearest = -1;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < geometry.length; index += 1) {
    const page = geometry[index];
    const pageHeight = Number(page?.height) || 0;
    if (pageHeight <= 0) continue;
    const pageTop = Number(page?.top) || 0;
    if (pageTop + pageHeight > top && pageTop < top + height) {
      if (start === -1) start = index;
      end = index;
    }
    const distance = Math.abs(pageTop - top);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = index;
    }
  }
  if (start === -1) {
    // The viewport sits in a gap between measured pages (rounding / zero
    // heights): mount the nearest measurable page instead of nothing.
    if (nearest === -1) return null;
    start = nearest;
    end = nearest;
  }
  return {
    start: Math.max(start - pad, 0),
    end: Math.min(end + pad, geometry.length - 1),
  };
}

/**
 * Inclusive item-index range to mount on the horizontal swipe track: the
 * page(s) under the viewport plus ``buffer`` on each side, clamped to
 * ``count`` pages.
 */
export function computeHorizontalWindow(
  scrollLeft: number,
  viewportWidth: number,
  itemWidth: number,
  count: number,
  buffer: number,
): WindowRange | null {
  const width = Number(itemWidth) || 0;
  const total = Math.max(Math.trunc(Number(count) || 0), 0);
  if (width <= 0 || total === 0) return null;
  const left = Math.max(Number(scrollLeft) || 0, 0);
  const viewport = Math.max(Number(viewportWidth) || 0, 0);
  const pad = Math.max(Math.trunc(Number(buffer) || 0), 0);
  const first = Math.min(Math.max(Math.floor(left / width), 0), total - 1);
  const visibleCount = Math.max(Math.ceil(viewport / width), 1);
  const last = Math.min(first + visibleCount - 1, total - 1);
  return {
    start: Math.max(first - pad, 0),
    end: Math.min(last + pad, total - 1),
  };
}

/**
 * Page index (1-based) whose band contains the probe point, from a geometry
 * list. Used by the scroll-spy so a fast scroll reports a real page instead
 * of defaulting to Page 1 when the probe lands between measured pages.
 */
export function pageAtOffset(
  geometry: PageGeometry[],
  offset: number,
): number | null {
  if (!Array.isArray(geometry) || geometry.length === 0) return null;
  const probe = Math.max(Number(offset) || 0, 0);
  let measurable = false;
  for (let index = 0; index < geometry.length; index += 1) {
    const page = geometry[index];
    const pageHeight = Number(page?.height) || 0;
    if (pageHeight <= 0) continue;
    measurable = true;
    const pageTop = Number(page?.top) || 0;
    if (probe < pageTop + pageHeight) return index + 1;
  }
  return measurable ? geometry.length : null;
}