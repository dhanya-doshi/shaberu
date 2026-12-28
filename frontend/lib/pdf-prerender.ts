/**
 * Directional PDF pre-render scheduler + bitmap LRU rules (Batch 16).
 *
 * Pure and DOM-free so the scheduling policy is unit-testable in the node
 * Vitest environment; `pdf-viewer.tsx` wires these rules to pdfjs renders.
 *
 * Policy:
 * - The ACTIVE page always renders first and is never dropped or canceled by
 *   lower-priority prefetch work.
 * - Neighbors are pre-rendered in the user's current swipe direction:
 *   5 pages ahead and 3 pages behind (the window flips when the user starts
 *   swiping backward).
 * - Rendered bitmaps live in two bounded LRU caches: ~12–16 full-resolution
 *   DPR-capped pages (mobile canvas DPR capped at 1.75 for crisp text without
 *   memory spikes on 600+ page books) plus ~30–40 lightweight low-res
 *   previews of nearby / recently visited pages, so rapid multi-page swiping
 *   shows real page content instead of a grey spinner.
 * - Every page slot locks its exact aspect ratio BEFORE the pdfjs canvas
 *   render completes (defaulting to page 1's ratio until individual page
 *   dimensions resolve) so no slot ever collapses to half height (the
 *   "Page 16" bug).
 */

/** Pages pre-rendered AHEAD in the current swipe direction. */
export const PRE_RENDER_AHEAD = 5;
/** Pages pre-rendered BEHIND (opposite the swipe direction). */
export const PRE_RENDER_BEHIND = 3;
/** Full-resolution bitmap LRU ceiling (~12–16 rendered pages). */
export const FULL_RES_CACHE_LIMIT = 14;
/** Low-res preview bitmap LRU ceiling (~30–40 nearby/recent pages). */
export const PREVIEW_CACHE_LIMIT = 36;
/** Mobile-safe canvas DPR cap: crisp text without memory spikes. */
export const MAX_CANVAS_DPR = 1.75;
/** Preview renders target this CSS width (lightweight bitmap). */
export const PREVIEW_TARGET_WIDTH = 240;
/** US Letter portrait fallback aspect (width/height) before any measurement. */
export const FALLBACK_PAGE_WIDTH = 612;
export const FALLBACK_PAGE_HEIGHT = 792;

export interface PageViewportSize {
  width: number;
  height: number;
}

/** 1 = swiping forward (toward later pages), -1 = swiping backward. */
export type SwipeDirection = 1 | -1;

export interface PreRenderWindow {
  /** First page in the window (1-based, clamped). */
  start: number;
  /** Last page in the window (1-based, clamped). */
  end: number;
  /** The active page — always inside [start, end]. */
  active: number;
  direction: SwipeDirection;
}

function clampPage(page: number, numPages: number): number {
  const total = Math.max(Math.trunc(numPages) || 0, 1);
  return Math.min(Math.max(Math.trunc(page) || 1, 1), total);
}

/**
 * The directional mount/pre-render window around the active page:
 * 5 pages ahead + 3 pages behind IN the swipe direction. Swiping backward
 * flips the asymmetry (5 behind, 3 ahead). The active page is always inside.
 */
export function computeDirectionalWindow(
  active: number,
  numPages: number,
  direction: SwipeDirection,
): PreRenderWindow {
  const safeActive = clampPage(active, numPages);
  const dir: SwipeDirection = direction >= 0 ? 1 : -1;
  const ahead = PRE_RENDER_AHEAD;
  const behind = PRE_RENDER_BEHIND;
  const start = clampPage(dir === 1 ? safeActive - behind : safeActive - ahead, numPages);
  const end = clampPage(dir === 1 ? safeActive + ahead : safeActive + behind, numPages);
  return { start, end, active: safeActive, direction: dir };
}

/**
 * Swipe direction from page movement: moving to a later page is forward (1),
 * moving backward flips to -1. A stationary probe keeps the current
 * direction (the window only flips on an actual backward move).
 */
export function swipeDirectionFor(
  current: SwipeDirection,
  previousActive: number | null,
  nextActive: number,
): SwipeDirection {
  if (previousActive === null || !Number.isFinite(previousActive)) return current;
  if (nextActive > previousActive) return 1;
  if (nextActive < previousActive) return -1;
  return current;
}

/**
 * Sequential pre-render queue: the active page FIRST (never dropped, never
 * behind prefetch work), then neighbors ordered by distance in the swipe
 * direction (direction side first, then the opposite side), clamped to the
 * document.
 */
