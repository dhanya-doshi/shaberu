/**
 * Timing core for hold-to-confirm delete buttons.
 *
 * The component owns rendering; this controller owns the one rule that must be
 * testable: confirmation fires only after a continuous 1500 ms hold, and an
 * early release rolls back without calling the callback.
 */

export const HOLD_TO_CONFIRM_MS = 1500;

export type HoldPhase = "idle" | "holding" | "complete";

export interface HoldControllerOptions {
  durationMs?: number;
  onConfirm: () => void;
  onVibrate?: (pattern: number) => void;
  now?: () => number;
}

export class HoldController {
  private readonly durationMs: number;
  private readonly onConfirm: () => void;
  private readonly onVibrate?: (pattern: number) => void;
  private readonly now: () => number;
  private startedAt: number | null = null;
  private completed = false;
  private phase: HoldPhase = "idle";

  constructor(options: HoldControllerOptions) {
    this.durationMs = Math.max(options.durationMs ?? HOLD_TO_CONFIRM_MS, 1);
    this.onConfirm = options.onConfirm;
    this.onVibrate = options.onVibrate;
    this.now = options.now ?? (() => Date.now());
  }

  getPhase(): HoldPhase {
    return this.phase;
  }

  getProgress(): number {
    if (this.completed) return 1;
    if (this.startedAt === null) return 0;
    return Math.min(Math.max((this.now() - this.startedAt) / this.durationMs, 0), 1);
  }

  start(): void {
    if (this.completed || this.startedAt !== null) return;
    this.startedAt = this.now();
    this.phase = "holding";
  }

  /** Advance the fill bar and fire once the hold duration is reached. */
  tick(): number {
    if (this.startedAt === null || this.completed) return this.getProgress();
    const progress = this.getProgress();
    if (progress >= 1) {
      this.completed = true;
      this.phase = "complete";
      try {
        this.onVibrate?.(25);
      } catch {
        // Haptics are best-effort and absent on many browsers.
      }
      this.onConfirm();
    }
    return progress;
  }

  /** Release early: cancel silently and roll the fill bar back to zero. */
  release(): HoldPhase {
    if (this.completed) return "complete";
    this.startedAt = null;
    this.phase = "idle";
    return "idle";
  }

  reset(): void {
    this.startedAt = null;
    this.completed = false;
    this.phase = "idle";
  }
}

export function holdLabel(
  phase: HoldPhase,
  progress: number,
  labels: { idle: string; holding: string; complete: string } = {
    idle: "Hold to delete",
    holding: "Keep holding...",
    complete: "Deleted",
  },
): string {
  if (phase === "complete" || progress >= 1) return labels.complete;
  if (phase === "holding") return labels.holding;
  return labels.idle;
}
