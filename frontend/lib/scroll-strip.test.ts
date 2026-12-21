import { describe, expect, it } from "vitest";

import {
  SCROLL_STRIP_STEP_FRACTION,
  isEditableTarget,
  scrollStripState,
  scrollStripStep,
  shouldHandleStripKey,
  stripKeyDelta,
} from "./scroll-strip";

/**
 * `HorizontalScrollStrip` arrow/keyboard logic. The component wires these pure
 * helpers to live `scrollLeft`/`scrollWidth`/`clientWidth` metrics, so the
 * arrow visibility, step size, and key handling are all verified here without
 * a DOM.
 */
describe("scrollStripState", () => {
  it("hides both arrows when there is no overflow", () => {
    const state = scrollStripState({
      scrollLeft: 0,
      scrollWidth: 300,
      clientWidth: 300,
    });
    expect(state.hasOverflow).toBe(false);
    expect(state.canScrollLeft).toBe(false);
    expect(state.canScrollRight).toBe(false);
  });

  it("enables only the right arrow at the start of an overflowing strip", () => {
    const state = scrollStripState({
      scrollLeft: 0,
      scrollWidth: 600,
      clientWidth: 300,
    });
    expect(state.hasOverflow).toBe(true);
    expect(state.canScrollLeft).toBe(false);
    expect(state.canScrollRight).toBe(true);
  });

  it("enables both mid-strip and only the left arrow at the end", () => {
    const mid = scrollStripState({
      scrollLeft: 150,
      scrollWidth: 600,
      clientWidth: 300,
    });
    expect(mid.canScrollLeft).toBe(true);
    expect(mid.canScrollRight).toBe(true);

    const end = scrollStripState({
      scrollLeft: 300,
      scrollWidth: 600,
      clientWidth: 300,
    });
    expect(end.canScrollLeft).toBe(true);
    expect(end.canScrollRight).toBe(false);
  });

  it("treats sub-pixel overflow as no overflow", () => {
    const state = scrollStripState({
      scrollLeft: 0,
      scrollWidth: 300.5,
      clientWidth: 300,
    });
    expect(state.hasOverflow).toBe(false);
  });
});

describe("scrollStripStep", () => {
  it("scrolls ~75% of the visible width", () => {
    expect(SCROLL_STRIP_STEP_FRACTION).toBe(0.75);
    expect(scrollStripStep(400)).toBe(300);
  });

  it("returns 0 for a non-positive width", () => {
    expect(scrollStripStep(0)).toBe(0);
    expect(scrollStripStep(-10)).toBe(0);
  });

  it("never returns 0 for a positive width", () => {
    expect(scrollStripStep(1)).toBeGreaterThanOrEqual(1);
  });
});

describe("isEditableTarget", () => {
  it("detects inputs, textareas, selects, and contenteditable", () => {
    expect(isEditableTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableTarget({ tagName: "textarea" })).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" })).toBe(true);
    expect(isEditableTarget({ isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: "DIV" })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });

  it("walks up via closest() for nested targets", () => {
    const input = { tagName: "INPUT" };
    const span = { tagName: "SPAN", closest: () => input };
    expect(isEditableTarget(span)).toBe(true);
  });
});

describe("shouldHandleStripKey / stripKeyDelta", () => {
  it("only handles Left/Right arrows", () => {
    expect(shouldHandleStripKey("ArrowLeft", { tagName: "DIV" })).toBe(true);
    expect(shouldHandleStripKey("ArrowRight", { tagName: "DIV" })).toBe(true);
    expect(shouldHandleStripKey("ArrowUp", { tagName: "DIV" })).toBe(false);
    expect(shouldHandleStripKey("Enter", { tagName: "DIV" })).toBe(false);
  });

  it("ignores arrow keys inside editable fields", () => {
    expect(shouldHandleStripKey("ArrowLeft", { tagName: "INPUT" })).toBe(false);
    expect(
      shouldHandleStripKey("ArrowRight", { tagName: "TEXTAREA" }),
    ).toBe(false);
  });

  it("maps keys to signed deltas", () => {
    expect(stripKeyDelta("ArrowLeft", 100)).toBe(-100);
    expect(stripKeyDelta("ArrowRight", 100)).toBe(100);
    expect(stripKeyDelta("ArrowUp", 100)).toBe(0);
  });
});
