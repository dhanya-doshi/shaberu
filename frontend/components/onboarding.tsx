"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { useAuth } from "@/components/auth-provider";
import {
  BookIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CompassIcon,
  HeadphonesIcon,
  HighlightIcon,
  ListIcon,
  PlayIcon,
  SparklesIcon,
  SpeedIcon,
  XIcon,
} from "@/components/icons";

export const WELCOMED_STORAGE_KEY = "shaberu_welcomed";

export type TourIllustrationKind =
  | "add"
  | "view"
  | "speed"
  | "annotations"
  | "autoskip"
  | "queue";

export interface TourStep {
  id: string;
  title: string;
  description: string;
  target?: string;
  illustration: TourIllustrationKind;
}

export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: "add-content",
    title: "Bring in anything",
    description:
      "Tap Add Content (+) to add a PDF, Word document, article URL, or pasted text. Shaberu extracts the pages so you can start listening right away.",
    target: '[data-tour="add-content"]',
    illustration: "add",
  },
  {
    id: "view-mode",
    title: "Document View or Clean Text View",
    description:
      "Switch between page-faithful Document View for PDFs and reflowable Clean Text View for focused reading. Audio stays in sync across both.",
    target: '[data-tour="reader-view-mode"]',
    illustration: "view",
  },
  {
    id: "speed-voice",
    title: "Speed and voice selection",
    description:
      "Tap the speed pill to adjust narration from slow study pace to 2.5×. Open Voice Studio to pick a natural voice for each language.",
    target: '[data-tour="speed-control"], [data-tour="reader-voice"]',
    illustration: "speed",
  },
  {
    id: "annotations",
    title: "Highlights and bookmarks",
    description:
      "Select any text to save a color highlight, or tap the bookmark icon to pin your current page. Review and jump back anytime from More.",
    target: '[data-tour="reader-bookmark"], [data-tour="reader-annotations"]',
    illustration: "annotations",
  },
  {
    id: "auto-skip",
    title: "Smart Auto-Skip",
    description:
      "Shaberu can skip headers, footers, footnotes, citations, tables, URLs, and formulas while narrating. Set global defaults in Settings or override them per book in More.",
    target: '[data-tour="auto-skip-settings"]',
    illustration: "autoskip",
  },
  {
    id: "playback-queue",
    title: "Playback Queue",
    description:
      "Queue books and chapters for hands-free listening. Open the Playback Queue from the header on any page and keep your place everywhere.",
    target: '[data-tour="playback-queue"]',
    illustration: "queue",
  },
];

const WELCOME_FEATURES: Array<{
  icon: typeof HeadphonesIcon;
  title: string;
  description: string;
}> = [
  {
    icon: HeadphonesIcon,
    title: "Neural multilingual voice reading",
    description:
      "Natural narration with adjustable speed, voice selection, and lock-screen playback.",
  },
  {
    icon: BookIcon,
    title: "True PDF sync",
    description:
      "Move between Document View and Clean Text View without losing your page or sentence.",
  },
  {
    icon: SparklesIcon,
    title: "Smart auto-skip",
    description:
      "Skips headers, footnotes, citations, tables, and formulas so the ideas flow.",
  },
  {
    icon: HighlightIcon,
    title: "AI study recaps",
    description:
      "Highlights, bookmarks, and instant recaps help you pick up where you left off.",
  },
];

interface OnboardingContextValue {
  welcomeOpen: boolean;
  tourOpen: boolean;
  startTour: () => void;
  closeTour: () => void;
}

const OnboardingContext = createContext<OnboardingContextValue | null>(null);

export function useOnboarding(): OnboardingContextValue {
  const context = useContext(OnboardingContext);
  if (!context) {
    throw new Error("useOnboarding must be used inside <OnboardingProvider>.");
  }
  return context;
}

function markWelcomed(): void {
  try {
    window.localStorage.setItem(WELCOMED_STORAGE_KEY, "1");
  } catch {
    // Storage can be blocked in private mode; the session still works.
  }
}

