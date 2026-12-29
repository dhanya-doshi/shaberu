import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { hasInlineEmphasisMarkdown, hasMarkdownSyntax } from "./formatting";

/**
 * Batch 17 guarantees:
 *
 * 1. Reopening a doc with prior progress lights the glowing Quick Recap cue
 *    (no giant "Welcome back" banner).
 * 2. TOC selection + timeline dragging share ONE canonical position and the
 *    heavy commit defers until pointerup (rAF-only scrub visuals).
 * 3. Recap / AI Companion / Pasted Text are clean listening surfaces:
 *    voice + speed + timeline + read-along, and zero document-only controls
 *    (Auto-Skip, manual highlights, Bookmarks, TOC, PDF tools).
 * 4. Desktop (md:+) More = centered floating modal over a blurred dimmed
 *    backdrop; mobile keeps the 80/20 bottom sheet.
 * 5. Focus Mode hides ALL chrome (header, strip, dock, arrows) with only the
 *    tiny top-right exit icon.
 * 6. Homepage renders the GitHub link.
 */

function readSource(relativeFromLib: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativeFromLib, import.meta.url)),
    "utf8",
  );
}

const reader = readSource("../components/reader.tsx");
const sheet = readSource("../components/mobile-more-sheet.tsx");
const listeningView = readSource("../components/text-listening-view.tsx");
const home = readSource("../app/page.tsx");
const globals = readSource("../app/globals.css");
const card = readSource("../components/document-card.tsx");
const addModal = readSource("../components/add-content-modal.tsx");

describe("glowing Quick Recap cue replaces the Welcome Back banner", () => {
  it("the giant top banner is gone", () => {
    expect(reader).not.toContain("Welcome back");
    expect(reader).not.toContain("Listen to Recap");
  });

  it("returning readers get a pulsing glow + badge dot on Quick Recap", () => {
    // Session-scoped unread state for documents with prior progress.
    expect(reader).toContain("recapGlow");
    expect(reader).toContain("shaberu_recap_glow.");
    expect(reader).toContain("resumePage <= 0");
    // The cue lives on the Quick Recap pill in the action bar above the dock.
    expect(reader).toContain("data-quick-recap");
    expect(reader).toContain("data-recap-glow-dot");
    expect(reader).toContain("recap-glow-dot");
    // Themed glow with prefers-reduced-motion respect (globals.css).
    expect(globals).toContain(".recap-glow");
    expect(globals).toContain("recap-glow-pulse");
    expect(globals).toContain("prefers-reduced-motion");
    expect(globals).toContain(
      'html[data-theme="editorial-light"] .recap-glow',
    );
    expect(globals).toContain("rgb(255 208 0 / 0.85)");
  });

  it("clicking the glowing button opens the Recap section and clears the glow", () => {
    expect(reader).toContain("clearRecapGlow();");
    const pillAt = reader.indexOf("data-quick-recap");
    expect(pillAt).toBeGreaterThan(-1);
    const handler = reader.slice(pillAt, pillAt + 400);
    expect(handler).toContain("openListeningView(\"recap\")");
  });
});