export function buildPreRenderQueue(window: PreRenderWindow): number[] {
  const { start, end, active, direction } = window;
  const queue: number[] = [active];
  const seen = new Set<number>([active]);
  const push = (page: number) => {
    if (page < start || page > end || seen.has(page)) return;
    seen.add(page);
    queue.push(page);
  };
  // Direction side first (closest to the swipe target), then the opposite.
  const step = direction === 1 ? 1 : -1;
  for (let offset = 1; offset <= PRE_RENDER_AHEAD + PRE_RENDER_BEHIND; offset += 1) {
    push(active + step * offset);
  }
  for (let offset = 1; offset <= PRE_RENDER_AHEAD + PRE_RENDER_BEHIND; offset += 1) {
    push(active - step * offset);
  }
  return queue;
}

/**
 * Bounded LRU cache (insertion-ordered Map semantics with recency bumps).
 * `onEvict` fires for the removed value (e.g. revoking an object URL).
 */
export interface LruCache<T> {
  get(key: number): T | undefined;
  has(key: number): boolean;
  set(key: number, value: T): void;
  delete(key: number): void;
  /** Touch recency without changing the value (cache hits). */
  touch(key: number): void;
  readonly size: number;
  keys(): number[];
  clear(): void;
}

export function createLruCache<T>(
  limit: number,
  onEvict?: (key: number, value: T) => void,
): LruCache<T> {
  const max = Math.max(1, Math.trunc(limit) || 1);
  const store = new Map<number, T>();
  return {
    get(key) {
      if (!store.has(key)) return undefined;
      const value = store.get(key) as T;
      // Recency bump: re-insert moves the key to the newest end.
      store.delete(key);
      store.set(key, value);
      return value;
    },
    has(key) {
      return store.has(key);
    },
    set(key, value) {
      if (store.has(key)) store.delete(key);
      store.set(key, value);
      while (store.size > max) {
        const oldest = store.keys().next();
        if (oldest.done) break;
        const evicted = store.get(oldest.value);
        store.delete(oldest.value);
        if (onEvict && evicted !== undefined) onEvict(oldest.value, evicted);
      }
    },
    delete(key) {
      store.delete(key);
    },
    touch(key) {
      if (!store.has(key)) return;
      const value = store.get(key) as T;
      store.delete(key);
      store.set(key, value);
    },
    get size() {
      return store.size;
    },
    keys() {
      return [...store.keys()];
    },
    clear() {
      // Evict-through: every dropped value passes through `onEvict` so
      // callers can release resources (e.g. revoke object URLs).
      for (const [key, value] of store) {
        if (onEvict) onEvict(key, value);
      }
      store.clear();
    },
  };
}

/**
 * Canvas DPR for rendered PDF bitmaps: `Math.min(window.devicePixelRatio || 1,
 * 1.75)` — crisp text on phones without 3x canvas memory spikes.
 */
export function effectiveCanvasDpr(devicePixelRatio: number | null | undefined): number {
  const dpr = Number(devicePixelRatio);
  if (!Number.isFinite(dpr) || dpr <= 0) return 1;
  return Math.min(dpr, MAX_CANVAS_DPR);
}

/**
 * Locked aspect dimensions for a page slot BEFORE the pdfjs canvas render
 * completes: the page's own measured size when known, otherwise page 1's
 * measured size, otherwise the US Letter fallback. Guarantees every slot
 * keeps a consistent full-width box (no collapsed half-height pages).
 */
export function lockedPageAspectRatio(
  sizes: Array<PageViewportSize | null | undefined> | null | undefined,
  pageNumber: number,
): PageViewportSize {
  const index = Math.max(Math.trunc(pageNumber) || 1, 1) - 1;
  const own = sizes?.[index];
  if (own && Number(own.width) > 0 && Number(own.height) > 0) {
    return { width: Number(own.width), height: Number(own.height) };
  }
  const first = sizes?.[0];
  if (first && Number(first.width) > 0 && Number(first.height) > 0) {
    return { width: Number(first.width), height: Number(first.height) };
  }
  return { width: FALLBACK_PAGE_WIDTH, height: FALLBACK_PAGE_HEIGHT };
}

/**
 * Full slot box for a page at a given layout width: locked height + a CSS
 * `aspect-ratio` string, so the slot never jumps while the canvas renders.
 */
export function slotBoxFor(
  width: number,
  sizes: Array<PageViewportSize | null | undefined> | null | undefined,
  pageNumber: number,
): { width: number; height: number; aspectRatio: string } {
  const safeWidth = Math.max(Number(width) || 1, 1);
  const ratio = lockedPageAspectRatio(sizes, pageNumber);
  const height = Math.max(
    Math.round((safeWidth * ratio.height) / ratio.width),
    40,
  );
  return {
    width: safeWidth,
    height,
    aspectRatio: `${ratio.width} / ${ratio.height}`,
  };
}