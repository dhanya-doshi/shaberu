import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  BROWSER_VOICE_URI_KEY,
  classifyDeviceVoiceGender,
  deviceVoiceLanguageLabel,
  listDeviceVoiceInfos,
  previewDeviceVoice,
  stopDeviceVoicePreview,
  subscribeVoicesChanged,
} from "./web-speech";

/**
 * Batch 13 voice-picker + device-voice guarantees. Vitest runs in node (no
 * jsdom/RTL), so the component wiring is asserted against the shipped source
 * while the pure classifier/label logic is tested directly.
 */

function readSource(relativeFromLib: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativeFromLib, import.meta.url)),
    "utf8",
  );
}

const picker = readSource("../components/voice-picker.tsx");
const provider = readSource("../components/playback-provider.tsx");
const reader = readSource("../components/reader.tsx");
const worker = readSource("../src/workers/kittenWorker.ts");

function fakeVoice(
  name: string,
  lang: string,
  voiceURI = name,
  localService = true,
): SpeechSynthesisVoice {
  return {
    name,
    lang,
    voiceURI,
    localService,
    default: false,
  } as SpeechSynthesisVoice;
}

describe("device voice gender classifier (strict tokens)", () => {
  it("never classifies a 'female' voice as 'male'", () => {
    // The classic substring trap: "female" contains "male".
    expect(classifyDeviceVoiceGender(fakeVoice("Female", "en-US"))).toBe(
      "female",
    );
    expect(
      classifyDeviceVoiceGender(fakeVoice("Google UK English Female", "en-GB")),
    ).toBe("female");
    expect(
      classifyDeviceVoiceGender(
        fakeVoice("Microsoft Zira - English (United States)", "en-US"),
      ),
    ).toBe("female");
  });

  it("classifies explicit male voices", () => {
    expect(classifyDeviceVoiceGender(fakeVoice("Microsoft Mark", "en-US"))).toBe(
      "male",
    );
    expect(
      classifyDeviceVoiceGender(fakeVoice("Google UK English Male", "en-GB")),
    ).toBe("male");
  });

  it("falls back to 'device' (Device/Other) when no unambiguous token exists", () => {
    expect(classifyDeviceVoiceGender(fakeVoice("System Voice", "en-US"))).toBe(
      "device",
    );
    expect(classifyDeviceVoiceGender(fakeVoice("", "ja-JP"))).toBe("device");
    // Both markers => ambiguous => never guessed.
    expect(
      classifyDeviceVoiceGender(fakeVoice("Male Female Mix", "en-US")),
    ).toBe("device");
  });

  it("classifies via voiceURI tokens too (word boundaries, not substrings)", () => {
    expect(
      classifyDeviceVoiceGender(
        fakeVoice("en-US", "en-US", "urn:voice#female-1"),
      ),
    ).toBe("female");
    expect(
      classifyDeviceVoiceGender(fakeVoice("Alex", "en-US", "com.apple.voice.male")),
    ).toBe("male");
  });
});

describe("device voice language/accent labels", () => {
  it("parses BCP-47 tags into readable labels", () => {
    expect(deviceVoiceLanguageLabel("en-US")).toBe("English (US)");
    expect(deviceVoiceLanguageLabel("en-GB")).toBe("English (UK)");
    expect(deviceVoiceLanguageLabel("en-IN")).toBe("English (India)");
    expect(deviceVoiceLanguageLabel("ja-JP")).toBe("Japanese");
    expect(deviceVoiceLanguageLabel("hi-IN")).toContain("Hindi");
    expect(deviceVoiceLanguageLabel("en")).toBe("English");
  });

  it("keeps unknown tags readable", () => {
    expect(deviceVoiceLanguageLabel("xx-YY")).toBe("xx-YY");
    expect(deviceVoiceLanguageLabel("")).toBe("Unknown");
  });

  it("listDeviceVoiceInfos exposes gender, labels, and Offline/Network", () => {
    const infos = listDeviceVoiceInfos([
      fakeVoice("Google UK English Female", "en-GB", "v1", true),
      fakeVoice("Some Network Voice", "en-US", "v2", false),
    ]);
    expect(infos).toHaveLength(2);
    expect(infos[0].gender).toBe("female");
    expect(infos[0].languageLabel).toBe("English (UK)");
    expect(infos[0].localService).toBe(true);
    expect(infos[1].localService).toBe(false);
  });
});

describe("device voice preview + persistence", () => {
  it("persists the exact chosen voiceURI under shaberu_browser_voice_uri", () => {
    expect(BROWSER_VOICE_URI_KEY).toBe("shaberu_browser_voice_uri");
  });

  it("preview cancels cleanly and no-ops without an engine (node env)", () => {
    // No window/speechSynthesis in the node test env: must not throw.
    expect(() => stopDeviceVoicePreview()).not.toThrow();
    expect(previewDeviceVoice(fakeVoice("A", "en-US"), "hi")).toBe(false);
    expect(previewDeviceVoice(null)).toBe(false);
  });

  it("subscribeVoicesChanged is a safe no-op without an engine", () => {
    const unsubscribe = subscribeVoicesChanged(() => undefined);
    expect(typeof unsubscribe).toBe("function");
    expect(() => unsubscribe()).not.toThrow();
  });
});

