import { describe, expect, it } from "vitest";

import {
  clearPdfScrollOffset,
  computeHorizontalWindow,
  computeWindowRange,
  DEFAULT_PDF_VIEW_MODE,
  fitPageWidth,
  gestureCanSuspendFollow,
  isManualScrollTimestamp,
  isPdfViewMode,
  microScrollDelta,
  pageAtOffset,
  PDF_SCROLL_KEY_PREFIX,
  PDF_VIEW_MODE_KEY_PREFIX,
  pdfScrollStorageKey,
  pdfViewModeStorageKey,
  PROGRAMMATIC_SCROLL_COOLDOWN_MS,
  readPdfScrollOffset,
  readPdfViewMode,
  readingBand,
  resolveInitialScrollTop,
  shouldSuspendFollow,
  writePdfScrollOffset,
  writePdfViewMode,
} from "./pdf-view";

/**
 * (a) Vertical minimal-delta micro-scroll: zero inside the reading band and
 * only the small overshoot when crossing a page boundary — never a snap to a
 * page top.
 */
describe("microScrollDelta", () => {
  const HEIGHT = 800;
  // Band: top 15% = 120px, bottom = 100% - 22% clearance = 624px.
  const BAND = readingBand(HEIGHT);

  it("derives the reading band from the container height", () => {
    expect(BAND.top).toBeCloseTo(120, 6);
    expect(BAND.bottom).toBeCloseTo(624, 6);
    expect(readingBand(0)).toEqual({ top: 0, bottom: 0 });
    expect(readingBand(-50)).toEqual({ top: 0, bottom: 0 });
  });

  it("returns 0 when the spoken line is comfortably inside the band", () => {
    expect(microScrollDelta({ top: 300, bottom: 340 }, HEIGHT)).toBe(0);
    // Exactly on either band edge still counts as inside.
    expect(microScrollDelta({ top: BAND.top, bottom: BAND.top + 40 }, HEIGHT)).toBe(0);
    expect(microScrollDelta({ top: BAND.bottom - 44, bottom: BAND.bottom }, HEIGHT)).toBe(0);
  });

  it("returns only the small overshoot when the line passes the lower edge", () => {
    // Line hugging the bottom of the viewport: nudge by the overshoot only.
    expect(microScrollDelta({ top: 600, bottom: 700 }, HEIGHT)).toBe(700 - BAND.bottom);
    expect(microScrollDelta({ top: 700, bottom: 790 }, HEIGHT)).toBe(790 - BAND.bottom);
  });

  it("never snaps to a page top when a sentence crosses a page boundary", () => {
    // A 1100px-tall page 78/79 fold: the continuation line sits just past the
    // band's lower edge. A page-top snap would scroll -760px (aligning the
    // line's top with the container top); the micro-scroll must instead move
    // only the ~170px overshoot.
    const pageSize = 1100;
    const line = { top: 760, bottom: 800 };
    const delta = microScrollDelta(line, HEIGHT);
    const pageTopSnap = -(line.top - BAND.top); // what scrollIntoView-style snapping would do
    expect(delta).toBeGreaterThan(0);
    expect(delta).toBeCloseTo(line.bottom - BAND.bottom, 6);
    expect(delta).toBeLessThanOrEqual(200);
    expect(delta).not.toBe(pageTopSnap);
    expect(Math.abs(delta)).toBeLessThan(pageSize);
  });

  it("returns a small negative delta when the line sits above the band", () => {
    const delta = microScrollDelta({ top: 40, bottom: 80 }, HEIGHT);
    expect(delta).toBeCloseTo(40 - BAND.top, 6);
    expect(delta).toBeLessThan(0);
    expect(Math.abs(delta)).toBeLessThanOrEqual(120);
  });

  it("is a safe no-op for degenerate input", () => {
    expect(microScrollDelta({ top: 300, bottom: 340 }, 0)).toBe(0);
    expect(microScrollDelta({ top: 300, bottom: 300 }, HEIGHT)).toBe(0);
    expect(microScrollDelta({ top: Number.NaN, bottom: 10 }, HEIGHT)).toBe(0);
  });
});

/**
 * (b) Pointer noise never disables auto-scroll: mousemove / pointermove /
 * hover / click can never suspend follow, even when the spoken line is out
 * of view. Only deliberate gestures can, and only when the line left view.
 */
