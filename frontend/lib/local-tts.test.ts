import { describe, expect, it } from "vitest";

import {
  LocalTtsError,
  encodeWav,
  prepareSentence,
  resolveSentenceEngine,
  synthesizeChapter,
  synthesizeForPlayback,
  synthesizeKokoro,
} from "./local-tts";
import { SHABERU_VOICE_CATALOG, findVoice } from "./voices";
import type { VoicePreset } from "./types";

function preset(id: string): VoicePreset {
  const found = findVoice(id);
  if (!found) throw new Error(`missing catalog voice ${id}`);
  return found;
}

describe("resolveSentenceEngine", () => {
  it("uses the device engine for missing or web-speech presets", () => {
    expect(resolveSentenceEngine(null)).toBe("device");
    expect(resolveSentenceEngine(preset("in-veda"))).toBe("device");
    expect(resolveSentenceEngine(preset("hk-wan"))).toBe("device");
  });

  it("uses Kokoro for every Kokoro catalog voice", () => {
    const kokoro = SHABERU_VOICE_CATALOG.filter(
      (voice) => voice.engine === "kokoro",
    );
    expect(kokoro.length).toBeGreaterThan(0);
    for (const voice of kokoro) {
      expect(resolveSentenceEngine(voice)).toBe("kokoro");
    }
  });

  it("uses Kokoro for multilingual v1.0 voices", () => {
    expect(resolveSentenceEngine(preset("jp-hikari"))).toBe("kokoro");
    expect(resolveSentenceEngine(preset("jp-kumo"))).toBe("kokoro");
    expect(resolveSentenceEngine(preset("cn-ling"))).toBe("kokoro");
    expect(resolveSentenceEngine(preset("cn-wei"))).toBe("kokoro");
    expect(resolveSentenceEngine(preset("in-tara"))).toBe("kokoro");
    expect(resolveSentenceEngine(preset("in-arjun"))).toBe("kokoro");
    expect(resolveSentenceEngine(preset("fr-celeste"))).toBe("kokoro");
    expect(resolveSentenceEngine(preset("es-luna"))).toBe("kokoro");
    expect(resolveSentenceEngine(preset("es-mateo"))).toBe("kokoro");
  });
});

describe("encodeWav", () => {
  it("writes a canonical 16-bit PCM WAV header and payload", async () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1.5, -1.5]);
    const blob = encodeWav(samples, 24000);
    expect(blob.type).toBe("audio/wav");
    expect(blob.size).toBe(44 + samples.length * 2);

    const buffer = await blob.arrayBuffer();
    const view = new DataView(buffer);
    const ascii = (offset: number) =>
      String.fromCharCode(
        view.getUint8(offset),
        view.getUint8(offset + 1),
        view.getUint8(offset + 2),
        view.getUint8(offset + 3),
      );
    expect(ascii(0)).toBe("RIFF");
    expect(ascii(8)).toBe("WAVE");
    expect(ascii(12)).toBe("fmt ");
    expect(ascii(36)).toBe("data");
    expect(view.getUint32(4, true)).toBe(36 + samples.length * 2);
    expect(view.getUint32(24, true)).toBe(24000);
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint16(34, true)).toBe(16); // bit depth
    // Samples are clamped to [-1, 1] before int16 encoding.
    expect(view.getInt16(44 + 3 * 2, true)).toBe(0x7fff);
    expect(view.getInt16(44 + 4 * 2, true)).toBe(-0x8000);
  });
});

describe("synthesizeForPlayback", () => {
  it("narrates device-only voices with the Web Speech engine", async () => {
    const speech = await synthesizeForPlayback(
      "This is a test sentence.",
      "hk-wan",
      1,
    );
    expect(speech.kind).toBe("device");
    if (speech.kind !== "device") return;
    expect(speech.lang).toBe("zh-HK");
    expect(speech.rate).toBe(1);
    expect(speech.wordBoundaries.length).toBeGreaterThan(0);
    expect(speech.durationMs).toBeGreaterThan(0);
  });

  it("scales device narration duration by playback speed", async () => {
    const slow = await synthesizeForPlayback("Hello there.", "in-veda", 0.5);
    const fast = await synthesizeForPlayback("Hello there.", "in-veda", 2);
    expect(slow.kind).toBe("device");
    expect(fast.kind).toBe("device");
    if (slow.kind !== "device" || fast.kind !== "device") return;
    expect(slow.durationMs).toBeGreaterThan(fast.durationMs);
  });

  it("falls back to the device engine while Kokoro is unavailable", async () => {
    // In Node (and on first paint) the Kokoro worker cannot start, so the
    // instant Web Speech fallback must keep playback going.
    const speech = await synthesizeForPlayback(
      "Falling back instantly.",
      "us-ava",
      1,
    );
    expect(speech.kind).toBe("device");
  });

  it("falls back to the default narrator for unknown voice ids", async () => {
    const speech = await synthesizeForPlayback("Unknown voice.", "no-such-voice", 1);
    expect(speech.kind).toBe("device");
  });
});

describe("synthesizeKokoro", () => {
  it("rejects device-only voices", async () => {
    await expect(synthesizeKokoro("Hello.", "hk-wan")).rejects.toBeInstanceOf(
      LocalTtsError,
    );
    await expect(synthesizeKokoro("Hello.", "hk-wan")).rejects.toMatchObject({
      code: "voice-not-kokoro",
    });
  });

  it("rejects when the engine is not ready", async () => {
    await expect(synthesizeKokoro("Hello.", "us-ava")).rejects.toMatchObject({
      code: "engine-not-ready",
    });
  });

  it("rejects unknown voices", async () => {
    await expect(synthesizeKokoro("Hello.", "nope")).rejects.toMatchObject({
      code: "unknown-voice",
    });
  });
});

describe("synthesizeChapter", () => {
  it("requires the in-browser Kokoro engine", async () => {
    await expect(
      synthesizeChapter(["A sentence."], "hk-wan"),
    ).rejects.toMatchObject({ code: "voice-not-kokoro" });
    await expect(
      synthesizeChapter(["A sentence."], "us-ava"),
    ).rejects.toMatchObject({ code: "engine-not-ready" });
  });

  it("accepts multilingual Kokoro voices once the engine is ready", async () => {
    // Device voices are rejected synchronously; Kokoro voices only fail on
    // readiness here (the worker is unavailable in the Node test runtime).
    await expect(
      synthesizeChapter(["こんにちは。"], "jp-hikari"),
    ).rejects.toMatchObject({ code: "engine-not-ready" });
  });
});

describe("prepareSentence", () => {
  it("is a silent no-op while the engine is not ready", () => {
    expect(() => prepareSentence("Next sentence.", "us-ava")).not.toThrow();
    expect(() => prepareSentence("   ", "us-ava")).not.toThrow();
    expect(() => prepareSentence("Next sentence.", "hk-wan")).not.toThrow();
  });
});
