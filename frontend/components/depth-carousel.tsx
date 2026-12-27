"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { DocumentCover } from "@/components/document-cover";
import { usePlayback } from "@/components/playback-provider";
import { isPdfSource } from "@/lib/covers";
import { durationSecondsFromWords } from "@/lib/reading-time";
import { formatListeningDuration } from "@/lib/timeline";
import type { DocumentSummary } from "@/lib/types";

const VISIBLE_FLANK = 5;

interface DepthCarouselProps {
  documents: DocumentSummary[];
}

/**
 * Recently Viewed 3D depth carousel.
 *
 * Cards are positioned with transforms only. The centre card is crisp;
 * neighbours progressively scale and fade (no live blur filters). Touch/
 * pointer drag is rAF-throttled; wheel and arrow keys snap back with a CSS
 * spring-like transition.
 */
export function DepthCarousel({ documents }: DepthCarouselProps) {
  const router = useRouter();
  const player = usePlayback();
  const [active, setActive] = useState(0);
  const [drag, setDrag] = useState(0);
  const [settling, setSettling] = useState(false);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ startX: number; pointerId: number } | null>(null);
  const movedRef = useRef(false);
  const dragRafRef = useRef<number | null>(null);
  const pendingDragRef = useRef<number | null>(null);
  const items = documents.slice(0, VISIBLE_FLANK * 2 + 1);

  useEffect(() => {
    setActive((current) => Math.min(Math.max(current, 0), Math.max(items.length - 1, 0)));
  }, [items.length]);

  // Cancel any in-flight drag frame on unmount.
  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) {
        window.cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
    };
  }, []);

  const glide = useCallback((next: number) => {
    setSettling(true);
    setActive(Math.min(Math.max(next, 0), Math.max(items.length - 1, 0)));
    setDrag(0);
    window.setTimeout(() => setSettling(false), 360);
  }, [items.length]);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (items.length < 2) return;
    dragRef.current = { startX: event.clientX, pointerId: event.pointerId };
    movedRef.current = false;
    setSettling(false);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const dragState = dragRef.current;
    if (!dragState || dragState.pointerId !== event.pointerId) return;
    const delta = event.clientX - dragState.startX;
    if (Math.abs(delta) > 6) movedRef.current = true;
    // Coalesce pointermove bursts (which can fire far faster than the display
    // refresh) into a single state update per animation frame.
    pendingDragRef.current = delta;
    if (dragRafRef.current === null) {
      dragRafRef.current = window.requestAnimationFrame(() => {
        dragRafRef.current = null;
        if (pendingDragRef.current !== null) {
          setDrag(pendingDragRef.current);
          pendingDragRef.current = null;
        }
      });
    }
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const dragState = dragRef.current;
    if (!dragState || dragState.pointerId !== event.pointerId) return;
    const delta = event.clientX - dragState.startX;
    dragRef.current = null;
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    pendingDragRef.current = null;
    const width = trackRef.current?.clientWidth ?? 320;
    const step = Math.min(Math.max(width * 0.3, 88), 168);
    const projected = active - Math.round(delta / step);
    glide(movedRef.current ? projected : active);
    // Let the browser fire the click first, then allow the next tap again.
    window.setTimeout(() => {
      movedRef.current = false;
    }, 80);
  };

  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (Math.abs(delta) < 12) return;
    glide(active + (delta > 0 ? 1 : -1));
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      glide(active + 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      glide(active - 1);
    } else if (event.key === "Enter" && items[active]) {
      event.preventDefault();
      router.push(`/read/${items[active].id}`);
    }
  };

  if (items.length === 0) return null;

  return (
    <section aria-label="Recently viewed" className="depth-carousel">
      <div
        ref={trackRef}
        role="listbox"
        tabIndex={0}
        aria-label="Recently viewed covers"
        className="depth-carousel-track hide-scrollbar"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
      >
        {items.map((document, index) => {
          const offset = index - active - drag / 180;
          const distance = Math.abs(offset);
          const visible = distance <= VISIBLE_FLANK + 0.5;
          const centered = Math.abs(offset) < 0.5;
          const scale = centered ? 1 : Math.max(0.72, 0.84 - (distance - 1) * 0.035);
          // Depth is conveyed with crisp scale + opacity (and a subtle dark
          // tint), never a live `filter: blur()` — blurring 11 cards every
          // drag frame was the single biggest interaction cost.
          const opacity = centered ? 1 : Math.max(0.28, 0.82 - distance * 0.12);
          const translateX = offset * 98;
          const translateZ = -Math.min(distance, 5) * 30;
          const rotateY = Math.min(Math.max(offset * -7, -24), 24);
          const isActive = index === active;
          const durationLabel =
            (document.word_count ?? 0) > 0
              ? formatListeningDuration(
                  durationSecondsFromWords(document.word_count ?? 0, player.rate),
                )
              : null;
          return (
            <div
              key={document.id}
              role="option"
              aria-selected={isActive}
              aria-label={document.title}
              className={`depth-carousel-card ${isActive ? "is-active" : ""}`}
              style={{
                transform: `translate3d(calc(-50% + ${translateX}px), 0, ${translateZ}px) rotateY(${rotateY}deg) scale(${scale})`,
                opacity: visible ? opacity : 0,
                zIndex: 20 - Math.round(distance),
                pointerEvents: visible ? "auto" : "none",
                transition: settling
                  ? "transform 420ms cubic-bezier(0.22, 1, 0.36, 1), opacity 320ms ease"
                  : undefined,
              }}
              onClick={() => {
                if (movedRef.current) return;
                if (isActive) router.push(`/read/${document.id}`);
                else glide(index);
              }}
            >
              <Link
                href={`/read/${document.id}`}
                className="block h-full w-full rounded-2xl focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                aria-label={`Open ${document.title}`}
                onClick={(event) => {
                  if (movedRef.current || !isActive) event.preventDefault();
                }}
              >
                <DocumentCover
                  document={document}
                  pdfUrl={
                    isPdfSource(document) && document.id
                      ? `/api/documents/${document.id}/file`
                      : null
                  }
                  durationLabel={durationLabel}
                  className="h-full w-full"
                />
                <span className="depth-carousel-caption">
                  <span className="line-clamp-1 font-semibold">{document.title}</span>
                  <span className="mt-0.5 block text-[10px] text-white/45">
                    {document.word_count
                      ? `${document.word_count.toLocaleString()} words${
                          durationLabel ? ` · ${durationLabel}` : ""
                        }`
                      : `${document.total_pages || 1} page${document.total_pages === 1 ? "" : "s"}`}
                  </span>
                </span>
              </Link>
            </div>
          );
        })}
      </div>
      <div className="depth-carousel-dots" aria-hidden="true">
        {items.map((document, index) => (
          <span key={document.id} className={index === active ? "is-active" : ""} />
        ))}
      </div>
    </section>
  );
}
