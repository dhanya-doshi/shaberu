"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { CheckIcon, TrashIcon } from "@/components/icons";
import { HoldController, holdLabel } from "@/lib/hold";

interface HoldToConfirmButtonProps {
  onConfirm: () => void | Promise<void>;
  label?: string;
  completeLabel?: string;
  className?: string;
  disabled?: boolean;
  iconOnly?: boolean;
}

/**
 * Destructive action that only fires after a continuous 1.5 s hold.
 *
 * Pointer/touch and Space/Enter are supported. The fill bar is a scaled
 * transform so the sweep stays on the GPU compositor.
 */
export function HoldToConfirmButton({
  onConfirm,
  label = "Hold to delete",
  completeLabel = "Deleted",
  className = "",
  disabled = false,
  iconOnly = false,
}: HoldToConfirmButtonProps) {
  const [progress, setProgress] = useState(0);
  const [phase, setPhase] = useState<"idle" | "holding" | "complete">("idle");
  const [error, setError] = useState<string | null>(null);
  const controllerRef = useRef<HoldController | null>(null);
  const frameRef = useRef<number | null>(null);
  const completeTimerRef = useRef<number | null>(null);

  const stopFrame = useCallback(() => {
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  }, []);

  const finish = useCallback(
    async () => {
      setPhase("complete");
      setProgress(1);
      stopFrame();
      try {
        await onConfirm();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Delete failed.");
        setPhase("idle");
        setProgress(0);
        controllerRef.current?.reset();
        return;
      }
      if (completeTimerRef.current !== null) window.clearTimeout(completeTimerRef.current);
      completeTimerRef.current = window.setTimeout(() => {
        setPhase("idle");
        setProgress(0);
        controllerRef.current?.reset();
      }, 1200);
    },
    [onConfirm, stopFrame],
  );

  const tick = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const next = controller.tick();
    setProgress(next);
    if (controller.getPhase() === "complete") {
      void finish();
      return;
    }
    frameRef.current = window.requestAnimationFrame(tick);
  }, [finish]);

  const start = useCallback(() => {
    if (disabled || phase === "complete") return;
    setError(null);
    const controller =
      controllerRef.current ??
      new HoldController({
        onConfirm: () => undefined,
        onVibrate: (pattern) => {
          try {
            navigator.vibrate?.(pattern);
          } catch {
            // Haptics are optional.
          }
        },
      });
    controllerRef.current = controller;
    controller.reset();
    setPhase("holding");
    controller.start();
    stopFrame();
    frameRef.current = window.requestAnimationFrame(tick);
  }, [disabled, phase, stopFrame, tick]);

  const release = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller || phase === "complete") return;
    stopFrame();
    controller.release();
    setPhase("idle");
    setProgress(0);
  }, [phase, stopFrame]);

  useEffect(
    () => () => {
      stopFrame();
      if (completeTimerRef.current !== null) window.clearTimeout(completeTimerRef.current);
    },
    [stopFrame],
  );

  const text = holdLabel(phase, progress, {
    idle: label,
    holding: "Keep holding...",
    complete: completeLabel,
  });

  return (
    <button
      type="button"
      disabled={disabled}
      data-hold-to-confirm="true"
      data-hold-phase={phase}
      aria-label={iconOnly ? label : undefined}
      className={`hold-to-confirm ${className}`.trim()}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture?.(event.pointerId);
        start();
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onPointerLeave={release}
      onKeyDown={(event) => {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          start();
        }
      }}
      onKeyUp={(event) => {
        if (event.key === " " || event.key === "Enter") release();
      }}
      onBlur={release}
    >
      <span
        className="hold-to-confirm-fill"
        style={{ transform: `scaleX(${Math.min(Math.max(progress, 0), 1)})` }}
        aria-hidden="true"
      />
      <span className="relative z-10 flex min-w-0 items-center justify-center gap-2">
        {phase === "complete" ? (
          <CheckIcon className="h-4 w-4 shrink-0" />
        ) : (
          <TrashIcon className="h-4 w-4 shrink-0" />
        )}
        {!iconOnly && <span className="truncate">{error ?? text}</span>}
      </span>
    </button>
  );
}
