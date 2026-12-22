import { describe, expect, it } from "vitest";

import {
  WAV_BITS_PER_SAMPLE,
  WAV_CHANNELS,
  WAV_HEADER_BYTES,
  encodePcm16Wav,
  pcmToWavBlob,
  sanitizeWavSampleRate,
} from "./pcm-wav";
import { applyPlaybackSpeed, type SpeedableAudio } from "./playback";
import { KITTEN_MODEL_SPEED } from "./kitten-tts";

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function u16(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer).getUint16(offset, true);
}

function u32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer).getUint32(offset, true);
}

function i16(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer).getInt16(offset, true);
}

describe("KittenTTS PCM → WAV encoding (pitch-safe playback)", () => {
  it("writes a canonical 44-byte mono 16-bit header at the exact model rate", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const bytes = encodePcm16Wav(samples, 24000);

    // 44-byte canonical PCM header + 5 samples × 2 bytes.
    expect(WAV_HEADER_BYTES).toBe(44);
    expect(bytes.byteLength).toBe(44 + samples.length * 2);

    expect(ascii(bytes, 0, 4)).toBe("RIFF");
    expect(u32(bytes, 4)).toBe(bytes.byteLength - 8);
    expect(ascii(bytes, 8, 4)).toBe("WAVE");

    expect(ascii(bytes, 12, 4)).toBe("fmt ");
    expect(u32(bytes, 16)).toBe(16); // fmt chunk size
    expect(u16(bytes, 20)).toBe(1); // PCM
    expect(u16(bytes, 22)).toBe(WAV_CHANNELS);
    expect(WAV_CHANNELS).toBe(1);
    expect(u32(bytes, 24)).toBe(24000);
    expect(u32(bytes, 28)).toBe(24000 * 2); // byte rate = sampleRate × blockAlign
    expect(u16(bytes, 32)).toBe(2); // block align
    expect(u16(bytes, 34)).toBe(WAV_BITS_PER_SAMPLE);
    expect(WAV_BITS_PER_SAMPLE).toBe(16);

    expect(ascii(bytes, 36, 4)).toBe("data");
    expect(u32(bytes, 40)).toBe(samples.length * 2);
    expect(u32(bytes, 40)).toBe(bytes.byteLength - WAV_HEADER_BYTES);
  });

  it("preserves the model sample rate instead of coercing to 48 kHz", () => {
    const bytes = encodePcm16Wav(new Float32Array([0]), 44100);
    expect(u32(bytes, 24)).toBe(44100);
    expect(u32(bytes, 28)).toBe(44100 * 2);

    const lowRate = encodePcm16Wav(new Float32Array([0]), 16000);
    expect(u32(lowRate, 24)).toBe(16000);

    // Malformed rates fall back to KittenTTS's 24 kHz instead of producing 0.
    expect(u32(encodePcm16Wav(new Float32Array([0]), 0), 24)).toBe(24000);
    expect(sanitizeWavSampleRate(Number.NaN)).toBe(24000);
    expect(sanitizeWavSampleRate(-10)).toBe(24000);
  });

  it("clamps hot samples and coerces NaN/Infinity to silence", () => {
    const samples = new Float32Array([
      0,
      1,
      -1,
      2.5,
      -2.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]);
    const bytes = encodePcm16Wav(samples, 24000);
    const read = (index: number) => i16(bytes, WAV_HEADER_BYTES + index * 2);

    expect(read(0)).toBe(0);
    expect(read(1)).toBe(32767);
    expect(read(2)).toBe(-32767);
    expect(read(3)).toBe(32767); // clamped, cannot wrap to a negative click
    expect(read(4)).toBe(-32767);
    expect(read(5)).toBe(0);
    expect(read(6)).toBe(0);
    expect(read(7)).toBe(0);
  });

  it("wraps the bytes in an audio/wav Blob", () => {
    const blob = pcmToWavBlob(new Float32Array([0.25, -0.25]), 24000);
    expect(blob.type).toBe("audio/wav");
    expect(blob.size).toBe(44 + 4);
  });

  it("applies speed once with pitch preservation and keeps the model at 1.0x", () => {
    const audio: SpeedableAudio = {
      playbackRate: 1,
      defaultPlaybackRate: 1,
      preservesPitch: false,
    };
    applyPlaybackSpeed(audio, 2);

    // The element alone applies the user's speed…
    expect(audio.playbackRate).toBe(2);
    expect(audio.defaultPlaybackRate).toBe(2);
    expect(audio.preservesPitch).toBe(true);
    // …while KittenTTS synthesis always runs at 1.0×, so speed is never
    // double-applied and never resamples (which caused the high pitch).
    expect(KITTEN_MODEL_SPEED).toBe(1);
  });
});
