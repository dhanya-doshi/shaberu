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

## 3. Screen map

### Library & Import Hub — `frontend/app/page.tsx`

- **Header:** 喋 logo + "Shaberu", with compact report-issue, account auth,
  and add-content actions.
- **Hero:** "Your reading timelines" display heading + unified multi-format
  import strip (URL input → `ingestUrl` "Fetch article", plus "Upload PDF or
  TXT" → `AddContentModal`).
- **Continue listening:** featured banner for the most recently opened
  document — mode badge, `FORMAT · %` + remaining time (mono), title, saved
  position, progress bar, *Resume chapter* action. Progress comes from
  `readDocumentProgress()` (`frontend/lib/library-cache.ts`).
- **Recently viewed:** `DepthCarousel` (existing 3D carousel).
- **Collection:** "All documents" + mode filter tabs; grid of `DocumentCard`s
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
4. **Thumb-zone audio dock:** progress scrubber with mono estimated
   elapsed/total clocks, speed pill, play / pause, voice selector, page turns,
   and More (offline download + sleep timer live in the More drawer). The dock
   is a **two-tier full-width dock on mobile** (<640px): the timeline scrubber
   spans the top edge-to-edge, with the transport row (avatar · prev/play/next ·
   speed · more) evenly spaced beneath it on 44px touch targets and
   `pb-[max(0.5rem,env(safe-area-inset-bottom))]`. On desktop it collapses to a
   **single row** — avatar | transport | flex-1 scrubber + page | speed | more —
   via `display: contents` on the controls wrapper, so the same nodes
   interleave around the scrubber without duplication. Reader content clears
   the dock with `pb-28 sm:pb-24`. The `VoicePicker` trigger shows a slim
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

The header carries: back, title + mono timeline meta, `Offline cached` pill,
timeline toggle, bookmark, study assistant, TOC, voice studio, more. The
header is sticky and includes a second pinned row with the **Document View /
Clean Text View** segmented switch, **TOC**, and **Auto-scroll** so readers
can change view or auto-scroll from any page deep in the book without
scrolling back to the top.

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
| `DocumentCard` | `components/document-card.tsx` | 4-signal library card + mode tagging menu |
| `DepthCarousel` | `components/depth-carousel.tsx` | Recently viewed 3D carousel |
| `LibraryTabs` | `components/library-tabs.tsx` | Segmented pill nav |
| `MiniPlayer` | `components/mini-player.tsx` | Persistent bottom dock outside `/read/` |
| `TimelineTree` | `components/timeline-tree.tsx` | 3-stage reading timeline carousel |
| `StudyDrawer` | `components/study-drawer.tsx` | Tabbed Recap + Companion assistant |
| `RecapBody` / `RecapPanel` | `components/recap-panel.tsx` | Grounded recap body / legacy modal |
| `CompanionChatPanel` / `CompanionDrawer` | `components/companion-drawer.tsx` | Grounded chat body / legacy drawer |
| `VoiceStudioModal` | `components/voice-studio-modal.tsx` | Preset + cloned voice studio: category pills in a `HorizontalScrollStrip`, Auto-Detect Language `Toggle`, honest cloning-status badge (from `GET /api/voices/clone/status`), WAV/MP3/M4A reference clip with local audition, and a cloned-voice list with delete |
| `VoicePicker` | `components/voice-picker.tsx` | Dock voice trigger + anchored popover (`w-[min(92vw,440px)]`, mobile bottom sheet): gender/accent filters (accent row is a `HorizontalScrollStrip`), `grid-cols-1 sm:grid-cols-2` cards with a **Browser TTS** badge on device-only voices, gender-matched preview, live engine badge (`Cloud Neural · Active`, `Local Neural · Desktop`, `Loading neural model... N%`, `Warming up...`, `Browser TTS · Instant` + reason), explicit opt-in Fast Native Voice `Toggle` (off by default), explicit desktop-only **Local Browser Kokoro WASM** `Toggle` (off by default, disabled on mobile with `Desktop only — heavy on mobile`) |
| `Toggle` | `components/toggle.tsx` | Shared accessible switch (`role="switch"`); transform-only geometry from `lib/toggle.ts` (ON `translate-x-5`, OFF `translate-x-0`, never `left-*`/`right-*`/`ml-auto`). Used by Fast Native Voice, Auto-Detect Language, the Auto-Skip overrides, and Apply-theme-to-PDF |
| `HorizontalScrollStrip` | `components/horizontal-scroll-strip.tsx` | Horizontally scrollable strip with left/right arrow buttons (~75% width step) + arrow-key support; arrows hide at the ends and when not overflowing, and key handling yields to inputs/textareas/contenteditable. Geometry from `lib/scroll-strip.ts`. Used by the accent/language/category pill rows and companion quick prompts |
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
