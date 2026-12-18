"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { ListIcon, PlayIcon, TrashIcon } from "@/components/icons";
import {
  usePlayback,
  type PlaybackQueueEntry,
} from "@/components/playback-provider";
import { errorMessage } from "@/lib/api";
import {
  clampSwipeOffset,
  computeDropIndex,
  shouldRemoveOnSwipe,
} from "@/lib/queue";

interface QueuePanelProps {
  className?: string;
}

interface RemovedEntry {
  entry: PlaybackQueueEntry;
  index: number;
}

function sourceLabel(sourceType?: string): string {
  if (!sourceType) return "TEXT";
  if (sourceType === "pdf") return "PDF";
  if (sourceType === "url") return "ARTICLE";
  if (sourceType === "docx") return "WORD";
  if (sourceType === "txt") return "TEXT";
  return sourceType.toUpperCase();
}

/**
 * Queue tab with pointer-friendly vertical drag reorder and a swipe-left
 * removal gesture. All motion is transform/opacity based.
 */
export function QueuePanel({ className = "" }: QueuePanelProps) {
  const player = usePlayback();
  const [error, setError] = useState<string | null>(null);
  const [startingId, setStartingId] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragDelta, setDragDelta] = useState(0);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [swipeId, setSwipeId] = useState<string | null>(null);
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [removed, setRemoved] = useState<RemovedEntry | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const dragRef = useRef<{
    id: string;
    index: number;
    startY: number;
    pointerId: number;
  } | null>(null);
  const swipeRef = useRef<{
    id: string;
    startX: number;
    width: number;
    pointerId: number;
  } | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  // Row centers captured once at drag start (stable during a drag), plus an
  // rAF gate so pointermove bursts coalesce into one state update per frame
  // instead of forcing layout on every row per event.
  const centersRef = useRef<number[]>([]);
  const dragRafRef = useRef<number | null>(null);
  const pendingDragRef = useRef<{ delta: number; dropIndex: number | null } | null>(
    null,
  );

  useEffect(
    () => () => {
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      if (dragRafRef.current !== null) window.cancelAnimationFrame(dragRafRef.current);
    },
    [],
  );

  const queue = player.queue;

  const startEntry = async (entryId: string) => {
    if (startingId) return;
    setStartingId(entryId);
    setError(null);
    try {
      await player.playQueueEntry(entryId);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setStartingId(null);
    }
  };

  const centers = useCallback(() => {
    const list = listRef.current;
    if (!list) return [];
    return queue.map((entry) => {
      const row = rowRefs.current.get(entry.id);
      if (!row) return 0;
      const box = row.getBoundingClientRect();
      return box.top + box.height / 2;
    });
  }, [queue]);

  const onDragStart = (entry: PlaybackQueueEntry, index: number, event: React.PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDragId(entry.id);
    setDragIndex(index);
    setDropIndex(index);
    setDragDelta(0);
    centersRef.current = centers();
    dragRef.current = {
      id: entry.id,
      index,
      startY: event.clientY,
      pointerId: event.pointerId,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onDragMove = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta = event.clientY - drag.startY;
    // Reuse the centers captured at drag start (rows don't reflow while the
    // dragged row is transform-shifted), and coalesce into one frame.
    const dropIndexNext = computeDropIndex(centersRef.current, event.clientY);
    pendingDragRef.current = { delta, dropIndex: dropIndexNext };
    if (dragRafRef.current === null) {
      dragRafRef.current = window.requestAnimationFrame(() => {
        dragRafRef.current = null;
        const pending = pendingDragRef.current;
        if (pending) {
          setDragDelta(pending.delta);
          setDropIndex(pending.dropIndex);
          pendingDragRef.current = null;
        }
      });
    }
  };

  const onDragEnd = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    pendingDragRef.current = null;
    const finalDrop = computeDropIndex(centersRef.current, event.clientY);
    const target = finalDrop ?? dropIndex ?? drag.index;
    dragRef.current = null;
    setDragId(null);
    setDragIndex(null);
    setDragDelta(0);
    setDropIndex(null);
    if (target !== drag.index) {
      player.moveQueueToIndex(drag.id, target);
    }
  };

  const onSwipeStart = (entry: PlaybackQueueEntry, event: React.PointerEvent) => {
    if (dragRef.current) return;
    const row = rowRefs.current.get(entry.id);
    if (!row) return;
    swipeRef.current = {
      id: entry.id,
      startX: event.clientX,
      width: row.getBoundingClientRect().width,
      pointerId: event.pointerId,
    };
    setSwipeId(entry.id);
    setSwipeOffset(0);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onSwipeMove = (event: React.PointerEvent) => {
    const swipe = swipeRef.current;
    if (!swipe || swipe.pointerId !== event.pointerId) return;
    setSwipeOffset(clampSwipeOffset(event.clientX - swipe.startX, swipe.width));
  };

  const onSwipeEnd = (entry: PlaybackQueueEntry, index: number, event: React.PointerEvent) => {
    const swipe = swipeRef.current;
    if (!swipe || swipe.pointerId !== event.pointerId) return;
    const offset = clampSwipeOffset(event.clientX - swipe.startX, swipe.width);
    swipeRef.current = null;
    setSwipeId(null);
    setSwipeOffset(0);
    if (shouldRemoveOnSwipe(offset, swipe.width)) {
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      player.removeFromQueue(entry.id);
      setRemoved({ entry, index });
      undoTimerRef.current = window.setTimeout(() => setRemoved(null), 4200);
    }
  };

  const undoRemove = () => {
    if (!removed) return;
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    player.insertQueueEntry(removed.entry, removed.index);
    setRemoved(null);
  };

  const rowHeight = queue.length
    ? (listRef.current?.getBoundingClientRect().height ?? queue.length * 72) /
      Math.max(queue.length, 1)
    : 72;

  if (queue.length === 0) {
    return (
      <div className={`queue-empty ${className}`.trim()}>
        <ListIcon className="h-6 w-6 text-white/25" />
        <p className="mt-3 text-sm font-medium text-white/70">Your queue is empty.</p>
      </div>
    );
  }

  return (
    <div className={`relative ${className}`.trim()}>
      {error && (
        <p className="mb-3 rounded-xl border border-red-400/30 bg-red-400/10 px-3 py-2 text-[11px] text-red-200">
          {error}
        </p>
      )}
      <ol ref={listRef} className="queue-list">
        {queue.map((entry, index) => {
          const active = player.activeQueueEntryId === entry.id;
          const starting = startingId === entry.id;
          const dragging = dragId === entry.id;
          const swiping = swipeId === entry.id;
          const neighborShift =
            dragId && !dragging && dragIndex !== null && dropIndex !== null
              ? dropIndex > dragIndex && index > dragIndex && index <= dropIndex
                ? -rowHeight
                : dropIndex < dragIndex && index < dragIndex && index >= dropIndex
                  ? rowHeight
                  : 0
              : 0;
          return (
            <li
              key={entry.id}
              ref={(node) => {
                if (node) rowRefs.current.set(entry.id, node);
                else rowRefs.current.delete(entry.id);
              }}
              className={`queue-row ${active ? "is-active" : ""} ${dragging ? "is-dragging" : ""}`}
              style={{
                transform: dragging
                  ? `translate3d(0, ${dragDelta}px, 0) scale(1.02)`
                  : `translate3d(0, ${neighborShift}px, 0)`,
                transition: dragging
                  ? undefined
                  : "transform 260ms cubic-bezier(0.22, 1, 0.36, 1)",
                zIndex: dragging ? 30 : undefined,
              }}
            >
              <div className="queue-swipe-track" aria-hidden="true">
                <TrashIcon className="h-4 w-4" />
              </div>
              <div
                className="queue-row-body"
                style={{
                  transform: swiping ? `translate3d(${swipeOffset}px, 0, 0)` : undefined,
                  transition: swiping ? undefined : "transform 260ms cubic-bezier(0.22, 1, 0.36, 1)",
                }}
                onPointerDown={(event) => onSwipeStart(entry, event)}
                onPointerMove={onSwipeMove}
                onPointerUp={(event) => onSwipeEnd(entry, index, event)}
                onPointerCancel={(event) => onSwipeEnd(entry, index, event)}
              >
                <button
                  type="button"
                  className="queue-grip"
                  aria-label={`Reorder ${entry.title}`}
                  onPointerDown={(event) => onDragStart(entry, index, event)}
                  onPointerMove={onDragMove}
                  onPointerUp={onDragEnd}
                  onPointerCancel={onDragEnd}
                >
                  <span /><span /><span />
                </button>
                <button
                  type="button"
                  className={`queue-play ${active ? "is-active" : ""}`}
                  aria-label={`Play ${entry.title}`}
                  disabled={Boolean(startingId)}
                  onClick={() => void startEntry(entry.id)}
                >
                  {starting ? (
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                  ) : (
                    <PlayIcon className="ml-0.5 h-4 w-4" />
                  )}
                </button>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold text-white/90">{entry.title}</p>
                  <p className="mt-1 flex items-center gap-1.5 text-[10px] uppercase tracking-[0.14em] text-white/35">
                    <span>{sourceLabel(entry.sourceType)}</span>
                    {active && (
                      <span className="normal-case tracking-normal text-accent">
                        · {player.playing ? "Now playing" : "Current item"}
                      </span>
                    )}
                  </p>
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      {removed && (
        <div role="status" className="queue-undo">
          <span className="truncate">Removed “{removed.entry.title}”</span>
          <button type="button" onClick={undoRemove}>
            Undo
          </button>
        </div>
      )}
    </div>
  );
}
