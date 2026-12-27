import { describe, expect, it } from "vitest";

import {
  PCM_CLAUSE_JOIN_MS,
  PCM_SENTENCE_END_MS,
  PCM_TRIM_PAD_MS,
  applyRaisedCosineFade,
  concatKittenClauses,
  concatPcm,
  decodePcm16Wav,
  encodePcm16Wav,
  pcmToWavBlob,
  prepareKittenClausePcm,
  trimPcmSilence,
} from "./pcm-wav";

/**
 * Batch 13 neural pipeline audio shaping:
 *
 * - Leading/trailing near-silence is trimmed with a ~20 ms safety pad, and
 *   the trimmer can never introduce NaN or clipping.
 * - Clauses get ~15 ms raised-cosine fades, ~40 ms mid-sentence breaths, and
 *   a ~150 ms sentence-end breath so concatenations never click.
 * - The WAV round-trip (encode → decode) preserves samples at 24 kHz.
 */

const RATE = 24_000;

function silence(samples: number): Float32Array {
  return new Float32Array(samples);
}

function tone(samples: number, amplitude = 0.8): Float32Array {
  const out = new Float32Array(samples);
  for (let index = 0; index < samples; index += 1) {
    out[index] = amplitude * Math.sin((2 * Math.PI * 440 * index) / RATE);
  }
  return out;
}

function ms(rate: number, milliseconds: number): number {
  return Math.round((milliseconds / 1000) * rate);
}

describe("trimPcmSilence (edge silence removal, NaN/clipping safe)", () => {
  it("removes leading and trailing near-silence but keeps the ~20 ms pad", () => {
    const pad = ms(RATE, PCM_TRIM_PAD_MS);
    const speech = tone(ms(RATE, 200));
    const input = new Float32Array(pad * 2 + speech.length + pad * 2);
    input.set(silence(pad * 2), 0);
    input.set(speech, pad * 2);
    input.set(silence(pad * 2), pad * 2 + speech.length);

    const trimmed = trimPcmSilence(input, RATE);

    // The pad survives on both sides; the far silence is gone.
    expect(trimmed.length).toBeLessThan(input.length);
    expect(trimmed.length).toBeGreaterThanOrEqual(speech.length);
    expect(trimmed.length).toBeLessThanOrEqual(speech.length + pad * 2 + 2);
    // First/last samples are within the pad region (quiet, but present).
    expect(Math.abs(trimmed[0])).toBeLessThan(0.01);
  });

  it("keeps speech that starts/ends right at the threshold edge", () => {
    const speech = tone(ms(RATE, 100), 0.5);
    const trimmed = trimPcmSilence(speech, RATE);
    expect(trimmed.length).toBe(speech.length);
  });

  it("never produces NaN and never clips for hot/NaN inputs", () => {
    const nasty = new Float32Array([
      NaN,
      Infinity,
      -Infinity,
      2.5,
      -2.5,
      ...tone(ms(RATE, 50), 1.4),
      NaN,
    ]);
    const trimmed = trimPcmSilence(nasty, RATE);
    for (let index = 0; index < trimmed.length; index += 1) {
      const sample = trimmed[index];
      expect(Number.isFinite(sample)).toBe(true);
      expect(Math.abs(sample)).toBeLessThanOrEqual(1);
    }
  });

  it("returns an empty buffer for all-silence and empty input", () => {
    expect(trimPcmSilence(silence(1000), RATE).length).toBe(0);
    expect(trimPcmSilence(new Float32Array(0), RATE).length).toBe(0);
  });
});

describe("applyRaisedCosineFade (~15 ms click-free edges)", () => {
  it("fades the first and last samples toward zero without NaN", () => {
    const input = tone(ms(RATE, 100));
    const faded = applyRaisedCosineFade(input, RATE);
    expect(faded.length).toBe(input.length);
    // Raised-cosine starts/ends at exactly zero gain (±0 preserved).
    expect(faded[0]).toBeCloseTo(0, 10);
    expect(faded[faded.length - 1]).toBeCloseTo(0, 10);
    // The second sample is already attenuated far below the input level.
    expect(Math.abs(faded[1])).toBeLessThan(Math.abs(input[1]));
    for (const sample of faded) {
      expect(Number.isFinite(sample)).toBe(true);
      expect(Math.abs(sample)).toBeLessThanOrEqual(1);
    }
  });

  it("keeps tiny buffers intact (fade clamped to half the buffer)", () => {
    const tiny = new Float32Array([0.5, -0.5, 0.25]);
    const faded = applyRaisedCosineFade(tiny, RATE);
    expect(faded.length).toBe(3);
    expect(Number.isFinite(faded[1])).toBe(true);
  });
});

