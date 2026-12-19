"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { CheckIcon, SparklesIcon, XIcon } from "@/components/icons";
import { VoiceAvatar } from "@/components/voice-avatar";
import {
  getPreferDeviceEngine,
  setPreferDeviceEngine,
  terminateLocalTts,
} from "@/lib/local-tts";
import { SHABERU_VOICE_CATALOG } from "@/lib/voices";
import { isFemaleVoice } from "@/lib/voice-avatars";
import { createWebSpeechUtterance, isWebSpeechSupported, pickWebSpeechLocale } from "@/lib/web-speech";
import type { VoicePreset } from "@/lib/types";

const MOBILE_BREAKPOINT = 640;
const POPOVER_WIDTH = 328;
const VIEWPORT_MARGIN = 8;

type GenderFilter = "all" | "female" | "male";

/** Single shared preview utterance so a new preview cancels the previous one. */
let previewUtterance: SpeechSynthesisUtterance | null = null;

function previewVoice(voice: VoicePreset): void {
  if (typeof window === "undefined" || !isWebSpeechSupported()) return;
  try {
    window.speechSynthesis.cancel();
    const pick = pickWebSpeechLocale(
      voice.web_speech_locales?.length ? voice.web_speech_locales : [voice.language],
    );
    const utterance = createWebSpeechUtterance(
      `Hi, I'm ${voice.name}. This is how I sound.`,
      pick,
      1,
    );
    previewUtterance = utterance;
    utterance.onend = () => {
      if (previewUtterance === utterance) previewUtterance = null;
    };
    window.speechSynthesis.speak(utterance);
  } catch {
    previewUtterance = null;
  }
}

interface VoicePickerPopoverProps {
  anchorRef: React.RefObject<HTMLElement | null>;
  selectedId: string;
  voices: VoicePreset[];
  onSelect: (voiceId: string) => void;
  onClose: () => void;
}

/**
 * Anchored voice-picker panel. On desktop it floats directly above the trigger
 * button (auto-clamped to the viewport, never clipping off-screen); below
 * 640px it becomes a clean bottom sheet. Rendered in a portal so ancestor
 * transforms/backdrop filters can't trap its fixed positioning.
 */
