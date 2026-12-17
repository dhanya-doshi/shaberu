/**
 * Pure queue ordering/swipe math. The UI uses pointer events and CSS
 * transforms; these helpers keep the reorder and swipe-out rules testable
 * without dragging React state into assertions.
 */

export function moveQueueItemToIndex<T>(items: T[], from: number, to: number): T[] {
  if (from < 0 || from >= items.length) return items;
  const target = Math.min(Math.max(to, 0), items.length - 1);
  if (from === target) return items;
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(target, 0, item);
  return next;
}

export function insertQueueItem<T>(items: T[], item: T, index: number): T[] {
  const next = [...items];
  next.splice(Math.min(Math.max(index, 0), next.length), 0, item);
  return next;
}

/**
 * Return the insertion index for a dragged row at ``y``.
 *
 * ``centers`` are the resting vertical centers of every row in the list. The
 * dragged row lands before the first center it passes, which matches the
 * visual gap neighbours leave while dragging.
 */
export function computeDropIndex(centers: number[], y: number): number {
  if (!centers.length) return 0;
  let index = 0;
  for (let cursor = 0; cursor < centers.length; cursor += 1) {
    if (y >= centers[cursor]) index = cursor + 1;
  }
  return Math.min(index, centers.length - 1);
}

export const SWIPE_REMOVE_THRESHOLD = 0.3;

export function shouldRemoveOnSwipe(offsetX: number, width: number): boolean {
  if (width <= 0) return false;
  return offsetX <= -width * SWIPE_REMOVE_THRESHOLD;
}

export function clampSwipeOffset(offsetX: number, width: number): number {
  return Math.min(Math.max(offsetX, -width * 1.15), 0);
}
