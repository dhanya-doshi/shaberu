import { describe, expect, it } from "vitest";

import {
  KITTEN_MODEL_ID,
  KITTEN_PACK_SIZE_LABEL,
  KITTEN_SAMPLE_RATE,
  KITTEN_VOICES,
  deriveKittenGender,
  findKittenVoice,
  isValidKittenVoice,
  kittenPresetId,
  kittenVoicesByGender,
} from "./kitten-voices";
import { resolveSentenceEngine } from "./local-tts";
import {
  SHABERU_VOICE_CATALOG,
  VOICE_LICENSE,
  findVoice,
} from "./voices";

/**
 * The KittenTTS 0.8 Nano local pack catalog: exactly eight Apache-2.0 voices
 * (four female, four male) with exact gender mapping, plus the Shaberu
 * catalog presets that route them to the local engine.
 */
describe("KittenTTS 0.8 Nano voice identities", () => {
  it("ships exactly the eight 0.8 Nano voices", () => {
    expect(KITTEN_VOICES.map((voice) => voice.id).sort()).toEqual([
      "Bella",
      "Bruno",
      "Hugo",
      "Jasper",
      "Kiki",
      "Leo",
      "Luna",
      "Rosie",
    ]);
    expect(KITTEN_VOICES.filter((v) => v.gender === "female")).toHaveLength(4);
    expect(KITTEN_VOICES.filter((v) => v.gender === "male")).toHaveLength(4);
  });

  it("maps every voice id to its accurate gender (test a)", () => {
    // Female: Bella, Luna, Rosie, Kiki. Male: Jasper, Bruno, Hugo, Leo.
    expect(deriveKittenGender("Bella")).toBe("female");
    expect(deriveKittenGender("Luna")).toBe("female");
    expect(deriveKittenGender("Rosie")).toBe("female");
    expect(deriveKittenGender("Kiki")).toBe("female");
    expect(deriveKittenGender("Jasper")).toBe("male");
    expect(deriveKittenGender("Bruno")).toBe("male");
    expect(deriveKittenGender("Hugo")).toBe("male");
    expect(deriveKittenGender("Leo")).toBe("male");
  });

  it("matches voice ids case-insensitively and rejects unknown ids", () => {
    expect(deriveKittenGender("bella")).toBe("female");
    expect(deriveKittenGender(" LEO ")).toBe("male");
    expect(() => deriveKittenGender("NotAVoice")).toThrow(
      /Unknown KittenTTS 0\.8 Nano voice id/,
    );
    expect(isValidKittenVoice("Bella")).toBe(true);
    expect(isValidKittenVoice("kiki")).toBe(true);
    expect(isValidKittenVoice("af_heart")).toBe(false);
    expect(isValidKittenVoice("")).toBe(false);
    expect(findKittenVoice("ROSIE")?.gender).toBe("female");
    expect(findKittenVoice(null)).toBeNull();
  });

  it("groups voices by gender four-and-four", () => {
    expect(kittenVoicesByGender("female").map((v) => v.id)).toEqual([
      "Bella",
      "Luna",
      "Rosie",
      "Kiki",
    ]);
    expect(kittenVoicesByGender("male").map((v) => v.id)).toEqual([
      "Jasper",
      "Bruno",
      "Hugo",
      "Leo",
    ]);
  });

  it("namespaces catalog preset ids and pins the model facts", () => {
    expect(kittenPresetId("Bella")).toBe("kitten-bella");
    expect(kittenPresetId(" leo ")).toBe("kitten-leo");
    expect(KITTEN_MODEL_ID).toBe("nano-int8");
    expect(KITTEN_SAMPLE_RATE).toBe(24000);
    expect(KITTEN_PACK_SIZE_LABEL).toBe("~25 MB");
  });
});

describe("Shaberu catalog integration for kitten voices", () => {
  const kittenPresets = SHABERU_VOICE_CATALOG.filter(
    (voice) => voice.engine === "kitten",
  );

  it("adds exactly eight Apache-2.0 kitten presets to the catalog", () => {
    expect(kittenPresets).toHaveLength(8);
    for (const voice of kittenPresets) {
      expect(voice.license).toBe(VOICE_LICENSE);
      expect(voice.language).toBe("en-US");
      expect(voice.category).toBe("KittenTTS Local");
      expect(isValidKittenVoice(voice.voice_id)).toBe(true);
      // Declared gender always matches the exact voice-id map.
      expect(
        voice.gender.toLowerCase(),
      ).toBe(deriveKittenGender(voice.voice_id));
      expect(findKittenVoice(voice.voice_id)?.id).toBe(voice.voice_id);
    }
  });

  it("routes kitten presets to the kitten engine (never Kokoro/device)", () => {
    for (const voice of kittenPresets) {
      expect(resolveSentenceEngine(voice)).toBe("kitten");
    }
    // Sanity: the existing engines are untouched.
    expect(resolveSentenceEngine(findVoice("us-ava"))).toBe("kokoro");
    expect(resolveSentenceEngine(findVoice("hk-wan"))).toBe("device");
    expect(resolveSentenceEngine(null)).toBe("device");
  });

  it("keeps kitten voice ids unique against every other catalog voice", () => {
    const ids = SHABERU_VOICE_CATALOG.map((voice) => voice.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const voice of kittenPresets) {
      expect(findVoice(voice.id)).toBe(voice);
    }
  });
});
