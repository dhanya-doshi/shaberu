"use client";

import { useEffect } from "react";

import { TrashIcon } from "@/components/icons";
import {
  HIGHLIGHT_COLORS,
  HIGHLIGHT_COLOR_META,
} from "@/lib/annotations";
import type { HighlightColor } from "@/lib/types";

export interface PendingSelection {
  page: number;
  text: string;
  rect: { left: number; top: number; width: number; height: number; bottom: number };
  offsets?: Record<string, unknown>;
}

export function SelectionToolbar({
  selection,
  onPick,
  onErase,
  onDismiss,
}: {
  selection: PendingSelection;
  onPick: (color: HighlightColor) => void;
  onErase: () => void;
  onDismiss: () => void;
}) {
  const viewportWidth =
    typeof window === "undefined" ? 1024 : window.innerWidth;
  const viewportHeight =
    typeof window === "undefined" ? 768 : window.innerHeight;
  const center = selection.rect.left + selection.rect.width / 2;
  const halfWidth = 172;
  const left = Math.min(
    Math.max(center, halfWidth + 8),
    Math.max(viewportWidth - halfWidth - 8, halfWidth + 8),
  );
  const placeBelow = selection.rect.top < 86;
  const top = placeBelow
    ? Math.min(selection.rect.bottom + 10, viewportHeight - 70)
    : Math.max(selection.rect.top - 10, 70);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('[data-selection-toolbar="true"]')
      ) {
        return;
      }
      onDismiss();
    };
    const handleSelectionChange = () => {
      const active = window.getSelection();
      if (
        !active ||
        active.isCollapsed ||
        active.rangeCount === 0 ||
        !active.toString().trim()
      ) {
        onDismiss();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, [onDismiss]);

  return (
    <div
      role="toolbar"
      aria-label="Highlight color picker"
      data-selection-toolbar="true"
      onMouseDown={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onTouchStart={(event) => event.stopPropagation()}
      className="fixed z-[55] -translate-x-1/2 -translate-y-full rounded-2xl border border-line bg-black/95 px-3 py-2 shadow-2xl backdrop-blur"
      style={{ left, top }}
    >
      <div className="flex items-center gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
          Highlight
        </span>
        {HIGHLIGHT_COLORS.map((color) => {
          const meta = HIGHLIGHT_COLOR_META[color];
          return (
            <button
              key={color}
              type="button"
              title={`${meta.label} highlight`}
              aria-label={`${meta.label} highlight`}
              data-highlight-swatch={color}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(color)}
              className="h-6 w-6 rounded-full border border-white/30 transition hover:scale-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
              style={{ backgroundColor: meta.hex }}
            />
          );
        })}
        <button
          type="button"
          title="Clear Highlight"
          aria-label="Clear Highlight"
          data-highlight-erase="true"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onErase}
          className="inline-flex h-6 items-center gap-1 rounded-full border border-white/20 px-2 text-[10px] font-medium text-white/70 transition hover:border-white/40 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
        >
          <TrashIcon className="h-3 w-3" />
          Clear
        </button>
        <button
          type="button"
          aria-label="Dismiss highlight picker"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onDismiss}
          className="ml-0.5 text-[11px] text-white/40 transition hover:text-white"
        >
          ✕
        </button>
      </div>
    </div>
  );
}
