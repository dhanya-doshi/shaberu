import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Structural guarantees for the reader scroll / page-1 / TOC fixes. The repo
 * runs Vitest in a node environment (no jsdom/RTL), so these assert the
 * shipped component source directly: the vertical scroll surface must mount
 * scrollable on the very first frame, a fresh upload must initialize to
 * page 1 / sentence 0 under a scroll-spy guard, and the TOC button must live
 * in the player dock (never duplicated in the header chrome).
 */

function readSource(relativeFromLib: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativeFromLib, import.meta.url)),
    "utf8",
  );
}

const viewer = readSource("../components/pdf-viewer.tsx");
const reader = readSource("../components/reader.tsx");
const route = readSource("../app/read/[id]/page.tsx");
const globals = readSource("../app/globals.css");
const worker = readSource("../src/workers/kittenWorker.ts");

/**
 * Extract the Batch 16 unified render region of the viewer: one hoisted
 * <Document> + the always-mounted scroll container that serves every layout
 * mode (the per-mode `if (viewMode === ...)` branches were unified so the
 * pdfjs instance survives view-mode switches).
 */
function verticalBranch(source: string): string {
  const start = source.indexOf("// ---- Batch 16: one hoisted <Document>");
  expect(start).toBeGreaterThan(-1);
  return source.slice(start);
}

describe("vertical Document View scroll surface (fix: scroll lock)", () => {
  it("mounts the scroll container immediately with the full scrollable class set", () => {
    const branch = verticalBranch(viewer);
    // The container is always mounted — no mode toggle, no load gate. In
    // vertical mode it carries the full scrollable class set; the attribute
    // gates on the mode so swipe/single never inherit overflow scrolling.
    expect(branch).toContain("data-reader-pdf-scroll={");
    expect(branch).toContain('"vertical" ? "vertical" : undefined');
    expect(branch).toContain(
      "reader-pdf-scroll min-h-0 h-full w-full flex-1 overflow-y-auto overflow-x-hidden overscroll-contain touch-pan-y",
    );
    // The container opening tag comes BEFORE any loading/content conditional:
    // the surface exists from the first frame, even while the PDF downloads.
    const containerAt = branch.indexOf("data-reader-pdf-scroll");
    expect(branch.indexOf("renderLoading(", containerAt)).toBeGreaterThan(
      containerAt,
    );
    expect(
      branch.indexOf("loading || !source", containerAt),
    ).toBeGreaterThan(containerAt);
  });

  it("renders loading and error states inside the scroll surface", () => {
    const branch = verticalBranch(viewer);
    // Both transient states render inside the mounted scroll container so the
    // surface never swaps out from under the user's finger/wheel.
    expect(branch).toContain('renderLoading("Loading PDF…")');
    expect(branch).toContain('renderLoading("Preparing continuous view…")');
    const errorAt = branch.indexOf('{error && viewMode === "vertical" ? (');
    const containerAt = branch.indexOf("data-reader-pdf-scroll");
    expect(errorAt).toBeGreaterThan(containerAt);
  });

  it("never blocks wheel/touch panning with preventDefault", () => {
    // No React wheel handler that could cancel native panning...
    expect(viewer).not.toMatch(/onWheel/);
    // ...the gesture suspension probes are passive listeners: they observe
    // wheel/touchmove but never cancel them.
    expect(viewer).toMatch(
      /addEventListener\("wheel",\s*handleWheel,\s*\{\s*passive:\s*true\s*\}\)/,
    );
    expect(viewer).toMatch(
      /addEventListener\("touchmove",\s*handleTouchMove,\s*\{\s*passive:\s*true\s*\}\)/,
    );
    // The single preventDefault in the file belongs to Arrow-key page
    // navigation — never to a scroll gesture.
    expect(viewer.match(/preventDefault\(\)/g)).toHaveLength(1);
    expect(
      viewer.indexOf("event.preventDefault();"),
    ).toBeGreaterThan(viewer.indexOf("handleNavKeyDown"));
  });

  it("gates scroll-spy and auto-follow until the initial position settles", () => {
    // Observers/follow only run once the per-document initial position is set
    // (positioned + initialReady), so a premature report can never override
    // the intended first page.
    expect(viewer).toContain("verticalPositioned");
    expect(viewer).toMatch(/!initialReady/);
    expect(viewer).toMatch(/viewMode !== "vertical" \|\| !verticalPositioned/);
  });

  it("documents the surface in the global stylesheet", () => {
    expect(globals).toContain(".reader-pdf-scroll");
    expect(globals).toMatch(/overscroll-behavior:\s*contain/);
    expect(globals).toMatch(/touch-action:\s*pan-y/);
  });
});