describe("voice picker layout: one pinned header + one scrollable body", () => {
  it("caps the panel height and pins only the slim header", () => {
    // Height-capped flex container (both the desktop popover and the phone
    // bottom sheet) — the whole picker never exceeds 82dvh / 700px.
    expect(picker).toContain("max-h-[min(82dvh,700px)]");
    // The slim single-line header is the only shrink-0 pinned row.
    expect(picker).toContain(
      "flex shrink-0 items-center justify-between gap-2 border-b border-line",
    );
    expect(picker).toContain("Choose a voice");
  });

  it("wraps engine cards + voice lists inside ONE overflow-y-auto body", () => {
    // Exactly one vertical scroll surface: everything (settings, banners,
    // pack card, filters, voice grid, device voices) lives inside it, so
    // mouse-wheel/touch always reaches the last voice card.
    const matches = picker.match(/overflow-y-auto/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(picker).toContain("min-h-0 flex-1");
    expect(picker).toContain("overscroll-contain");
    expect(picker).toContain("touch-pan-y");
    expect(picker).toContain("data-voice-picker-body");
  });

  it("does not lock engine option cards above an unscrollable grid", () => {
    // The old bug: a non-scrolling settings column + a separately clipped
    // grid. The grid is now a plain (non-scrolling) grid inside the body.
    expect(picker).not.toMatch(
      /grid[^"]*min-h-0 flex-1[^"]*overflow-y-auto/,
    );
  });
});

describe("lazy neural voice visibility (never silent Browser TTS substitution)", () => {
  it("hides KittenTTS cards until the pack is downloaded and ready", () => {
    expect(picker).toContain('voice.engine === "kitten" && !kittenPackReady');
    expect(picker).toContain(
      "kittenStatus.state === \"ready\" && kittenStatus.packInstalled",
    );
  });

  it("hides Kokoro cards until the engine is loaded, with a compact card", () => {
    expect(picker).toContain('voice.engine === "kokoro" && !kokoroLoaded');
    expect(picker).toContain("Kokoro-82M (Desktop WASM) · Not loaded");
    expect(picker).toContain("Load &amp; Enable");
  });

  it("offers the neural-only toggle with the exact label", () => {
    expect(picker).toContain("Neural voices only (no browser fallback)");
    expect(picker).toContain("<Toggle");
  });

  it("shows the exact background-playback honesty note", () => {
    expect(picker).toContain(
      "Screen off and app switching stay active via media playback. Swiping the app closed from Recents stops any web app. On Android/HiOS phones, set browser Battery to Unrestricted / Allow background activity.",
    );
  });

  it("renders the Browser TTS (Device Voices) section with filters, badges, and previews", () => {
    expect(picker).toContain("Browser TTS (Device Voices)");
    expect(picker).toContain("subscribeVoicesChanged");
    expect(picker).toContain("listDeviceVoices()");
    expect(picker).toContain("Offline");
    expect(picker).toContain("Network");
    // Every row has a working Preview button.
    expect(picker).toContain("Preview ${info.name}");
    expect(picker).toContain("previewDeviceVoice(info.voice)");
    // The chosen voiceURI persists and is honored.
    expect(picker).toContain("setBrowserVoiceUri(voiceURI)");
  });

  it("offers the neural audio cache clear button with live size", () => {
    expect(picker).toContain("Clear neural audio cache");
    expect(picker).toContain("clearTtsAudioCache");
    expect(picker).toContain("getTtsAudioCacheSize");
  });
});

describe("background playback wiring (provider + reader + worker)", () => {
  it("provider uses the exact artist and Page X/Y album metadata", () => {
    expect(provider).toContain("MEDIA_SESSION_ARTIST");
    expect(provider).toContain("buildMediaSessionAlbum");
    expect(provider).toContain('pageCount: track.pages.length');
  });

  it("provider registers the full mediaSession handler set incl. seekto", () => {
    for (const action of [
      '"play"',
      '"pause"',
      '"previoustrack"',
      '"nexttrack"',
      '"seekbackward"',
      '"seekforward"',
      '"seekto"',
    ]) {
      expect(provider).toContain(`setActionHandler(${action}`);
    }
  });

  it("provider never pauses playback when hidden; releases the wake lock", () => {
    // Hidden tabs keep narrating: the only hidden-side action is releasing
    // the (progressive enhancement) screen wake lock.
    expect(provider).toContain("createScreenWakeLock");
    expect(provider).toContain("void lock.release();");
    expect(provider).toContain("never pauses playback");
  });

  it("reader shows the neural buffering pulse and Prepare this page", () => {
    expect(reader).toContain("Buffering neural audio…");
    expect(reader).toContain("Prepare this page");
    expect(reader).toContain("prepareKittenPage");
    expect(reader).toContain("warmKittenEngine");
    expect(reader).toContain("}, 250);");
  });

  it("worker injects graphOptimizationLevel all + wasm EP and reports timings", () => {
    expect(worker).toContain('graphOptimizationLevel: "all"');
    expect(worker).toContain('executionProviders: ["wasm"]');
    expect(worker).toContain("appliedSessionOptions");
    expect(worker).toContain("phonemizeMs");
    expect(worker).toContain("inferMs");
    expect(worker).toContain("postMs");
  });
});