describe("concatKittenClauses (breath pacing)", () => {
  it("adds a ~40 ms breath between clauses and a ~150 ms sentence-end breath", () => {
    const clauseA = tone(ms(RATE, 100));
    const clauseB = tone(ms(RATE, 100));
    const joined = concatKittenClauses([clauseA, clauseB], RATE);

    const gap = ms(RATE, PCM_CLAUSE_JOIN_MS);
    const end = ms(RATE, PCM_SENTENCE_END_MS);
    // Each clause is edge-trimmed to (almost) its full length; the joins add
    // the breath + sentence-end padding on top.
    expect(joined.length).toBeGreaterThanOrEqual(
      clauseA.length + clauseB.length + gap + end - 100,
    );
    // The tail is the sentence-end breath: quiet samples.
    let tailQuiet = true;
    for (
      let index = joined.length - end;
      index < joined.length;
      index += 1
    ) {
      if (Math.abs(joined[index]) > 0.001) tailQuiet = false;
    }
    expect(tailQuiet).toBe(true);
  });

  it("returns empty for no clauses and passes a single clause through prepare()", () => {
    expect(concatKittenClauses([], RATE).length).toBe(0);
    const single = tone(ms(RATE, 100));
    const joined = concatKittenClauses([single], RATE);
    expect(joined.length).toBeGreaterThan(0);
    expect(joined.length).toBeLessThanOrEqual(single.length + ms(RATE, PCM_SENTENCE_END_MS) + 2);
  });

  it("prepareKittenClausePcm trims then fades", () => {
    const pad = ms(RATE, PCM_TRIM_PAD_MS);
    const speech = tone(ms(RATE, 100));
    const input = new Float32Array(pad * 3 + speech.length);
    input.set(speech, pad * 3);
    const prepared = prepareKittenClausePcm(input, RATE);
    expect(prepared.length).toBeLessThan(input.length);
    expect(Math.abs(prepared[0])).toBeLessThan(0.05);
  });

  it("concatPcm preserves order and length", () => {
    const a = new Float32Array([0.1, 0.2]);
    const b = new Float32Array([0.3]);
    const joined = concatPcm([a, b]);
    expect(joined.length).toBe(3);
    expect(joined[0]).toBeCloseTo(0.1, 5);
    expect(joined[1]).toBeCloseTo(0.2, 5);
    expect(joined[2]).toBeCloseTo(0.3, 5);
  });
});

describe("WAV round-trip at the model rate", () => {
  it("encode → decode preserves samples at 24 kHz mono", () => {
    const pcm = tone(ms(RATE, 50), 0.6);
    const bytes = encodePcm16Wav(pcm, RATE);
    const decoded = decodePcm16Wav(bytes.buffer as ArrayBuffer);
    expect(decoded).not.toBeNull();
    expect(decoded?.sampleRate).toBe(RATE);
    expect(decoded?.channels).toBe(1);
    expect(decoded?.pcm.length).toBe(pcm.length);
    // 16-bit quantization: within one step of the original.
    for (let index = 0; index < pcm.length; index += 1) {
      expect(Math.abs((decoded?.pcm[index] ?? 0) - pcm[index])).toBeLessThan(
        1 / 32767 + 1e-6,
      );
    }
  });

  it("rejects non-WAV input", () => {
    expect(decodePcm16Wav(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(decodePcm16Wav(new Uint8Array(0))).toBeNull();
  });

  it("pcmToWavBlob produces a decodable audio/wav blob", async () => {
    const pcm = tone(ms(RATE, 20), 0.5);
    const blob = pcmToWavBlob(pcm, RATE);
    expect(blob.type).toBe("audio/wav");
    const decoded = decodePcm16Wav(await blob.arrayBuffer());
    expect(decoded?.pcm.length).toBe(pcm.length);
  });
});