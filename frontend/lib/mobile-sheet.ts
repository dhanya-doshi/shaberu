/**
 * Pure rules for the Batch 14 mobile More sheet (`<MobileMoreSheet />`).
 * DOM-free so the sheet's behavioral core stays unit-testable in the node
 * Vitest environment; the component wires these rules to pointer events.
 */

/** Swipe distance (px) on the grab handle that dismisses the sheet. */
export const SHEET_SWIPE_DISMISS_PX = 90;

/** Quick-strip speed slider band (Batch 14 spec: 0.75x – 2.00x). */
export const SHEET_MIN_SPEED = 0.75;
export const SHEET_MAX_SPEED = 2;

/**
 * Pure swipe-decision rule: a downward drag past the threshold dismisses the
 * sheet; anything else (short drag, upward flick, non-finite) snaps back.
 */
export function sheetSwipeDismisses(deltaPx: number): boolean {
  const delta = Number(deltaPx);
  if (!Number.isFinite(delta) || delta <= 0) return false;
  return delta > SHEET_SWIPE_DISMISS_PX;
}