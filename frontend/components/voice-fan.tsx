"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { VoiceAvatar } from "@/components/voice-avatar";
import { usePlayback } from "@/components/playback-provider";
import { SHABERU_VOICE_CATALOG, voiceLanguageLabel } from "@/lib/voices";
import type { VoicePreset } from "@/lib/types";

/**
 * Bottom-left circular voice trigger and radial/arc fan-out.
 *
 * On narrow screens the radial layout becomes a curved scrollable grid so no
 * avatar clips off-screen. Selecting a voice calls the provider's hot-swap
 * path immediately, with no page reload.
 */
export function VoiceFan() {
  const player = usePlayback();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const selected =
    SHABERU_VOICE_CATALOG.find((voice) => voice.id === player.voiceId) ??
    SHABERU_VOICE_CATALOG[0];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // The circular voice fan-out belongs exclusively to the active document
  // reader. It is unmounted on the Home/Library/Queue/Stats/Themes views so
  // the library chrome stays calm; hot-swap + fan-out behavior is unchanged.
  const inReader = Boolean(pathname?.startsWith("/read/"));
  if (!inReader) return null;

  const choose = (voice: VoicePreset) => {
    player.setVoiceId(voice.id);
    setOpen(false);
  };

  const fanCount = SHABERU_VOICE_CATALOG.length;
  const radius = 148;

  return (
    <div
      ref={containerRef}
      className={`voice-fan ${open ? "is-open" : ""} ${
        pathname?.startsWith("/read/") ? "is-reader" : ""
      }`}
      data-tour="voice-fan"
    >
      {open && (
        <div className="voice-fan-panel" role="menu" aria-label="Choose a voice">
          {SHABERU_VOICE_CATALOG.map((voice, index) => {
            const angle = -135 + (index / Math.max(fanCount - 1, 1)) * 150;
            const radians = (angle * Math.PI) / 180;
            const x = Math.cos(radians) * radius;
            const y = Math.sin(radians) * radius;
            const active = voice.id === player.voiceId;
            return (
              <button
                key={voice.id}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                title={`${voice.name} · ${voiceLanguageLabel(voice)}`}
                className={`voice-fan-item ${active ? "is-active" : ""}`}
                style={
                  {
                    "--fan-x": `${x}px`,
                    "--fan-y": `${y}px`,
                    "--fan-delay": `${index * 18}ms`,
                  } as React.CSSProperties
                }
                onClick={() => choose(voice)}
              >
                <VoiceAvatar voice={voice} className="voice-fan-avatar" />
                <span className="voice-fan-badge">
                  {voice.name} · {voiceLanguageLabel(voice)}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <button
        type="button"
        className="voice-fan-trigger"
        aria-label={`Voice: ${selected?.name ?? "Choose voice"}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {selected && <VoiceAvatar voice={selected} className="h-full w-full" />}
      </button>
    </div>
  );
}
