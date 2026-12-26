"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";

import { CheckIcon, DownloadIcon, SparklesIcon } from "@/components/icons";
import {
  KITTEN_ENGINE_LABEL_ACTIVE,
  describeKittenBadge,
  downloadKittenPack,
  getKittenStatus,
  getPreferredKittenVoice,
  hasSeenKittenSetup,
  markKittenSetupSeen,
  refreshKittenForceOverride,
  refreshKittenThreadPreference,
  removeKittenModel,
  retryKittenTts,
  setKittenForceOverride,
  setKittenThreadPreference,
  setPreferredKittenVoice,
  subscribeKittenTts,
} from "@/lib/kitten-tts";
import { KITTEN_THREAD_OPTIONS } from "@/lib/kitten-runtime";
import {
  KITTEN_PACK_SIZE_LABEL,
  KITTEN_VOICES,
  kittenPresetId,
  kittenVoicesByGender,
} from "@/lib/kitten-voices";
import type { VoiceGender } from "@/lib/voices";

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** Server-status line promised by the setup card (always true: on-device). */
const COST_COPY = "$0 server cost · works offline once downloaded";

function useKittenStatus() {
  return useSyncExternalStore(subscribeKittenTts, getKittenStatus, getKittenStatus);
}

interface KittenLocalPackCardProps {
  /** Currently selected Shaberu voice id (a `kitten-*` preset when active). */
  selectedVoiceId: string;
  /** Select a catalog voice (used by the voice chips). */
  onSelectVoice: (voiceId: string) => void;
}

/**
 * "Local Neural Voices Setup" card inside Choose a voice.
 *
 * Auto-expands once per device (first time the picker opens) for readers who
 * have not seen or skipped it; afterwards it stays reachable as a collapsible
 * row. Manages the whole KittenTTS 0.8 Nano pack lifecycle: one-time ~25 MB
 * download with live progress, preferred male/female voice picks, voice
 * preview/selection, per-session fallback reason + "Retry KittenTTS", and
 * "Remove Downloaded Model".
 */