describe("follow-suspension gesture rules", () => {
  it("never suspends follow for mousemove, pointermove, hover, or click", () => {
    for (const kind of ["mousemove", "pointermove", "hover", "click"] as const) {
      expect(gestureCanSuspendFollow(kind)).toBe(false);
      expect(shouldSuspendFollow(kind, false)).toBe(false);
      expect(shouldSuspendFollow(kind, true)).toBe(false);
    }
  });

  it("suspends only deliberate gestures, and only when the line left view", () => {
    expect(gestureCanSuspendFollow("wheel")).toBe(true);
    expect(gestureCanSuspendFollow("touchmove")).toBe(true);
    expect(gestureCanSuspendFollow("scrollbar-drag")).toBe(true);
    expect(gestureCanSuspendFollow("page-navigation")).toBe(true);

    // Wheel/touch/drag with the spoken line still visible: keep following.
    expect(shouldSuspendFollow("wheel", true)).toBe(false);
    expect(shouldSuspendFollow("touchmove", true)).toBe(false);
    expect(shouldSuspendFollow("scrollbar-drag", true)).toBe(false);
    // ...once the spoken sentence leaves view: suspend.
    expect(shouldSuspendFollow("wheel", false)).toBe(true);
    expect(shouldSuspendFollow("touchmove", false)).toBe(true);
    expect(shouldSuspendFollow("scrollbar-drag", false)).toBe(true);
    // Explicit page navigation always suspends (the view left the page).
    expect(shouldSuspendFollow("page-navigation", true)).toBe(true);
    expect(shouldSuspendFollow("page-navigation", false)).toBe(true);
  });
});

/**
 * (c) Programmatic-scroll cooldown: scroll events caused by auto-follow must
 * not be mistaken for manual scrolling inside the cooldown window.
 */
describe("isManualScrollTimestamp", () => {
  it("counts gestures as manual when no programmatic scroll happened", () => {
    expect(isManualScrollTimestamp(10_000, null)).toBe(true);
    expect(isManualScrollTimestamp(10_000, undefined)).toBe(true);
    expect(isManualScrollTimestamp(10_000, Number.NaN)).toBe(true);
  });

  it("suppresses manual detection inside the ~600ms cooldown", () => {
    const last = 10_000;
    expect(PROGRAMMATIC_SCROLL_COOLDOWN_MS).toBe(600);
    expect(isManualScrollTimestamp(last + 1, last)).toBe(false);
    expect(isManualScrollTimestamp(last + 599, last)).toBe(false);
    expect(isManualScrollTimestamp(last + 600, last)).toBe(false);
  });

  it("allows manual detection again after the cooldown expires", () => {
    const last = 10_000;
    expect(isManualScrollTimestamp(last + 601, last)).toBe(true);
    expect(isManualScrollTimestamp(last + 5_000, last)).toBe(true);
  });

  it("clamps a negative cooldown to zero", () => {
    expect(isManualScrollTimestamp(10_000, 9_999, -50)).toBe(true);
  });
});

describe("computeWindowRange (vertical virtualization)", () => {
  const geometry = [
    { top: 0, height: 100 },
    { top: 100, height: 100 },
    { top: 200, height: 100 },
  ];

  it("mounts the visible pages plus the buffer", () => {
    expect(computeWindowRange(0, 100, geometry, 0)).toEqual({ start: 0, end: 0 });
    expect(computeWindowRange(0, 100, geometry, 1)).toEqual({ start: 0, end: 1 });
    expect(computeWindowRange(90, 100, geometry, 1)).toEqual({ start: 0, end: 2 });
  });

  it("skips zero-height placeholder pages instead of snapping to Page 1", () => {
    // Page 2 never measured: a scroll landing on it must resolve to the
    // nearest measurable page, never index 0 by default.
    const gappy = [
      { top: 0, height: 100 },
      { top: 100, height: 0 },
      { top: 100, height: 100 },
    ];
    expect(computeWindowRange(100, 100, gappy, 0)).toEqual({ start: 2, end: 2 });
    expect(computeWindowRange(50, 100, gappy, 0)).toEqual({ start: 0, end: 2 });
  });

  it("clamps to the geometry bounds and handles degenerate input", () => {
    // Scrolled far past the end: the nearest measurable page is the last one,
    // and the buffer only expands within the array bounds.
    expect(computeWindowRange(10_000, 100, geometry, 0)).toEqual({ start: 2, end: 2 });
    expect(computeWindowRange(10_000, 100, geometry, 2)).toEqual({ start: 0, end: 2 });
    expect(computeWindowRange(-50, 100, geometry, 5)).toEqual({ start: 0, end: 2 });
    expect(computeWindowRange(0, 100, [], 1)).toBeNull();
  });
});

