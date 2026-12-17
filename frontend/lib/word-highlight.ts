/**
 * Word-by-word playback highlighting without React re-renders.
 *
 * PlaybackProvider publishes the active word position through this tiny module
 * and the DOM node carrying ``data-word-id`` toggles a CSS class directly.
 * That keeps word ticks off React's render path while preserving smooth CSS
 * transitions (no font-weight changes / layout reflow).
 */

export interface ActiveWordPosition {
  page: number;
  sentence: number;
  wordIndex: number;
  /** Optional highlight color override. */
  color?: string;
  /** Playback session token, so stale callbacks can be ignored. */
  token?: number;
}

type ActiveWordListener = (position: ActiveWordPosition | null) => void;

const listeners = new Set<ActiveWordListener>();
let current: ActiveWordPosition | null = null;

export function wordHighlightId(
  page: number,
  sentence: number,
  wordIndex: number,
): string {
  return `${page}-${sentence}-${wordIndex}`;
}

function clearDomHighlight(): void {
  if (typeof document === "undefined") return;
  const previous = document.querySelectorAll<HTMLElement>(
    ".reader-word-active",
  );
  for (const element of previous) {
    element.classList.remove("reader-word-active");
    element.style.removeProperty("color");
  }
}

function applyDomHighlight(position: ActiveWordPosition): void {
  if (typeof document === "undefined") return;
  const selector = `[data-word-id="${wordHighlightId(
    position.page,
    position.sentence,
    position.wordIndex,
  )}"]`;
  const target = document.querySelector<HTMLElement>(selector);
  if (!target) return;
  target.classList.add("reader-word-active");
  if (position.color) target.style.color = position.color;
}

export function publishActiveWord(position: ActiveWordPosition): void {
  const next: ActiveWordPosition | null =
    position.wordIndex >= 0 ? position : null;
  if (
    current &&
    next &&
    current.page === next.page &&
    current.sentence === next.sentence &&
    current.wordIndex === next.wordIndex &&
    current.color === next.color
  ) {
    return;
  }
  clearDomHighlight();
  current = next;
  if (next) applyDomHighlight(next);
  for (const listener of listeners) {
    try {
      listener(next);
    } catch {
      // Visual subscribers must never break playback.
    }
  }
}

export function clearActiveWord(): void {
  if (current === null) {
    clearDomHighlight();
    return;
  }
  clearDomHighlight();
  current = null;
  for (const listener of listeners) {
    try {
      listener(null);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

/** Subscribe to active-word changes; returns an unsubscribe function. */
export function subscribeActiveWord(
  listener: ActiveWordListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveWord(): ActiveWordPosition | null {
  return current;
}