export function KittenLocalPackCard({
  selectedVoiceId,
  onSelectVoice,
}: KittenLocalPackCardProps) {
  const kitten = useKittenStatus();
  const [expanded, setExpanded] = useState(false);
  const [autoExpanded, setAutoExpanded] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [preferredMale, setPreferredMale] = useState<string | null>(null);
  const [preferredFemale, setPreferredFemale] = useState<string | null>(null);

  useLayoutEffect(() => {
    // Once per device: auto-expand the setup card the first time the picker
    // opens, unless the reader already saw or skipped it.
    if (!hasSeenKittenSetup() && !kitten.packInstalled && kitten.state === "idle") {
      setExpanded(true);
      setAutoExpanded(true);
    }
    setPreferredMale(getPreferredKittenVoice("male"));
    setPreferredFemale(getPreferredKittenVoice("female"));
    refreshKittenThreadPreference();
    refreshKittenForceOverride();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A completed download counts as "seen" too: never auto-expand again.
  useEffect(() => {
    if (autoExpanded && kitten.state === "ready") {
      markKittenSetupSeen();
      setAutoExpanded(false);
    }
  }, [autoExpanded, kitten.state]);

  const badge = describeKittenBadge(kitten);
  const downloading = kitten.state === "downloading";
  const initializing = kitten.state === "initializing";
  const ready = kitten.state === "ready";
  const broken = kitten.tripped || kitten.state === "error";
  const percent =
    badge.percent !== null ? badge.percent : downloading ? 0 : null;

  const skipForNow = useCallback(() => {
    markKittenSetupSeen();
    setExpanded(false);
  }, []);

  const startDownload = useCallback(() => {
    markKittenSetupSeen();
    void downloadKittenPack();
  }, []);

  const remove = useCallback(async () => {
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setConfirmRemove(false);
    await removeKittenModel();
  }, [confirmRemove]);

  const choosePreferred = useCallback(
    (gender: VoiceGender, voiceId: string) => {
      setPreferredKittenVoice(gender, voiceId);
      if (gender === "male") setPreferredMale(voiceId);
      else setPreferredFemale(voiceId);
    },
    [],
  );

  const diagnostics = `RTF: ${
    kitten.rtf !== null ? `${kitten.rtf.toFixed(1)}x` : "—"
  } · Threads: ${kitten.threads ?? "—"} · SIMD: ${
    kitten.simd === null ? "—" : kitten.simd ? "on" : "off"
  } · Isolated: ${
    kitten.isolated === null ? "—" : kitten.isolated ? "yes" : "no"
  }`;

  const statusChip = (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-px font-mono text-[8px] uppercase tracking-wide ${
        badge.kind === "active"
          ? "border-accent/40 bg-accent/10 text-accent"
          : badge.kind === "loading"
            ? "border-accent/30 bg-accent/5 text-white/75"
            : badge.kind === "fallback"
              ? "border-ochre/40 bg-ochre/10 text-ochre"
              : "border-line bg-surface-low text-white/65"
      }`}
    >
      <span
        className={`h-1 w-1 rounded-full ${
          badge.kind === "active"
            ? "bg-accent"
            : badge.kind === "loading"
              ? "bg-accent motion-safe:animate-pulse"
              : badge.kind === "fallback"
                ? "bg-ochre"
                : "bg-white/35"
        }`}
        aria-hidden="true"
      />
      {badge.kind === "loading" && percent !== null
        ? `${percent}%`
        : badge.kind === "active"
          ? "Installed"
          : broken
            ? "Paused"
            : "Not installed"}
    </span>
  );

  return (
    <div className="rounded-xl border border-line bg-surface-low px-3 py-2">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className={`flex w-full items-center justify-between gap-2 text-left ${FOCUS_RING}`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <SparklesIcon className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate font-title text-[12px] font-semibold text-white">
            Local Neural Pack
          </span>
          <span className="hidden shrink-0 font-mono text-[9px] text-white/40 sm:inline">
            KittenTTS · {KITTEN_PACK_SIZE_LABEL}
          </span>
        </span>
        {statusChip}
      </button>

      {expanded && (
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="font-mono text-[8px] uppercase tracking-wide text-white/40">
              WASM threads
            </span>
            <div
              role="group"
              aria-label="KittenTTS WASM threads"
              className="inline-flex items-center gap-0.5 rounded-full border border-line bg-black/30 p-0.5"
            >
              {KITTEN_THREAD_OPTIONS.map((option) => {
                const active = kitten.threadPreference === option;
                return (
                  <button
                    key={String(option)}
                    type="button"
                    aria-pressed={active}
                    title={
                      option === "auto"
                        ? "Auto: use the device maximum (2 mobile / 4 desktop)"
                        : `Use ${option} WASM thread${option === 1 ? "" : "s"}`
                    }
                    onClick={() => setKittenThreadPreference(option)}
                    className={`min-h-6 rounded-full px-2 font-mono text-[9px] transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                      active
                        ? "bg-accent text-black"
                        : "text-white/55 hover:text-white"
                    }`}
                  >
                    {option === "auto" ? "Auto" : String(option)}
                  </button>
                );
              })}
            </div>
          </div>
          <p
            role="status"
            aria-live="polite"
            data-kitten-diagnostics
            className="font-mono text-[9px] leading-snug text-white/55"
          >
            {diagnostics}
          </p>
          {!ready && !broken && (downloading || initializing) && (
            <div className="flex flex-col gap-1.5">
              <p
                role="status"
                className="font-mono text-[9px] leading-snug text-white/70"
              >
                {initializing
                  ? "Warming up local neural voice..."
                  : `Downloading ${KITTEN_PACK_SIZE_LABEL}… ${percent ?? 0}%`}
              </p>
              <span
                className="h-1 overflow-hidden rounded-full bg-white/15"
                aria-hidden="true"
              >
                <span
                  className="block h-full rounded-full bg-accent transition-[width] duration-300 motion-reduce:transition-none"
                  style={{ width: `${percent ?? 0}%` }}
                />
              </span>
              <p className="font-label text-[9px] leading-snug text-white/45">
                One-time download, SHA-256 verified, cached on this device.
                {" "}{COST_COPY}.
              </p>
            </div>
          )}

          {!ready && !broken && !downloading && !initializing && (
            <div className="flex flex-col gap-2">
              <p className="font-label text-[10px] leading-snug text-white/60">
                KittenTTS 0.8 Nano — 8 Apache-2.0 neural voices (4 female, 4
                male), {KITTEN_PACK_SIZE_LABEL} one-time download. {COST_COPY}{" "}
                English only; other languages use Browser TTS.
              </p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={startDownload}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 font-label text-[11px] font-semibold transition hover:opacity-90 motion-reduce:transition-none ${FOCUS_RING}`}
                >
                  <DownloadIcon className="h-3 w-3" aria-hidden="true" />
                  Download &amp; Enable ({KITTEN_PACK_SIZE_LABEL})
                </button>
                <button
                  type="button"
                  onClick={skipForNow}
                  className={`inline-flex min-h-8 items-center rounded-full border border-line px-3 py-1.5 font-label text-[11px] text-white/60 transition hover:text-white motion-reduce:transition-none ${FOCUS_RING}`}
                >
                  Skip for now (use Browser TTS)
                </button>
              </div>
            </div>
          )}

          {broken && (
            <div className="flex flex-col gap-1.5">
              <p
                role="alert"
                className="font-mono text-[9px] leading-snug text-ochre"
              >
                {kitten.fallbackReason ?? kitten.error ?? "KittenTTS failed."}
              </p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => retryKittenTts()}
                  className={`inline-flex min-h-8 items-center rounded-full border border-ochre/50 px-2.5 py-1 font-label text-[10px] font-semibold text-ochre transition hover:bg-ochre/10 motion-reduce:transition-none ${FOCUS_RING}`}
                >
                  Retry KittenTTS
                </button>
                <button
                  type="button"
                  aria-pressed={kitten.forceOverride}
                  onClick={() => setKittenForceOverride(!kitten.forceOverride)}
                  className={`inline-flex min-h-8 items-center rounded-full border px-2.5 py-1 font-label text-[10px] font-semibold transition motion-reduce:transition-none ${FOCUS_RING} ${
                    kitten.forceOverride
                      ? "border-accent/60 bg-accent/15 text-accent"
                      : "border-line text-white/65 hover:border-accent/50 hover:text-white"
                  }`}
                >
                  Use KittenTTS Anyway
                </button>
                {!kitten.packInstalled && (
                  <button
                    type="button"
                    onClick={startDownload}
                    className={`inline-flex min-h-8 items-center rounded-full bg-accent px-2.5 py-1 font-label text-[10px] font-semibold transition hover:opacity-90 motion-reduce:transition-none ${FOCUS_RING}`}
                  >
                    Download &amp; Enable ({KITTEN_PACK_SIZE_LABEL})
                  </button>
                )}
              </div>
            </div>
          )}

          {ready && (
            <div className="flex flex-col gap-2">
              <p className="flex items-center gap-1.5 font-mono text-[9px] text-accent">
                <span
                  className="h-1.5 w-1.5 rounded-full bg-accent"
                  aria-hidden="true"
                />
                {KITTEN_ENGINE_LABEL_ACTIVE}
              </p>
              {kitten.nonEnglishReason && (
                <p className="font-label text-[9px] leading-snug text-white/45">
                  {kitten.nonEnglishReason}
                </p>
              )}

              {kitten.forceOverride && (
                <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-accent/40 bg-accent/10 px-2 py-1.5">
                  <p className="font-mono text-[9px] leading-snug text-accent">
                    KittenTTS forced on — pauses gracefully if the pre-buffer
                    runs dry.
                  </p>
                  <button
                    type="button"
                    aria-pressed={kitten.forceOverride}
                    onClick={() => setKittenForceOverride(false)}
                    className={`inline-flex min-h-7 items-center rounded-full border border-accent/50 px-2 py-0.5 font-label text-[9px] font-semibold text-accent transition hover:bg-accent/15 motion-reduce:transition-none ${FOCUS_RING}`}
                  >
                    Turn off override
                  </button>
                </div>
              )}
              {kitten.rtf !== null && kitten.rtf > 1.35 && (
                <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-ochre/40 bg-ochre/10 px-2 py-1.5">
                  <p className="font-mono text-[9px] leading-snug text-ochre">
                    Slower than real-time ({kitten.rtf.toFixed(1)}×). KittenTTS
                    can still be forced on.
                  </p>
                  <button
                    type="button"
                    aria-pressed={kitten.forceOverride}
                    onClick={() => setKittenForceOverride(!kitten.forceOverride)}
                    className={`inline-flex min-h-7 items-center rounded-full border border-ochre/50 px-2 py-0.5 font-label text-[9px] font-semibold text-ochre transition hover:bg-ochre/10 motion-reduce:transition-none ${FOCUS_RING}`}
                  >
                    Use KittenTTS Anyway
                  </button>
                </div>
              )}
              <div className="grid grid-cols-2 gap-1.5">
                {(["male", "female"] as const).map((gender) => (
                  <label
                    key={gender}
                    className="flex min-w-0 flex-col gap-0.5"
                  >
                    <span className="font-mono text-[8px] uppercase tracking-wide text-white/40">
                      Preferred {gender}
                    </span>
                    <select
                      value={
                        (gender === "male" ? preferredMale : preferredFemale) ??
                        ""
                      }
                      onChange={(event) =>
                        choosePreferred(gender, event.target.value)
                      }
                      className={`min-w-0 rounded-lg border border-line bg-black px-1.5 py-1 font-label text-[10px] text-white/80 ${FOCUS_RING}`}
                      aria-label={`Preferred ${gender} KittenTTS voice`}
                    >
                      <option value="">Any</option>
                      {kittenVoicesByGender(gender).map((voice) => (
                        <option key={voice.id} value={voice.id}>
                          {voice.id}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>

              <div
                className="grid grid-cols-2 gap-1"
                role="group"
                aria-label="KittenTTS voices"
              >
                {KITTEN_VOICES.map((voice) => {
                  const presetId = kittenPresetId(voice.id);
                  const active = selectedVoiceId === presetId;
                  return (
                    <button
                      key={voice.id}
                      type="button"
                      aria-pressed={active}
                      title={`${voice.blurb} — select to narrate with ${voice.id}`}
                      onClick={() => onSelectVoice(presetId)}
                      className={`flex min-w-0 items-center justify-between gap-1 rounded-lg border px-2 py-1 text-left transition-colors duration-state-change motion-reduce:transition-none ${FOCUS_RING} ${
                        active
                          ? "border-accent bg-accent/10"
                          : "border-line hover:border-accent/50"
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-title text-[11px] font-semibold text-white">
                          {voice.id}
                        </span>
                        <span className="block font-mono text-[8px] uppercase tracking-wide text-white/40">
                          {voice.gender === "female" ? "Female" : "Male"}
                        </span>
                      </span>
                      {active && (
                        <CheckIcon
                          className="h-3 w-3 shrink-0 text-accent"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={() => void remove()}
                onBlur={() => setConfirmRemove(false)}
                className={`self-start rounded-full border border-line px-2.5 py-1 font-label text-[10px] text-white/55 transition hover:border-ochre/50 hover:text-ochre motion-reduce:transition-none ${FOCUS_RING}`}
              >
                {confirmRemove
                  ? "Confirm remove (~25 MB deleted)"
                  : "Remove Downloaded Model"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