function VoicePickerPopover({
  anchorRef,
  selectedId,
  voices,
  onSelect,
  onClose,
}: VoicePickerPopoverProps) {
  const [gender, setGender] = useState<GenderFilter>("all");
  const [category, setCategory] = useState<string>("all");
  const [deviceEngine, setDeviceEngine] = useState(false);
  const [placement, setPlacement] = useState<{ left: number; bottom: number } | null>(null);
  const [isMobile, setIsMobile] = useState(false);
  const [mounted, setMounted] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    setMounted(true);
    setDeviceEngine(getPreferDeviceEngine());
  }, []);

  const toggleDeviceEngine = () => {
    const next = !deviceEngine;
    setDeviceEngine(next);
    setPreferDeviceEngine(next);
    if (next) terminateLocalTts();
  };

  const categories = useMemo(() => {
    const seen: string[] = [];
    for (const voice of voices) {
      const value = voice.category || voice.language;
      if (value && !seen.includes(value)) seen.push(value);
    }
    return seen;
  }, [voices]);

  const filtered = useMemo(
    () =>
      voices.filter((voice) => {
        if (gender === "female" && !isFemaleVoice(voice)) return false;
        if (gender === "male" && isFemaleVoice(voice)) return false;
        if (category !== "all" && (voice.category || voice.language) !== category) {
          return false;
        }
        return true;
      }),
    [voices, gender, category],
  );

  // Measure the anchor and decide desktop popover vs. mobile sheet, then keep
  // the popover glued above the button across scroll/resize.
  const reposition = useCallback(() => {
    const mobile = window.innerWidth < MOBILE_BREAKPOINT;
    setIsMobile(mobile);
    if (mobile) {
      setPlacement(null);
      return;
    }
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const halfWidth = POPOVER_WIDTH / 2;
    const centerX = rect.left + rect.width / 2;
    const left = Math.min(
      Math.max(centerX - halfWidth, VIEWPORT_MARGIN),
      window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN,
    );
    // Sit just above the anchor, clamped so the panel never leaves the screen.
    const desiredBottom = window.innerHeight - rect.top + 10;
    const maxBottom = Math.max(
      VIEWPORT_MARGIN,
      window.innerHeight - VIEWPORT_MARGIN - 320,
    );
    setPlacement({ left, bottom: Math.min(desiredBottom, maxBottom) });
  }, [anchorRef]);

  useEffect(() => {
    reposition();
    const onScrollOrResize = () => reposition();
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [reposition]);

  // Dismiss on outside click and Escape.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const panel = panelRef.current;
      const anchor = anchorRef.current;
      const target = event.target as Node;
      if (panel && panel.contains(target)) return;
      if (anchor && anchor.contains(target)) return;
      onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [anchorRef, onClose]);

  if (!mounted) return null;

  const genderPills: Array<{ id: GenderFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "female", label: "Female" },
    { id: "male", label: "Male" },
  ];

  const content = (
    <div className="flex min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-accent/40 bg-accent/10 text-accent">
            <SparklesIcon className="h-3 w-3" />
          </span>
          <h2 className="font-title text-[13px] font-semibold text-white">Choose a voice</h2>
        </div>
        <button
          type="button"
          className="icon-button h-7 w-7"
          aria-label="Close voice picker"
          onClick={onClose}
        >
          <XIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex flex-col gap-2 px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface-low px-3 py-2">
          <span className="min-w-0">
            <span className="block text-[11px] font-semibold text-white/85">
              Fast Native Voice
            </span>
            <span className="block truncate text-[10px] text-white/45">
              Instant device speech, no model download
            </span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={deviceEngine}
            aria-label="Fast Native Voice"
            onClick={toggleDeviceEngine}
            className={`relative h-5 w-9 shrink-0 rounded-full border transition-colors ${
              deviceEngine
                ? "border-accent bg-accent"
                : "border-line bg-white/10"
            }`}
          >
            <span
              className={`absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                deviceEngine ? "translate-x-[1.05rem]" : "translate-x-0.5"
              }`}
            />
          </button>
        </div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by voice">
          {genderPills.map((pill) => {
            const active = gender === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                onClick={() => setGender(pill.id)}
                className={`rounded-full px-3 py-1 font-label text-label-sm transition-colors duration-state-change ${
                  active
                    ? "bg-accent text-white"
                    : "border border-line text-white/60 hover:text-white"
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
        <div
          className="hide-scrollbar flex gap-1.5 overflow-x-auto pb-0.5"
          role="group"
          aria-label="Filter by language or accent"
        >
          {["all", ...categories].map((value) => {
            const active = category === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => setCategory(value)}
                className={`shrink-0 rounded-full px-3 py-1 font-label text-label-sm transition-colors duration-state-change ${
                  active
                    ? "bg-accent text-white"
                    : "border border-line text-white/60 hover:text-white"
                }`}
              >
                {value === "all" ? "All accents" : value}
              </button>
            );
          })}
        </div>
      </div>

      <div className="hide-scrollbar grid min-h-0 flex-1 grid-cols-2 gap-1.5 overflow-y-auto px-3.5 pb-3.5 sm:grid-cols-3">
        {filtered.map((voice) => {
          const active = voice.id === selectedId;
          return (
            <div
              key={voice.id}
              className={`relative flex items-center gap-1.5 rounded-xl border p-1.5 transition-colors duration-state-change ${
                active
                  ? "border-accent bg-accent/10 ring-1 ring-accent"
                  : "border-line bg-surface-low hover:border-accent/50"
              }`}
            >
              <button
                type="button"
                onClick={() => onSelect(voice.id)}
                aria-pressed={active}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <VoiceAvatar voice={voice} />
                <span className="min-w-0">
                  <span className="block truncate font-title text-[12px] font-semibold text-white">
                    {voice.name}
                  </span>
                  <span className="block truncate font-label text-[9px] text-white/45">
                    {isFemaleVoice(voice) ? "Female" : "Male"} ·{" "}
                    {voice.category || voice.language}
                  </span>
                </span>
                {active && (
                  <CheckIcon className="ml-auto h-3.5 w-3.5 shrink-0 text-accent" />
                )}
              </button>
              <button
                type="button"
                aria-label={`Preview ${voice.name}`}
                title={`Preview ${voice.name}`}
                onClick={() => previewVoice(voice)}
                className="shrink-0 rounded-full border border-line px-1.5 py-0.5 text-[9px] text-white/55 transition hover:border-accent/60 hover:text-accent"
              >
                ▶
              </button>
            </div>
          );
        })}
        {filtered.length === 0 && (
          <p className="col-span-full py-5 text-center text-xs text-white/45">
            No voices match these filters.
          </p>
        )}
      </div>
    </div>
  );

  if (isMobile) {
    return createPortal(
      <div
        className="fixed inset-0 z-[80] lg:hidden"
        role="dialog"
        aria-modal="true"
        aria-label="Choose a voice"
      >
        <button
          type="button"
          aria-label="Close voice picker"
          className="absolute inset-0 bg-black/70"
          onClick={onClose}
        />
        <div
          ref={panelRef}
          className="absolute inset-x-0 bottom-0 mx-auto flex max-h-[80vh] w-full flex-col overflow-hidden rounded-t-3xl border border-line bg-black"
        >
          <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-white/20" aria-hidden="true" />
          {content}
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Choose a voice"
      className="fixed z-[80] hidden max-h-[24rem] flex-col overflow-hidden rounded-2xl border border-line bg-black shadow-dock lg:flex"
      style={{
        width: POPOVER_WIDTH,
        left: placement?.left ?? VIEWPORT_MARGIN,
        bottom: placement?.bottom ?? 96,
      }}
    >
      {content}
    </div>,
    document.body,
  );
}

interface VoicePickerProps {
  selectedId: string;
  onSelect: (voiceId: string) => void;
  /** Show the voice name beside the avatar (wide docks only). */
  showName?: boolean;
  className?: string;
  voices?: VoicePreset[];
}

/**
 * Circular voice-avatar trigger + anchored picker popover. Used inside the
 * reader's audio dock (left of the scrubber) and the mini-player. Selecting a
 * voice hot-swaps instantly through the playback provider — no reload.
 */
export function VoicePicker({
  selectedId,
  onSelect,
  showName = false,
  className = "",
  voices = SHABERU_VOICE_CATALOG,
}: VoicePickerProps) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const selected =
    voices.find((voice) => voice.id === selectedId) ?? voices[0];

  const choose = (voiceId: string) => {
    onSelect(voiceId);
    setOpen(false);
  };

  return (
    <div className={`relative inline-flex items-center gap-2 ${className}`.trim()}>
      <button
        ref={buttonRef}
        type="button"
        aria-label={`Voice: ${selected?.name ?? "choose voice"}`}
        title={`Voice: ${selected?.name ?? "choose voice"}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex h-9 w-9 min-w-9 min-h-9 max-w-9 max-h-9 shrink-0 items-center justify-center overflow-hidden rounded-full border border-line bg-surface-low p-0 text-white/80 transition hover:border-accent/60 hover:text-accent"
      >
        {selected && <VoiceAvatar voice={selected} />}
      </button>
      {showName && selected && (
        <span className="hidden max-w-24 truncate font-label text-label-sm text-white/70 sm:inline">
          {selected.name}
        </span>
      )}
      {open && (
        <VoicePickerPopover
          anchorRef={buttonRef}
          selectedId={selectedId}
          voices={voices}
          onSelect={choose}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
