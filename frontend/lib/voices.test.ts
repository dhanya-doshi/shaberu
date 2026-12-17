import { describe, expect, it } from "vitest";

import {
  DEFAULT_SHABERU_VOICE_ID,
  SHABERU_VOICE_CATALOG,
  findVoice,
  isKnownVoice,
  voiceLanguageLabel,
} from "./voices";
import type { VoicePreset } from "./types";

// Microsoft Edge neural voice names and the Marvel "Jarvis" persona were
// removed with the scraped edge-tts pipeline; they must never resurface in
// user-facing catalog copy.
const FORBIDDEN = [
  "aria",
  "guy",
  "ryan",
  "thomas",
  "sonia",
  "libby",
  "prabhat",
  "neerja",
  "madhur",
  "swara",
  "nanami",
  "keita",
  "yunxi",
  "xiaoxiao",
  "yunjhe",
  "xiaobei",
  "wanlung",
  "hiumaan",
  "hiugaai",
  "jarvis",
  "edge",
  "neural",
];

const REQUIRED_CATEGORIES = [
  "American English",
  "British English",
  "Japanese",
  "Mandarin Chinese",
  "Hindi",
  "French",
  "Spanish",
];

function kokoroVoices(): VoicePreset[] {
  return SHABERU_VOICE_CATALOG.filter((voice) => voice.engine === "kokoro");
}

describe("Shaberu voice catalog", () => {
  it("has unique ids and non-empty copy", () => {
    const ids = SHABERU_VOICE_CATALOG.map((voice) => voice.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const voice of SHABERU_VOICE_CATALOG) {
      expect(voice.name.trim()).toBeTruthy();
      expect(voice.description.trim()).toBeTruthy();
      expect(voice.style?.trim()).toBeTruthy();
      expect(voice.license?.trim()).toBeTruthy();
      expect(voice.web_speech_locales?.length).toBeGreaterThan(0);
    }
  });

  it("covers every required language group", () => {
    const categories = new Set(
      SHABERU_VOICE_CATALOG.map((voice) => voice.category),
    );
    for (const category of REQUIRED_CATEGORIES) {
      expect(categories.has(category)).toBe(true);
    }
  });

  it("labels Kokoro presets with the Apache-2.0 license", () => {
    const kokoro = kokoroVoices();
    expect(kokoro.length).toBeGreaterThan(0);
    for (const voice of kokoro) {
      expect(voice.license).toBe("Apache-2.0");
      // Kokoro voice ids look like "af_heart" / "zf_xiaoxiao".
      expect(voice.voice_id).toMatch(/^[a-z]{2}_[a-z0-9]+$/);
      expect(["full", "device"]).toContain(voice.kokoro_support);
    }
  });

  it("ships Kokoro presets for English and device fallbacks elsewhere", () => {
    const english = kokoroVoices().filter(
      (voice) =>
        voice.language.startsWith("en-") &&
        voice.kokoro_support === "full",
    );
    expect(english.length).toBeGreaterThanOrEqual(4);
    const multilingual = kokoroVoices().filter(
      (voice) => !voice.language.startsWith("en-"),
    );
    const languages = new Set(multilingual.map((voice) => voice.language));
    for (const language of ["ja-JP", "zh-CN", "hi-IN", "fr-FR", "es-ES"]) {
      expect(languages.has(language)).toBe(true);
    }
  });

  it("includes on-device locales Kokoro does not ship", () => {
    const device = SHABERU_VOICE_CATALOG.filter(
      (voice) => voice.engine === "web-speech",
    );
    const locales = new Set(device.map((voice) => voice.language));
    expect(locales.has("en-IN")).toBe(true);
    expect(locales.has("zh-HK")).toBe(true);
    for (const voice of device) {
      expect(voice.license).toBe("On-device");
    }
  });

  it("never mentions removed trademarked voice names", () => {
    for (const voice of SHABERU_VOICE_CATALOG) {
      const haystack = `${voice.name} ${voice.description}`.toLowerCase();
      for (const forbidden of FORBIDDEN) {
        expect(haystack.includes(forbidden)).toBe(false);
      }
    }
  });

  it("resolves the default narrator and lookups", () => {
    const preset = findVoice(DEFAULT_SHABERU_VOICE_ID);
    expect(preset).not.toBeNull();
    expect(preset?.engine).toBe("kokoro");
    expect(preset?.kokoro_support).toBe("full");

    expect(isKnownVoice(DEFAULT_SHABERU_VOICE_ID)).toBe(true);
    expect(isKnownVoice("us-aria")).toBe(false);
    expect(isKnownVoice(null)).toBe(false);
    expect(findVoice("  ")).toBeNull();
  });

  it("labels languages for the voice picker", () => {
    const voice = findVoice("jp-hikari");
    expect(voice).not.toBeNull();
    expect(voiceLanguageLabel(voice as VoicePreset)).toBe("Japanese");
    expect(voiceLanguageLabel(findVoice("us-ava") as VoicePreset)).toBe(
      "American English",
    );
  });
});
