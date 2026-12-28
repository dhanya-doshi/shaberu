import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { sheetSwipeDismisses } from "./mobile-sheet";

/**
 * Batch 14 guarantees: the reusable <MobileMoreSheet /> (exact 80dvh/20dvh
 * split with a stationary blurred top backdrop), the decluttered mobile
 * reader chrome, and the calm mobile home header. Vitest runs in node (no
 * jsdom/RTL), so the shipped sources are asserted directly.
 */

function readSource(relativeFromLib: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativeFromLib, import.meta.url)),
    "utf8",
  );
}

const sheet = readSource("../components/mobile-more-sheet.tsx");
const reader = readSource("../components/reader.tsx");
const home = readSource("../app/page.tsx");
const globals = readSource("../app/globals.css");
const sheetLib = readSource("./mobile-sheet.ts");

describe("sheetSwipeDismisses (pure grab-handle rule)", () => {
  it("dismisses only past the 90px threshold", () => {
    expect(sheetSwipeDismisses(91)).toBe(true);
    expect(sheetSwipeDismisses(400)).toBe(true);
    expect(sheetSwipeDismisses(90)).toBe(false);
    expect(sheetSwipeDismisses(40)).toBe(false);
  });

  it("snaps back for upward, zero, and non-finite drags", () => {
    expect(sheetSwipeDismisses(-10)).toBe(false);
    expect(sheetSwipeDismisses(0)).toBe(false);
    expect(sheetSwipeDismisses(Number.NaN)).toBe(false);
    expect(sheetSwipeDismisses(Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe("MobileMoreSheet — exact 80dvh / 20dvh split (dvh, never vh)", () => {
  it("renders the stationary blurred top-20% backdrop", () => {
    expect(sheet).toContain("h-[20dvh]");
    // Strict blur while open + subtle theme-aware tint.
    expect(sheet).toContain('backdropFilter: "blur(10px) saturate(1.08)"');
    expect(sheet).toContain('WebkitBackdropFilter: "blur(10px) saturate(1.08)"');
    expect(sheet).toContain("rgb(var(--shaberu-bg-rgb");
    expect(sheet).toContain("data-sheet-backdrop");
  });

  it("renders the bottom 80% scrollable sheet with an independent body", () => {
    expect(sheet).toContain("h-[80dvh]");
    expect(sheet).toContain("data-mobile-more-sheet");
    // Independently scrollable inner body with safe-area padding.
    expect(sheet).toContain("min-h-0 flex-1 overflow-y-auto overscroll-contain touch-pan-y");
    expect(sheet).toContain("pb-[max(1.5rem,env(safe-area-inset-bottom))]");
    expect(sheet).toContain("data-sheet-body");
  });

  it("uses dynamic viewport units exclusively (no vh address-bar jumps)", () => {
    expect(sheet).toContain("dvh");
    // No bare `vh` unit anywhere in the sheet shell.
    expect(sheet.match(/\dvh/)).toBeNull();
  });

  it("keeps the swipe/speed rules in the DOM-free lib", () => {
    expect(sheetLib).toContain("sheetSwipeDismisses");
    expect(sheetLib).toContain("SHEET_SWIPE_DISMISS_PX = 90");
    // The component consumes the pure rule + the 0.75x–2.00x band.
    expect(sheet).toContain("sheetSwipeDismisses(delta)");
    expect(sheet).toContain("SHEET_MIN_SPEED");
    expect(sheet).toContain("SHEET_MAX_SPEED");
  });

  it("applies blur strictly while open (zero blur while reading)", () => {
    // The portal (and with it the blurred backdrop) only exists while open.
    expect(sheet).toContain("if (!open || typeof document === \"undefined\") return null;");
  });

  it("dismisses on top-backdrop tap, Esc, and swipe-down", () => {
    // Tap anywhere inside the blurred top 20% dismisses.
    expect(sheet).toContain("onClick={dismiss}");
    // Esc key dismisses.
    expect(sheet).toContain('event.key === "Escape"');
    // Swipe-down on the grab handle (pointer capture + snap-back).
    expect(sheet).toContain("setPointerCapture");
    expect(sheet).toContain("sheetSwipeDismisses(delta)");
    // Subtle haptic tick on open/dismiss.
    expect(sheet).toContain("navigator.vibrate?.(10)");
  });

  it("never leaves the body scroll-lock stuck (cleanup always restores)", () => {
    expect(sheet).toContain('body.style.overflow = "hidden"');
    expect(sheet).toContain('body.style.overscrollBehavior = "none"');
    // The effect cleanup restores the previous values on close, Back, or
    // route switch — the PDF viewer's own overflow is never touched.
    expect(sheet).toContain("body.style.overflow = prevOverflow");
    expect(sheet).toContain("body.style.overscrollBehavior = prevOverscroll");
    expect(sheet).toContain("restoreFocusRef");
    expect(sheet).toContain("restore.focus()");
  });

  it("keeps theme fidelity (rounded top, matte fill, grab strip)", () => {
    expect(sheet).toContain("rounded-t-2xl");
    expect(sheet).toContain("mobile-more-sheet");
    expect(sheet).toContain("data-sheet-grab");
    expect(sheet).toContain("animate-slide-up");
  });

  it("carries the unified tool set (Batch 16: six sticky tabs)", () => {
    // Batch 16 replaced the five stacked sections with six sticky category
    // tabs (Quick / Look / Study / Skip / Audio / File) — the batch16 suite
    // asserts the tab contract in detail; here the tool inventory stays.
    expect(sheet).toContain("SPEED_PRESETS");
    expect(sheetLib).toContain("SHEET_MIN_SPEED = 0.75");
    expect(sheetLib).toContain("SHEET_MAX_SPEED = 2");
    expect(sheet).toContain("TOC / Pages");
    // Audio tools: neural-only, threads, auto-retry, force, diagnostics,
    // and both cache clearers.
    expect(sheet).toContain("Neural voices only");
    expect(sheet).toContain("KITTEN_THREAD_OPTIONS");
    expect(sheet).toContain("KittenAutoRetryToggle");
    expect(sheet).toContain("describeKittenDiagnostics");
    expect(sheet).toContain("clearTtsAudioCache");
    expect(sheet).toContain("clearPdfBlobCache");
    expect(sheet).toContain("Prepare this page");
  });
});

describe("editorial theme fidelity for the sheet (globals.css)", () => {
  it("sharp 2px top edge, 2px border, and square controls on Editorial", () => {
    expect(globals).toContain(
      'html[data-theme^="editorial"] .mobile-more-sheet',
    );
    expect(globals).toContain("border: 2px solid var(--border-strong);");
    expect(globals).toContain("border-radius: 2px 2px 0 0;");
    expect(globals).toContain(
      'html[data-theme^="editorial"] .mobile-more-sheet button.rounded-full',
    );
  });
});

describe("decluttered mobile reader (<640px)", () => {
  it("ultra-slim top bar: ~44px + safe-area, Back + title + compact cluster", () => {
    // Batch 16: Speechify header — ~44px (h-11) + safe-area-inset-top.
    expect(reader).toContain("h-11 max-w-3xl items-center gap-0.5 px-2 pt-[env(safe-area-inset-top)]");
    // Single-line truncated title (page data moved to the dock metadata strip).
    expect(reader).toContain("truncate font-headline text-[12px] font-semibold");
    // Secondary header controls hide on mobile (they live in the sheet).
    expect(reader).toContain(
      "icon-button hidden h-9 w-9 shrink-0 sm:inline-flex sm:h-8 sm:w-8",
    );
    expect(reader).toContain('className="hidden shrink-0 sm:relative"');
    // Mobile right cluster: [Clean/Document toggle] [Bookmark] [••• More].
    expect(reader).toContain("data-header-more");
    expect(reader).toContain('className="flex shrink-0 items-center gap-0.5 sm:hidden"');
  });

  it("minimal dock: dvh content height + edge-to-edge scrubber + 5 controls", () => {
    expect(reader).toContain("min-h-[100dvh]");
    expect(reader).toContain("pb-[max(0.5rem,env(safe-area-inset-bottom))]");
    // Edge-to-edge scrubber tier on mobile.
    expect(reader).toContain("-mx-3 flex min-w-0 items-center gap-1.5 px-2 pt-1");
    // Desktop TOC stays in the dock row; mobile TOC lives in the metadata strip.
    expect(reader).toContain(
      "reader-dock-toc icon-button order-3 hidden h-11 w-11 shrink-0 sm:order-2 sm:inline-flex",
    );
    // Batch 16: dedicated always-visible Speed button (no More badge).
    expect(reader).toContain("data-dock-speed");
    expect(reader).toContain("order-4 relative shrink-0 sm:order-6");
    // Mobile dock More is gone (header ••• opens the unified sheet); the
    // desktop More stays badge-free.
    expect(reader).toContain(
      "icon-button order-5 hidden h-11 w-11 shrink-0 sm:order-7 sm:inline-flex sm:h-9 sm:w-9",
    );
    expect(reader).not.toContain("More — speed");
    // 44px transport on mobile.
    expect(reader).toContain(
      "flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent",
    );
  });

  it("wires the ONE unified More sheet with every shifted control", () => {
    expect(reader).toContain("ReaderMoreSheet");
    expect(reader).toContain("mobileMoreOpen");
    expect(reader).toContain("setMobileMoreOpen(false)");
    expect(reader).toContain("onOpenToc");
    expect(reader).toContain("onPreparePage");
    expect(reader).toContain("onOpenVoiceStudio");
    // Batch 16: the separate Document-tools drawer hand-off is retired.
    expect(reader).not.toContain("onOpenDocumentTools");
    expect(reader).not.toContain("ReaderMoreDrawer");
  });
});

describe("calm mobile home header (<640px)", () => {
  it("tucks secondary controls/badges/filters into the mobile More sheet", () => {
    expect(home).toContain("MobileMoreSheet");
    expect(home).toContain("homeMoreOpen");
    // Waking badge + mode filter hide on mobile; the sheet carries them.
    expect(home).toContain("Library filter");
    expect(home).toContain("MODE_FILTERS.map((filter)");
    expect(home).toContain(
      "hidden shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface-low px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-white/55 sm:inline-flex",
    );
    expect(home).toContain(
      "hidden inline-flex flex-wrap items-center gap-1 rounded-full border border-line bg-surface-low p-1 sm:flex",
    );
    // The mobile More trigger exists in the header.
    expect(home).toContain('className="icon-button h-10 w-10 sm:hidden"');
  });
});