# Shaberu — UI Design Context (OpenFolio)

> **Purpose:** This is the canonical, persistent design context for every UI
> change in this repository. Read it before touching anything under
> `frontend/app`, `frontend/components`, `frontend/lib/appearance.ts`,
> `frontend/tailwind.config.ts`, or `frontend/app/globals.css`.
>
> **Product:** an open-code, 100% free neural text-to-speech reader for
> fiction and non-fiction readers, built with Next.js (App Router), FastAPI,
> and Supabase. The interface feels like a well-printed literary folio: calm,
> unhurried, and free of subscription clutter, paywall badges, or neon "AI"
> gimmicks.

---

## 1. Core philosophy: calm, paper-first bimodal reading

Listening is an extension of **deep reading**, not an interruption to it.

1. **Dual-Coding Theory:** synchronized visual highlighting + natural neural
   speech activate verbal and auditory channels together. The reader's
   word/sentence tracking is the visual half of this pairing.
2. **Calm Technology:** controls recede while immersed and surface on pause,
   scrub, or annotate. Chrome is muted (`text-white/40`-class meta text) and
   only becomes assertive on interaction.
3. **Typographic ergonomics:**
   - Optimal measure: **65ch** (`max-w-prose`) reading column in Clean Text
     View.
   - Warm paper ground (`#FDF9F3`) in the light theme reduces glare/halation.
   - Bimodal type pairing: **Source Serif 4** (prose & titles),
     **Commissioner** (UI controls), **Source Code Pro** with `tabular-nums`
     (timestamps, WPM/speed readouts).

### Fiction vs. non-fiction

| Dimension | Fiction (Immersion) | Non-fiction (Synthesis) |
| :-- | :-- | :-- |
| Goal | Emotional immersion, flow | Extraction, retention, speed |
| Chrome | Hidden during playback | TOC, timeline, notes available |
| Highlights | Soft warm-ochre sentence wash | Crisp tracking + margin notes |
| Library badge | `Fiction` tag | `Non-fiction` tag |

Readers tag documents with a mode badge (card menu ⋮ → *Mark as Fiction /
Non-fiction*); the library filter tabs (`All reading / Fiction / Non-fiction`)
read from `frontend/lib/reading-modes.ts` (localStorage registry
`shaberu.reading_modes`). The app never guesses a genre.

---

## 2. Design tokens (where they live)

### Colors — `frontend/app/globals.css` + `frontend/tailwind.config.ts`

The palette anchors on warm ivory paper (`#FDF9F3`) and deep charcoal ink
(`#1C1C18`), classic crimson (`#760009` / `#991B1B`) for primary controls,
and burnt ochre (`#9B4500`) for active highlights, bookmarks, and progress.
Every token resolves through CSS variables set by `AppearanceProvider`, so
both themes repaint the whole app without per-component branching.

| Role | Light theme (`data-theme="warm"`, "Warm Ivory") | Dark theme (`data-theme="black-blue"`, "Midnight Folio") |
| :-- | :-- | :-- |
| background / surface | `#FDF9F3` | `#141310` |
| on-surface (ink) | `#1C1C18` | `#E6E2DC` |
| primary (accent) | `#760009` crimson | `#FFB4AC` rose-crimson |
| primary hover (accent-strong) | `#991B1B` | `#E89A92` |
| on-accent | `#FFFFFF` | `#690007` |
| secondary (ochre) | `#9B4500` | `#FFB68E` |
| tertiary (slate-blue) | `#003A5C` | `#94CCFF` |
| line / outline-variant | `#E1BFBB` | `#59413E` |
| surface-variant | `#FEDAD6` | `#59413E` |
| surface-low (parchment) | `#F7F3ED` | `#1C1C18` |

CSS variables: `--shaberu-bg-rgb`, `--shaberu-ink-rgb`, `--shaberu-line-rgb`,
`--shaberu-accent-rgb`, `--shaberu-accent-strong-rgb`,
`--shaberu-on-accent-rgb`, `--shaberu-secondary-rgb`,
`--shaberu-tertiary-rgb`, `--shaberu-surface-low-rgb`,
`--shaberu-surface-variant-rgb`, `--shaberu-selection-bg`.

Tailwind aliases: `bg-black`/`text-paper` (theme surfaces — yes, `black` and
`white` are *theme tokens*, not literal colors), `accent`, `ochre`,
`tertiary`, `surface-low`, `surface-variant`, `line`.

**Rule:** accent-filled controls (`bg-accent`, `bg-accent-strong`,
`.btn-primary`) must rely on the global `--shaberu-on-accent-rgb` rule in
`globals.css` for their text color — never hardcode `text-white` on accent
fills expecting a specific ink.

### Typography

Loaded from Google Fonts in `frontend/app/layout.tsx`: **Source Serif 4**
(400/600 + italic), **Commissioner** (400/500/600), **Source Code Pro** (500),
plus the five reader typefaces (Source Serif 4 is now the default reader font,
see `READER_FONTS` in `frontend/lib/appearance.ts`).

Tailwind font tokens: `font-display` / `font-headline` / `font-prose`
(Source Serif 4), `font-title` / `font-body` / `font-label` (Commissioner —
also the default `font-sans`), `font-mono` (Source Code Pro).

Type scale (defined in `tailwind.config.ts`): `display-lg` 40/48 −0.5px,
`display-lg-mobile` 28/34, `headline-lg` 28/36, `headline-md` 22/28,
`title-lg` 18/26, `title-md` 16/24, `prose-lg` 20/34, `label-lg` 14/20 0.1px,
`label-sm` 12/16 0.25px, `mono-sm` 12/16.

**Convention:** timestamps, clocks, percentages, and speed readouts always use
`font-mono tabular-nums`. Headings and book titles use `font-headline`.

### Spacing, radius, elevation, motion

- Spacing: `gutter-xs` 4px, `gutter-sm` 8px, `gutter-md` 16px, `gutter-lg`
  24px, `gutter-xl` 32px, `section` 48px, `page-margin` 24px (8px base
  rhythm, 4px micro-steps).
- Shapes: bookish geometry — cards/containers 8px (`rounded-lg`), inputs 8px,
  primary controls (play/pause, speed pills, mode toggles, Listen) full pills
  (`rounded-full`). Legacy `rounded-2xl` panels remain where not restyled.
- Elevation: tonal surface stepping + 1px warm hairline borders
  (`border-line`) rather than heavy shadows. Only floating docks/popovers use
  `shadow-dock` / `shadow-glow` (theme-aware).