describe("new uploads open on page 1 (fix: page-70 open)", () => {
  it("resets every per-document reader state on document switch", () => {
    // The per-document effect resets page, resume, readiness, and chrome.
    expect(reader).toMatch(/setCurrentPage\(1\);/);
    expect(reader).toMatch(/setResume\(\{ page: 0, sentence: 0 \}\);/);
    expect(reader).toMatch(/setResumeReady\(false\);/);
    expect(reader).toMatch(/setBrowsing\(false\);/);
    expect(reader).toMatch(/setTocOpen\(false\);/);
  });

  it("initializes a document with no saved progress to page 1, sentence 0", () => {
    // Hydration never leaves the page unset: no progress => page 1.
    expect(reader).toMatch(
      /setCurrentPage\(resolvedPage > 0 \? resolvedPage : 1\);/,
    );
    expect(reader).toMatch(/sentence: resolvedPage > 0 \? Math\.max\(sentence, 0\) : 0/);
  });

  it("suppresses premature scroll-spy until hydration + initial scroll settle", () => {
    // The viewer only reports a visible page after resume hydration...
    expect(reader).toMatch(/if \(!resumeReady\) return;/);
    // ...and the viewer receives the intended initial page + readiness gate.
    expect(reader).toMatch(/initialPage=\{resumePage > 0 \? resumePage : 1\}/);
    expect(reader).toMatch(/initialReady=\{resumeReady\}/);
  });

  it("keys the viewer and the reader strictly by the unique document id", () => {
    expect(reader).toMatch(/<PdfViewer\s*\n?\s*key=\{book\.id\}/);
    expect(route).toMatch(/<Reader key=\{document\.id\} book=\{document\} \/>/);
  });
});

describe("TOC button lives in the player dock (fix: TOC relocation)", () => {
  it("renders an accessible TOC toggle inside the dock controls", () => {
    const dockAt = reader.indexOf("Compact dock");
    expect(dockAt).toBeGreaterThan(-1);
    const tocAt = reader.indexOf('aria-label="Table of contents"');
    expect(tocAt).toBeGreaterThan(dockAt);
    // Opens AND closes the TOC drawer from the dock button.
    expect(reader).toMatch(/aria-expanded=\{tocOpen\}/);
    expect(reader).toMatch(/setTocOpen\(\(open\) => !open\)/);
    expect(reader).toMatch(/data-tour="reader-toc"/);
  });

  it("removes every duplicate TOC entry from the header chrome", () => {
    // Old header aria-label and the View-settings popover row are gone.
    // Desktop keeps the dock toggle as the single entry point; Batch 14 adds
    // exactly one deliberate mobile hand-off: the More sheet's "TOC / Pages"
    // button closes the sheet and opens the same TocDrawer (no second
    // drawer, no header duplicate).
    expect(reader).not.toContain("Open table of contents");
    expect(reader).toContain("onOpenToc");
    // Exactly one setTocOpen(true): the mobile sheet hand-off.
    expect(reader.match(/setTocOpen\(true\)/g)).toHaveLength(1);
  });

  it("styles the dock TOC button per theme in the global stylesheet", () => {
    expect(globals).toContain(".reader-dock-toc");
    // Editorial Light/Dark: sharp square rule button with ink/paper border.
    expect(globals).toMatch(
      /html\[data-theme="editorial-light"\] \.reader-dock-toc/,
    );
    expect(globals).toMatch(/html\[data-theme="editorial-dark"\] \.reader-dock-toc/);
    expect(globals).toMatch(/\.reader-dock-toc\[aria-expanded="true"\]/);
  });
});

describe("KittenTTS worker WASM configuration", () => {
  it("enables SIMD, caps threads by isolation, and forces graph optimization", () => {
    expect(worker).toContain("ort.env.wasm.simd = true;");
    expect(worker).toContain("ort.env.wasm.numThreads = numThreads;");
    // The proxy stays off so inference never spawns ORT's nested worker.
    expect(worker).toMatch(/\.proxy = false;/);
    expect(worker).toMatch(
      /isolated = Boolean\(workerScope\.crossOriginIsolated\)/,
    );
    expect(worker).toMatch(/computeKittenNumThreads\(\{/);
    // The session patch merges full graph optimization + wasm-only EPs.
    expect(worker).toMatch(/graphOptimizationLevel: "all"/);
    expect(worker).toMatch(/executionProviders: \["wasm"\]/);
    // Live diagnostics travel back to the Local Pack readout.
    expect(worker).toMatch(/numThreads: runtime\.numThreads/);
    expect(worker).toMatch(/simd,/);
    expect(worker).toMatch(/isolated,/);
  });
});