describe("canonical position + glitch-free timeline scrubbing", () => {
  it("TOC selection updates viewport, sheet badge, scrubber, and metadata together", () => {
    // One canonical page drives the viewer, the More sheet badge, the dock
    // metadata readout, and the timeline tree's active page.
    expect(reader).toContain("pageNumber={displayPage}");
    expect(reader).toContain("page={displayPage}");
    expect(reader).toContain(
      "Page {displayPage} · {formatReadingClock(elapsedSeconds)}",
    );
    expect(reader).toContain("currentPage={displayPage}");
    // Mobile TOC hands off: selecting a page jumps AND closes the sheet so
    // every readout shows the new canonical position immediately.
    const tocAt = reader.indexOf('variant="sheet"');
    expect(tocAt).toBeGreaterThan(-1);
    const tocHandler = reader.slice(tocAt - 900, tocAt);
    expect(tocHandler).toContain("goToPage(page);");
    expect(tocHandler).toContain("setTimelineOpen(false);");
  });

  it("pointer scrubbing paints via rAF only — the heavy commit defers to pointerup", () => {
    // Direct DOM refs for thumb/fill/tooltip/aria (zero React per pixel).
    expect(reader).toContain("scrubThumbRef");
    expect(reader).toContain("scrubFillRef");
    expect(reader).toContain("scrubTooltipRef");
    expect(reader).toContain("requestAnimationFrame");
    expect(reader).toContain("queueScrubPaint(fraction)");
    // The pointermove path never triggers a render/seek.
    const moveStart = reader.indexOf("const handleScrubPointerMove");
    const moveEnd = reader.indexOf("const handleScrubPointerUp");
    expect(moveStart).toBeGreaterThan(-1);
    const moveBody = reader.slice(moveStart, moveEnd);
    expect(moveBody).not.toContain("seekToReadingPosition");
    expect(moveBody).not.toContain("setScrubPreview");
    // The commit happens ONCE on pointerup (endScrub) + ~120ms keyboard debounce.
    expect(reader).toContain("endScrub(true);");
    expect(reader).toContain("}, 120);");
  });

  it("Clean Text strips stray raw markdown emphasis markers", () => {
    expect(reader).toContain("hasInlineEmphasisMarkdown(sentence)");
    expect(hasMarkdownSyntax("plain sentence")).toBe(false);
    expect(hasMarkdownSyntax("**bold** text")).toBe(true);
    // `*italic*` / `_italic_` alone now route through the token formatter.
    expect(hasInlineEmphasisMarkdown("she *whispered* and left")).toBe(true);
    expect(hasInlineEmphasisMarkdown("a _soft_ note")).toBe(true);
    expect(hasInlineEmphasisMarkdown("plain words only")).toBe(false);
    // Spaced multiplication is NOT emphasis (delimiter must hug its word).
    expect(hasInlineEmphasisMarkdown("2 * 3 * 4")).toBe(false);
  });
});

describe("dedicated listening surfaces (Recap / Companion / Pasted Text)", () => {
  it("TextListeningView carries voice, speed, timeline, and read-along cursor", () => {
    expect(listeningView).toContain("VoicePicker");
    expect(listeningView).toContain("const SPEED_MIN = 0.75;");
    expect(listeningView).toContain("const SPEED_MAX = 2;");
    expect(listeningView).toContain('role="slider"');
    expect(listeningView).toContain("data-read-along");
    expect(listeningView).toContain("is-speaking");
    expect(listeningView).toContain("seekToSentence");
    expect(listeningView).toContain("data-listening-back");
    // Zero document-only controls in the temporary surface.
    expect(listeningView).not.toContain("Auto-Skip");
    expect(listeningView).not.toContain("Bookmark");
    expect(listeningView).not.toContain("Highlight");
    expect(listeningView).not.toContain("TOC");
  });

  it("the study drawer is retired; both views open from the reader", () => {
    expect(
      existsSync(
        fileURLToPath(new URL("../components/study-drawer.tsx", import.meta.url)),
      ),
    ).toBe(false);
    expect(reader).not.toContain("StudyDrawer");
    expect(reader).toContain("TextListeningView");
    expect(reader).toContain("CompanionChatPanel");
    expect(reader).toContain("RecapBody");
    expect(listeningView).not.toContain("Document tools");
  });

  it("Pasted Text hides every document-only control in the More sheet", () => {
    // The reader flags page-less pasted documents as ephemeral.
    expect(reader).toContain('book.source_type === "txt"');
    expect(reader).toContain("ephemeral={isPastedText}");
    // The sheet drops the Skip (Auto-Skip) tab + document-only sections.
    expect(sheet).toContain('entry.id !== "skip"');
    expect(sheet).toContain("!props.ephemeral");
    // Bookmarks/Highlights/TOC/PDF-theme/offline guards all key on ephemeral.
    const guards = sheet.match(/!props\.ephemeral/g) ?? [];
    expect(guards.length).toBeGreaterThanOrEqual(4);
    expect(sheet).toContain("ephemeral");
  });

  it("provider exposes the absolute sentence seek used by the view scrubbers", () => {
    const provider = readSource("../components/playback-provider.tsx");
    expect(provider).toContain("seekToSentence");
  });
});