- Motion: `duration-state-change` 100ms ease-out; `duration-surface-enter`
  240ms `cubic-bezier(0.2, 0, 0, 1)`; `duration-surface-exit` 160ms. Audio
  word/sentence highlights transition color without shifting layout. All new
  motion must respect `prefers-reduced-motion` (see the block at the end of
  `globals.css`).

### Voice & content strategy

- Quiet, literary, transparent. Never hyped, never salesy.
- Sentence case across headings, buttons, and navigation.
- Terminology: "Library", "Document"/"Book", "Voice", "Listening speed".
- Verb-noun button labels: *Import document*, *Resume chapter*, *Listen*.
- Free & open-code USP as a calm trust signal only: the
  `Open Code · Free Forever` badge in the library header. Zero lock icons,
  zero upgrade banners, zero word-count meters.

---

## 2b. Optional Editorial themes (`editorial-light` / `editorial-dark`)

Two **optional** Swiss / neo-brutalist themes sit alongside the two original
OpenFolio themes. They are registered in `THEME_OPTIONS`
(`frontend/lib/appearance.ts`) and are selectable from the Themes tab; the
default theme remains **Midnight Folio** (`black-blue`), and **Warm Ivory**
(`warm`) plus Midnight Folio keep their exact OpenFolio styling. Every editorial
rule in `globals.css` is scoped to `html[data-theme^="editorial"]`, so the two
original themes never repaint.

### Theme matrix

| Role | Midnight Folio (`black-blue`) | Warm Ivory (`warm`) | Editorial Light (`editorial-light`) | Editorial Dark (`editorial-dark`) |
| :-- | :-- | :-- | :-- | :-- |
| canvas / background | `#141310` | `#FDF9F3` | `#F2EFE9` cream | `#111110` drafting |
| card / surface | `#1C1C18` | `#F7F3ED` | `#FFFFFF` | `#1B1B19` |
| ink | `#E6E2DC` | `#1C1C18` | `#111111` | `#F2EFE9` |
| muted ink | — | — | `#4F4E4A` | `#A8A69E` |
| primary (accent) | `#FFB4AC` rose | `#760009` crimson | `#FFD000` yellow | `#FFD000` yellow |
| on-accent ink | `#690007` | `#FFFFFF` | `#111111` | `#111110` |
| secondary | `#FFB68E` | `#9B4500` | `#1D4ED8` cobalt | `#2563EB` cobalt |
| structural border | `#59413E` | `#E1BFBB` | `#111111` | `#46453F` |
| hard shadow | soft glow | soft glow | `3px 3px 0 #111111` | `3px 3px 0 #000000` |
| status green / alert red | — | — | `#0F6B3A` / `#DC2626` | `#15803D` / `#EF4444` |

### Editorial design tokens

Defined per-mode on the `html[data-theme="editorial-*"]` block in
`globals.css`, in addition to the shared `--shaberu-*-rgb` tokens:
`--surface-canvas`, `--surface-card`, `--ink-primary`, `--ink-muted`,
`--border-strong`, `--border-soft`, `--shadow-hard` (aliased as
`--shadow-color`), `--radius-card` / `--radius-control` (2px, inside the
0–3px editorial window), `--accent-primary` (+ `--accent-primary-ink`),
`--accent-secondary` (+ `--accent-secondary-ink`), `--accent-success`,
`--accent-danger`, `--index-bar-bg` / `--index-bar-fg` (the high-contrast
index drawer strip), and `--font-display` / `--font-body` / `--font-mono`.

The shared `--shaberu-*-rgb` tokens are remapped so existing Tailwind utilities
(`bg-black`, `text-white`, `border-line`, `accent`, `ochre`, `tertiary`,
`surface-low`, `surface-variant`) repaint without per-component branching.
`--shaberu-selection-bg` is blue-tinted in both editorial modes so `::selection`
never clashes with the yellow badges; saved-highlight `mark` colors are left
distinct and legible.

### Editorial typography

Loaded via `next/font/google` in `frontend/app/layout.tsx` with
`display: "swap"` and exposed as `--font-editorial-display` /
`--font-editorial-body` / `--font-editorial-mono`:

- **Space Grotesk** — tight bold display sans for headings (`letter-spacing:
  -0.025em`), section titles, and nav.
- **Inter** — UI/body copy (the editorial `body` default).
- **JetBrains Mono** — uppercase eyebrow/spec tags, counters, table headers,
  stats, and timestamps with `tabular-nums`.

Reader prose keeps the user's chosen reading font (applied inline by the
reader); editorial only restyles chrome, headings, and structural treatment.

### Editorial surface rules

- **Corners:** 0–3px (`--radius-card` / `--radius-control`) on cards, tabs,
  popovers, inputs, chips, badges, tables, and the bottom player bar. The voice
  avatar disc (`.voice-avatar-frame`) stays circular.
- **Matte, not glass:** `backdrop-filter` is disabled and translucent scrims
  (`.bg-black/70`…`/95`) resolve to solid matte fills under editorial themes.
- **Crisp rules:** 1.5–2px borders (`--border-strong`); header/nav carries a
  crisp 2px bottom rule; the active tab is a solid yellow (dark ink) or cobalt
  (white ink) fill with a hard offset shadow.
- **Hard shadows:** zero-blur `box-shadow: 3px 3px 0 var(--shadow-color)` on
  elevated surfaces (covers, cards, popovers, dialogs, dock).
- **Mechanical press:** interactive buttons/tabs/cover cards press down on
  `:active` with `transform: translate(2px, 2px)` and a cleared shadow.
- **Index strips:** the TOC / Playback Queue / timeline headers use the
  `--index-bar-bg` / `--index-bar-fg` pair (matte black + white mono title in
  Light; inverted cream + dark in Dark) with bordered rectangular jump items.
- **Contrast:** opacity utilities get per-mode alpha floors, and in Editorial
  Light `.text-accent` resolves to cobalt (yellow text on cream fails contrast);
  in Editorial Dark `.text-ochre` resolves to a readable light blue. WCAG AA
  (≥ 4.5:1) is preserved for buttons, badges, and text in both modes.
- **Motion:** all editorial transitions respect `prefers-reduced-motion`.

### Editorial PDF filters

When **Apply theme to PDF** is on, `pdfThemeClass()` (`frontend/lib/appearance.ts`)
adds `.pdf-theme-editorial-light` / `.pdf-theme-editorial-dark`. The canvas
filter tints only the rendered page — the text layer and saved-highlight overlay
live in separate stacked layers, so highlights are never filtered:

- `editorial-light`: `sepia(0.08) contrast(1.03) brightness(0.99)` on `#F2EFE9`.
- `editorial-dark`: `invert(0.92) hue-rotate(180deg) brightness(0.94)
  contrast(1.06)` on `#111110`.

### Theme switching & persistence

