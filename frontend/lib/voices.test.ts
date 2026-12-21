import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_SHABERU_VOICE_ID,
  KOKORO_MODEL_VOICES,
  SHABERU_VOICE_CATALOG,
  deriveKokoroGender,
  findVoice,
  isKnownVoice,
  isValidKokoroVoice,
  normalizeVoiceGender,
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

const REQUIRED_KOKORO_VOICES = [
  // American English
  "af_heart",
  "af_bella",
  "af_sarah",
  "af_nova",
  "am_adam",
  "am_michael",
  "am_echo",
  "am_fenrir",
  // British English
  "bf_emma",
  "bf_alice",
  "bf_lily",
  "bm_george",
  "bm_lewis",
  // Japanese
  "jf_alpha",
  "jm_kumo",
  // Hindi
  "hf_alpha",
  "hm_omega",
  // Spanish
  "ef_dora",
  "em_alex",
  // French
  "ff_siwis",
  // Mandarin + Brazilian Portuguese families
  "zf_xiaoxiao",
  "zm_yunxi",
  "pf_dora",
  "pm_alex",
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

  it("labels Kokoro presets with the Apache-2.0 license and full support", () => {
    const kokoro = kokoroVoices();
    expect(kokoro.length).toBeGreaterThan(0);
    for (const voice of kokoro) {
      expect(voice.license).toBe("Apache-2.0");
      // Kokoro voice ids look like "af_heart" / "zf_xiaoxiao".
      expect(voice.voice_id).toMatch(/^[a-z]{2}_[a-z0-9]+$/);
      expect(voice.kokoro_support).toBe("full");
    }
  });

  it("maps every Kokoro preset 1-to-1 to a real v1.0 voice with matching gender", () => {
    const kokoro = kokoroVoices();
    expect(kokoro.length).toBeGreaterThan(0);

    // Every preset maps to a unique real Kokoro-82M v1.0 voice id.
    const mapped = kokoro.map((voice) => voice.voice_id);
    expect(new Set(mapped).size).toBe(mapped.length);

    for (const voice of kokoro) {
      expect(isValidKokoroVoice(voice.voice_id)).toBe(true);
      const idGender = voice.voice_id.charAt(1) === "f" ? "female" : "male";
      expect(idGender).toBe(deriveKokoroGender(voice.voice_id));
      expect(normalizeVoiceGender(voice.gender)).toBe(idGender);
      expect(voice.gender).toBe(idGender === "female" ? "Female" : "Male");
    }

    // Explicit regression checks for the Hindi and CJK mappings.
    expect(findVoice("in-tara")?.voice_id).toBe("hf_alpha");
    expect(findVoice("in-arjun")?.voice_id).toBe("hm_omega");
    expect(findVoice("jp-hikari")?.voice_id).toBe("jf_alpha");
    expect(findVoice("jp-kumo")?.voice_id).toBe("jm_kumo");
    expect(findVoice("cn-ling")?.voice_id).toBe("zf_xiaoxiao");
    expect(findVoice("cn-wei")?.voice_id).toBe("zm_yunxi");
  });

  it("ships the full Kokoro-82M v1.0 voice table including non-English families", () => {
    expect(new Set(KOKORO_MODEL_VOICES).size).toBe(KOKORO_MODEL_VOICES.length);
    for (const voiceId of REQUIRED_KOKORO_VOICES) {
      expect(KOKORO_MODEL_VOICES).toContain(voiceId);
    }
    expect(KOKORO_MODEL_VOICES.some((id) => id.startsWith("pf_"))).toBe(true);
    expect(KOKORO_MODEL_VOICES.some((id) => id.startsWith("pm_"))).toBe(true);
    expect(KOKORO_MODEL_VOICES.some((id) => id.startsWith("if_"))).toBe(true);
    expect(KOKORO_MODEL_VOICES.some((id) => id.startsWith("im_"))).toBe(true);
  });

  it("derives gender strictly from the model id and never confuses female with male", () => {
    expect(deriveKokoroGender("af_heart")).toBe("female");
    expect(deriveKokoroGender("am_michael")).toBe("male");
    expect(deriveKokoroGender("hf_alpha")).toBe("female");
    expect(deriveKokoroGender("hm_omega")).toBe("male");
    expect(() => deriveKokoroGender("zz_unknown")).toThrow();
    expect(normalizeVoiceGender("Female")).toBe("female");
    expect(normalizeVoiceGender("Male")).toBe("male");
    expect(normalizeVoiceGender("female")).not.toBe("male");
    expect(normalizeVoiceGender("F")).toBe("female");
    expect(normalizeVoiceGender("M")).toBe("male");
    expect(normalizeVoiceGender("woman")).toBe("female");
    expect(normalizeVoiceGender("man")).toBe("male");
    expect(normalizeVoiceGender("unknown")).toBeNull();
    expect(normalizeVoiceGender("")).toBeNull();
  });

  it("ships Kokoro presets for English and full neural support elsewhere", () => {
    const english = kokoroVoices().filter((voice) =>
      voice.language.startsWith("en-"),
    );
    expect(english.length).toBeGreaterThanOrEqual(4);
    for (const voice of english) {
      expect(voice.kokoro_support).toBe("full");
    }
    const multilingual = kokoroVoices().filter(
      (voice) => !voice.language.startsWith("en-"),
    );
    const languages = new Set(multilingual.map((voice) => voice.language));
    for (const language of ["ja-JP", "zh-CN", "hi-IN", "fr-FR", "es-ES"]) {
      expect(languages.has(language)).toBe(true);
    }
    for (const voice of multilingual) {
      expect(voice.kokoro_support).toBe("full");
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
      expect(voice.kokoro_support).toBe("device");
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

  it("maps every full-support preset to a real kokoro-js model voice", () => {
    // The Batch 11 avatar fan-out surfaces the whole catalog; any preset
    // marked kokoro_support "full" MUST resolve to a voice the in-browser
    // model can actually generate, or playback silently falls back.
    expect(KOKORO_MODEL_VOICES.length).toBeGreaterThan(0);
    const full = kokoroVoices().filter(
      (voice) => voice.kokoro_support === "full",
    );
    expect(full.length).toBeGreaterThan(0);
    for (const voice of full) {
      expect(isValidKokoroVoice(voice.voice_id)).toBe(true);
    }
  });

  it("gives every kokoro-engine preset a valid voice or Web Speech locales", () => {
    for (const voice of kokoroVoices()) {
      const validKokoro = isValidKokoroVoice(voice.voice_id);
      const hasLocales = (voice.web_speech_locales?.length ?? 0) > 0;
      expect(validKokoro || hasLocales).toBe(true);
    }
    for (const voice of kokoroVoices()) {
      expect(isValidKokoroVoice(voice.voice_id)).toBe(true);
    }
  });

  it("validates the default narrator against the model voice list", () => {
    const preset = findVoice(DEFAULT_SHABERU_VOICE_ID);
    expect(preset).not.toBeNull();
    expect(isValidKokoroVoice(preset?.voice_id ?? "")).toBe(true);
    expect(isValidKokoroVoice("not_a_voice")).toBe(false);
  });

  it("never routes playback through Edge TTS or removed scraped endpoints", () => {
    // Guard against regressions that would pipe narrations to the removed
    // scraped edge-tts pipeline. Neural audio comes only from official
    // Kokoro-82M paths (the opt-in local WASM worker or the explicit
    // `/api/tts` cloud proxy), never an unofficial edge-tts service.
    const sources = [
      new URL("./local-tts.ts", import.meta.url),
      new URL("./voices.ts", import.meta.url),
      new URL("./web-speech.ts", import.meta.url),
      new URL("../src/workers/ttsWorker.ts", import.meta.url),
      new URL("../components/playback-provider.tsx", import.meta.url),
      new URL("../components/voice-picker.tsx", import.meta.url),
    ];
    for (const source of sources) {
      const text = readFileSync(source, "utf8").toLowerCase();
      expect(text).not.toContain("edge-tts");
      expect(text).not.toContain("edge_tts");
      expect(text).not.toContain("speak/timed");
      expect(text).not.toContain("/api/tts/speak");
    }
  });
});
