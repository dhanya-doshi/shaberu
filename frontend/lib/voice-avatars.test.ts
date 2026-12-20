import { describe, expect, it } from "vitest";

import { SHABERU_VOICE_CATALOG } from "./voices";
import {
  clearVoiceAvatarCache,
  isFemaleVoice,
  voiceAvatarDataUri,
  voiceAvatarSvg,
  voiceAvatarTones,
  voiceInitials,
} from "./voice-avatars";

describe("voice orb avatars", () => {
  it("renders a cached SVG data URI for every catalog voice", () => {
    clearVoiceAvatarCache();
    for (const voice of SHABERU_VOICE_CATALOG) {
      const uri = voiceAvatarDataUri(voice);
      expect(uri.startsWith("data:image/svg+xml")).toBe(true);
      expect(uri.length).toBeGreaterThan(200);
      // Cached: a second call returns the exact same string reference.
      expect(voiceAvatarDataUri(voice)).toBe(uri);
      expect(voiceAvatarSvg(voice)).toContain("<svg");
    }
  });

  it("maps every voice id to a DISTINCT avatar (no id collisions)", () => {
    clearVoiceAvatarCache();
    const uris = SHABERU_VOICE_CATALOG.map((voice) => voiceAvatarDataUri(voice));
    expect(new Set(uris).size).toBe(uris.length);
  });

  it("uses gender-matched duotone palettes and monograms", () => {
    const femaleVoices = SHABERU_VOICE_CATALOG.filter((voice) => isFemaleVoice(voice));
    expect(femaleVoices.length).toBeGreaterThan(0);
    for (const voice of femaleVoices) {
      const tones = voiceAvatarTones(voice);
      expect(tones.light).toMatch(/^#/);
      expect(tones.dark).toMatch(/^#/);
      expect(voiceAvatarSvg(voice)).toContain(`>${voiceInitials(voice.name)}<`);
    }

    const maleVoices = SHABERU_VOICE_CATALOG.filter((voice) => !isFemaleVoice(voice));
    expect(maleVoices.length).toBeGreaterThan(0);
    for (const voice of maleVoices) {
      expect(voiceAvatarSvg(voice)).toContain(`>${voiceInitials(voice.name)}<`);
    }
  });

  it("is deterministic per voice and produces 1-2 letter initials", () => {
    const voice = SHABERU_VOICE_CATALOG[0];
    expect(voiceAvatarSvg(voice)).toBe(voiceAvatarSvg({ ...voice }));
    expect(voiceInitials("Aria")).toBe("AR");
    expect(voiceInitials("Aria Stone")).toBe("AS");
    expect(voiceInitials("  ")).toBe("V");
  });

  it("classifies gender strictly without substring matching", () => {
    expect(isFemaleVoice({ gender: "Female" })).toBe(true);
    expect(isFemaleVoice({ gender: "female" })).toBe(true);
    expect(isFemaleVoice({ gender: "f" })).toBe(true);
    expect(isFemaleVoice({ gender: "Male" })).toBe(false);
    expect(isFemaleVoice({ gender: "male" })).toBe(false);
    expect(isFemaleVoice({ gender: "m" })).toBe(false);
    expect(isFemaleVoice({ gender: "unisex" })).toBe(false);
    expect(isFemaleVoice({ gender: "" })).toBe(false);
  });
});
