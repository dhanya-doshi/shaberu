/**
 * Browser-only grapheme-to-phoneme path for Kokoro-82M.
 *
 * The uccharan npm entry (`index.js`) relies on `new URL("./data/", import.meta.url)`
 * and Node-only dynamic imports, which don't suit a statically bundled Web Worker.
 * This module imports the raw wasm-bindgen glue directly (aliased by Next/webpack
 * and Vitest) and fetches every asset explicitly from our own same-origin
 * `/uccharan/` directory, copied from the installed package by
 * `scripts/copy-tts-assets.mjs`.
 *
 * Supported languages cover every Kokoro-82M v1.0 voice prefix in the catalog
 * (plus the other v1.0 language families): a/b English, j Japanese, z Mandarin,
 * h Hindi, f French, e Spanish, i Italian, p Brazilian Portuguese.
 */

import initWasm, * as wasm from "uccharan-wasm";

export const UCCHARAN_WASM_URL = "/uccharan/uccharan_wasm_bg.wasm";
export const UCCHARAN_DATA_BASE_URL = "/uccharan/data/";

export type KokoroG2PLanguage =
  | "en-us"
  | "en-gb"
  | "hi"
  | "ja"
  | "cmn"
  | "fr"
  | "es"
  | "it"
  | "pt-br";

export type KokoroG2PProfile = "kokoro";

/**
 * Kokoro-82M voice ids start with two letters: the first selects the language,
 * the second is the speaker gender (`f` / `m`).
 */
export const KOKORO_LANGUAGE_BY_VOICE_PREFIX: Readonly<
  Record<string, KokoroG2PLanguage>
> = Object.freeze({
  a: "en-us",
  b: "en-gb",
  e: "es",
  f: "fr",
  h: "hi",
  i: "it",
  j: "ja",
  p: "pt-br",
  z: "cmn",
});

const KOKORO_VOICE_ID_PATTERN = /^[a-z][fm]_[a-z0-9]+$/;

/** Resolve the uccharan language tag for a Kokoro voice id, if supported. */
export function kokoroLanguageForVoice(
  voiceId: string,
): KokoroG2PLanguage | null {
  const normalized = (voiceId ?? "").trim().toLowerCase();
  if (!KOKORO_VOICE_ID_PATTERN.test(normalized)) return null;
  return KOKORO_LANGUAGE_BY_VOICE_PREFIX[normalized.charAt(0)] ?? null;
}

const LANGUAGE_ALIASES: Readonly<Record<string, KokoroG2PLanguage>> =
  Object.freeze({
    en: "en-us",
    "en-us": "en-us",
    "en-gb": "en-gb",
    "en-uk": "en-gb",
    hi: "hi",
    "hi-in": "hi",
    ja: "ja",
    "ja-jp": "ja",
    cmn: "cmn",
    zh: "cmn",
    "zh-cn": "cmn",
    "zh-hans": "cmn",
    fr: "fr",
    "fr-fr": "fr",
    es: "es",
    "es-es": "es",
    it: "it",
    "it-it": "it",
    "pt-br": "pt-br",
    pt: "pt-br",
    "pt-pt": "pt-br",
  });

/** Resolve either a Kokoro voice id or a BCP-47/uccharan language tag. */
export function resolveKokoroLanguage(
  voiceOrLanguage: string,
): KokoroG2PLanguage | null {
  const raw = (voiceOrLanguage ?? "").trim().toLowerCase();
  if (!raw) return null;
  if (KOKORO_VOICE_ID_PATTERN.test(raw)) {
    return kokoroLanguageForVoice(raw);
  }
  return LANGUAGE_ALIASES[raw.replace("_", "-")] ?? null;
}

/**
 * Languages whose data pack must be fetched before rendering. Spanish (`es`)
 * is rule-based inside the uccharan core and ships no `.ucd` pack; Japanese is
 * the separately vendored `ja.ucd` (BSD-3-Clause) copied alongside the others.
 */
const DATA_PACK_BY_LANGUAGE: Readonly<
  Partial<Record<KokoroG2PLanguage, string>>
> = Object.freeze({
  "en-us": "en-us",
  "en-gb": "en-gb",
  hi: "hi",
  ja: "ja",
  cmn: "cmn",
  fr: "fr",
  it: "it",
  "pt-br": "pt-br",
});

let initPromise: Promise<void> | null = null;
const loadedPacks = new Map<string, Promise<void>>();

