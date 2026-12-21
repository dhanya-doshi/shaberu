import { describe, expect, it } from "vitest";

import { toggleThumbTransform, toggleTrackColors } from "./toggle";

/**
 * The shared `<Toggle />` geometry. The component applies these classes; the
 * tests pin the transform-only contract (ON = translate-x-5, OFF =
 * translate-x-0) so a future refactor can never silently regress to positional
 * `left-*`/`right-*`/`ml-auto` knobs that drift across themes.
 */
describe("Toggle geometry", () => {
  it("uses translate-x-5 when ON and translate-x-0 when OFF", () => {
    expect(toggleThumbTransform(true)).toBe("translate-x-5");
    expect(toggleThumbTransform(false)).toBe("translate-x-0");
  });

  it("never emits positional left/right/ml-auto utilities for the thumb", () => {
    for (const checked of [true, false]) {
      const cls = toggleThumbTransform(checked);
      expect(cls).not.toMatch(/left-|right-|ml-auto|justify-end/);
    }
  });

  it("colors the track by state", () => {
    expect(toggleTrackColors(true)).toContain("bg-accent");
    expect(toggleTrackColors(true)).toContain("border-accent");
    expect(toggleTrackColors(false)).toContain("bg-white/10");
    expect(toggleTrackColors(false)).toContain("border-line");
  });
});
