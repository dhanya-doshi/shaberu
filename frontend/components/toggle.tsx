"use client";

import { useId } from "react";

import { toggleThumbTransform, toggleTrackColors } from "@/lib/toggle";

/**
 * Shared accessible switch (`role="switch"`).
 *
 * Every binary preference in the reader — Fast Native Voice, Auto-Detect
 * Language, the Auto-Skip overrides, and the appearance toggles — renders
 * through this one component so the track/thumb geometry, focus ring, and
 * motion are identical everywhere. The transform-only geometry lives in
 * `lib/toggle.ts` (unit-tested without a DOM): the thumb is a 20px block in a
 * 44px track with 2px padding, so ON is exactly `translate-x-5` and OFF is
 * `translate-x-0` — never `left-*`, `right-*`, `ml-auto`, or `justify-end`.
 */

export { toggleThumbTransform, toggleTrackColors };

const TRACK_BASE =
  "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border p-0.5 transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent motion-reduce:transition-none";
const THUMB_BASE =
  "pointer-events-none block h-5 w-5 rounded-full bg-white shadow transition-transform duration-150 motion-reduce:transition-none";

export interface ToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  "aria-label": string;
  /** Optional visible label rendered to the left of the track. */
  label?: string;
  /** Optional helper copy rendered under the label. */
  hint?: string;
  disabled?: boolean;
  id?: string;
  className?: string;
}

export function Toggle({
  checked,
  onChange,
  "aria-label": ariaLabel,
  label,
  hint,
  disabled = false,
  id,
  className = "",
}: ToggleProps) {
  const generatedId = useId();
  const switchId = id ?? generatedId;
  const labelId = label || hint ? `${switchId}-label` : undefined;

  return (
    <div
      className={`flex items-center justify-between gap-3 ${className}`.trim()}
    >
      {(label || hint) && (
        <span id={labelId} className="min-w-0">
          {label && (
            <span className="block text-[11px] font-semibold text-white/85">
              {label}
            </span>
          )}
          {hint && (
            <span className="block truncate text-[10px] text-white/45">
              {hint}
            </span>
          )}
        </span>
      )}
      <button
        type="button"
        id={switchId}
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        aria-labelledby={labelId}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`${TRACK_BASE} ${toggleTrackColors(checked)} ${
          disabled ? "cursor-not-allowed opacity-40" : ""
        }`.trim()}
      >
        <span
          className={`${THUMB_BASE} ${toggleThumbTransform(checked)}`.trim()}
        />
      </button>
    </div>
  );
}