describe("desktop More modal vs mobile 80/20 sheet", () => {
  it("md:+ renders the same panel as a centered floating modal", () => {
    expect(sheet).toContain("md:inset-0 md:m-auto");
    expect(sheet).toContain("md:w-[92vw] md:max-w-[560px]");
    expect(sheet).toContain("md:max-h-[82dvh]");
    expect(sheet).toContain("md:rounded-xl");
    // Blurred dimmed backdrop behind the modal; click outside + Esc close.
    expect(sheet).toContain("data-sheet-backdrop-desktop");
    expect(sheet).toContain("bg-black/45 backdrop-blur-md");
    expect(sheet).toContain("md:block");
  });

  it("mobile keeps the strict 80dvh / 20dvh bottom sheet", () => {
    expect(sheet).toContain("h-[80dvh]");
    expect(sheet).toContain("h-[20dvh]");
    // The 20dvh strip is mobile-only on md:+.
    expect(sheet).toContain("md:hidden");
    // Editorial themes keep sharp corners on the desktop modal too.
    expect(globals).toContain("@media (min-width: 768px)");
    expect(globals).toMatch(
      /html\[data-theme\^="editorial"\] \.mobile-more-sheet \{\s*border-radius: 2px;/,
    );
  });
});

describe("100% seamless Focus Mode", () => {
  it("header, quick strip, dock, and live pill all unmount in focus mode", () => {
    expect(reader).toContain("{!focusMode && (");
    expect(reader).toContain("{!focusMode && quickStripVisible && !isUserBrowsing && (");
    expect(reader).toContain("{!focusMode && isUserBrowsing && playbackActive && (");
    // The entire bottom dock + scrubber is conditional.
    const dockAt = reader.indexOf("reader-dock fixed");
    expect(dockAt).toBeGreaterThan(-1);
    const beforeDock = reader.slice(dockAt - 200, dockAt);
    expect(beforeDock).toContain("!focusMode");
    // No reserved bottom padding while focused.
    expect(reader).toMatch(
      /focusMode\r?\n\s+\? "min-h-\[100dvh\]"/,
    );
  });

  it("only ONE tiny top-right exit icon renders (plus Esc)", () => {
    expect(reader).toContain("data-focus-exit");
    expect(reader).toContain("fixed right-2 top-2 z-50 flex h-8 w-8");
    expect(reader).toContain("Exit focus mode (Esc)");
    // The floating PDF nav arrows never render over the page in focus mode.
    expect(globals).toContain(".reader-focus .pdf-mode-nav");
    expect(globals).toContain("display: none !important;");
  });
});

describe("phone chapter-prep entries", () => {
  it("library cards + post-upload prompt + subtle Audio-tab link", () => {
    expect(card).toContain("Prepare chapter before opening");
    expect(card).toContain("md:hidden");
    expect(card).toContain("PrepareChapterModal");
    expect(addModal).toContain("data-post-upload-prompt");
    expect(addModal).toContain("Prepare chapter before opening");
    expect(sheet).toContain("data-prepare-chapter-link");
    expect(reader).toContain("setPrepareOpen(true)");
  });
});

describe("homepage GitHub link", () => {
  it("links to the repo with safe target/rel + accessible label", () => {
    expect(home).toContain("https://github.com/dhanya-doshi/shaberu");
    expect(home).toContain('aria-label="Shaberu on GitHub"');
    expect(home).toContain('target="_blank"');
    expect(home).toContain('rel="noopener noreferrer"');
    expect(home).toContain("GitHubIcon");
  });
});