describe("computeHorizontalWindow (swipe virtualization)", () => {
  it("windows around the current page with a buffer", () => {
    expect(computeHorizontalWindow(0, 900, 300, 5, 0)).toEqual({ start: 0, end: 2 });
    expect(computeHorizontalWindow(0, 900, 300, 5, 1)).toEqual({ start: 0, end: 3 });
    expect(computeHorizontalWindow(600, 900, 300, 5, 1)).toEqual({ start: 1, end: 4 });
  });

  it("is null for unusable geometry", () => {
    expect(computeHorizontalWindow(0, 900, 0, 5, 1)).toBeNull();
    expect(computeHorizontalWindow(0, 900, 300, 0, 1)).toBeNull();
  });
});

describe("pageAtOffset (scroll-spy)", () => {
  const geometry = [
    { top: 0, height: 100 },
    { top: 100, height: 100 },
    { top: 200, height: 100 },
  ];

  it("maps a scroll offset to the 1-based page under the probe", () => {
    expect(pageAtOffset(geometry, 0)).toBe(1);
    expect(pageAtOffset(geometry, 99)).toBe(1);
    expect(pageAtOffset(geometry, 100)).toBe(2);
    expect(pageAtOffset(geometry, 250)).toBe(3);
    expect(pageAtOffset(geometry, 10_000)).toBe(3);
  });

  it("skips zero-height pages and handles empty geometry", () => {
    expect(pageAtOffset([{ top: 0, height: 0 }], 10)).toBeNull();
    expect(pageAtOffset([], 10)).toBeNull();
  });
});

describe("fitPageWidth", () => {
  it("fits by width, by height, and never exceeds the caps", () => {
    // Portrait page in a wide-but-short box: height binds.
    expect(fitPageWidth({ width: 600, height: 800 }, 400, 500)).toBe(375);
    // Same page in a tall box: width binds.
    expect(fitPageWidth({ width: 600, height: 800 }, 400, 900)).toBe(400);
    // Wide landscape page: height binds — 400px tall at a 1.75 aspect is 700 wide.
    expect(fitPageWidth({ width: 1400, height: 800 }, 900, 400)).toBe(700);
    // No height measured yet: width binds.
    expect(fitPageWidth({ width: 600, height: 800 }, 500, 0)).toBe(500);
    // Cap at MAX_PAGE_WIDTH.
    expect(fitPageWidth({ width: 600, height: 800 }, 2000, 4000)).toBe(760);
  });

  it("never returns a negative or unusable width", () => {
    expect(fitPageWidth({ width: 0, height: 0 }, 400, 400)).toBe(240);
    expect(fitPageWidth({ width: 600, height: 800 }, 0, 0)).toBe(240);
  });
});

