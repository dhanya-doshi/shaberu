import { describe, expect, it } from "vitest";

import { SHABERU_VOICE_CATALOG } from "./voices";
import {
  CLOTHING_COLORS,
  FEMALE_LONG_HAIR,
  MALE_SHORT_HAIR,
  SKIN_TONES,
  clearVoiceAvatarCache,
  isFemaleVoice,
  voiceAvatarDataUri,
  voiceAvatarOptions,
} from "./voice-avatars-dicebear";

describe("DiceBear voice avatars", () => {
  it("renders a cached SVG data URI for every catalog voice", () => {
    clearVoiceAvatarCache();
    for (const voice of SHABERU_VOICE_CATALOG) {
      const uri = voiceAvatarDataUri(voice);
      expect(uri.startsWith("data:image/svg+xml")).toBe(true);
      expect(uri.length).toBeGreaterThan(200);
      // Cached: a second call returns the exact same string reference.
      expect(voiceAvatarDataUri(voice)).toBe(uri);
    }
  });

  it("maps every voice id to a DISTINCT avatar (no id collisions)", () => {
    clearVoiceAvatarCache();
    const uris = SHABERU_VOICE_CATALOG.map((voice) => voiceAvatarDataUri(voice));
    expect(new Set(uris).size).toBe(uris.length);
  });

  it("matches feminine voices to long/medium hair and zero facial hair", () => {
    const femaleVoices = SHABERU_VOICE_CATALOG.filter((voice) =>
      isFemaleVoice(voice),
    );
    expect(femaleVoices.length).toBeGreaterThan(0);
    for (const voice of femaleVoices) {
      const options = voiceAvatarOptions(voice);
      expect(FEMALE_LONG_HAIR).toContain(options.headVariant);
      expect(options.facialHairProbability).toBe(0);
      expect(options.facialHairVariant).toBeUndefined();
      expect(SKIN_TONES).toContain(options.skinColor);
      expect(CLOTHING_COLORS).toContain(options.clothingColor);
      expect(options.idRandomization).toBe(true);
    }
  });

  it("matches masculine voices to short hair (facial hair optional)", () => {
    const maleVoices = SHABERU_VOICE_CATALOG.filter(
      (voice) => !isFemaleVoice(voice),
    );
    expect(maleVoices.length).toBeGreaterThan(0);
    for (const voice of maleVoices) {
      const options = voiceAvatarOptions(voice);
      expect(MALE_SHORT_HAIR).toContain(options.headVariant);
      // Facial hair, when present, is gated by an explicit 0/100 probability.
      expect([0, 100]).toContain(options.facialHairProbability);
      if (options.facialHairProbability === 100) {
        expect(options.facialHairVariant).toBeTruthy();
      }
      expect(options.idRandomization).toBe(true);
    }
  });

  it("is deterministic per voice id", () => {
    const voice = SHABERU_VOICE_CATALOG[0];
    const first = voiceAvatarOptions(voice);
    const second = voiceAvatarOptions({ ...voice });
    expect(first).toEqual(second);
  });
});
