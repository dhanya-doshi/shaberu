import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  FULL_RES_CACHE_LIMIT,
  MAX_CANVAS_DPR,
  PREVIEW_CACHE_LIMIT,
  PRE_RENDER_AHEAD,
  PRE_RENDER_BEHIND,
  buildPreRenderQueue,
  computeDirectionalWindow,
  createLruCache,
  effectiveCanvasDpr,
  lockedPageAspectRatio,
  slotBoxFor,
  swipeDirectionFor,
} from "./pdf-prerender";

/**
 * Batch 16 guarantees:
 *
 * 1. The directional PDF pre-render scheduler queues +5 forward / -3 behind
 *    neighbors, flips priority on backward swipe, and never drops the active
 *    page; bitmap LRU caps stay mobile-RAM safe.
 * 2. Aspect-ratio helpers lock consistent slot heights BEFORE the pdfjs
 *    canvas render completes (no collapsed half-height page slots).
 * 3. ONE unified tabbed 80/20 More sheet: six tabs, zero separate
 *    "Document tools" modal, zero duplicated controls, clean scroll-lock
 *    restore on unmount.
 * 4. The bottom player dock renders a dedicated Speed button (no overlapping
 *    badge on More), TOC in the metadata row, and ••• More in the top-right
 *    header.
 */

function readSource(relativeFromLib: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativeFromLib, import.meta.url)),
    "utf8",
  );
}

const viewer = readSource("../components/pdf-viewer.tsx");
const reader = readSource("../components/reader.tsx");
const sheet = readSource("../components/mobile-more-sheet.tsx");
const globals = readSource("../app/globals.css");