async function fetchBytes(url: string, label: string): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`${label} could not be fetched from ${url}: ${detail}`);
  }
  if (!response.ok) {
    throw new Error(
      `${label} could not be fetched from ${url} (HTTP ${response.status}).`,
    );
  }
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength === 0) {
    throw new Error(`${label} at ${url} was empty.`);
  }
  return bytes;
}

async function ensureWasm(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      const bytes = await fetchBytes(UCCHARAN_WASM_URL, "uccharan WASM core");
      await initWasm({ module_or_path: bytes });
    })().catch((cause) => {
      initPromise = null;
      throw cause;
    });
  }
  await initPromise;
}

type PackLoader = "load" | "loadKokoro";

function loadPackOnce(
  tag: string,
  packName: string,
  loader: PackLoader,
): Promise<void> {
  const key = `${loader}:${tag}:${packName}`;
  let pending = loadedPacks.get(key);
  if (!pending) {
    pending = (async () => {
      await ensureWasm();
      const bytes = await fetchBytes(
        `${UCCHARAN_DATA_BASE_URL}${packName}.ucd`,
        `uccharan ${packName} data pack`,
      );
      if (loader === "loadKokoro") {
        wasm.loadKokoro(bytes);
      } else {
        wasm.load(tag, bytes);
      }
    })().catch((cause) => {
      loadedPacks.delete(key);
      throw cause;
    });
    loadedPacks.set(key, pending);
  }
  return pending;
}

/** Ensure the core language pack + Kokoro English dictionary are loaded. */
async function ensureLanguage(language: KokoroG2PLanguage): Promise<void> {
  await ensureWasm();

  if (language === "es") {
    // Spanish runs from built-in rules; there is no es.ucd pack to fetch.
    if (!wasm.has("es")) {
      throw new Error("uccharan Spanish rules are unavailable in this build.");
    }
  } else {
    const packName = DATA_PACK_BY_LANGUAGE[language];
    if (!packName) {
      throw new Error(`No uccharan data pack is mapped for "${language}".`);
    }
    await loadPackOnce(language, packName, "load");
    if (language === "en-us" || language === "en-gb") {
      await loadPackOnce(language, `kokoro-${language}`, "loadKokoro");
    }
  }

  // Non-Latin languages (Hindi, Japanese, Mandarin) can contain Latin spans
  // read with British English; uccharan expects the en-gb pack alongside them.
  const latinScriptLanguage =
    language === "es" ||
    language === "fr" ||
    language === "it" ||
    language === "pt-br";
  if (!latinScriptLanguage && language !== "en-gb") {
    await loadPackOnce("en-gb", "en-gb", "load");
    await loadPackOnce("en-gb", "kokoro-en-gb", "loadKokoro");
  }
}

/**
 * Normalise uccharan output to the symbols the Kokoro-82M tokenizer knows,
 * mirroring the fixes kokoro-js applies to its own phonemizer output.
 */
export function normalizeKokoroPhonemes(phonemes: string): string {
  return phonemes
    .replace(/kəkˈoːɹoʊ/g, "kˈoʊkəɹoʊ")
    .replace(/kəkˈɔːɹəʊ/g, "kˈəʊkəɹəʊ")
    .replace(/ʲ/g, "j")
    .replace(/r/g, "ɹ")
    .replace(/x/g, "k")
    .replace(/ɬ/g, "l")
    .trim();
}

/**
 * Render text to Kokoro phonemes with uccharan for a voice id or language tag.
 */
export async function phonemize(
  text: string,
  options: { lang?: string; profile?: KokoroG2PProfile } = {},
): Promise<string> {
  const input = String(text ?? "");
  if (!input.trim()) return "";
  const language = resolveKokoroLanguage(options.lang ?? "en-us");
  if (!language) {
    throw new Error(`Unsupported uccharan language "${options.lang ?? ""}".`);
  }
  await ensureLanguage(language);
  const profile = options.profile ?? "kokoro";
  const output = wasm.render(
    input,
    language,
    profile,
    "natural",
    false,
    false,
    true,
    false,
  );
  return normalizeKokoroPhonemes(output);
}

/** Render text to Kokoro phonemes for a Kokoro-82M voice id (e.g. `jf_alpha`). */
export async function phonemizeKokoro(
  text: string,
  voiceId: string,
): Promise<string> {
  const language = kokoroLanguageForVoice(voiceId);
  if (!language) {
    throw new Error(`No uccharan language mapping for Kokoro voice "${voiceId}".`);
  }
  return phonemize(text, { lang: language, profile: "kokoro" });
}

/** Test/teardown helper: forget cached init and pack promises. */
export function resetKokoroG2pCache(): void {
  initPromise = null;
  loadedPacks.clear();
}