describe("view-mode persistence", () => {
  it("exposes the modes and the vertical default", () => {
    expect(DEFAULT_PDF_VIEW_MODE).toBe("vertical");
    expect(isPdfViewMode("single")).toBe(true);
    expect(isPdfViewMode("vertical")).toBe(true);
    expect(isPdfViewMode("swipe")).toBe(true);
    expect(isPdfViewMode("hacker")).toBe(false);
    expect(isPdfViewMode(null)).toBe(false);
  });

  it("round-trips a per-document mode through localStorage", () => {
    const store = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    };
    try {
      expect(pdfViewModeStorageKey(" doc-1 ")).toBe(
        `${PDF_VIEW_MODE_KEY_PREFIX}doc-1`,
      );
      writePdfViewMode("doc-1", "swipe");
      expect(readPdfViewMode("doc-1")).toBe("swipe");
      // Per-document isolation.
      expect(readPdfViewMode("doc-2")).toBeNull();
      writePdfViewMode("doc-1", "single");
      expect(readPdfViewMode("doc-1")).toBe("single");
      // Corrupt values are ignored.
      store.set(pdfViewModeStorageKey("doc-1"), "hacker");
      expect(readPdfViewMode("doc-1")).toBeNull();
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it("is a safe no-op without window (SSR)", () => {
    expect(readPdfViewMode("doc-1")).toBeNull();
    expect(() => writePdfViewMode("doc-1", "vertical")).not.toThrow();
  });
});

/**
 * Per-document scroll offset persistence: offsets are keyed strictly by the
 * unique document id so a freshly uploaded PDF can never inherit the scroll
 * position of a previously viewed book (the old shared container left the
 * reader on page 70 after an upload).
 */
describe("scroll offset persistence", () => {
  function makeStorage() {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
      map,
    };
  }

  it("keys offsets under the per-document prefix", () => {
    expect(PDF_SCROLL_KEY_PREFIX).toBe("shaberu.pdf-scroll.");
    expect(pdfScrollStorageKey(" doc-1 ")).toBe("shaberu.pdf-scroll.doc-1");
  });

  it("round-trips an offset and isolates documents from each other", () => {
    const storage = makeStorage();
    writePdfScrollOffset("doc-1", { page: 70, top: 1234 }, storage);
    writePdfScrollOffset("doc-2", { page: 3, top: 50 }, storage);

    expect(readPdfScrollOffset("doc-1", storage)).toEqual({ page: 70, top: 1234 });
    expect(readPdfScrollOffset("doc-2", storage)).toEqual({ page: 3, top: 50 });

    clearPdfScrollOffset("doc-1", storage);
    expect(readPdfScrollOffset("doc-1", storage)).toBeNull();
    // Clearing one document never touches another.
    expect(readPdfScrollOffset("doc-2", storage)).toEqual({ page: 3, top: 50 });
  });

  it("normalizes garbage, negative pages, and corrupt JSON", () => {
    const storage = makeStorage();
    const normalized = writePdfScrollOffset(
      "doc-1",
      { page: 0, top: -500 },
      storage,
    );
    expect(normalized).toEqual({ page: 1, top: 0 });

    storage.map.set(pdfScrollStorageKey("doc-2"), "{not json");
    expect(readPdfScrollOffset("doc-2", storage)).toBeNull();
    storage.map.set(pdfScrollStorageKey("doc-3"), '{"page":"x","top":null}');
    expect(readPdfScrollOffset("doc-3", storage)).toBeNull();
  });

  it("is a safe no-op without storage (SSR / quota errors)", () => {
    expect(() => writePdfScrollOffset("doc-1", { page: 2, top: 10 }, null)).not.toThrow();
    expect(readPdfScrollOffset("doc-1", null)).toBeNull();
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readPdfScrollOffset("doc-1", throwing)).toBeNull();
    expect(() =>
      writePdfScrollOffset("doc-1", { page: 2, top: 10 }, throwing),
    ).not.toThrow();
    expect(() => clearPdfScrollOffset("doc-1", throwing)).not.toThrow();
  });
});

/**
 * First-layout scroll target: page 1 (a fresh upload) always starts at the
 * very top; a resumed page restores its saved offset only when it still falls
 * inside that page's measured band.
 */
describe("resolveInitialScrollTop", () => {
  // Three 800px pages stacked with no gap.
  const geometry = [
    { top: 0, height: 800 },
    { top: 800, height: 800 },
    { top: 1600, height: 800 },
  ];

  it("opens a fresh upload (page 1) at scrollTop 0", () => {
    expect(resolveInitialScrollTop(geometry, 1, null)).toBe(0);
    // Even a stale saved offset from another document/page never leaks in.
    expect(resolveInitialScrollTop(geometry, 1, { page: 70, top: 99_999 })).toBe(0);
  });

  it("restores the saved offset only inside the same page's band", () => {
    expect(resolveInitialScrollTop(geometry, 2, { page: 2, top: 950 })).toBe(950);
    // Saved from a different page: fall back to the target page's top.
    expect(resolveInitialScrollTop(geometry, 2, { page: 3, top: 1_700 })).toBe(800);
    // Saved offset outside the measured band (page resized): page top.
    expect(resolveInitialScrollTop(geometry, 2, { page: 2, top: 5_000 })).toBe(800);
  });

  it("falls back to the page top for resumed pages without a saved offset", () => {
    expect(resolveInitialScrollTop(geometry, 3, null)).toBe(1600);
  });

  it("clamps targets and handles degenerate geometry", () => {
    expect(resolveInitialScrollTop([], 1, null)).toBe(0);
    expect(resolveInitialScrollTop([], 70, null)).toBe(0);
    // Out-of-range pages clamp to the first/last measurable page.
    expect(resolveInitialScrollTop(geometry, 99, null)).toBe(1600);
    expect(resolveInitialScrollTop(geometry, 0, null)).toBe(0);
  });
});