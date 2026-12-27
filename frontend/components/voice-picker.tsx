"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { CheckIcon, SparklesIcon, XIcon } from "@/components/icons";
import { HorizontalScrollStrip } from "@/components/horizontal-scroll-strip";
import { KittenAutoRetryToggle } from "@/components/kitten-auto-retry-toggle";
import { KittenLocalPackCard } from "@/components/kitten-local-pack";
import { Toggle } from "@/components/toggle";
import { VoiceAvatar } from "@/components/voice-avatar";
import {
  getKittenStatus,
  previewKittenVoice,
  refreshKittenForceOverride,
  setKittenForceOverride,
  subscribeKittenTts,
} from "@/lib/kitten-tts";
import {
  LOCAL_WASM_MOBILE_NOTE,
  describeLocalTtsBadge,
  getLocalTtsStatus,
  getLocalWasmOptIn,
  getPreferDeviceEngine,
  isCloudTtsReady,
  retryLocalKokoro,
  setLocalWasmOptIn,
  setPreferDeviceEngine,
  subscribeLocalTts,
} from "@/lib/local-tts";
import { isMobileTtsDevice } from "@/lib/tts-device";
import { SHABERU_VOICE_CATALOG, normalizeVoiceGender } from "@/lib/voices";
import { isFemaleVoice } from "@/lib/voice-avatars";
import {
  createWebSpeechUtterance,
  isWebSpeechSupported,
  listDeviceVoices,
  listDeviceVoiceInfos,
  pickWebSpeechLocale,
  previewDeviceVoice,
  stopDeviceVoicePreview,
  subscribeVoicesChanged,
  getBrowserVoiceUri,
  setBrowserVoiceUri,
  type DeviceVoiceGender,
} from "@/lib/web-speech";
import {
  ensureNeuralOnlyPersisted,
  setNeuralOnlyPreference,
} from "@/lib/neural-only";
import {
  clearTtsAudioCache,
  getTtsAudioCacheSize,
} from "@/lib/tts-audio-cache";
import type { VoicePreset } from "@/lib/types";

const MOBILE_BREAKPOINT = 640;
// Desktop popover width. The panel itself uses `w-[min(92vw,440px)]`; this
// constant only feeds the viewport-clamp math (92vw never exceeds 440px at or
// above the 640px mobile breakpoint, so 440 is the effective desktop width).
const POPOVER_WIDTH = 440;
const VIEWPORT_MARGIN = 8;
const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

type GenderFilter = "all" | "female" | "male";

/**
 * Honest background-playback note (exact wording, Batch 13): media playback
 * survives screen-off and app switching; only swiping the app away stops it.
 */
export const BACKGROUND_PLAYBACK_NOTE =
  "Screen off and app switching stay active via media playback. Swiping the app closed from Recents stops any web app. On Android/HiOS phones, set browser Battery to Unrestricted / Allow background activity.";

/** Gender filter for the Browser TTS (Device Voices) section. */
type DeviceGenderFilter = "all" | DeviceVoiceGender;

/**
 * Device voice list, read synchronously from `speechSynthesis.getVoices()`
 * on mount and refreshed whenever the browser fires `voiceschanged` (Chrome
 * populates the list only after that event).
 */
function useDeviceVoices(): SpeechSynthesisVoice[] {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  useEffect(() => {
    setVoices(listDeviceVoices());
    return subscribeVoicesChanged(() => {
      setVoices(listDeviceVoices());
    });
  }, []);
  return voices;
}

/** Single shared preview utterance so a new preview cancels the previous one. */
let previewUtterance: SpeechSynthesisUtterance | null = null;

