/**
 * Pure geometry/helpers for `HorizontalScrollStrip`.
 *
 * The component itself needs a DOM (ResizeObserver, scroll events), but every
 * decision it makes — when the arrows appear, how far one click scrolls, and
 * whether a keyboard event should be swallowed — is pure math on numbers we
 * can read off the element. Keeping those here means they are unit-testable
 * without a browser, matching the rest of `frontend/lib`.
 */

/** Fraction of the visible width one arrow click / key press scrolls. */
export const SCROLL_STRIP_STEP_FRACTION = 0.75;

/** Sub-pixel tolerance so a 1px rounding difference never shows an arrow. */
const EDGE_TOLERANCE_PX = 1;

export interface ScrollStripMetrics {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}

export interface ScrollStripState {
  /** True when the content is wider than the viewport (arrows may show). */
  hasOverflow: boolean;
  /** True when there is content to the left of the current position. */
  canScrollLeft: boolean;
  /** True when there is content to the right of the current position. */
  canScrollRight: boolean;
}

/**
 * Derive the arrow visibility from the strip's live metrics. Both arrows are
 * hidden when there is nothing to scroll; each is disabled independently at
 * its own edge.
 */
export function scrollStripState(metrics: ScrollStripMetrics): ScrollStripState {
  const scrollLeft = Math.max(Number(metrics.scrollLeft) || 0, 0);
  const scrollWidth = Math.max(Number(metrics.scrollWidth) || 0, 0);
  const clientWidth = Math.max(Number(metrics.clientWidth) || 0, 0);
  const overflow = scrollWidth - clientWidth;
  const hasOverflow = overflow > EDGE_TOLERANCE_PX;
  return {
    hasOverflow,
    canScrollLeft: hasOverflow && scrollLeft > EDGE_TOLERANCE_PX,
    canScrollRight: hasOverflow && scrollLeft < overflow - EDGE_TOLERANCE_PX,
  };
}

/** Pixel distance a single arrow click / arrow-key press scrolls. */
export function scrollStripStep(clientWidth: number): number {
  const width = Math.max(Number(clientWidth) || 0, 0);
  if (width <= 0) return 0;
  return Math.max(Math.round(width * SCROLL_STRIP_STEP_FRACTION), 1);
}

/** True for form fields / editable regions that must keep their arrow keys. */
export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const node = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  const tag = String(node.tagName ?? "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (node.isContentEditable === true) return true;
  if (typeof node.closest === "function") {
    const editable = node.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"]',
    );
    if (editable) return true;
  }
  return false;
}

/**
 * Should this keyboard event drive the strip? Only Left/Right arrows count,
 * and only when focus is not inside an editable field (so typing in a search
 * box inside the strip still moves the caret).
 */
export function shouldHandleStripKey(
  key: string | undefined,
  target: unknown,
): boolean {
  if (key !== "ArrowLeft" && key !== "ArrowRight") return false;
  return !isEditableTarget(target);
}

/** Signed scroll delta for a key press (negative = toward the start). */
export function stripKeyDelta(key: string | undefined, step: number): number {
  if (key === "ArrowLeft") return -Math.abs(step);
  if (key === "ArrowRight") return Math.abs(step);
  return 0;
}
