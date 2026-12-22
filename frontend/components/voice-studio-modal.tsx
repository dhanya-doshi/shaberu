"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import {
  CheckIcon,
  MicIcon,
  PlayIcon,
  TrashIcon,
  UploadIcon,
  XIcon,
} from "@/components/icons";
import { HorizontalScrollStrip } from "@/components/horizontal-scroll-strip";
import { usePlayer } from "@/components/player-provider";
import { Toggle } from "@/components/toggle";
import {
  cloneVoice,
  deleteClonedVoice,
  errorMessage,
  getCloneStatus,
  listClonedVoices,
} from "@/lib/api";
import type {
  ClonedVoice,
  VoiceCloneStatus,
  VoicePreset,
  VoiceProfile,
} from "@/lib/types";

import { LANGUAGE_LABELS, VOICE_CATEGORIES, voiceLanguageLabel } from "@/lib/voices";

const CATEGORY_ORDER: string[] = [...VOICE_CATEGORIES];

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

function categoryOf(voice: VoicePreset): string {
  return voice.category ?? LANGUAGE_LABELS[voice.language] ?? voice.language;
}

export function VoiceStudioModal({
  open,
  voices,
  selectedId,
  autoDetect,
  onToggleAutoDetect,
  onClose,
  onSelect,
  onCloned,
}: {
  open: boolean;
  voices: VoicePreset[];
  selectedId: string;
  autoDetect: boolean;
  onToggleAutoDetect: (next: boolean) => void;
  onClose: () => void;
  onSelect: (voiceId: string) => void;
  onCloned: (profile: VoiceProfile) => void;
}) {
  const player = usePlayer();
  const [name, setName] = useState("");
  const [language, setLanguage] = useState("en");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cloned, setCloned] = useState<VoiceProfile | null>(null);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [cloneStatus, setCloneStatus] = useState<VoiceCloneStatus | null>(null);
  const [clonedList, setClonedList] = useState<ClonedVoice[]>([]);
  const [sampleUrl, setSampleUrl] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const sampleUrlRef = useRef<string | null>(null);

  // Track whether the backend cloning Space is configured. `null` means "still
  // loading / unknown"; we never assume it works.
  const cloneConfigured = cloneStatus?.configured === true;

  const groups = useMemo(() => {
    const buckets = new Map<string, VoicePreset[]>();
    for (const voice of voices) {
      const key = categoryOf(voice);
      const list = buckets.get(key) ?? [];
      list.push(voice);
      buckets.set(key, list);
    }
    const known = CATEGORY_ORDER.filter((key) => buckets.has(key));
    const extra = [...buckets.keys()]
      .filter((key) => !CATEGORY_ORDER.includes(key))
      .sort();
    return [...known, ...extra].map((key) => ({
      category: key,
      voices: buckets.get(key) ?? [],
    }));
  }, [voices]);

  const selectedCategory =
    activeCategory && groups.some((group) => group.category === activeCategory)
      ? activeCategory
      : groups[0]?.category ?? null;
  const visibleVoices =
    groups.find((group) => group.category === selectedCategory)?.voices ?? [];

  // Selecting a file also creates a local object URL so the user can audition
  // their reference clip even when the cloning Space is not configured. The
  // previous URL is always revoked to avoid leaking blobs.
  const selectSampleFile = useCallback((next: File | null) => {
    setFile(next);
    if (sampleUrlRef.current) {
      URL.revokeObjectURL(sampleUrlRef.current);
      sampleUrlRef.current = null;
    }
    if (next) {
      const url = URL.createObjectURL(next);
      sampleUrlRef.current = url;
      setSampleUrl(url);
    } else {
      setSampleUrl(null);
    }
  }, []);

  const refreshClonedList = useCallback(() => {
    listClonedVoices()
      .then(setClonedList)
      .catch(() => setClonedList([]));
  }, []);

  // Load the honest cloning status + any stored voices whenever the studio
  // opens. Both are best-effort: a failure leaves the Create button disabled
  // (never faking a working Space).
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    getCloneStatus()
      .then((status) => {
        if (!cancelled) setCloneStatus(status);
      })
      .catch(() => {
        if (!cancelled) setCloneStatus(null);
      });
    listClonedVoices()
      .then((rows) => {
        if (!cancelled) setClonedList(rows);
      })
      .catch(() => {
        if (!cancelled) setClonedList([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Revoke the local sample URL when the studio unmounts.
  useEffect(
    () => () => {
      if (sampleUrlRef.current) URL.revokeObjectURL(sampleUrlRef.current);
    },
    [],
  );

  if (!open) return null;

  const handleClone = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!file || !name.trim() || !cloneConfigured) return;
    setBusy(true);
    setError(null);
    setCloned(null);
    try {
      const profile = await cloneVoice(name.trim(), file, language);
      setCloned(profile);
      onCloned(profile);
      selectSampleFile(null);
      setName("");
      refreshClonedList();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteCloned = async (voice: ClonedVoice) => {
    setDeletingId(voice.id);
    setError(null);
    try {
      await deleteClonedVoice(voice.id);
      setClonedList((current) => current.filter((row) => row.id !== voice.id));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <button
        type="button"
        aria-label="Close voice studio"
        className="absolute inset-0 bg-black/85 backdrop-blur-sm"
        onClick={onClose}
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Voice studio"
        className="relative z-10 flex max-h-[90vh] w-full max-w-lg animate-slide-up flex-col overflow-hidden rounded-t-3xl border border-line bg-black sm:rounded-3xl"
      >
        <header className="flex items-center justify-between gap-4 border-b border-line px-5 py-4">
          <div>
            <p className="text-[10px] uppercase tracking-[0.22em] text-accent">Voice studio</p>
            <h2 className="mt-1 text-base font-semibold">Choose a narrator</h2>
            <p className="mt-0.5 text-[10px] text-white/40">
              Apache-2.0 Kokoro-82M neural voices, with on-device fallbacks.
            </p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            <XIcon className="h-4 w-4" />
          </button>
        </header>

        <div className="hide-scrollbar flex-1 space-y-6 overflow-y-auto px-5 py-5">
          <div className="rounded-2xl border border-line px-4 py-3">
            <Toggle
              checked={autoDetect}
              onChange={onToggleAutoDetect}
              aria-label="Auto-detect language"
              label="Auto-Detect Language"
              hint="Switch to a Japanese, Hindi, or Mandarin voice when the script changes."
            />
          </div>

          {groups.length === 0 && (
            <p className="text-xs text-white/40">
              Voices are loading. If this persists, check that the API is reachable.
            </p>
          )}

          {groups.length > 0 && (
            <div>
              <HorizontalScrollStrip ariaLabel="Voice categories" className="pb-1">
                {groups.map((group) => {
                  const active = group.category === selectedCategory;
                  return (
                    <button
                      key={group.category}
                      type="button"
                      onClick={() => setActiveCategory(group.category)}
                      className={`shrink-0 rounded-full border px-3 py-1.5 text-[11px] font-medium transition ${
                        active
                          ? "border-accent bg-accent text-white"
                          : "border-line text-white/60 hover:border-accent/50 hover:text-accent"
                      }`}
                    >
                      {group.category}
                    </button>
                  );
                })}
              </HorizontalScrollStrip>

              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {visibleVoices.map((voice) => {
                  const active = voice.id === selectedId;
                  const license = voice.license ?? "Apache-2.0";
                  return (
                    <button
                      key={voice.id}
                      type="button"
                      onClick={() => onSelect(voice.id)}
                      className={`rounded-xl border p-3 text-left transition ${
                        active
                          ? "border-accent bg-accent/10 text-accent"
                          : "border-line text-white/80 hover:border-accent/50"
                      }`}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="block text-xs font-semibold">{voice.name}</span>
                        {voice.style && (
                          <span
                            className={`shrink-0 rounded-full border px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${
                              active
                                ? "border-accent/50 text-accent"
                                : "border-line text-white/50"
                            }`}
                          >
                            {voice.style}
                          </span>
                        )}
                      </span>
                      <span className="mt-1 block text-[10px] uppercase tracking-wide opacity-60">
                        {voice.gender} · {voiceLanguageLabel(voice)}
                      </span>
                      <span className="mt-1.5 block text-[10px] leading-relaxed opacity-70">
                        {voice.description}
                      </span>
                      <span
                        className={`mt-1.5 inline-block rounded-md border px-1.5 py-0.5 font-mono text-[9px] ${
                          license === "Apache-2.0"
                            ? "border-emerald-400/40 text-emerald-300/90"
                            : "border-line text-white/40"
                        }`}
                      >
                        {license}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="rounded-2xl border border-line p-4">
            <div className="flex items-center gap-2">
              <MicIcon className="h-4 w-4 text-accent" />
              <h3 className="text-sm font-semibold">Clone a character voice</h3>
            </div>

            {/* Honest readiness badge — never claims the Space works until the
                backend confirms HF_VOICE_SPACE is configured. */}
            <div className="mt-2">
              {cloneStatus === null ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface-low px-2.5 py-1 font-mono text-[10px] text-white/55">
                  <span className="h-1.5 w-1.5 rounded-full bg-white/40 motion-safe:animate-pulse" />
                  Checking cloning availability…
                </span>
              ) : cloneConfigured ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-400/10 px-2.5 py-1 font-mono text-[10px] text-emerald-300/90">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  Cloning Space configured
                </span>
              ) : (
                <span
                  role="status"
                  className="inline-flex items-center gap-1.5 rounded-full border border-ochre/40 bg-ochre/10 px-2.5 py-1 font-mono text-[10px] text-ochre"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-ochre" />
                  Cloning Space not configured on backend
                </span>
              )}
            </div>

            <p className="mt-2 text-xs text-white/40">
              Upload a 10–30 second WAV, MP3, or M4A sample. A narrator, a
              mentor, anyone — cloned through your configured Space.
              {cloneStatus && !cloneConfigured
                ? " The backend has no cloning Space set, so creation is disabled; you can still audition your clip below."
                : ""}
            </p>
            {cloneStatus && !cloneConfigured && (
              <p className="mt-1 font-mono text-[10px] leading-relaxed text-white/35">
                {cloneStatus.message}
              </p>
            )}

            <form onSubmit={handleClone} className="mt-4 space-y-3">
              <input
                className="input"
                placeholder="Voice name (e.g. Sage)"
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
              <select
                className="input"
                value={language}
                disabled={busy}
                onChange={(event) => setLanguage(event.target.value)}
              >
                <option value="en">English</option>
                <option value="hi">Hindi</option>
                <option value="ja">Japanese</option>
                <option value="zh">Mandarin / Cantonese</option>
                <option value="es">Spanish</option>
                <option value="fr">French</option>
                <option value="it">Italian</option>
                <option value="pt">Portuguese</option>
              </select>
              <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-dashed border-line px-4 py-3 text-xs text-white/60 transition hover:border-accent/60">
                <input
                  type="file"
                  accept=".wav,.mp3,.m4a,audio/wav,audio/mpeg,audio/mp4,audio/x-m4a,audio/m4a"
                  className="sr-only"
                  disabled={busy}
                  onChange={(event) =>
                    selectSampleFile(event.target.files?.[0] ?? null)
                  }
                />
                <UploadIcon className="h-4 w-4 text-accent" />
                <span className="truncate">
                  {file ? file.name : "Select reference clip"}
                </span>
              </label>

              {sampleUrl && (
                <div className="rounded-xl border border-line bg-surface-low p-3">
                  <p className="mb-2 text-[10px] uppercase tracking-wide text-white/45">
                    Audition your reference clip
                  </p>
                  {/* Local playback only — no backend, no Space required. */}
                  <audio controls src={sampleUrl} className="w-full" preload="metadata" />
                </div>
              )}

              <button
                type="submit"
                className="btn-primary w-full py-2.5"
                disabled={busy || !file || !name.trim() || !cloneConfigured}
                title={
                  cloneConfigured
                    ? undefined
                    : "Cloning Space not configured on backend"
                }
              >
                {busy ? "Cloning…" : "Create custom voice"}
              </button>
            </form>

            {error && <p className="mt-3 text-xs text-white/60">{error}</p>}

            {cloned && (
              <div className="mt-4 rounded-xl border border-accent/40 bg-accent/5 p-3">
                <p className="flex items-center gap-2 text-xs font-medium text-accent">
                  <CheckIcon className="h-4 w-4" />
                  {cloned.name} saved
                </p>
                <p className="mt-1 text-[11px] text-white/50">
                  Zero-shot preview generated from your reference clip. Preview
                  only for now — reading narration still uses the Shaberu Kokoro
                  catalog, so this voice cannot narrate books yet.
                </p>
                <button
                  type="button"
                  className="btn-ghost mt-3 w-full py-2 text-xs"
                  onClick={() =>
                    void player.playFromUrl(cloned.preview_url, {
                      meta: { title: `${cloned.name} preview` },
                    })
                  }
                >
                  <PlayIcon className="h-3.5 w-3.5" />
                  Play preview
                </button>
              </div>
            )}

            {clonedList.length > 0 && (
              <div className="mt-4">
                <p className="mb-1 text-[10px] uppercase tracking-wide text-white/45">
                  Your cloned voices
                </p>
                {/* Honest scope note: audition/delete only. Cloned voices are
                    never silently substituted into narration (the reader keeps
                    the Kokoro catalog), so say that plainly. */}
                <p className="mb-2 text-[11px] leading-relaxed text-white/40">
                  Preview only — you can audition or delete these below, but
                  reading narration still uses the Kokoro catalog.
                </p>
                <ul className="space-y-2">
                  {clonedList.map((voice) => (
                    <li
                      key={voice.id}
                      className="flex items-center gap-2 rounded-xl border border-line bg-surface-low px-3 py-2"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-semibold text-white/85">
                          {voice.name}
                        </span>
                        <span className="block truncate font-mono text-[10px] text-white/40">
                          {voice.language} · {voice.engine}
                        </span>
                      </span>
                      {voice.sample_url && (
                        <button
                          type="button"
                          className={`icon-button h-8 w-8 shrink-0 ${FOCUS_RING}`}
                          aria-label={`Play ${voice.name} reference clip`}
                          title="Play reference clip"
                          onClick={() =>
                            void player.playFromUrl(String(voice.sample_url), {
                              meta: { title: `${voice.name} sample` },
                            })
                          }
                        >
                          <PlayIcon className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        className={`icon-button h-8 w-8 shrink-0 text-red-300/80 hover:border-red-400/60 hover:text-red-300 ${FOCUS_RING}`}
                        aria-label={`Delete ${voice.name}`}
                        title="Delete cloned voice"
                        disabled={deletingId === voice.id}
                        onClick={() => void handleDeleteCloned(voice)}
                      >
                        <TrashIcon className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>

        <footer className="safe-bottom border-t border-line px-5 py-3">
          <button type="button" className="btn-ghost w-full" onClick={onClose}>
            Done
          </button>
        </footer>
      </section>
    </div>
  );
}
