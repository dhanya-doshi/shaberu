"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

import { HorizontalScrollStrip } from "@/components/horizontal-scroll-strip";

export interface LibraryTabItem {
  id: string;
  label: string;
  icon?: ReactNode;
  badge?: number;
}

interface LibraryTabsProps {
  items: LibraryTabItem[];
  active: string;
  onChange: (id: string) => void;
  className?: string;
}

/**
 * Floating segmented pill tabs with a moving active indicator. The indicator
 * is measured from the buttons and moved with ``transform`` only.
 *
 * The pill frame stays fixed while the tab row scrolls: the row lives inside
 * the shared ``HorizontalScrollStrip``, so narrow screens get the same `<` / `>`
 * arrow buttons, edge-aware disabling, and ArrowLeft/ArrowRight keyboard
 * scrolling as every other horizontal strip in the app. Indicator math is
 * content-space (button rect minus row rect), so it stays aligned while the
 * row scrolls.
 */
export function LibraryTabs({ items, active, onChange, className = "" }: LibraryTabsProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const [indicator, setIndicator] = useState({ left: 0, width: 0, ready: false });

  useEffect(() => {
    const measure = () => {
      const container = containerRef.current;
      const button = buttonRefs.current.get(active);
      if (!container || !button) return;
      const containerBox = container.getBoundingClientRect();
      const buttonBox = button.getBoundingClientRect();
      setIndicator({
        left: buttonBox.left - containerBox.left,
        width: buttonBox.width,
        ready: true,
      });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [active, items]);

  return (
    <div className={`library-tabs ${className}`.trim()}>
      <HorizontalScrollStrip ariaLabel="Library sections">
        <div
          ref={containerRef}
          role="tablist"
          aria-label="Library sections"
          className="library-tabs-row"
        >
          <span
            aria-hidden="true"
            className="library-tabs-indicator"
            style={{
              transform: `translateX(${indicator.left}px)`,
              width: indicator.width || undefined,
              opacity: indicator.ready ? 1 : 0,
            }}
          />
          {items.map((item) => {
            const selected = item.id === active;
            return (
              <button
                key={item.id}
                ref={(node) => {
                  if (node) buttonRefs.current.set(item.id, node);
                  else buttonRefs.current.delete(item.id);
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                data-tab-id={item.id}
                className={`library-tab ${selected ? "is-active" : ""}`}
                onClick={() => onChange(item.id)}
              >
                {item.icon}
                <span>{item.label}</span>
                {typeof item.badge === "number" && item.badge > 0 && (
                  <span className="library-tab-badge">{item.badge}</span>
                )}
              </button>
            );
          })}
        </div>
      </HorizontalScrollStrip>
    </div>
  );
}
