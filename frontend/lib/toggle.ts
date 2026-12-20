/**
 * Pure geometry helpers for the shared `<Toggle />` switch
 * (`components/toggle.tsx`).
 *
 * They live in `lib/` so the track/thumb classes are unit-testable without a
 * DOM or React — the component simply applies the returned classes. Keeping
 * the geometry here guarantees every toggle in the app (Fast Native Voice,
 * Auto-Detect Language, the Auto-Skip overrides, Apply-theme-to-PDF) uses the
 * exact same transform-only knob: 20px thumb in a 44px track with 2px padding,
 * so ON is `translate-x-5` and OFF is `translate-x-0`. No `left-*`, `right-*`,
 * `ml-auto`, or `justify-end` is ever produced.
 */

/** Thumb transform for the current state: 20px right when ON, 0 when OFF. */
export function toggleThumbTransform(checked: boolean): string {
  return checked ? "translate-x-5" : "translate-x-0";
}

/** Track color classes for the current state (accent when ON, muted when OFF). */
export function toggleTrackColors(checked: boolean): string {
  return checked ? "border-accent bg-accent" : "border-line bg-white/10";
}