function TourIllustration({ kind }: { kind: TourIllustrationKind }) {
  if (kind === "add") {
    return (
      <div className="rounded-2xl border border-line bg-white/[0.02] p-3">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
            Add content
          </span>
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent text-xs font-bold text-white">
            +
          </span>
        </div>
        <div className="mt-2.5 grid grid-cols-4 gap-1.5 text-center text-[9px] text-white/55">
          {["PDF", "Word", "Article", "Paste"].map((label) => (
            <span
              key={label}
              className="rounded-lg border border-line bg-black/40 px-1 py-2"
            >
              {label}
            </span>
          ))}
        </div>
      </div>
    );
  }
  if (kind === "view") {
    return (
      <div className="rounded-2xl border border-line bg-white/[0.02] p-3">
        <div className="inline-flex rounded-lg border border-line p-0.5 text-[9px]">
          <span className="rounded-md px-2 py-1 text-white/45">Document View</span>
          <span className="rounded-md bg-accent px-2 py-1 font-semibold text-white">
            Clean Text View
          </span>
        </div>
        <div className="mt-3 space-y-1.5">
          <span className="block h-1.5 w-11/12 rounded-full bg-white/15" />
          <span className="block h-1.5 w-full rounded-full bg-accent/50" />
          <span className="block h-1.5 w-4/5 rounded-full bg-white/10" />
          <span className="block h-1.5 w-2/3 rounded-full bg-white/10" />
        </div>
      </div>
    );
  }
  if (kind === "speed") {
    return (
      <div className="rounded-2xl border border-line bg-white/[0.02] p-3">
        <div className="flex items-center justify-between text-[10px]">
          <span className="inline-flex items-center gap-1.5 font-semibold text-white/70">
            <SpeedIcon className="h-3.5 w-3.5 text-accent" />1.25×
          </span>
          <span className="text-white/35">Natural voice · English</span>
        </div>
        <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/10">
          <span className="block h-full w-1/2 rounded-full bg-accent" />
        </div>
        <div className="mt-2.5 grid grid-cols-2 gap-1.5 text-[9px]">
          <span className="rounded-lg border border-accent/50 bg-accent/10 px-2 py-1.5 text-white/80">
            Aria · Neural
          </span>
          <span className="rounded-lg border border-line px-2 py-1.5 text-white/45">
            Kai · Neural
          </span>
        </div>
      </div>
    );
  }
  if (kind === "annotations") {
    return (
      <div className="rounded-2xl border border-line bg-white/[0.02] p-3">
        <div className="flex items-center justify-between text-[10px] text-white/45">
          <span className="inline-flex items-center gap-1.5">
            <HighlightIcon className="h-3.5 w-3.5 text-accent" />
            Highlights &amp; bookmarks
          </span>
          <span className="rounded-md border border-line px-1.5 py-0.5 text-[9px]">
            Page 42
          </span>
        </div>
        <div className="mt-2.5 space-y-1.5">
          <span className="block h-1.5 w-full rounded-full bg-white/10" />
          <span className="inline-block rounded bg-yellow-400/35 px-1 py-0.5 text-[9px] text-white/80">
            A highlighted idea worth remembering
          </span>
          <span className="block h-1.5 w-3/4 rounded-full bg-white/10" />
        </div>
      </div>
    );
  }
  if (kind === "autoskip") {
    return (
      <div className="rounded-2xl border border-line bg-white/[0.02] p-3">
        <div className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
          Auto-Skip
        </div>
        <div className="mt-2 grid grid-cols-2 gap-1.5 text-[9px] text-white/65">
          {["Headers", "Footnotes", "Citations", "Tables"].map((label, index) => (
            <span
              key={label}
              className={`flex items-center justify-between rounded-lg border px-2 py-1.5 ${
                index < 3
                  ? "border-accent/40 bg-accent/10"
                  : "border-line bg-black/40 text-white/35"
              }`}
            >
              {label}
              {index < 3 && <CheckIcon className="h-3 w-3 text-accent" />}
            </span>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="rounded-2xl border border-line bg-white/[0.02] p-3">
      <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
        <span className="inline-flex items-center gap-1.5">
          <ListIcon className="h-3.5 w-3.5 text-accent" />
          Up next
        </span>
        <span>2 items</span>
      </div>
      <div className="mt-2 space-y-1.5">
        {["Deep Work · Chapter 3", "The Art of Statistics · Page 18"].map(
          (label, index) => (
            <span
              key={label}
              className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-[9px] ${
                index === 0
                  ? "border-accent/40 bg-accent/10 text-white/80"
                  : "border-line bg-black/40 text-white/45"
              }`}
            >
              <PlayIcon className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{label}</span>
            </span>
          ),
        )}
      </div>
    </div>
  );
}

function WelcomeScreen({
  onStartTour,
  onSignIn,
  onJumpIn,
}: {
  onStartTour: () => void;
  onSignIn: () => void;
  onJumpIn: () => void;
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-title"
      className="fixed inset-0 z-[120] flex items-center justify-center overflow-y-auto bg-black/88 px-4 py-6 backdrop-blur-md"
    >
      <div className="relative w-full max-w-2xl animate-slide-up overflow-hidden rounded-3xl border border-line bg-black p-6 shadow-2xl sm:p-8">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-24 -top-24 h-64 w-64 rounded-full bg-accent/20 blur-3xl"
        />
        <div className="relative">
          <div className="flex items-center gap-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-accent/40 bg-accent/10 text-xl font-semibold text-accent">
              喋
            </div>
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-[0.26em] text-accent">
                Welcome to Shaberu
              </p>
              <p className="mt-1 text-[11px] text-white/40">
                喋る · to speak
              </p>
            </div>
          </div>

          <h1
            id="welcome-title"
            className="mt-5 text-3xl font-semibold leading-[1.05] tracking-tight sm:text-4xl"
          >
            Read less.
            <br />
            Remember more.
          </h1>
          <p className="mt-3 max-w-xl text-sm leading-relaxed text-white/55">
            Bring books, documents, and articles into one narrated library. Listen
            in natural voices, read along in perfect sync, and study smarter with
            AI recaps.
          </p>

          <ul className="mt-6 grid gap-2.5 sm:grid-cols-2">
            {WELCOME_FEATURES.map((feature) => {
              const Icon = feature.icon;
              return (
                <li
                  key={feature.title}
                  className="rounded-2xl border border-line bg-white/[0.02] p-3.5"
                >
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl border border-accent/30 bg-accent/10 text-accent">
                    <Icon className="h-4 w-4" />
                  </span>
                  <h2 className="mt-2.5 text-xs font-semibold text-white">
                    {feature.title}
                  </h2>
                  <p className="mt-1 text-[11px] leading-relaxed text-white/45">
                    {feature.description}
                  </p>
                </li>
              );
            })}
          </ul>

          <div className="mt-7 flex flex-col gap-2 sm:flex-row sm:items-center">
            <button
              type="button"
              className="btn-primary justify-center px-5 py-3 text-sm"
              onClick={onStartTour}
            >
              <CompassIcon className="h-4 w-4" />
              Start Interactive Tour
            </button>
            <button
              type="button"
              className="btn-ghost justify-center px-4 py-3 text-xs"
              onClick={onSignIn}
            >
              Sign In
            </button>
            <button
              type="button"
              className="px-3 py-3 text-xs font-medium text-white/45 underline-offset-4 transition hover:text-accent hover:underline sm:ml-auto"
              onClick={onJumpIn}
            >
              Jump Straight In
            </button>
          </div>

          <p className="mt-4 text-[10px] text-white/30">
            You can replay the interactive guide anytime from Settings → Help
            &amp; Guide.
          </p>
        </div>
      </div>
    </div>
  );
}

function GuidedTour({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    if (open) setIndex(0);
  }, [open]);

  const step = TOUR_STEPS[index];

  useEffect(() => {
    if (!open) return;
    const targetSelector = step.target;
    if (!targetSelector) {
      setRect(null);
      return;
    }
    const measure = () => {
      const element = document.querySelector<HTMLElement>(targetSelector);
      if (!element) {
        setRect(null);
        return;
      }
      const box = element.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) {
        setRect(null);
        return;
      }
      setRect({
        top: box.top,
        left: box.left,
        width: box.width,
        height: box.height,
      });
    };
    const element = document.querySelector<HTMLElement>(targetSelector);
    if (element) {
      element.scrollIntoView({
        block: "center",
        inline: "nearest",
        behavior: "smooth",
      });
    }
    measure();
    const timer = window.setTimeout(measure, 320);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [index, open, step.target]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      } else if (event.key === "ArrowRight") {
        setIndex((value) => Math.min(value + 1, TOUR_STEPS.length - 1));
      } else if (event.key === "ArrowLeft") {
        setIndex((value) => Math.max(value - 1, 0));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  const isLast = index === TOUR_STEPS.length - 1;
  const spotlight = rect !== null;

  let positionStyle: CSSProperties | undefined;
  if (spotlight) {
    const margin = 16;
    const width = Math.min(360, Math.max(window.innerWidth - margin * 2, 240));
    const center = rect.left + rect.width / 2;
    const left = Math.min(
      Math.max(center - width / 2, margin),
      Math.max(window.innerWidth - width - margin, margin),
    );
    let top = (window.innerHeight - 240) / 2;
    if (rect.top + rect.height + margin + 240 <= window.innerHeight) {
      top = rect.top + rect.height + margin;
    } else if (rect.top - margin - 240 >= 0) {
      top = rect.top - margin - 240;
    }
    positionStyle = {
      left,
      top: Math.max(top, margin),
      width,
    };
  }

  return (
    <div className="fixed inset-0 z-[110]">
      {spotlight ? (
        <>
          <div className="fixed inset-0 z-[110] cursor-default" aria-hidden="true" />
          <div
            aria-hidden="true"
            className="pointer-events-none fixed z-[111] rounded-2xl border-2 border-accent transition-all duration-200"
            style={{
              top: rect.top - 6,
              left: rect.left - 6,
              width: rect.width + 12,
              height: rect.height + 12,
              boxShadow:
                "0 0 0 9999px rgba(0, 0, 0, 0.78), 0 0 28px rgba(59, 130, 246, 0.35)",
            }}
          />
        </>
      ) : (
        <div className="fixed inset-0 z-[110] bg-black/80 backdrop-blur-sm" />
      )}

      <section
        role="dialog"
        aria-modal="true"
        aria-label="Interactive guided tour"
        data-tour-active-step={step.id}
        className={
          spotlight
            ? "fixed z-[112] max-h-[85vh] animate-fade-in overflow-y-auto rounded-2xl border border-accent/40 bg-black p-4 shadow-2xl"
            : "fixed left-1/2 top-1/2 z-[112] max-h-[88vh] w-[min(23rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 animate-slide-up overflow-y-auto rounded-3xl border border-line bg-black p-5 shadow-2xl"
        }
        style={positionStyle}
      >
        <header className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-[0.2em] text-accent">
            Step {index + 1} of {TOUR_STEPS.length}
          </span>
          <button
            type="button"
            className="icon-button h-8 w-8"
            aria-label="Close guided tour"
            onClick={onClose}
          >
            <XIcon className="h-3.5 w-3.5" />
          </button>
        </header>

        {!spotlight && (
          <div className="mt-3">
            <TourIllustration kind={step.illustration} />
          </div>
        )}

        <h2 className="mt-3 text-base font-semibold tracking-tight">
          {step.title}
        </h2>
        <p className="mt-1.5 text-xs leading-relaxed text-white/55">
          {step.description}
        </p>

        <div className="mt-4 flex items-center gap-1.5" aria-hidden="true">
          {TOUR_STEPS.map((entry, entryIndex) => (
            <span
              key={entry.id}
              className={`h-1.5 rounded-full transition-all ${
                entryIndex === index
                  ? "w-5 bg-accent"
                  : entryIndex < index
                    ? "w-1.5 bg-accent/50"
                    : "w-1.5 bg-white/15"
              }`}
            />
          ))}
        </div>

        <footer className="mt-4 flex items-center justify-between gap-2">
          <button
            type="button"
            className="text-[11px] font-medium text-white/40 underline-offset-2 transition hover:text-white/70 hover:underline"
            onClick={onClose}
          >
            Skip tour
          </button>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="icon-button h-9 w-9"
              aria-label="Previous tour step"
              disabled={index === 0}
              onClick={() => setIndex((value) => Math.max(value - 1, 0))}
            >
              <ChevronLeftIcon className="h-4 w-4" />
            </button>
            {isLast ? (
              <button
                type="button"
                className="btn-primary px-4 py-2 text-xs"
                onClick={onClose}
              >
                Done
              </button>
            ) : (
              <button
                type="button"
                className="btn-primary px-3 py-2 text-xs"
                onClick={() =>
                  setIndex((value) => Math.min(value + 1, TOUR_STEPS.length - 1))
                }
              >
                Next
                <ChevronRightIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  );
}

export function OnboardingProvider({ children }: { children: ReactNode }) {
  const { openAuthModal } = useAuth();
  const [welcomeOpen, setWelcomeOpen] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);

  useEffect(() => {
    let welcomed = false;
    try {
      welcomed = Boolean(window.localStorage.getItem(WELCOMED_STORAGE_KEY));
    } catch {
      welcomed = false;
    }
    if (!welcomed) setWelcomeOpen(true);
  }, []);

  const dismissWelcome = useCallback(() => {
    markWelcomed();
    setWelcomeOpen(false);
  }, []);

  const startTour = useCallback(() => {
    markWelcomed();
    setWelcomeOpen(false);
    setTourOpen(true);
  }, []);

  const closeTour = useCallback(() => setTourOpen(false), []);

  const handleSignIn = useCallback(() => {
    dismissWelcome();
    openAuthModal();
  }, [dismissWelcome, openAuthModal]);

  const value = useMemo<OnboardingContextValue>(
    () => ({ welcomeOpen, tourOpen, startTour, closeTour }),
    [closeTour, startTour, tourOpen, welcomeOpen],
  );

  return (
    <OnboardingContext.Provider value={value}>
      {children}
      {welcomeOpen && (
        <WelcomeScreen
          onStartTour={startTour}
          onSignIn={handleSignIn}
          onJumpIn={dismissWelcome}
        />
      )}
      <GuidedTour open={tourOpen} onClose={closeTour} />
    </OnboardingContext.Provider>
  );
}