Editorial themes reuse the existing radial wipe transition and the global
`shaberu.appearance` localStorage key — there is **no** per-book theme key.
`themeWipeColor()` paints the wipe (`#F2EFE9` light, `#111110` dark) and
`cursorSoftAlpha()` sets the active-sentence halo alpha. Both IDs are whitelisted
in the `APPEARANCE_BOOTSTRAP` inline script in `frontend/app/layout.tsx` so the
correct theme paints before hydration. The Themes tab renders a miniature live
preview swatch (`EditorialThemePreview` in `appearance-settings.tsx`) for each
editorial option.

---

## 3. Screen map

### Library & Import Hub — `frontend/app/page.tsx`

- **Header:** 喋 logo + "Shaberu", with compact report-issue, account auth,
  and add-content actions. **Batch 14 (<640px):** the header stays calm and
  open around the compact document covers — the "Waking server…" badge and
  the secondary reading-mode filter tuck into a mobile `⋯` More button that
  opens the shared `<MobileMoreSheet />` (Library filter + waking status +
  report-issue); the inline filter tablist and waking badge are desktop-only.
- **Hero:** "Your reading timelines" display heading + unified multi-format
  import strip (URL input → `ingestUrl` "Fetch article", plus "Upload PDF or
  TXT" → `AddContentModal`).
- **Continue listening:** featured banner for the most recently opened
  document — mode badge, `FORMAT · %` + remaining time (mono), title, saved
  position, progress bar, *Resume chapter* action. Progress comes from
  `readDocumentProgress()` (`frontend/lib/library-cache.ts`).
- **Recently viewed:** `DepthCarousel` (existing 3D carousel).
- **Collection:** "All documents" + mode filter tabs (desktop; mobile filter
  lives in the header's More sheet); grid of `DocumentCard`s
  capped to four signals (Hick's law): mode badge, `FORMAT · %`, title +
  current segment, `speed · time left` + one *Listen* action.

### Active Reader — `frontend/app/read/[id]/page.tsx` → `frontend/components/reader.tsx`

Three-zone studio on desktop (≥1024px), full-bleed canvas on mobile:

1. **Left — reading timeline** (`frontend/components/timeline-tree.tsx`):
   the signature 3-stage exclusive drill-down carousel.
   - *Stage 1 — Chapters:* vertical depth slider built from the embedded PDF
     outline (`book.toc`) or, for text documents, top-level heading blocks;
     falls back to a single "Full document" chapter
     (`buildTimelineChapters()` in `frontend/lib/timeline.ts`).
   - *Stage 2 — Pages:* vertical depth carousel; the focused page pops
     forward (`scale-100`, accent border, `shadow-dock`) while neighbours
     recede (`scale-[0.96]`, reduced opacity). Top-right filled bookmark glyph
     when the page is bookmarked; bottom-right highlighter glyph when the page
     contains highlights.
   - *Stage 3 — Sentences:* sentences of the selected page; a highlighted
     sentence pops as a whole block (`bg-ochre/10` + `border-ochre`); the
     spoken sentence is accent-ringed. **Tap-to-read** starts neural TTS from
     that sentence (`jumpToSentence`).
   - Back pills climb the stages; narration focus follows the spoken page.
2. **Center — reading column:** `max-w-prose` (65ch) Clean Text View with
   mono page/timeline markers per page; PDF document view unchanged.
   Selection/highlight logic (TreeWalker offsets, interval splitting) lives in
   `frontend/lib/annotations.ts` — do not restructure the DOM text nodes
   casually.
3. **Right — Study Assistant** (`frontend/components/study-drawer.tsx`):
   tabbed **Recap** (`RecapBody` from `recap-panel.tsx`, anchored to the
   current position with refresh + listen) and **Companion**
   (`CompanionChatPanel` from `companion-drawer.tsx`, grounded Q&A). Sidebar
   on desktop, bottom sheet on mobile.
4. **Thumb-zone audio dock:** **interactive** timeline scrubber with mono
   elapsed/total clocks, speed pill, play / pause, voice selector, page turns,
   **TOC** (`aria-label="Table of contents"`, `aria-expanded` toggles the TOC
   drawer) and More (offline download + sleep timer live in the More drawer).
   The dock ordering on desktop is `[voice avatar] [TOC] | [prev] [play/pause]
   [next] | [flex-1 scrubber + page] | [speed] [more]` with no wrapping
   (`flex-nowrap`). The scrubber is a real `role="slider"` (pointer-capture
   drag on touch/mouse + Arrow/Home/End/Shift-step keyboard support,
   `aria-valuenow`/`aria-valuetext`, focus-visible ring) with a floating
   preview pill (`MM:SS · Page N`) above the thumb while dragging; releasing
   seeks both Document View and Clean Text View to the mapped page/sentence
   and resumes only if already playing. Clocks are small `font-mono
   tabular-nums` leaf components. All durations (dock clocks, timeline
   page/sentence timestamps, TOC rows, library/cover duration badge,
   Continue-listening remaining time) come from `frontend/lib/reading-time.ts`
   at `BASE_READING_WPM = 170 × playbackSpeed`, recomputed instantly when speed
   or Auto-Skip overrides change (skipped sentences count 0 words); never
   store upload-time estimates. The dock is a **two-tier full-width dock on
   mobile** (<640px): the timeline scrubber spans the top edge-to-edge, with
   the transport row — Batch 16 keeps avatar · prev/play/next · Speed here (TOC + page clocks live in the metadata strip; ••• More lives in the header) — evenly spaced
   beneath it on 44px touch targets and
   `pb-[max(0.5rem,env(safe-area-inset-bottom))]`. On mobile, More tools
   (offline download, sleep timer, highlights, search) is reachable from the
   header View-settings popover. On desktop the dock collapses to a **single
   row** via `display: contents` on the controls wrapper, so the same nodes
   interleave around the scrubber without duplication. Reader content clears
   the dock with `pb-28 sm:pb-24`. On Editorial Light/Dark the dock TOC button
   is a sharp square (`--radius-control`) with a `#111110` / `#F2EFE9` rule
   border and a filled yellow active highlight; Black & Blue / Warm keep the
   rounded icon button. The `VoicePicker` trigger shows a slim
   progress bar while a neural model loads; its popover header carries the
   live engine badge: `Cloud Neural · Active` when `/api/tts` streams
   Kokoro-82M audio from the configured cloud endpoint (primary on mobile and
   desktop, with rolling prefetch of the next two sentences), `Local Neural ·
   Desktop` when the explicit desktop-only Local Browser Kokoro WASM toggle is
   enabled, `Loading neural model... N%` with compact `Loading neural voice
   N%...` progress while downloading WASM, `Warming up...` (`Warming up neural
   voice...`) during the post-load warm-up synthesis, or `Browser TTS · Instant`
   with the exact short reason after cloud `503`, a genuine worker crash, or
   when cloud is unconfigured. A Kokoro voice name never masks the active
   engine. **Fast Native Voice** is an explicit opt-in `Toggle` (default off).
   **Local Browser Kokoro WASM** is a separate explicit opt-in `Toggle`
   (default off), hidden/disabled on mobile with the note
   `Desktop only — heavy on mobile`; phones and tablets never auto-load the
   ~90 MB WASM model. Device-only catalog voices (Cantonese `zh-HK`, Indian
   English `en-IN`) are badged **Browser TTS** in the picker grid and are the
   only other browser-TTS paths.
**Batch 17 reader refinements (all themes, all breakpoints):**

- **Glowing Quick Recap cue:** the giant resume-recap banner is gone — a
  returning reader (prior progress + session recap available) gets a subtle
  pulsing aura + badge dot (`.recap-glow` / `.recap-glow-dot`,
  `prefers-reduced-motion`-aware) on the **Quick Recap** pill in the action
  bar; warm gold `#FFD000` on Editorial themes, accent ring on Midnight
  Folio / amber on Warm Ivory. Clicking opens the dedicated Recap section and
  clears the glow for the session (`shaberu_recap_glow.<docId>`,
  sessionStorage).
- **Canonical position + smooth scrubbing:** one position (`displayPage` /
  provider playback position) drives the viewer, header, More-sheet badge,
  TOC active page, and the `Page X · HH:MM:SS / HH:MM:SS` dock readout.
  Mobile TOC selection hands off (jump + close). Timeline dragging paints
  ONLY the thumb/fill/tooltip via `requestAnimationFrame` DOM writes —
  zero React renders or pdfjs work per pixel — and commits the jump ONCE on
  `pointerup` (keyboard/step clicks debounce ~120 ms). Clean Text now routes
  `*italic*` / `_italic_` sentences through the markdown token formatter
  (`hasInlineEmphasisMarkdown`) so literal `**` never shows.
- **Dedicated listening sections:** Recap and AI Companion open their OWN
  full-screen `TextListeningView` (back button returns to the exact page &
  sentence) with the document-grade listening experience: interactive
  scrubber (speed-adjusted `tabular-nums` clocks via `seekToSentence`), voice
  selector, 0.75x–2.00x speed band, and a word+sentence read-along cursor.
  The tabbed Study drawer is retired. All three temporary surfaces (Recap,
  Companion, Pasted Text) hide document-only controls: Pasted Text
  (`source_type === "txt"`) flags the More sheet `ephemeral` — no Auto-Skip
  tab, Bookmarks, Highlights, TOC, Apply-theme-to-PDF, or offline PDF tools.
- **Desktop More modal:** on `md:+` the SAME unified 6-tab panel renders as
  a narrow centered floating modal (`md:inset-0 md:m-auto md:w-[92vw]
  md:max-w-[560px] md:max-h-[82dvh] md:rounded-xl`) over a blurred dimmed
  backdrop (`bg-black/45 backdrop-blur-md`, click-outside/Esc close);
  mobile keeps the strict 80dvh/20dvh bottom sheet. Editorial themes keep
  sharp 2px corners on the modal too.
- **100% seamless Focus Mode:** header, quick-action strip, live-reading
  pill, floating PDF arrows (`.reader-focus .pdf-mode-nav`), and the ENTIRE
  bottom dock/scrubber unmount; the reader reserves zero bottom padding; the
  only chrome is one tiny `top-2 right-2` exit icon (Esc also exits).
- **Phone chapter prep:** library cards (mobile action, `<768px`), the
  post-upload prompt, and a subtle Audio-tab link open
  `PrepareChapterModal` — page-range picker; when
  `GET /api/tts/cloud-prep/status` reports `configured: true` the chapter is
  queued server-side (phone may close), otherwise a resumable IndexedDB
  pre-renderer runs with an explicit Screen Wake Lock toggle and honest copy
  (already-cached chunks are never re-prepared).
- **Homepage GitHub link:** top-right `GitHubIcon` →
  `https://github.com/dhanya-doshi/shaberu` (`target="_blank"`,
  `rel="noopener noreferrer"`, `aria-label="Shaberu on GitHub"`),
  currentColor-matched across all four themes.

**Speechify reader anatomy (Batch 16, all themes; <640px mobile chrome):**
Desktop (`sm:+`) stays spacious and single-row. The reader adopts
Speechify's opened-document layout while respecting each theme's identity
(rounded pills & soft surfaces on Midnight Folio / Warm Ivory; sharp
0–2px corners, crisp borders, and `#111110` ink on `#FFD000` on Editorial
Light / Editorial Dark):

- **Ultra-slim single top header (~44px + `pt-[env(safe-area-inset-top)]`):**
  left `[⌄]` collapse/back · single-line truncated title
  (`flex-1 min-w-0 truncate`) · right icons ONLY `[Clean / Document View
  toggle]`, `[Bookmark]`, and `[••• More]` (opens the unified 80/20 sheet
  from anywhere). The redundant `PAGE X OF Y · SENTENCE A / B` sub-header
  bar above the PDF is removed — its data lives in the dock's metadata
  strip so the PDF gets maximum vertical height.
- **Edge-to-edge full-bleed PDF pages:** near-zero gutters (`-mx-4`
  article pull, `px-1` viewer padding, `box.width - 8` slot widths) in
  Single Page, Horizontal Swipe, and Vertical Scroll; tight `gap-2`
  (PAGE_GAP = 8) between stacked continuous pages. Sentence highlights
  stay subtle & translucent with a slightly stronger pill on the active
  spoken word (single clean layer, zero stacked borders).
- **Floating quick-action pill strip** right above the player dock
  (`data-quick-action-strip`, mobile only): sleek horizontally scrollable
  `Quick Recap · AI Companion · Search · Prepare Page` row wired directly
  to the existing tools; hidden in Focus Mode, while browsing (the
  live-reading pill owns that moment), and via the subtle "Show quick
  actions" setting (`shaberu_quick_strip`).
- **Sleek integrated bottom player dock (`pb-[max(0.5rem,env(safe-area-inset-bottom))]`):**
  1. full-width thin interactive timeline scrubber along the very top edge
     (drag + tap seekable);
  2. compact metadata strip (`data-dock-metadata-strip`): left `[TOC]`
     list icon (opens the TOC / Pages drawer directly) · center
     `Page X · HH:MM:SS / HH:MM:SS` (dynamic speed-adjusted
     `tabular-nums`, clickable to jump/seek to the live position) · right
     `[Focus / ×]`;
  3. balanced 5-control transport row (≥44px targets, ZERO overlapping
     badges): `[Voice Avatar]` `[Prev / -10s]` `[Prominent center
     Play/Pause]` `[Next / +10s]` `[Dedicated Speed button]` — Prev/Next
     tap = sentence navigation, hold = ±10s skip; the Speed button opens
     the quick speed picker (no `1.80x` pill overlapping `...` anywhere).
  The reader root uses `min-h-[100dvh]` (no `vh` jumps).
- **Instant PDF views (Batch 16, `lib/pdf-prerender.ts` + viewer):** the
  full PDF binary loads once (IndexedDB cache-first) into a single hoisted
  `<Document>` — view-mode switches never re-fetch or blank. A directional
  sliding-window pre-renderer renders the active page first (never canceled
  by prefetch work) then neighbors **5 ahead / 3 behind** in the current
  swipe direction (flipping on backward moves), into a canvas/`ImageBitmap`
  LRU cache: ~12–16 full-resolution DPR-capped pages (mobile canvas DPR
  `Math.min(devicePixelRatio || 1, 1.75)`) plus ~30–40 lightweight
  low-res previews of nearby/recently visited pages — rapid multi-page
  swiping shows real content, never a grey spinner. Every page slot locks
  its exact aspect ratio before the canvas render completes (page 1's ratio
  until individual pages resolve; no collapsed half-height slots). The
  floating `<` / `>` nav arrows hide on touch (<768px media query) where
  swiping is native and park OUTSIDE the page margin in the gutter on
  desktop.
- **`<MobileMoreSheet />` (`frontend/components/mobile-more-sheet.tsx`)**
  — the reusable 80dvh/20dvh sheet, portaled with dynamic viewport units
  (`dvh`, never `vh`):
  - *Top 20% stationary blurred backdrop* (`fixed top-0 inset-x-0
    h-[20dvh]`, `backdrop-filter: blur(10px) saturate(1.08)` + subtle
    theme-aware tint). Completely fixed while the sheet body scrolls,
    applied strictly while the sheet is open (zero blur during normal
    reading/scrolling); tapping anywhere inside it dismisses the sheet.
  - *Bottom 80% scrollable sheet* (`fixed bottom-0 inset-x-0
    h-[80dvh]`): smooth `translateY` slide-up, fixed grab/header strip
    (title + `X` + current speed/page pill), swipe-down-to-dismiss on
    the grab handle (pointer capture + snap-back past 90px, pure rule
    in `lib/mobile-sheet.ts`), and an independently scrollable inner
    body (`min-h-0 flex-1 overflow-y-auto overscroll-contain
    touch-pan-y pb-[max(1.5rem,env(safe-area-inset-bottom))]`).
  - `Esc` dismisses, a subtle haptic tick fires (`navigator.vibrate?.(10)`),
    focus returns to the trigger, and the body scroll-lock is always
    restored in the effect cleanup (close / Back / route switch) so
    `document.body` or the PDF viewer's `overflow-y-auto` is never left
    stuck locked.
  - Theme fidelity: `rounded-t-2xl` + solid matte fills on Black &
    Blue / Warm; Editorial Light/Dark get a sharp 2px top edge, 2px
    ink border, and zero-blur square controls (`globals.css`
    `.mobile-more-sheet` rules).
  - **Batch 16 — ONE unified sheet, six sticky category tabs** pinned
    right beneath the sheet header (`data-sheet-tabs`, last tab briefly
    persisted under `shaberu_more_tab`, default `Quick`) so every tool is
    reachable in 1 tap with zero duplicates and NO separate document-tools
    screen (the old full-screen drawer is deleted):
    **Quick** (0.75x–2.00x speed slider + presets, Document / Clean Text,
    Single / Vertical / Horizontal, Auto-scroll, Focus mode, quick-actions
    setting, Sleep Timer, TOC / Pages), **Look** (the single canonical set
    of 4 theme cards — Midnight Folio, Warm Ivory, Editorial Light,
    Editorial Dark — Apply theme to PDF, Reader Typography font family +
    size slider, cursor highlight style), **Study** (Search in document,
    Bookmarks list + bookmark current page, Highlights with color filter
    pills, AI Tools: Quick Recap / AI Companion / Voice Studio, Playback
    Queue add/open, Book Stats Active/Passive), **Skip** (all Auto-Skip
    rules + Classic vs AI-Enhanced + use global defaults),
    **Audio** (Choose a voice, Neural voices only, Prepare this page /
    Download chapter, thread selector, Auto-retry, Force KittenTTS,
    `RTF · Threads · SIMD · Isolated · Phonemize · Infer · Post`
    diagnostics, Clear neural audio cache), **File** (Rename document,
    Save PDF for offline / Restore missing PDF, Clear offline PDF cache,
    Delete document with hold-to-confirm preserved).

   **KittenTTS local pack (optional, desktop + mobile):** the eight
   Apache-2.0 `KittenML/kitten-tts-nano-0.8` voices live under the picker
   category `KittenTTS Local` with a `KittenTTS` chip on each card. A
   collapsible **Local Neural Pack** card (`KittenLocalPackCard` in
   `components/kitten-local-pack.tsx`) auto-expands once per device (first
   picker open, dismissible with *Skip for now (use Browser TTS)*) and then
   stays reachable from the same row: one-time ~25 MB download with a live
   0→100% bar (`Downloading ~25 MB… N%`), preferred male/female voice selects,
   voice chips, a compact **thread selector** (`Auto`, `1`, `2`, `4`, persisted
   under `shaberu_kittentts_threads`), live diagnostics readout (e.g.
   `RTF: 0.7x · Threads: 2 · SIMD: on · Isolated: yes · Phonemize: 12 ms · Infer: 340 ms · Post: 8 ms` —
    `describeKittenDiagnostics()` in `lib/kitten-tts.ts`, phase timings
    measured in-worker around the ONNX `session.run` calls), `Retry KittenTTS`
   with the exact per-session fallback reason, and *Remove Downloaded Model*
   (two-tap confirm). The worker enables ORT WASM SIMD and requests
   `graphOptimizationLevel: "all"` with `executionProviders: ["wasm"]` by patching `ort.InferenceSession.create`, capturing the options actually applied so the status store can prove the session received them (`sessionOptions.graphOptimizationLevel`);
   threading is `1` when the page is not cross-origin isolated and otherwise
   capped at 2 on mobile / 4 on desktop (respecting the selector and
   `navigator.hardwareConcurrency`). The benchmark uses a throwaway warm-up
   synthesis before timing a short ~6–10-word phrase (`RTF = elapsedMs /
   audioDurationMs`); the pack stays active while `RTF <= 1.35`, warns only on
   sustained deficit, and splits long sentences with a two-tier clause plan (`splitKittenClauses` in `lib/kitten-runtime.ts`): a short 4–7-word first clause after Play/Seek for a fast neural start, then 12–16-word prefetched follow-ups (punctuation/conjunction boundaries preferred) ~10–14-word clauses with
   a rolling pre-buffer of up to 3 clauses. Each clause is edge-trimmed of near-silence (~20 ms safety pad), faded with ~15 ms raised-cosine edges, and joined with controlled breath pacing (~40 ms mid-sentence, ~150 ms sentence end) before WAV encoding (`concatKittenClauses` in `lib/pcm-wav.ts`). Engine badges:
   `KittenTTS Local · Active` when the pack narrates, `Browser TTS · Instant`
   (+ reason) when the pack is missing or tripped by the warm-up timing test
   (slower than real-time) — KittenTTS is `en-us` only, so Japanese,
   Devanagari, and Han text routes to Browser TTS with a subtle English-only
   note. On devices flagged slow, the fallback banner offers **Use KittenTTS
   Anyway** (persisted under `shaberu_force_kittentts`), which bypasses auto
   fallback and pauses gracefully when the pre-buffer dries up. An explicit
   opt-in `Toggle` (**Auto-retry KittenTTS on timeout**,
   default off, persisted under `shaberu_kittentts_auto_retry`) lives both in
   this picker and in Settings. When enabled, a synthesis timeout schedules up
   to 3 bounded retries with 1s → 2s → 4s backoff, recycles the worker, and
   shows live `Retrying KittenTTS (N/3)…` status while Browser TTS keeps
   narrating; pending timers cancel on pause, voice change, tab hidden, and
   toggling off. After 3 failures it stops with an honest fallback reason and
   keeps manual `Retry KittenTTS`. Synthesis requests the model at speed 1.0;
   the returned mono PCM is encoded as a 16-bit WAV Blob (`lib/pcm-wav.ts`) at
   the exact model `sampleRate` and played through an `HTMLAudioElement` with
   `preservesPitch` enabled, so playback speed is applied once by the element
   (`applyPlaybackSpeed`) without resampling pitch. Blob URLs are revoked on
   end/seek/cancel/eviction.

    **Background & screen-off playback (Batch 13):** narration survives
    screen-off and app switching. A dual `HTMLAudioElement` ping-pong
    (`lib/dual-audio-player.ts`, `createDualAudioSwapController`) pre-loads
    the next chunk on a spare `<audio>` element and swaps roles the instant
    the active element fires `ended` — no `AudioContext` timers, no synthesis
    gap. `navigator.mediaSession` metadata is complete (`title`,
    `artist: "Shaberu"`, `album: "Page X/Y"` that follows the spoken page)
    with `play`, `pause`, `stop`, `previoustrack`, `nexttrack`,
    `seekbackward`, `seekforward`, and `seekto` handlers. On
    `visibilitychange === "hidden"` playback is NEVER paused, synthesis is
    never cancelled, and the audio queue is never touched; the only
    background-side action is releasing the (progressive-enhancement)
    `navigator.wakeLock` screen lock (`createScreenWakeLock`), re-acquired
    when the tab is visible again while playing. Android/HiOS sticky
    `speechSynthesis.pause()` is handled by cancel-and-restart on resume
    (`resumeWebSpeechRobust()` in `lib/web-speech.ts`). Rendered neural audio
    is cached speed-agnostically in IndexedDB (`lib/tts-audio-cache.ts`,
    `shaberu-tts-audio`): 24 kHz WAV blobs keyed by
    `(voiceId, modelVersion, normalizedTextHash)` — never
    `playbackSpeed` — with a ~60 MB LRU ceiling, quota-error no-ops, and a
    **Clear neural audio cache (X MB)** button in the picker. A one-tap
    **Prepare this page** action pre-renders every readable sentence of the
    active page into that cache with inline `done / total` progress and
    Cancel; the worker is speculatively warmed on document open and ~250 ms
    after scrub release. **Neural voices only (no browser fallback)** is a
    `Toggle` persisted under `shaberu_neural_only` (default on when the
    KittenTTS pack is downloaded/ready): when enforced, a synthesis timeout,
    pre-buffer underrun, or slow-RTF verdict NEVER calls
    `window.speechSynthesis` — playback pauses smoothly with a gentle
    breathing pulse on Play plus `Buffering neural audio…` until the next
    neural chunk arrives. The picker also carries the exact honesty note:
    `Screen off and app switching stay active via media playback. Swiping the
    app closed from Recents stops any web app. On Android/HiOS phones, set
    browser Battery to Unrestricted / Allow background activity.`

The slim sticky header (h-11 / ~44px) carries: back, title + mono timeline
meta, `Offline cached` pill, timeline toggle, bookmark, study assistant
(desktop), auto-scroll, the **Document View / Clean Text View** segmented
switch (desktop), **View settings** (page layout modes; on mobile also View,
bookmark, study, and More tools), and focus mode. **TOC** is intentionally not
duplicated in the header or View-settings popover — the player-bar TOC button
is the single primary entry point.

**Document View scrolling:** Vertical Scroll (`DEFAULT_PDF_VIEW_MODE =
"vertical"`) mounts its scroll surface immediately (`min-h-0 flex-1
overflow-y-auto overflow-x-hidden overscroll-contain touch-pan-y`) even while
the PDF downloads or measures, so wheel/touch panning works from the first
frame with no mode toggle. Only Horizontal Swipe uses `overflow-x-auto
overflow-y-hidden`; no code writes `overflow: hidden` onto `body` or `main`.
Saved progress, view mode (`shaberu.pdf-view-mode.<id>`), and scroll offset
(`shaberu.pdf-scroll.<id>`) are keyed strictly by the unique document id. A
new upload resets to page 1, sentence 0, `scrollTop = 0`; a resumed document
waits for hydration, measures geometry, sets the exact target offset under a
programmatic-scroll guard, and only then enables scroll-spy and auto-follow
(so premature observers can never overwrite the initial page).

**On-device OCR — scanned PDFs, photos & screenshots (Batch 18):**
recognition runs 100% client-side (Tesseract.js v7, self-hosted
`public/tesseract/` worker + WASM cores; language traineddata fetched on
demand from `@tesseract.js-data` and persistently cached — never on the
512 MB backend).

- **Auto-detect:** a page is `needs_ocr` when its text layer has < 25
  non-whitespace characters (`classifyPageTextStatus` in
  `frontend/lib/ocr-engine.ts`). Native-text pages are NEVER re-OCR'd unless
  the user opts into **Force re-scan** in the OCR panel.
- **Calm inline banner** (`components/ocr-banner.tsx`, `data-ocr-banner`):
  rendered above the document only while image-only pages remain (or a run is
  in flight) — never a blocking modal. Carries the OCR language selector
  (default `eng`; `jpn`, `jpn_vert`, `hin`, `chi_sim`, … with the one-time
  download note), **Run OCR on N image pages** / **Current page only**, and
  live resumable progress (`Page 3 / 12 · 48%` + stage label + Pause/Resume/
  Cancel). The More sheet's File tab exposes the ONE entry
  (**OCR / Re-scan image pages**, `ScanTextIcon`) which opens the SAME
  controller as a dialog (`OcrModal`) — zero duplicated controls.
- **Runs are resumable by construction:** every page commits immediately to
  IndexedDB (box mirror + done marker `shaberu_ocr_done.<docId>`) AND the
  backend (`POST /api/documents/{id}/pages/ocr`, one page per call); canceling
  at page 4 of 12 keeps 1–4 permanently converted and a resumed run starts at
  page 5. When migration 014 is missing the backend saves text only and the
  client keeps boxes in IndexedDB with a visible warning (never silent).
- **Image upload flow:** Add content → **Photos / scans** accepts
  `.png/.jpg/.jpeg/.webp/.bmp` (multi-select, drag-drop, or Ctrl+V paste;
  strict size/MIME validation, 25 MB/file cap). Photos are OCR'd on-device
  (one worker, sequential pages), the ORIGINAL bytes are persisted via the
  Batch 12 Storage + IndexedDB pattern, and the results become a
  `source_type: "image"` document (`POST /api/documents/images`). Blank
  images report *No readable text detected*; low-confidence runs add the
  honest angled/handwritten tip.
- **Document View for image documents** (`components/image-viewer.tsx`): the
  original photo fills the same full-height shell as the PDF viewer.
- **Normalized highlight overlay contract** (`components/ocr-overlay.tsx`):
  every OCR box is stored normalized 0..1 (`document_pages.ocr_boxes` compact
  `{l: [[text,x,y,w,h]], w: [...]}`); the overlay multiplies by the live
  painted page/image box, so the active-reading cursor (`.pdf-cursor-sentence`
  translucent tint + `.pdf-cursor-word` brighter spoken-word pill — the exact
  Clean-Text visual language, theme-accurate on all 4 themes, zero wireframe
  borders) tracks at any zoom/DPR. The same overlay serves scanned PDF pages
  (`PdfViewer` `ocrBoxesFor`) and photo pages.

> **Deviation note:** the design checklist suggested emitting a
> `{chapters → pages → sentences}` tree with `isBookmarked`/`hasHighlights`
> flags from `parser.py`. Bookmarks and highlights are per-user annotation
> state unknown at parse time, so the tree is assembled client-side in
> `TimelineTree` from data the reader already loads (toc/headings, pages,
> bookmarks, highlights). Keep it that way unless annotations become
> parse-time data.

---

## 4. Component inventory (current)

| Component | File | Role |
| :-- | :-- | :-- |
| `DocumentCard` | `components/document-card.tsx` | 4-signal library card + mode tagging menu + speed-aware duration badge/meta |
| `DepthCarousel` | `components/depth-carousel.tsx` | Recently viewed 3D carousel + duration badge/caption |
| `LibraryTabs` | `components/library-tabs.tsx` | Segmented pill nav |
| `MiniPlayer` | `components/mini-player.tsx` | Persistent bottom dock outside `/read/` |
| `TimelineTree` | `components/timeline-tree.tsx` | 3-stage reading timeline carousel |
| `StudyDrawer` | `components/study-drawer.tsx` | Tabbed Recap + Companion assistant |
| `RecapBody` / `RecapPanel` | `components/recap-panel.tsx` | Grounded recap body / legacy modal |
| `CompanionChatPanel` / `CompanionDrawer` | `components/companion-drawer.tsx` | Grounded chat body / legacy drawer |
| `VoiceStudioModal` | `components/voice-studio-modal.tsx` | Preset + cloned voice studio: category pills in a `HorizontalScrollStrip`, Auto-Detect Language `Toggle`, honest cloning-status badge (from `GET /api/voices/clone/status`), WAV/MP3/M4A reference clip with local audition, and a cloned-voice list with delete |
| `VoicePicker` | `components/voice-picker.tsx` | Dock voice trigger + anchored popover (`w-[min(92vw,440px)]`, mobile bottom sheet): gender/accent filters (accent row is a `HorizontalScrollStrip`), `grid-cols-1 sm:grid-cols-2` cards with a **Browser TTS** badge on device-only voices and a **KittenTTS** chip on the eight local-pack voices (preview auditions the local engine once installed, disabled with an honest title before), gender-matched preview, live engine badge (`Cloud Neural · Active`, `Local Neural · Desktop`, `KittenTTS Local · Active`, `Downloading ~25 MB… N%`, `Loading neural model... N%`, `Warming up...`, `Browser TTS · Instant` + reason), a **Use KittenTTS Anyway** override in the slow-device fallback banner (persisted `shaberu_force_kittentts`), explicit opt-in Fast Native Voice `Toggle` (off by default), explicit desktop-only **Local Browser Kokoro WASM** `Toggle` (off by default, disabled on mobile with `Desktop only — heavy on mobile`), the collapsible **Local Neural Pack** card, plus a **Neural voices only (no browser fallback)** `Toggle` (persisted `shaberu_neural_only`, default on when the pack is downloaded/ready) with the exact background-playback honesty note, a **Clear neural audio cache (X MB)** button, and the **Browser TTS (Device Voices)** section: real `getVoices()` synced via `voiceschanged`, Language/Accent + Gender (All/Female/Male/Device) filters, strict token gender classification (`female` never matches `male`), subtle Offline/Network badges from `localService`, per-row `▶` preview, and the chosen `voiceURI` persisted under `shaberu_browser_voice_uri`. Layout: height-capped `max-h-[min(82dvh,700px)] flex flex-col` panel with only the slim single-line header pinned (`shrink-0`); engine cards, voice grid, and the device-voice list all live inside ONE unified scrollable body (`min-h-0 flex-1 overflow-y-auto overscroll-contain touch-pan-y`) so wheel/touch always reaches the last card. Unloaded neural engines hide their voice cards: KittenTTS cards appear only once the pack is downloaded+ready (compact ~25 MB setup card otherwise), Kokoro cards only once the desktop WASM engine or Cloud Neural is loaded (compact `Kokoro-82M (Desktop WASM) · Not loaded` card with Load & Enable otherwise) — a neural voice card can never silently substitute a Browser TTS voice |
| `KittenLocalPackCard` | `components/kitten-local-pack.tsx` | KittenTTS 0.8 Nano pack lifecycle inside Choose a voice: auto-expands once per device (dismissible), `Download & Enable (~25 MB)` with live progress bar, `Skip for now (use Browser TTS)`, preferred male/female voice selects (persisted to `shaberu.preferred_male_voice_id` / `shaberu.preferred_female_voice_id`), eight voice chips that select the matching catalog preset, compact thread selector (`Auto`/`1`/`2`/`4`, persisted `shaberu_kittentts_threads`), live diagnostics readout (`RTF: 0.7x · Threads: 2 · SIMD: on · Isolated: yes · Phonemize: 12 ms · Infer: 340 ms · Post: 8 ms`, in-worker phase timings around the ONNX `session.run` calls), force override toggle when the device is flagged slow, `Retry KittenTTS` with the exact per-session fallback reason, and two-tap *Remove Downloaded Model* |
| `KittenAutoRetryToggle` | `components/kitten-auto-retry-toggle.tsx` | Shared opt-in **Auto-retry KittenTTS on timeout** `Toggle` (persisted `shaberu_kittentts_auto_retry`, default off) with live `Retrying KittenTTS (N/3)…` status and exhausted-state copy; shown in Choose a voice and Settings |
| `Toggle` | `components/toggle.tsx` | Shared accessible switch (`role="switch"`); transform-only geometry from `lib/toggle.ts` (ON `translate-x-5`, OFF `translate-x-0`, never `left-*`/`right-*`/`ml-auto`). Used by Fast Native Voice, Neural voices only (no browser fallback), KittenTTS auto-retry, Auto-Detect Language, the Auto-Skip overrides, and Apply-theme-to-PDF |
| `MobileMoreSheet` | `components/mobile-more-sheet.tsx` (+ pure rules in `lib/mobile-sheet.ts`) | Reusable 80dvh/20dvh mobile More sheet portaled with `dvh` units: stationary blurred top-20% backdrop (`blur(10px) saturate(1.08)`, tap-to-dismiss, blur strictly while open) + bottom 80% slide-up sheet with grab strip (title + X + speed/page pill), swipe-down dismiss (>90px, snap-back), Esc, `navigator.vibrate?.(10)` haptics, focus return, and always-restored body scroll-lock. Inner body: `min-h-0 flex-1 overflow-y-auto overscroll-contain touch-pan-y pb-[max(1.5rem,env(safe-area-inset-bottom))]`. `ReaderMoreSheet` (Batch 16) is the ONE unified reader sheet: six sticky category tabs (Quick / Look / Study / Skip / Audio / File, last tab persisted under `shaberu_more_tab`) covering every tool with zero duplicated controls and NO separate document-tools screen (the old `reader-more-drawer.tsx` is deleted); the home page uses the bare shell for its mobile filter + support menu. **Batch 17:** on `md:+` the same panel renders as a centered floating modal (`md:max-w-[560px] w-[92vw] md:max-h-[82dvh] md:rounded-xl`, sharp 2px corners on Editorial) over a `bg-black/45 backdrop-blur-md` click-outside/Esc backdrop; mobile keeps the 80/20 sheet. `ephemeral` (Pasted Text) drops the Skip tab + Bookmarks/Highlights/TOC/PDF-theme/offline controls; an `onPrepareChapter` subtle link lives in Audio |
| `TextListeningView` | `components/text-listening-view.tsx` | Batch 17 dedicated full-screen listening section (Recap / AI Companion): back button (returns to the exact page & sentence), interactive scrubber with speed-adjusted `tabular-nums` elapsed/total clocks (`player.seekToSentence`), voice selector, 0.75x–2.00x speed band, word+sentence read-along cursor (`subscribeActiveWord`); zero document-only controls |
| `PrepareChapterModal` | `components/prepare-chapter-modal.tsx` + `lib/cloud-prep.ts` | Batch 17 phone chapter prep: page-range picker; cloud worker queue when `/api/tts/cloud-prep/status` reports configured, else resumable IndexedDB local pre-renderer (`prepareKittenPage`) with Screen Wake Lock toggle + honest copy; opened from library cards (mobile), the post-upload prompt, and the sheet's Audio-tab link |
| `HorizontalScrollStrip` | `components/horizontal-scroll-strip.tsx` | Horizontally scrollable strip with left/right arrow buttons (~75% width step) + arrow-key support; arrows hide at the ends and when not overflowing, and key handling yields to inputs/textareas/contenteditable. Geometry from `lib/scroll-strip.ts`. Used by the accent/language/category pill rows and companion quick prompts |
| `OcrBanner` / `OcrModal` | `components/ocr-banner.tsx` + `lib/use-ocr-controller.ts` | Batch 18 on-device OCR surface: calm inline banner (language selector + one-time download note, Run OCR scope buttons, resumable `Page X / Y · N%` progress with Pause/Resume/Cancel) and the More-sheet dialog — both render the SAME controller (targeting, per-page IndexedDB+backend commits, wake lock, blank/low-confidence honesty) |
| `OcrOverlay` | `components/ocr-overlay.tsx` | Normalized-box active-reading cursor for OCR'd pages (sentence tint + spoken-word pill, direct-DOM word positioning); shared by the PDF viewer and the image viewer |
| `ImageViewer` | `components/image-viewer.tsx` | Document View for `source_type: "image"` documents: original photo (IndexedDB-cached object URL) + OCR overlay, shrink-wrapped so 0..1 boxes map exactly |
| `SelectionToolbar` | `components/selection-toolbar.tsx` | Floating highlight/eraser toolbar |
| `SpeedPopover` | `components/speed-control.tsx` | Speed slider popover (dock + mini player) |

## 5. Ground rules for future UI work

1. Use the token classes (`accent`, `ochre`, `tertiary`, `surface-low`,
   `surface-variant`, `line`, `font-headline`, `font-mono tabular-nums`,
   `gutter-*`, `duration-state-change`) — never hardcode palette hexes in
   components.
2. New interactive surfaces need: `aria-*` semantics, focus-visible rings
   (`focus-visible:ring-2 focus-visible:ring-accent`), and
   `prefers-reduced-motion` coverage.
3. Keep WCAG AA (≥ 4.5:1) contrast for every paper/ink pair; on-accent ink
   comes from `--shaberu-on-accent-rgb`.
4. Local-first: library metadata, progress, reading modes, and annotations
   cache to localStorage (`frontend/lib/library-cache.ts`,
   `reading-modes.ts`); server state revalidates on mount.
5. Update this file whenever the design system, screen map, or component
   inventory changes.
