"use client";

import { useMemo, useState, type FormEvent } from "react";

import { CheckIcon, MicIcon, PlayIcon, UploadIcon, XIcon } from "@/components/icons";
import { usePlayer } from "@/components/player-provider";
import { cloneVoice, errorMessage } from "@/lib/api";
import type { VoicePreset, VoiceProfile } from "@/lib/types";

const LANGUAGE_ORDER = ["en-US", "en-GB", "en-IN", "hi-IN", "sa-IN"];

const LANGUAGE_LABELS: Record<string, string> = {
  "en-US": "English · US",
  "en-GB": "English · UK",
  "en-IN": "Indian English",
  "hi-IN": "Hindi",
  "sa-IN": "Sanskrit / Devanagari",
};

export function VoiceStudioModal({
  open,
  voices,
  selectedId,
  onClose,
  onSelect,
  onCloned,
}: {
  open: boolean;
  voices: VoicePreset[];
  selectedId: string;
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

  const grouped = useMemo(() => {
    const groups = new Map<string, VoicePreset[]>();
    for (const voice of voices) {
      const list = groups.get(voice.language) ?? [];
      list.push(voice);
      groups.set(voice.language, list);
    }
    const known = LANGUAGE_ORDER.filter((key) => groups.has(key));
    const extra = [...groups.keys()].filter((key) => !LANGUAGE_ORDER.includes(key)).sort();
    return [...known, ...extra].map((key) => ({
      language: key,
      label: LANGUAGE_LABELS[key] ?? key,
      voices: groups.get(key) ?? [],
    }));
  }, [voices]);

  if (!open) return null;

  const handleClone = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!file || !name.trim()) return;
    setBusy(true);
    setError(null);
    setCloned(null);
    try {
      const profile = await cloneVoice(name.trim(), file, language);
      setCloned(profile);
      onCloned(profile);
      setFile(null);
      setName("");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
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
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            <XIcon className="h-4 w-4" />
          </button>
        </header>

        <div className="hide-scrollbar flex-1 space-y-6 overflow-y-auto px-5 py-5">
          {grouped.length === 0 && (
            <p className="text-xs text-white/40">
              Voices are loading. If this persists, check that the API is reachable.
            </p>
          )}

          {grouped.map((group) => (
            <div key={group.language}>
              <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-white/40">
                {group.label}
              </p>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {group.voices.map((voice) => {
                  const active = voice.id === selectedId;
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
                      <span className="block text-xs font-semibold">{voice.name}</span>
                      <span className="mt-1 block text-[10px] uppercase tracking-wide opacity-60">
                        {voice.gender} · {voice.language}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          <div className="rounded-2xl border border-line p-4">
            <div className="flex items-center gap-2">
              <MicIcon className="h-4 w-4 text-accent" />
              <h3 className="text-sm font-semibold">Clone a character voice</h3>
            </div>
            <p className="mt-1 text-xs text-white/40">
              Upload a 10–30 second WAV or MP3 sample. Jarvis, a narrator, anyone.
            </p>

            <form onSubmit={handleClone} className="mt-4 space-y-3">
              <input
                className="input"
                placeholder="Voice name (e.g. Jarvis)"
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
                <option value="sa">Sanskrit / Devanagari</option>
              </select>
              <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-dashed border-line px-4 py-3 text-xs text-white/60 transition hover:border-accent/60">
                <input
                  type="file"
                  accept=".wav,.mp3,audio/wav,audio/mpeg"
                  className="sr-only"
                  disabled={busy}
                  onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                />
                <UploadIcon className="h-4 w-4 text-accent" />
                <span className="truncate">{file ? file.name : "Select reference clip"}</span>
              </label>
              <button type="submit" className="btn-primary w-full py-2.5" disabled={busy || !file || !name.trim()}>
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
                  {cloned.used_fallback
                    ? "The cloning Space was busy, so the preview uses the closest neural voice."
                    : "Zero-shot preview generated from your reference clip."}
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
