export type SleepTimerOptionId =
  | "off"
  | "10m"
  | "15m"
  | "30m"
  | "45m"
  | "60m"
  | "end-of-page";

export interface SleepTimerOption {
  id: SleepTimerOptionId;
  label: string;
  minutes: number | null;
}

/** Presets shown in the player / More menu. */
export const SLEEP_TIMER_OPTIONS: SleepTimerOption[] = [
  { id: "10m", label: "10 min", minutes: 10 },
  { id: "15m", label: "15 min", minutes: 15 },
  { id: "30m", label: "30 min", minutes: 30 },
  { id: "45m", label: "45 min", minutes: 45 },
  { id: "60m", label: "60 min", minutes: 60 },
  { id: "end-of-page", label: "End of Page/Chapter", minutes: null },
  { id: "off", label: "Off", minutes: null },
];

export const SLEEP_FADE_MS = 650;

export function isSleepTimerOptionId(
  value: unknown,
): value is SleepTimerOptionId {
  return SLEEP_TIMER_OPTIONS.some((option) => option.id === value);
}

export function getSleepTimerOption(
  id: SleepTimerOptionId,
): SleepTimerOption {
  return (
    SLEEP_TIMER_OPTIONS.find((option) => option.id === id) ??
    SLEEP_TIMER_OPTIONS[SLEEP_TIMER_OPTIONS.length - 1]
  );
}

export function sleepTimerDurationMs(id: SleepTimerOptionId): number | null {
  const minutes = getSleepTimerOption(id).minutes;
  return minutes === null ? null : minutes * 60_000;
}

export function sleepTimerEndsAt(
  id: SleepTimerOptionId,
  nowMs: number = Date.now(),
): number | null {
  const duration = sleepTimerDurationMs(id);
  return duration === null ? null : nowMs + duration;
}

export function remainingSleepMs(
  endsAt: number | null,
  nowMs: number = Date.now(),
): number | null {
  if (endsAt === null || !Number.isFinite(endsAt)) return null;
  return Math.max(0, endsAt - nowMs);
}

export function formatSleepCountdown(remainingMs: number): string {
  const safe = Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : 0;
  const totalSeconds = Math.ceil(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export function sleepTimerSummary(
  option: SleepTimerOptionId,
  remainingMs: number | null,
): string {
  if (option === "off") return "Off";
  if (option === "end-of-page") return "End of Page/Chapter";
  if (remainingMs === null) {
    return getSleepTimerOption(option).label;
  }
  return formatSleepCountdown(remainingMs);
}