function previewVoice(voice: VoicePreset): void {
  if (typeof window === "undefined" || !isWebSpeechSupported()) return;
  try {
    window.speechSynthesis.cancel();
    const locales = voice.web_speech_locales?.length
      ? voice.web_speech_locales
      : [voice.language];
    const pick = pickWebSpeechLocale(
      locales,
      undefined,
      normalizeVoiceGender(voice.gender),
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

function useLocalTtsStatus() {
  return useSyncExternalStore(
    subscribeLocalTts,
    getLocalTtsStatus,
    getLocalTtsStatus,
  );
}

function useKittenStatus() {
  return useSyncExternalStore(
    subscribeKittenTts,
    getKittenStatus,
    getKittenStatus,
  );
}

/** Audition a KittenTTS catalog voice through the local pack engine. */
function previewKittenPresetVoice(voice: VoicePreset): void {
  void previewKittenVoice(voice.voice_id).catch(() => {
    // Preview failures are silent: the engine may have been torn down right
    // before the tap; the pack card surfaces any real problem.
  });
}

/**
 * "Browser TTS (Device Voices)" section: every voice the device actually
 * exposes through `window.speechSynthesis.getVoices()`, grouped by
 * Language/Accent and Gender, with a subtle Offline/Network indicator and a
 * working ▶ Preview on every row. Selecting a row persists the exact
 * `voiceURI` (`shaberu_browser_voice_uri`) and playback honors it — a chosen
 * device voice is never silently substituted.
 */
function DeviceVoicesSection({
  mobile,
}: {
  mobile: boolean;
}) {
  const deviceVoices = useDeviceVoices();
  const [language, setLanguage] = useState<string>("all");
  const [gender, setGender] = useState<DeviceGenderFilter>("all");
  const [selectedUri, setSelectedUri] = useState<string | null>(null);

  useEffect(() => {
    setSelectedUri(getBrowserVoiceUri());
    return () => stopDeviceVoicePreview();
  }, []);

  const infos = useMemo(
    () => listDeviceVoiceInfos(deviceVoices),
    [deviceVoices],
  );
  const languageLabels = useMemo(() => {
    const seen: string[] = [];
    for (const info of infos) {
      if (info.languageLabel && !seen.includes(info.languageLabel)) {
        seen.push(info.languageLabel);
      }
    }
    seen.sort((left, right) => left.localeCompare(right));
    return seen;
  }, [infos]);

  const filtered = useMemo(
    () =>
      infos.filter((info) => {
        if (language !== "all" && info.languageLabel !== language) return false;
        if (gender !== "all" && info.gender !== gender) return false;
        return true;
      }),
    [infos, language, gender],
  );

  const chooseDeviceVoice = (voiceURI: string) => {
    setBrowserVoiceUri(voiceURI);
    setSelectedUri(voiceURI);
  };

  const genderPills: Array<{ id: DeviceGenderFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "female", label: "Female" },
    { id: "male", label: "Male" },
    { id: "device", label: "Device/Other" },
  ];

  return (
    <section
      data-device-voices-section
      aria-label="Browser TTS (Device Voices)"
      className="flex flex-col gap-1.5"
    >
      <h3 className="font-title text-[11px] font-semibold uppercase tracking-wide text-white/55">
        Browser TTS (Device Voices)
      </h3>
      <p className="font-label text-[9px] leading-snug text-white/40">
        Voices installed on this device. Pick one and playback keeps using
        exactly that voice.
      </p>
      <div
        className="flex flex-wrap gap-1"
        role="group"
        aria-label="Filter device voices by gender"
      >
        {genderPills.map((pill) => {
          const active = gender === pill.id;
          return (
            <button
              key={pill.id}
              type="button"
              aria-pressed={active}
              onClick={() => setGender(pill.id)}
              className={`rounded-full px-2.5 py-0.5 font-label text-[9px] transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                active
                  ? "bg-accent"
                  : "border border-line text-white/60 hover:text-white"
              }`}
            >
              {pill.label}
            </button>
          );
        })}
      </div>
      {languageLabels.length > 1 && (
        <HorizontalScrollStrip
          ariaLabel="Filter device voices by language or accent"
          className="pb-0.5"
        >
          {["all", ...languageLabels].map((value) => {
            const active = language === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => setLanguage(value)}
                className={`shrink-0 rounded-full px-2.5 py-0.5 font-label text-[9px] transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                  active
                    ? "bg-accent"
                    : "border border-line text-white/60 hover:text-white"
                }`}
              >
                {value === "all" ? "All languages" : value}
              </button>
            );
          })}
        </HorizontalScrollStrip>
      )}
      {filtered.length === 0 ? (
        <p className="py-2 text-center font-label text-[9px] text-white/40">
          {isWebSpeechSupported()
            ? "No device voices match these filters."
            : "This browser does not expose Web Speech voices."}
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {filtered.map((info) => {
            const active = selectedUri === info.voiceURI;
            return (
              <li
                key={info.voiceURI || info.name}
                className={`flex items-center gap-2 rounded-xl border p-1.5 transition-colors duration-state-change motion-reduce:transition-none ${
                  active
                    ? "border-accent bg-accent/10 ring-1 ring-accent"
                    : "border-line bg-surface-low hover:border-accent/50"
                }`}
              >
                <button
                  type="button"
                  onClick={() => chooseDeviceVoice(info.voiceURI)}
                  aria-pressed={active}
                  className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg text-left ${FOCUS_RING}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-title text-[11px] font-semibold text-white">
                        {info.name}
                      </span>
                      <span
                        title={
                          info.localService
                            ? "Installed on this device — works offline"
                            : "Synthesized over the network by the browser"
                        }
                        className={`shrink-0 rounded-full border px-1.5 py-px font-mono text-[8px] uppercase tracking-wide ${
                          info.localService
                            ? "border-line bg-black/30 text-white/50"
                            : "border-ochre/40 bg-ochre/10 text-ochre"
                        }`}
                      >
                        {info.localService ? "Offline" : "Network"}
                      </span>
                    </span>
                    <span className="mt-0.5 block font-label text-[9px] leading-snug text-white/45">
                      {info.languageLabel} ·{" "}
                      {info.gender === "device"
                        ? "Device"
                        : info.gender === "female"
                          ? "Female"
                          : "Male"}
                    </span>
                  </span>
                  {active && (
                    <CheckIcon className="h-3.5 w-3.5 shrink-0 text-accent" />
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`Preview ${info.name}`}
                  title={`Preview ${info.name} (${info.languageLabel})`}
                  onClick={() => previewDeviceVoice(info.voice)}
                  className={`shrink-0 rounded-full border border-line px-1.5 py-0.5 text-[9px] text-white/55 transition hover:border-accent/60 hover:text-accent motion-reduce:transition-none ${FOCUS_RING}`}
                >
                  ▶
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {mobile && (
        <p className="font-mono text-[9px] leading-snug text-white/40">
          {BACKGROUND_PLAYBACK_NOTE}
        </p>
      )}
    </section>
  );
}

interface VoicePickerPopoverProps {
  anchorRef: React.RefObject<HTMLElement | null>;
  selectedId: string;
  voices: VoicePreset[];
  onSelect: (voiceId: string) => void;
  onClose: () => void;
  preferDeviceEngine: boolean;
  onToggleDeviceEngine: () => void;
  localWasmOptIn: boolean;
  mobile: boolean;
  onToggleLocalWasm: () => void;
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
  preferDeviceEngine,
  onToggleDeviceEngine,
  localWasmOptIn,
  mobile,
  onToggleLocalWasm,
}: VoicePickerPopoverProps) {
  const [gender, setGender] = useState<GenderFilter>("all");
  const [category, setCategory] = useState<string>("all");
  const [placement, setPlacement] = useState<{ left: number; bottom: number } | null>(null);
  const [isMobile, setIsMobile] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [showEngineDetail, setShowEngineDetail] = useState(false);
  const [neuralOnly, setNeuralOnly] = useState(false);
  const [cacheBytes, setCacheBytes] = useState(0);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const ttsStatus = useLocalTtsStatus();
  const kittenStatus = useKittenStatus();

  useLayoutEffect(() => {
    setMounted(true);
    refreshKittenForceOverride();
    // Persist the pack-aware neural-only default the first time the picker
    // opens (an explicit earlier choice is never overwritten).
    setNeuralOnly(ensureNeuralOnlyPersisted());
  }, []);

  // Live size for the "Clear neural audio cache (X MB)" button.
  useEffect(() => {
    let active = true;
    const refresh = () => {
      getTtsAudioCacheSize()
        .then((bytes) => {
          if (active) setCacheBytes(bytes);
        })
        .catch(() => undefined);
    };
    refresh();
    return () => {
      active = false;
    };
  }, []);

  // Lazy voice visibility: neural voice cards only appear once their engine
  // is actually loaded/ready — an unloaded Kokoro or KittenTTS never shows a
  // playable card that would silently narrate through Browser TTS instead.
  const kittenPackReady =
    kittenStatus.state === "ready" && kittenStatus.packInstalled;
  const kokoroLoaded = ttsStatus.state === "ready" || isCloudTtsReady();

  const toggleNeuralOnly = (next: boolean) => {
    setNeuralOnly(next);
    setNeuralOnlyPreference(next);
  };

  const formatCacheSize = (bytes: number): string =>
    bytes >= 1024 * 1024
      ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
      : `${Math.round(bytes / 1024)} KB`;

  const selectedVoice =
    voices.find((voice) => voice.id === selectedId) ?? null;
  const engineBadge = describeLocalTtsBadge(ttsStatus, {
    preferDeviceEngine,
    deviceVoice: selectedVoice?.engine === "web-speech",
    localWasmOptIn: mobile ? false : localWasmOptIn,
    mobile,
    kittenVoice: selectedVoice?.engine === "kitten",
    kittenStatus,
  });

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
        // Hide neural cards whose engine is not loaded/ready: selecting them
        // must never silently narrate through a random Browser TTS voice.
        if (voice.engine === "kitten" && !kittenPackReady) return false;
        if (voice.engine === "kokoro" && !kokoroLoaded) return false;
        return true;
      }),
    [voices, gender, category, kittenPackReady, kokoroLoaded],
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

  const engineDetailText =
    engineBadge.kind === "loading" && engineBadge.loadingText
      ? engineBadge.loadingText
      : engineBadge.detail;
  const showEngineDetailLine =
    showEngineDetail ||
    engineBadge.kind === "loading" ||
    engineBadge.kind === "fallback";
  const badgeToneClass =
    engineBadge.kind === "active"
      ? "border-accent/40 bg-accent/10 text-accent"
      : engineBadge.kind === "loading"
        ? "border-accent/30 bg-accent/5 text-white/75"
        : engineBadge.kind === "fallback"
          ? "border-ochre/40 bg-ochre/10 text-ochre"
          : "border-line bg-surface-low text-white/65";
  const badgeDotClass =
    engineBadge.kind === "active"
      ? "bg-accent"
      : engineBadge.kind === "loading"
        ? "bg-accent motion-safe:animate-pulse"
        : engineBadge.kind === "fallback"
          ? "bg-ochre"
          : "bg-white/35";

  const content = (
    <div className="flex min-h-0 flex-col">
      {/* Slim single-line pinned header: title + engine badge + close. Only
          this row is `shrink-0`; the entire rest of the picker lives inside
          one unified scrollable body so mouse-wheel and touch always reach
          the last voice card (1440×900 laptop and 390×844 phone). */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-accent/40 bg-accent/10 text-accent">
            <SparklesIcon className="h-3 w-3" />
          </span>
          <h2 className="shrink-0 font-title text-[13px] font-semibold text-white">
            Choose a voice
          </h2>
          <button
            type="button"
            onClick={() => setShowEngineDetail((value) => !value)}
            aria-expanded={showEngineDetail}
            aria-label={`${engineBadge.label}${
              engineBadge.reason ? `: ${engineBadge.reason}` : ""
            }`}
            title={engineBadge.detail}
            data-engine-badge={engineBadge.kind}
            className={`inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[9px] leading-none transition-colors duration-state-change motion-reduce:transition-none ${badgeToneClass} ${FOCUS_RING}`}
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${badgeDotClass}`}
              aria-hidden="true"
            />
            <span className="truncate">{engineBadge.label}</span>
          </button>
        </div>
        <button
          type="button"
          className="icon-button h-7 w-7 shrink-0"
          aria-label="Close voice picker"
          onClick={onClose}
        >
          <XIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* One unified scrollable body: engine detail, settings, banners,
          pack card, filters, voice grid, device voices, and cache tools. */}
      <div
        data-voice-picker-body
        className="hide-scrollbar flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain touch-pan-y px-3.5 py-2.5"
      >
        {showEngineDetailLine && (
          <p
            role={engineBadge.kind === "fallback" ? "alert" : "status"}
            className={`rounded-lg border border-line bg-surface-low px-2.5 py-1.5 font-mono text-[9px] leading-snug ${
              engineBadge.kind === "fallback" ? "text-ochre" : "text-white/55"
            }`}
            title={engineDetailText}
          >
            {engineDetailText}
          </p>
        )}

        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <Toggle
            checked={preferDeviceEngine}
            onChange={() => onToggleDeviceEngine()}
            aria-label="Fast Native Voice"
            label="Fast Native Voice"
            hint="Explicit browser TTS opt-in — off by default"
          />
        </div>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <Toggle
            checked={mobile ? false : localWasmOptIn}
            disabled={mobile}
            onChange={() => onToggleLocalWasm()}
            aria-label="Local WASM Voice"
            label="Local WASM Voice"
            hint={
              mobile
                ? undefined
                : "Desktop opt-in: in-browser Kokoro-82M (~90 MB)"
            }
          />
          {mobile && (
            <p className="mt-1 font-mono text-[9px] leading-snug text-white/45">
              {LOCAL_WASM_MOBILE_NOTE}
            </p>
          )}
        </div>
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <Toggle
            checked={neuralOnly}
            onChange={(next) => toggleNeuralOnly(next)}
            aria-label="Neural voices only (no browser fallback)"
            label="Neural voices only (no browser fallback)"
            hint="Pause and buffer instead of swapping in Browser TTS"
          />
          <p
            data-background-playback-note
            className="mt-1 font-mono text-[9px] leading-snug text-white/45"
          >
            {BACKGROUND_PLAYBACK_NOTE}
          </p>
        </div>
        {/* Slow-device / session-breaker fallback banner: when KittenTTS was
            flagged slow or tripped, offer "Use KittenTTS Anyway" instead of
            locking the engine out until a manual retry. */}
        {(kittenStatus.tripped ||
          kittenStatus.state === "error" ||
          (kittenStatus.forceOverride &&
            (kittenStatus.rtf ?? 0) > 1.35)) && (
          <div
            data-kitten-fallback-banner
            className="rounded-xl border border-ochre/40 bg-ochre/10 px-3 py-2"
          >
            <p
              role="status"
              className="font-mono text-[9px] leading-snug text-ochre"
            >
              {kittenStatus.forceOverride
                ? "KittenTTS is forced on despite slow speed — playback pauses gracefully instead of switching to Browser TTS."
                : kittenStatus.fallbackReason ??
                  kittenStatus.error ??
                  "KittenTTS was paused on this device."}
            </p>
            <button
              type="button"
              aria-pressed={kittenStatus.forceOverride}
              data-kitten-force-toggle
              onClick={() =>
                setKittenForceOverride(!kittenStatus.forceOverride)
              }
              className={`mt-1.5 inline-flex min-h-8 items-center gap-1 rounded-full border border-ochre/50 px-2.5 py-1 font-label text-[10px] font-semibold text-ochre transition hover:bg-ochre/10 motion-reduce:transition-none ${FOCUS_RING}`}
            >
              {kittenStatus.forceOverride
                ? "Turn off KittenTTS Anyway"
                : "Use KittenTTS Anyway"}
            </button>
          </div>
        )}
        {/* Session circuit-breaker: a local Kokoro timeout pauses the neural
            engine for the rest of the session so playback never re-pays the
            (e.g. 18s) stall on every sentence. One tap opts back in. */}
        {ttsStatus.localTripped && localWasmOptIn && !mobile && (
          <div className="rounded-xl border border-ochre/40 bg-ochre/10 px-3 py-2">
            <p
              role="status"
              className="font-mono text-[9px] leading-snug text-ochre"
            >
              Local neural paused after a synthesis timeout — Browser TTS is
              narrating for the rest of this session.
            </p>
            <button
              type="button"
              onClick={() => retryLocalKokoro()}
              className={`mt-1.5 inline-flex min-h-8 items-center gap-1 rounded-full border border-ochre/50 px-2.5 py-1 font-label text-[10px] font-semibold text-ochre transition hover:bg-ochre/10 motion-reduce:transition-none ${FOCUS_RING}`}
            >
              Retry Neural
            </button>
          </div>
        )}
        {/* Optional ~25 MB KittenTTS 0.8 Nano local pack: one-time download,
            preferred male/female voices, retry/remove lifecycle. Auto-expands
            once per device; always reachable from this row. */}
        <KittenLocalPackCard
          selectedVoiceId={selectedId}
          onSelectVoice={onSelect}
        />
        <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
          <KittenAutoRetryToggle />
        </div>
        {/* Compact lazy-load card: Kokoro-82M cards stay hidden until the
            desktop WASM engine (or Cloud Neural) is actually loaded, so a
            Kokoro voice can never silently narrate through Browser TTS. */}
        {!kokoroLoaded && (
          <div
            data-kokoro-not-loaded
            className="rounded-xl border border-line bg-surface-low px-3 py-2"
          >
            <p className="font-title text-[11px] font-semibold text-white">
              Kokoro-82M (Desktop WASM) · Not loaded
            </p>
            <p className="mt-0.5 font-label text-[9px] leading-snug text-white/45">
              {mobile
                ? "Desktop-only ~90 MB neural engine — Browser TTS or the local KittenTTS pack narrate on this device."
                : "In-browser Kokoro-82M (~90 MB, desktop only). Load it to unlock the Kokoro voice cards below."}
            </p>
            {!mobile && (
              <button
                type="button"
                onClick={() => onToggleLocalWasm()}
                className={`mt-1.5 inline-flex min-h-8 items-center rounded-full bg-accent px-2.5 py-1 font-label text-[10px] font-semibold transition hover:opacity-90 motion-reduce:transition-none ${FOCUS_RING}`}
              >
                Load &amp; Enable
              </button>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by voice">
          {genderPills.map((pill) => {
            const active = gender === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                onClick={() => setGender(pill.id)}
                className={`rounded-full px-3 py-1 font-label text-label-sm transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                  active
                    ? "bg-accent"
                    : "border border-line text-white/60 hover:text-white"
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
        <HorizontalScrollStrip
          ariaLabel="Filter by language or accent"
          className="pb-0.5"
        >
          {["all", ...categories].map((value) => {
            const active = category === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => setCategory(value)}
                className={`shrink-0 rounded-full px-3 py-1 font-label text-label-sm transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                  active
                    ? "bg-accent"
                    : "border border-line text-white/60 hover:text-white"
                }`}
              >
                {value === "all" ? "All accents" : value}
              </button>
            );
          })}
        </HorizontalScrollStrip>

        <div className="grid grid-cols-1 content-start gap-1.5 sm:grid-cols-2">
        {filtered.map((voice) => {
          const active = voice.id === selectedId;
          const kittenVoice = voice.engine === "kitten";
          // Device-only voices (Cantonese zh-HK, Indian English en-IN, and any
          // locale without in-browser Kokoro G2P) are narrated by the browser's
          // Web Speech engine — say so honestly on the card. Japanese/Mandarin/
          // Hindi do have local Kokoro G2P, so they stay Kokoro-badged.
          // KittenTTS voices get their own honest chip (local pack engine).
          const deviceOnly =
            !kittenVoice &&
            (voice.engine === "web-speech" ||
              voice.kokoro_support === "device");
          return (
            <div
              key={voice.id}
              className={`relative flex items-center gap-2 rounded-xl border p-2 transition-colors duration-state-change motion-reduce:transition-none ${
                active
                  ? "border-accent bg-accent/10 ring-1 ring-accent"
                  : "border-line bg-surface-low hover:border-accent/50"
              }`}
            >
              <button
                type="button"
                onClick={() => onSelect(voice.id)}
                aria-pressed={active}
                className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg text-left ${FOCUS_RING}`}
              >
                <VoiceAvatar voice={voice} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="font-title text-[12px] font-semibold text-white">
                      {voice.name}
                    </span>
                    {deviceOnly && (
                      <span className="shrink-0 rounded-full border border-ochre/40 bg-ochre/10 px-1.5 py-px font-mono text-[8px] uppercase tracking-wide text-ochre">
                        Browser TTS
                      </span>
                    )}
                    {kittenVoice && (
                      <span
                        title={`KittenTTS 0.8 Nano local pack (~25 MB, Apache-2.0, English only)${
                          kittenStatus.state === "ready"
                            ? ""
                            : " — not installed yet"
                        }`}
                        className="shrink-0 rounded-full border border-accent/40 bg-accent/10 px-1.5 py-px font-mono text-[8px] uppercase tracking-wide text-accent"
                      >
                        KittenTTS
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block font-label text-[9px] leading-snug text-white/45">
                    {isFemaleVoice(voice) ? "Female" : "Male"} ·{" "}
                    {voice.category || voice.language}
                  </span>
                </span>
                {active && (
                  <CheckIcon className="h-3.5 w-3.5 shrink-0 text-accent" />
                )}
              </button>
              {kittenVoice ? (
                // KittenTTS previews audition the real local engine; until
                // the pack is installed there is nothing honest to play, so
                // the button says why instead of faking a Web Speech voice.
                <button
                  type="button"
                  aria-label={`Preview ${voice.name}`}
                  title={
                    kittenStatus.state === "ready"
                      ? `Preview ${voice.name} (local KittenTTS engine)`
                      : "Install the local pack (Local Neural Pack) to preview"
                  }
                  disabled={kittenStatus.state !== "ready"}
                  onClick={() => previewKittenPresetVoice(voice)}
                  className={`shrink-0 rounded-full border border-line px-1.5 py-0.5 text-[9px] text-white/55 transition hover:border-accent/60 hover:text-accent motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-line disabled:hover:text-white/55 ${FOCUS_RING}`}
                >
                  ▶
                </button>
              ) : (
                <button
                  type="button"
                  aria-label={`Preview ${voice.name}`}
                  title={`Preview ${voice.name}`}
                  onClick={() => previewVoice(voice)}
                  className={`shrink-0 rounded-full border border-line px-1.5 py-0.5 text-[9px] text-white/55 transition hover:border-accent/60 hover:text-accent motion-reduce:transition-none ${FOCUS_RING}`}
                >
                  ▶
                </button>
              )}
            </div>
          );
        })}
        {filtered.length === 0 && (
          <p className="col-span-full py-5 text-center text-xs text-white/45">
            No voices match these filters.
          </p>
        )}
        </div>

        {/* Browser TTS (Device Voices): real getVoices() list, language/
            accent + gender filters, Offline/Network badge, per-row preview,
            and the persisted exact voiceURI choice. */}
        <DeviceVoicesSection mobile={isMobile} />

        {/* Speed-agnostic neural audio cache tools. */}
        <button
          type="button"
          data-clear-tts-cache
          onClick={() => {
            void clearTtsAudioCache().then(() => {
              getTtsAudioCacheSize()
                .then(setCacheBytes)
                .catch(() => undefined);
            });
          }}
          className={`self-start rounded-full border border-line px-2.5 py-1 font-label text-[10px] text-white/55 transition hover:border-ochre/50 hover:text-ochre motion-reduce:transition-none ${FOCUS_RING}`}
        >
          Clear neural audio cache ({formatCacheSize(cacheBytes)})
        </button>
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
          className="absolute inset-x-0 bottom-0 mx-auto flex max-h-[min(82dvh,700px)] w-full flex-col overflow-hidden rounded-t-3xl border border-line bg-black"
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
      className="fixed z-[80] hidden w-[min(92vw,440px)] max-h-[min(82dvh,700px)] flex-col overflow-hidden rounded-2xl border border-line bg-black shadow-dock lg:flex"
      style={{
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
  const [preferDeviceEngine, setPreferDeviceEngineState] = useState(false);
  const [localWasmOptIn, setLocalWasmOptInState] = useState(false);
  const [mobileDevice, setMobileDevice] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const ttsStatus = useLocalTtsStatus();
  const kittenStatus = useKittenStatus();
  const selected =
    voices.find((voice) => voice.id === selectedId) ?? voices[0];

  useLayoutEffect(() => {
    setPreferDeviceEngineState(getPreferDeviceEngine());
    const mobile = isMobileTtsDevice();
    setMobileDevice(mobile);
    setLocalWasmOptInState(!mobile && getLocalWasmOptIn());
  }, []);

  const toggleDeviceEngine = () => {
    const next = !preferDeviceEngine;
    setPreferDeviceEngineState(next);
    setPreferDeviceEngine(next);
  };

  const toggleLocalWasm = () => {
    if (mobileDevice) return;
    const next = !localWasmOptIn;
    setLocalWasmOptInState(next);
    setLocalWasmOptIn(next);
  };

  const choose = (voiceId: string) => {
    onSelect(voiceId);
    setOpen(false);
  };

  const engineBadge = describeLocalTtsBadge(ttsStatus, {
    preferDeviceEngine,
    deviceVoice: selected?.engine === "web-speech",
    localWasmOptIn: mobileDevice ? false : localWasmOptIn,
    mobile: mobileDevice,
    kittenVoice: selected?.engine === "kitten",
    kittenStatus,
  });
  const triggerStatusText =
    engineBadge.kind === "loading" && engineBadge.loadingText
      ? engineBadge.loadingText
      : engineBadge.kind === "fallback" && engineBadge.reason
        ? `${engineBadge.label}: ${engineBadge.reason}`
        : engineBadge.label;
  const triggerLabel = `Voice: ${selected?.name ?? "choose voice"} — ${triggerStatusText}`;

  return (
    <div className={`relative inline-flex items-center gap-2 ${className}`.trim()}>
      <button
        ref={buttonRef}
        type="button"
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={`relative flex h-9 w-9 min-w-9 min-h-9 max-w-9 max-h-9 shrink-0 items-center justify-center overflow-hidden rounded-full border border-line bg-surface-low p-0 text-white/80 transition hover:border-accent/60 hover:text-accent motion-reduce:transition-none ${FOCUS_RING}`}
      >
        {selected && <VoiceAvatar voice={selected} />}
        {engineBadge.kind === "loading" && (
          <span
            className="pointer-events-none absolute inset-x-1 bottom-0.5 h-0.5 overflow-hidden rounded-full bg-white/15"
            aria-hidden="true"
          >
            <span
              className="block h-full rounded-full bg-accent transition-[width] duration-300 motion-reduce:transition-none"
              style={{ width: `${engineBadge.percent ?? 0}%` }}
            />
          </span>
        )}
        {(engineBadge.kind === "loading" || engineBadge.kind === "fallback") && (
          <span
            className={`pointer-events-none absolute right-0.5 top-0.5 h-2 w-2 rounded-full border border-black ${
              engineBadge.kind === "fallback"
                ? "bg-ochre"
                : "bg-accent motion-safe:animate-pulse"
            }`}
            aria-hidden="true"
          />
        )}
      </button>
      {showName && selected && (
        <span
          className="hidden max-w-28 truncate font-label text-label-sm text-white/70 sm:inline"
          title={triggerLabel}
        >
          {engineBadge.kind === "loading" && engineBadge.loadingText
            ? engineBadge.loadingText
            : engineBadge.kind === "fallback"
              ? engineBadge.label
              : selected.name}
        </span>
      )}
      {open && (
        <VoicePickerPopover
          anchorRef={buttonRef}
          selectedId={selectedId}
          voices={voices}
          onSelect={choose}
          onClose={() => setOpen(false)}
          preferDeviceEngine={preferDeviceEngine}
          onToggleDeviceEngine={toggleDeviceEngine}
          localWasmOptIn={localWasmOptIn}
          mobile={mobileDevice}
          onToggleLocalWasm={toggleLocalWasm}
        />
      )}
    </div>
  );
}
