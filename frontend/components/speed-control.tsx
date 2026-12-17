"use client";

import { useEffect, useRef, useState } from "react";

import { MinusIcon, PlusIcon, SpeedIcon } from "@/components/icons";
import { OdometerNumber } from "@/components/odometer-number";
import {
  clampPlaybackSpeed,
  MAX_PLAYBACK_SPEED,
  MIN_PLAYBACK_SPEED,
  PLAYBACK_SPEED_STEP,
} from "@/lib/playback";

export function SpeedPopover({
  rate,
  onChange,
  className = "",
}: {
  rate: number;
  onChange: (rate: number) => void;
  className?: string;
}) {
  const step = (delta: number) => onChange(clampPlaybackSpeed(rate + delta));

  return (
    <div
      role="dialog"
      aria-label="Playback speed"
      className={`max-w-[calc(100vw-1.5rem)] rounded-2xl border border-line bg-black/95 p-4 shadow-2xl backdrop-blur ${className}`}
    >
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/40">
          Speed
        </span>
        <span className="text-sm font-semibold text-white">
          <OdometerNumber value={rate} decimals={1} suffix="×" />
        </span>
      </div>

      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          className="icon-button h-11 w-11 shrink-0 sm:h-9 sm:w-9"
          aria-label="Slower"
          onClick={() => step(-PLAYBACK_SPEED_STEP)}
        >
          <MinusIcon className="h-4 w-4" />
        </button>
        <input
          type="range"
          min={MIN_PLAYBACK_SPEED}
          max={MAX_PLAYBACK_SPEED}
          step={0.05}
          value={rate}
          onChange={(event) =>
            onChange(clampPlaybackSpeed(Number(event.target.value)))
          }
          className="h-6 w-full min-w-0 accent-accent"
          aria-label="Playback speed"
        />
        <button
          type="button"
          className="icon-button h-11 w-11 shrink-0 sm:h-9 sm:w-9"
          aria-label="Faster"
          onClick={() => step(PLAYBACK_SPEED_STEP)}
        >
          <PlusIcon className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-2 flex justify-between text-[10px] text-white/30">
        <span>{MIN_PLAYBACK_SPEED.toFixed(1)}×</span>
        <span>{MAX_PLAYBACK_SPEED.toFixed(1)}×</span>
      </div>
    </div>
  );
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

  return (
    <div
      ref={container}
      data-tour="speed-control"
      className="fixed right-3 z-50"
      style={{ bottom: "calc(1rem + env(safe-area-inset-bottom, 0px))" }}
    >
      {open && (
        <SpeedPopover
          rate={rate}
          onChange={onChange}
          className="absolute bottom-full right-0 mb-3 w-64 max-w-[calc(100vw-1.5rem)]"
        />
      )}

      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label={`Playback speed ${rate.toFixed(1)} times`}
        aria-expanded={open}
        className="flex min-h-11 items-center gap-1.5 rounded-full border border-line bg-black/90 px-3 py-2 text-xs font-semibold text-white/85 shadow-lg backdrop-blur transition hover:border-accent/60 hover:text-accent sm:min-h-0"
      >
        <SpeedIcon className="h-4 w-4 text-white/50" />
        <OdometerNumber value={rate} decimals={1} suffix="x" />
      </button>
    </div>
  );
}
