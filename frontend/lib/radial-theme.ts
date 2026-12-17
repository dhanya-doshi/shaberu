/**
 * Circular radial theme wipe.
 *
 * The native View Transitions API animates a ``clip-path`` circle from the
 * exact click/tap point. Browsers without support get a CSS radial overlay
 * fallback, and ``prefers-reduced-motion`` simply applies the theme.
 */

export const THEME_WIPE_MS = 520;
export const THEME_WIPE_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

export interface WipeOrigin {
  x: number;
  y: number;
}

interface ViewTransitionCapableDocument {
  startViewTransition(callback: () => void | Promise<void>): {
    finished: Promise<void>;
  };
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !("matchMedia" in window)) return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function setWipeCoordinates(origin: WipeOrigin): void {
  document.documentElement.style.setProperty("--theme-wipe-x", `${origin.x}px`);
  document.documentElement.style.setProperty("--theme-wipe-y", `${origin.y}px`);
}

function fallbackWipe(
  apply: () => void,
  origin: WipeOrigin,
  color?: string,
): void {
  const overlay = document.createElement("div");
  overlay.setAttribute("aria-hidden", "true");
  overlay.className = "theme-radial-wipe-fallback";
  if (color) overlay.style.background = color;
  document.body.appendChild(overlay);
  setWipeCoordinates(origin);
  // Let the overlay paint before the theme changes underneath it.
  window.requestAnimationFrame(() => {
    window.setTimeout(() => {
      apply();
      window.setTimeout(() => overlay.remove(), THEME_WIPE_MS);
    }, THEME_WIPE_MS * 0.45);
  });
}

export function runThemeWipe(
  apply: () => void,
  origin: WipeOrigin,
  color?: string,
): void {
  if (typeof document === "undefined") {
    apply();
    return;
  }
  if (prefersReducedMotion()) {
    apply();
    return;
  }
  setWipeCoordinates(origin);
  const viewDocument = document as Document &
    Partial<ViewTransitionCapableDocument>;
  if (typeof viewDocument.startViewTransition === "function") {
    try {
      viewDocument.startViewTransition(apply);
      return;
    } catch {
      // Fall through to the CSS overlay when the browser rejects a transition.
    }
  }
  fallbackWipe(apply, origin, color);
}
