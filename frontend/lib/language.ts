import type { VoicePreset } from "@/lib/types";

export type DetectedScript = "japanese" | "devanagari" | "han" | "latin";

const KANA = /[\u3040-\u30ff\u31f0-\u31ff]/;
const DEVANAGARI = /[\u0900-\u097f]/;
const HAN = /[\u3400-\u9fff]/;

/** Detect the writing system of a sentence so the reader can switch voices. */
export function detectScript(text: string): DetectedScript {
  if (KANA.test(text)) return "japanese";
  if (DEVANAGARI.test(text)) return "devanagari";
  if (HAN.test(text)) return "han";
  return "latin";
}

/**
 * Pick the user's preferred preset for a detected script.
 *
 * Japanese kana prefer a `ja-JP` voice, Devanagari prefers Sanskrit or Hindi,
 * and Han characters prefer Mandarin/Cantonese. Latin text returns `undefined`
 * so the reader keeps the voice the user explicitly selected.
 */
export function preferredVoiceForScript(
  voices: VoicePreset[],
  script: DetectedScript,
): string | undefined {
  const pick = (languages: string[]): string | undefined => {
    for (const language of languages) {
      // Prefer the catalog's Kokoro-mapped preset for the language; any
      // engine (including on-device Web Speech extras) is acceptable.
      const match = voices.find((voice) => voice.language === language);
      if (match) return match.id;
    }
    return undefined;
  };

  switch (script) {
    case "japanese":
      return pick(["ja-JP"]);
    case "devanagari":
      return pick(["sa-IN", "hi-IN"]);
    case "han":
      return pick(["zh-CN", "zh-HK", "zh-TW"]);
    default:
      return undefined;
  }
}

/** Human-readable label for a detected script, used in the voice selector. */
export function scriptLabel(script: DetectedScript): string {
  switch (script) {
    case "japanese":
      return "Japanese";
    case "devanagari":
      return "Hindi / Sanskrit";
    case "han":
      return "Mandarin / Cantonese";
    default:
      return "English";
  }
}
