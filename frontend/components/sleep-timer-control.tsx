"use client";

import { useEffect, useRef, useState } from "react";

import { CheckIcon, TimerIcon } from "@/components/icons";
import { OdometerNumber } from "@/components/odometer-number";
import { usePlayback } from "@/components/playback-provider";
import {
  SLEEP_TIMER_OPTIONS,
  sleepTimerSummary,
} from "@/lib/sleep-timer";

export function SleepTimerPanel({ onClose }: { onClose?: () => void }) {
  const player = usePlayback();
  const active = player.sleepTimerOption !== "off";
  const summary = sleepTimerSummary(
    player.sleepTimerOption,
    player.sleepTimerRemainingMs,
  );

  return (
    <div
      role="dialog"
      aria-label="Sleep timer"
      className="rounded-2xl border border-line bg-black/95 p-3.5 shadow-2xl backdrop-blur"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-white/45">
          <TimerIcon className="h-3.5 w-3.5" />
          Sleep Timer
        </span>
        {active && (
          <span
            data-sleep-timer-countdown="true"
            className="rounded-full border border-accent/40 bg-accent/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-accent"
          >
            {summary}
          </span>
        )}
      </div>

      <div className="mt-2.5 grid grid-cols-2 gap-1.5">
        {SLEEP_TIMER_OPTIONS.map((option) => {
          const selected = player.sleepTimerOption === option.id;
          return (
            <button
              key={option.id}
              type="button"
              data-sleep-timer-option={option.id}
              aria-pressed={selected}
              onClick={() => {
                player.setSleepTimer(option.id);
                if (option.id === "off") onClose?.();
              }}
              className={`flex items-center justify-between gap-1.5 rounded-xl border px-2.5 py-2 text-left text-[11px] font-medium transition ${
                selected
                  ? "border-accent/70 bg-accent/10 text-accent"
                  : "border-line bg-white/[0.02] text-white/75 hover:border-accent/50 hover:text-accent"
              } ${option.id === "end-of-page" ? "col-span-2" : ""}`}
            >
              <span>{option.label}</span>
              {selected && <CheckIcon className="h-3.5 w-3.5 shrink-0" />}
            </button>
          );
        })}
      </div>

      <p className="mt-2.5 text-[10px] leading-relaxed text-white/40">
        {player.sleepTimerOption === "off"
          ? "Playback continues without a sleep timer."
          : player.sleepTimerOption === "end-of-page"
            ? "Audio pauses when the current page or chapter ends."
            : "Audio fades out and pauses in "}
        {player.sleepTimerOption !== "off" &&
          player.sleepTimerOption !== "end-of-page" && (
            <>
              <OdometerNumber
                value={Math.ceil((player.sleepTimerRemainingMs ?? 0) / 1000)}
                suffix="s"
                className="font-mono text-accent"
              />
              .
            </>
          )}
      </p>
    </div>
  );
}

export function SleepTimerButton({
  className = "",
  showLabel = false,
}: {
  className?: string;
  showLabel?: boolean;
}) {
  const player = usePlayback();
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement | null>(null);
  const active = player.sleepTimerOption !== "off";
  const summary = sleepTimerSummary(
    player.sleepTimerOption,
    player.sleepTimerRemainingMs,
  );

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
    <div ref={container} className={`relative ${className}`}>
      {open && (
        <div className="absolute bottom-full right-0 z-50 mb-2 w-72 max-w-[calc(100vw-1.5rem)]">
          <SleepTimerPanel onClose={() => setOpen(false)} />
        </div>
      )}
      <button
        type="button"
        data-sleep-timer-button="true"
        aria-label={active ? `Sleep timer: ${summary}` : "Sleep timer"}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-2 text-[11px] font-medium transition ${
          active
            ? "border-accent/60 bg-accent/10 text-accent"
            : "border-line bg-black/90 text-white/75 hover:border-accent/60 hover:text-accent"
        }`}
      >
        <TimerIcon className={`h-4 w-4 ${active ? "" : "text-white/50"}`} />
        {(showLabel || active) && (
          <span className="whitespace-nowrap">
            {active ? summary : "Sleep"}
          </span>
        )}
      </button>
    </div>
  );
}
