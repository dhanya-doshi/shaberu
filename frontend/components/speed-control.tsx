"use client";

import { useEffect, useRef, useState } from "react";

import { MinusIcon, PlusIcon, SpeedIcon } from "@/components/icons";

const MIN_RATE = 0.5;
const MAX_RATE = 3;
const STEP = 0.1;

function clampRate(value: number): number {
  const clamped = Math.min(Math.max(value, MIN_RATE), MAX_RATE);
  return Math.round(clamped * 10) / 10;
}

export function SpeedControl({
  rate,
  onChange,
}: {
  rate: number;
  onChange: (rate: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      if (
        container.current &&
        event.target instanceof Node &&
        !container.current.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const step = (delta: number) => onChange(clampRate(rate + delta));

  return (
    <div ref={container} className="fixed bottom-4 right-3 z-50">
      {open && (
        <div
          role="dialog"
          aria-label="Playback speed"
          className="absolute bottom-full right-0 mb-3 w-64 rounded-2xl border border-line bg-black/95 p-4 shadow-2xl backdrop-blur"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/40">
              Speed
            </span>
            <span className="text-sm font-semibold text-white">
              {rate.toFixed(1)}×
            </span>
          </div>

          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              className="icon-button h-9 w-9 shrink-0"
              aria-label="Slower"
              onClick={() => step(-STEP)}
            >
              <MinusIcon className="h-4 w-4" />
            </button>
            <input
              type="range"
              min={MIN_RATE}
              max={MAX_RATE}
              step={0.05}
              value={rate}
              onChange={(event) => onChange(clampRate(Number(event.target.value)))}
              className="h-1 w-full accent-[#3B82F6]"
              aria-label="Playback speed"
            />
            <button
              type="button"
              className="icon-button h-9 w-9 shrink-0"
              aria-label="Faster"
              onClick={() => step(STEP)}
            >
              <PlusIcon className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-2 flex justify-between text-[10px] text-white/30">
            <span>{MIN_RATE.toFixed(1)}×</span>
            <span>{MAX_RATE.toFixed(1)}×</span>
          </div>
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label={`Playback speed ${rate.toFixed(1)} times`}
        aria-expanded={open}
        className="flex items-center gap-1.5 rounded-full border border-line bg-black/90 px-3 py-2 text-xs font-semibold text-white/85 shadow-lg backdrop-blur transition hover:border-accent/60 hover:text-accent"
      >
        <SpeedIcon className="h-4 w-4 text-white/50" />
        {rate.toFixed(1)}x
      </button>
    </div>
  );
}