describe("directional pre-render scheduler (+5 ahead / -3 behind)", () => {
  it("windows 5 pages ahead and 3 behind in the swipe direction", () => {
    expect(PRE_RENDER_AHEAD).toBe(5);
    expect(PRE_RENDER_BEHIND).toBe(3);
    const forward = computeDirectionalWindow(10, 100, 1);
    expect(forward).toEqual({
      start: 7,
      end: 15,
      active: 10,
      direction: 1,
    });
    // Swiping backward flips the asymmetry: 5 behind, 3 ahead.
    const backward = computeDirectionalWindow(10, 100, -1);
    expect(backward.start).toBe(5);
    expect(backward.end).toBe(13);
    expect(backward.active).toBe(10);
    expect(backward.direction).toBe(-1);
  });

  it("flips direction on backward swipe and keeps it on stationary probes", () => {
    expect(swipeDirectionFor(1, 10, 12)).toBe(1);
    expect(swipeDirectionFor(1, 10, 8)).toBe(-1);
    // Backward swipe from an already-backward state stays backward.
    expect(swipeDirectionFor(-1, 8, 6)).toBe(-1);
    // No movement / first probe: direction unchanged.
    expect(swipeDirectionFor(1, null, 5)).toBe(1);
    expect(swipeDirectionFor(-1, 10, 10)).toBe(-1);
  });

  it("queues the active page FIRST, then direction-side neighbors, then behind", () => {
    const forward = buildPreRenderQueue(computeDirectionalWindow(10, 100, 1));
    expect(forward[0]).toBe(10); // active page never waits behind prefetch
    expect(forward).toEqual([10, 11, 12, 13, 14, 15, 9, 8, 7]);

    const backward = buildPreRenderQueue(
      computeDirectionalWindow(10, 100, -1),
    );
    expect(backward[0]).toBe(10);
    // Priority flips: backward neighbors first when swiping backward.
    expect(backward).toEqual([10, 9, 8, 7, 6, 5, 11, 12, 13]);
  });

  it("never drops the active page, even at the document edges", () => {
    const first = buildPreRenderQueue(computeDirectionalWindow(1, 100, -1));
    expect(first[0]).toBe(1);
    expect(first).toContain(1);
    const last = buildPreRenderQueue(computeDirectionalWindow(100, 100, 1));
    expect(last[0]).toBe(100);
    expect(last).toContain(100);
    // Clamped windows keep the active page inside [start, end].
    const edge = computeDirectionalWindow(2, 100, -1);
    expect(edge.start).toBe(1);
    expect(edge.active).toBeGreaterThanOrEqual(edge.start);
    expect(edge.active).toBeLessThanOrEqual(edge.end);
  });

  it("caps mobile bitmaps: ~14 full-res + ~36 previews, DPR <= 1.75", () => {
    expect(FULL_RES_CACHE_LIMIT).toBeGreaterThanOrEqual(12);
    expect(FULL_RES_CACHE_LIMIT).toBeLessThanOrEqual(16);
    expect(PREVIEW_CACHE_LIMIT).toBeGreaterThanOrEqual(30);
    expect(PREVIEW_CACHE_LIMIT).toBeLessThanOrEqual(40);
    expect(MAX_CANVAS_DPR).toBe(1.75);
    expect(effectiveCanvasDpr(3)).toBe(1.75); // phones capped
    expect(effectiveCanvasDpr(2)).toBe(1.75);
    expect(effectiveCanvasDpr(1.5)).toBe(1.5);
    expect(effectiveCanvasDpr(1)).toBe(1);
    expect(effectiveCanvasDpr(0)).toBe(1);
    expect(effectiveCanvasDpr(Number.NaN)).toBe(1);
    expect(effectiveCanvasDpr(null)).toBe(1);
  });

  it("LRU cache evicts the oldest-accessed entry and reports evictions", () => {
    const evicted: Array<[number, number]> = [];
    const cache = createLruCache<number>(3, (key, value) =>
      evicted.push([key, value]),
    );
    cache.set(1, 100);
    cache.set(2, 200);
    cache.set(3, 300);
    expect(cache.size).toBe(3);
    // Touch page 1 so page 2 becomes the oldest.
    expect(cache.get(1)).toBe(100);
    cache.set(4, 400);
    expect(cache.has(2)).toBe(false);
    expect(evicted).toEqual([[2, 200]]);
    // keys() is insertion/recency order: after touching 1 (→ [2,3,1]) and
    // inserting 4 (evicting oldest 2), the order is [3,1,4].
    expect(cache.keys()).toEqual([3, 1, 4]);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe("locked aspect-ratio slots (no collapsed half-height pages)", () => {
  const letter = { width: 612, height: 792 };
  const landscape = { width: 800, height: 500 };

  it("falls back to page 1's ratio until individual pages resolve", () => {
    // Nothing measured yet: US Letter fallback.
    expect(lockedPageAspectRatio(null, 16)).toEqual(letter);
    expect(lockedPageAspectRatio([], 3)).toEqual(letter);
    // Page 16 unresolved while page 1 is measured: page 1's ratio.
    const sizes = [letter, null, undefined];
    expect(lockedPageAspectRatio(sizes, 16)).toEqual(letter);
    // Resolved pages use their own dimensions.
    const mixed = [letter, landscape];
    expect(lockedPageAspectRatio(mixed, 2)).toEqual(landscape);
  });

  it("slotBoxFor locks height + aspect-ratio BEFORE any canvas render", () => {
    const box = slotBoxFor(300, null, 16);
    expect(box.width).toBe(300);
    // Letter portrait at 300px width: 300 * 792/612 ≈ 388px — never collapsed.
    expect(box.height).toBe(Math.round((300 * 792) / 612));
    expect(box.aspectRatio).toBe("612 / 792");

    const sized = slotBoxFor(300, [letter, landscape], 2);
    expect(sized.height).toBe(Math.round((300 * 500) / 800));
    expect(sized.aspectRatio).toBe("800 / 500");
  });

  it("keeps every slot proportional and non-zero across partial measurements", () => {
    const sizes = [letter, null, null, landscape];
    for (const page of [1, 2, 3, 4]) {
      const slot = slotBoxFor(240, sizes, page);
      const ratio = lockedPageAspectRatio(sizes, page);
      expect(slot.height).toBeGreaterThanOrEqual(40);
      expect(slot.height).toBe(Math.round((240 * ratio.height) / ratio.width));
      expect(Number.isFinite(slot.height)).toBe(true);
    }
  });

  it("viewer enforces the locked box on every mode's page slot", () => {
    // Single Page, Horizontal Swipe, and Vertical Scroll all derive slot
    // geometry from lockedPageAspectRatio/slotBoxFor (or the measured
    // verticalGeometry built from per-page sizes with a page-1 fallback).
    expect(viewer).toContain("slotBoxFor(");
    expect(viewer).toContain("aspectRatio: box.aspectRatio");
    // The measurement fallback defaults to page 1's ratio, not a raw 1.3.
    expect(viewer).toContain("const primary = sizes[0];");
  });
});

describe("unified 80/20 More sheet: six tabs, zero duplicates", () => {
  it("exposes all six category tabs (Quick, Look, Study, Skip, Audio, File)", () => {
    expect(sheet).toContain(
      '{ id: "quick", label: "Quick" },',
    );
    expect(sheet).toContain('{ id: "look", label: "Look" },');
    expect(sheet).toContain('{ id: "study", label: "Study" },');
    expect(sheet).toContain('{ id: "skip", label: "Skip" },');
    expect(sheet).toContain('{ id: "audio", label: "Audio" },');
    expect(sheet).toContain('{ id: "file", label: "File" },');
    // Sticky tab bar pinned beneath the sheet header.
    expect(sheet).toContain("data-sheet-tabs");
    expect(sheet).toContain("sticky top-0 z-20");
    // Last-opened tab persists briefly (default Quick).
    expect(sheet).toContain("shaberu_more_tab");
  });

  it("has NO separate Document tools full-screen modal", () => {
    // The drawer component file is gone and no reference survives anywhere.
    expect(
      existsSync(fileURLToPath(new URL("../components/reader-more-drawer.tsx", import.meta.url))),
    ).toBe(false);
    expect(reader).not.toContain("ReaderMoreDrawer");
    expect(sheet).not.toContain("Document tools");
    expect(reader).not.toContain("onOpenDocumentTools");
    // File-tab tools (rename / restore / delete) live INSIDE the sheet.
    expect(sheet).toContain("HoldToConfirmButton");
    expect(sheet).toContain("renameDocument");
    expect(sheet).toContain("Restore missing PDF");
  });

  it("carries zero duplicated controls across tabs", () => {
    const count = (source: string, needle: string) =>
      source.split(needle).length - 1;
    // Theme: one canonical set of 4 cards (no duplicated mini row).
    expect(count(sheet, "THEME_OPTIONS.map")).toBe(1);
    expect(count(sheet, "data-theme-card")).toBe(1);
    // Sleep Timer: exactly one panel (Quick tab).
    expect(count(sheet, "<SleepTimerPanel")).toBe(1);
    // Bookmarks: one list + one bookmark-current-page button.
    expect(count(sheet, "props.bookmarks.slice(0, 8)")).toBe(1);
    expect(count(sheet, "Bookmark current page")).toBe(1);
    // Highlights: one filterable list.
    expect(count(sheet, "visibleHighlights.slice(0, 8)")).toBe(1);
    expect(count(sheet, "filterHighlights(")).toBe(1);
    // Search: one input.
    expect(count(sheet, 'type="search"')).toBe(1);
    // Speed: one slider band (Quick tab) — the dock has its own popover.
    expect(count(sheet, "SPEED_PRESETS.map")).toBe(1);
    // Voice studio / neural-only / diagnostics: single occurrences.
    expect(count(sheet, "Choose a voice")).toBe(1);
    expect(count(sheet, "Neural voices only")).toBeGreaterThanOrEqual(1);
    expect(count(sheet, "describeKittenDiagnostics(")).toBe(1);
  });

  it("restores the scroll-lock cleanly on close/unmount", () => {
    expect(sheet).toContain('body.style.overflow = "hidden"');
    expect(sheet).toContain("body.style.overflow = prevOverflow");
    expect(sheet).toContain("body.style.overscrollBehavior = prevOverscroll");
    expect(sheet).toContain("restore.focus()");
  });
});

describe("Speechify reader anatomy (header, dock, strip, full-bleed)", () => {
  it("header: ••• More top-right opens the unified sheet", () => {
    expect(reader).toContain("data-header-more");
    // The mobile cluster holds toggle + bookmark + More only.
    expect(reader).toContain("Switch to Clean Text View");
    expect(reader).toContain("More options");
  });

  it("redundant page/sentence sub-header bar is removed", () => {
    expect(reader).not.toContain(
      "Page <OdometerNumber value={displayPage} /> of",
    );
  });

  it("dock: metadata strip (TOC · Page X · clocks · Focus) + 5-control row", () => {
    expect(reader).toContain("data-dock-metadata-strip");
    // Left: TOC list icon opens the TOC drawer directly.
    expect(reader).toContain('data-dock-toc="meta"');
    // Center: Page X · HH:MM:SS / HH:MM:SS, clickable to jump/seek.
    expect(reader).toContain("data-dock-metadata");
    expect(reader).toContain(
      "Page {displayPage} · {formatReadingClock(elapsedSeconds)}",
    );
    // Right: Focus / × toggle.
    expect(reader).toContain("data-dock-focus");
    // Dedicated Speed button — and NO overlapping badge on any More button.
    expect(reader).toContain("data-dock-speed");
    expect(reader).not.toContain("More — speed");
    expect(reader).not.toContain("-right-1.5 -top-1");
    // Hold Prev/Next for -10s/+10s (tap = sentence navigation).
    expect(reader).toContain("Previous sentence (hold for −10s)");
    expect(reader).toContain("Next sentence (hold for +10s)");
    expect(reader).toContain("beginHoldSkip(-1)");
    expect(reader).toContain("beginHoldSkip(1)");
  });

  it("floating quick-action pill strip above the dock", () => {
    expect(reader).toContain("data-quick-action-strip");
    expect(reader).toContain("Quick Recap");
    expect(reader).toContain("AI Companion");
    expect(reader).toContain("Prepare Page");
    // Hidden in Focus Mode + via the subtle persisted setting.
    expect(reader).toContain("!focusMode && quickStripVisible");
    expect(reader).toContain("shaberu_quick_strip");
  });

  it("full-bleed edge-to-edge PDF pages on mobile", () => {
    // Reader: negative margin pulls the PDF article to the screen edges.
    expect(reader).toContain("-mx-4 flex min-h-0 flex-1 flex-col pb-2 pt-1 sm:mx-0");
    // Viewer: near-zero gutters in vertical + swipe layouts.
    expect(viewer).toContain("box.width - 8");
    expect(viewer).toContain("px-1 pt-2 sm:px-2");
  });

  it("one hoisted <Document> survives view-mode switches", () => {
    // Exactly ONE <Document> element: Single <-> Vertical <-> Horizontal
    // never re-fetch or reset to a blank screen.
    expect(viewer.match(/<Document\s+file=\{file\}/g)).toHaveLength(1);
    // Cache-first IndexedDB source load feeds it (no network range requests
    // while swiping).
    expect(viewer).toContain("getPdfBlob(documentId)");
    expect(viewer).toContain("savePdfBlob(documentId, blob)");
  });

  it("directional bitmap cache paints instead of grey spinners", () => {
    expect(viewer).toContain("buildPreRenderQueue");
    expect(viewer).toContain("computeDirectionalWindow");
    expect(viewer).toContain("effectiveCanvasDpr");
    expect(viewer).toContain("createLruCache");
    expect(viewer).toContain("fullResUrls");
    expect(viewer).toContain("previewUrls");
    // Cached bitmaps render as the loading underlay / unmounted slot layer.
    expect(viewer).toContain("previewUrl={cached}");
    // Swipe direction flips the pre-render window.
    expect(viewer).toContain("swipeDirectionFor");
  });

  it("nav arrows: hidden on touch, gutter-parked on desktop", () => {
    // Mobile (<768px) hides the floating arrows (native swiping).
    expect(globals).toMatch(/\.pdf-mode-nav\s*\{\s*display:\s*none;/);
    expect(globals).toContain("@media (min-width: 768px)");
    // Desktop parks them in the outer gutter, never over the text.
    expect(viewer).toContain("arrowInset");
    expect(viewer).toContain("arrowGutter");
  });
});