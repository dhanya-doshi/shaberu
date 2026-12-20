"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { ChevronLeftIcon, ChevronRightIcon } from "@/components/icons";
import {
  scrollStripState,
  scrollStripStep,
  shouldHandleStripKey,
  stripKeyDelta,
  type ScrollStripState,
} from "@/lib/scroll-strip";

/**
 * A horizontally scrollable strip (filter pills, accent chips, tab rows) with
 * optional left/right arrow buttons and arrow-key support.
 *
 * The arrows appear only when the content actually overflows, and each one
 * disables at its own edge. One click (or one arrow-key press) scrolls ~75% of
 * the visible width, smoothly. The track keeps native touch scrolling
 * (`-webkit-overflow-scrolling: touch`) and vertical page scroll untouched;
 * only horizontal overflow is captured here. Keyboard handling is skipped
 * while focus is inside an input/textarea/select/contenteditable so those
 * fields keep their own caret movement.
 */

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

const ARROW_CLASS =
  "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-line text-white/70 transition hover:border-accent/60 hover:text-accent disabled:cursor-not-allowed disabled:opacity-30 motion-reduce:transition-none";

export interface HorizontalScrollStripProps {
  children: ReactNode;
  /** Classes for the scrollable track itself (gap, padding, shrink). */
  className?: string;
  /** Accessible name for the scroll region. */
  ariaLabel?: string;
  /** Optional adornment pinned before the left arrow (e.g. a label). */
  leading?: ReactNode;
  /** Optional adornment pinned after the right arrow. */
  trailing?: ReactNode;
}

export function HorizontalScrollStrip({
  children,
  className = "",
  ariaLabel = "Scrollable options",
  leading,
  trailing,
}: HorizontalScrollStripProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<ScrollStripState>({
    hasOverflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  });

  const measure = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    setState(
      scrollStripState({
        scrollLeft: el.scrollLeft,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }),
    );
  }, []);

  // Measure before paint so the arrows never pop in with a visible flash, then
  // keep them in sync with scrolling, resizing, and content changes.
  useLayoutEffect(() => {
    measure();
  }, [measure]);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const onScroll = () => measure();
    el.addEventListener("scroll", onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => measure());
      observer.observe(el);
      if (el.firstElementChild) observer.observe(el.firstElementChild);
    }
    const onResize = () => measure();
    window.addEventListener("resize", onResize);
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [measure]);

  // Re-measure when the children change (filtering swaps the pill set without
  // necessarily resizing the track box).
  useEffect(() => {
    measure();
  }, [children, measure]);

  const scrollByStep = useCallback((direction: -1 | 1) => {
    const el = trackRef.current;
    if (!el) return;
    const step = scrollStripStep(el.clientWidth);
    if (step <= 0) return;
    el.scrollBy({ left: direction * step, behavior: "smooth" });
  }, []);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!shouldHandleStripKey(event.key, event.target)) return;
      const el = trackRef.current;
      if (!el) return;
      const delta = stripKeyDelta(event.key, scrollStripStep(el.clientWidth));
      if (delta === 0) return;
      event.preventDefault();
      el.scrollBy({ left: delta, behavior: "smooth" });
    },
    [],
  );

  const showArrows = state.hasOverflow;

  return (
    <div className="flex min-w-0 items-center gap-1" data-scroll-strip="">
      {leading}
      {showArrows && (
        <button
          type="button"
          className={`${ARROW_CLASS} ${FOCUS_RING}`.trim()}
          aria-label="Scroll options left"
          disabled={!state.canScrollLeft}
          onClick={() => scrollByStep(-1)}
          tabIndex={-1}
        >
          <ChevronLeftIcon className="h-3.5 w-3.5" />
        </button>
      )}
      <div
        ref={trackRef}
        role="group"
        aria-label={ariaLabel}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className={`hide-scrollbar flex min-w-0 flex-1 gap-1.5 overflow-x-auto overflow-y-hidden scroll-smooth rounded-lg ${FOCUS_RING} ${className}`.trim()}
        style={{ WebkitOverflowScrolling: "touch" }}
      >
        {children}
      </div>
      {showArrows && (
        <button
          type="button"
          className={`${ARROW_CLASS} ${FOCUS_RING}`.trim()}
          aria-label="Scroll options right"
          disabled={!state.canScrollRight}
          onClick={() => scrollByStep(1)}
          tabIndex={-1}
        >
          <ChevronRightIcon className="h-3.5 w-3.5" />
        </button>
      )}
      {trailing}
    </div>
  );
}
