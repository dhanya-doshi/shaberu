/**
 * Mono 16-bit PCM → WAV encoding for KittenTTS playback.
 *
 * The local KittenTTS engine returns raw `Float32Array` PCM at the model's
 * exact `sampleRate` (24 kHz for KittenTTS 0.8 Nano). Web Audio's
 * `AudioBufferSourceNode.playbackRate` resamples that buffer like a turntable,
 * which shifts pitch — the "chipmunk" bug at 1.25x–2.00x. Encoding the same
 * PCM into a valid RIFF/WAVE container and playing it through an
 * `HTMLAudioElement` with `preservesPitch` gives time-stretched, pitch-stable
 * speed changes on desktop and mobile.
 *
 * The encoder is deliberately pure and DOM-free (only `Blob` in the blob
 * helper) so the byte layout is unit-testable: 44-byte canonical header, mono,
 * 16-bit little-endian samples, exact model sample rate — never the device's
 * AudioContext rate (commonly 48 kHz on Android).
 */

/** Canonical PCM WAV header size in bytes. */
export const WAV_HEADER_BYTES = 44;
/** One channel: the KittenTTS model is mono. */
export const WAV_CHANNELS = 1;
/** 16-bit signed little-endian samples. */
export const WAV_BITS_PER_SAMPLE = 16;

/**
 * The model's sample rate, clamped to a sane positive integer. KittenTTS 0.8
 * Nano reports 24000; the fallback only guards against a malformed result.
 */
export function sanitizeWavSampleRate(sampleRate: number): number {
  const rate = Number(sampleRate);
  if (!Number.isFinite(rate) || rate <= 0) return 24_000;
  return Math.max(1, Math.round(rate));
}

function writeAscii(view: DataView, offset: number, value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    view.setUint8(offset + index, value.charCodeAt(index) & 0xff);
  }
}

/**
 * Encode mono `Float32Array` PCM (nominally -1..1) into a canonical 44-byte
 * RIFF/WAVE buffer with 16-bit signed little-endian samples.
 *
 * Samples are clamped (and NaN/±Infinity coerced to silence) so a hot model
 * output can never wrap around into loud clicks.
 */
export function encodePcm16Wav(
  pcm: Float32Array,
  sampleRate: number,
): Uint8Array {
  const rate = sanitizeWavSampleRate(sampleRate);
  const samples = pcm instanceof Float32Array ? pcm : new Float32Array(0);
  const dataBytes = samples.length * (WAV_BITS_PER_SAMPLE / 8);
  const bytes = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(bytes.buffer);

  // RIFF chunk descriptor.
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true); // file size minus the first 8 bytes
  writeAscii(view, 8, "WAVE");

  // fmt sub-chunk (PCM).
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk body size
  view.setUint16(20, 1, true); // audio format 1 = PCM
  view.setUint16(22, WAV_CHANNELS, true);
  view.setUint32(24, rate, true);
  const blockAlign = WAV_CHANNELS * (WAV_BITS_PER_SAMPLE / 8);
  view.setUint32(28, rate * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, WAV_BITS_PER_SAMPLE, true);

  // data sub-chunk.
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < samples.length; index += 1) {
    const raw = samples[index];
    const sample = Number.isFinite(raw) ? Math.min(Math.max(raw, -1), 1) : 0;
    // 32767 keeps +1 inside int16; -1 maps to -32767 (a hair above the floor,
    // which avoids the asymmetric wrap some decoders produce at -32768).
    view.setInt16(WAV_HEADER_BYTES + index * 2, Math.round(sample * 32767), true);
  }
  return bytes;
}

/** Wrap encoded WAV bytes in an `audio/wav` Blob for an object URL. */
export function pcmToWavBlob(pcm: Float32Array, sampleRate: number): Blob {
  const bytes = encodePcm16Wav(pcm, sampleRate);
  // `bytes.buffer` is always a plain ArrayBuffer here (allocated locally), and
  // passing it directly satisfies BlobPart without a SharedArrayBuffer union.
  return new Blob([bytes.buffer as ArrayBuffer], { type: "audio/wav" });
}

// ---------------------------------------------------------------------------
// Silence trimming, raised-cosine fades, and breath pacing
// ---------------------------------------------------------------------------

/** Safety padding kept around trimmed speech (~20 ms at 24 kHz). */
export const PCM_TRIM_PAD_MS = 20;
/** Short raised-cosine fade-in/out so concatenated clauses never click (~15 ms). */
export const PCM_FADE_MS = 15;
/** Controlled mid-sentence breath between clauses (~40 ms). */
export const PCM_CLAUSE_JOIN_MS = 40;
/** Longer breath at the end of a sentence (~150 ms). */
export const PCM_SENTENCE_END_MS = 150;
/** Amplitude below which a sample counts as silence (~-46 dBFS). */
export const PCM_SILENCE_THRESHOLD = 0.004;

function sanitizeSample(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value > 1 ? 1 : value < -1 ? -1 : value;
}

/**
 * Trim leading/trailing near-silence from mono PCM while keeping a ~20 ms
 * safety pad. Samples are clamped to [-1, 1] and non-finite values become
 * silence so callers can never introduce NaN or clipping downstream.
 * Returns an empty Float32Array when the whole buffer is silence.
 */
export function trimPcmSilence(
  pcm: Float32Array,
  sampleRate: number,
  options: { threshold?: number; padMs?: number } = {},
): Float32Array {
  const input = pcm instanceof Float32Array ? pcm : new Float32Array(0);
  if (input.length === 0) return new Float32Array(0);
  const rate = sanitizeWavSampleRate(sampleRate);
  const threshold =
    typeof options.threshold === "number" &&
    Number.isFinite(options.threshold) &&
    options.threshold >= 0
      ? options.threshold
      : PCM_SILENCE_THRESHOLD;
  const padMs =
    typeof options.padMs === "number" && Number.isFinite(options.padMs)
      ? Math.max(0, options.padMs)
      : PCM_TRIM_PAD_MS;
  const padSamples = Math.round((padMs / 1000) * rate);

  let first = -1;
  let last = -1;
  for (let index = 0; index < input.length; index += 1) {
    const sample = sanitizeSample(input[index]);
    if (Math.abs(sample) > threshold) {
      if (first < 0) first = index;
      last = index;
    }
  }
  if (first < 0) return new Float32Array(0);

  const start = Math.max(0, first - padSamples);
  const end = Math.min(input.length, last + 1 + padSamples);
  const output = new Float32Array(end - start);
  for (let index = start; index < end; index += 1) {
    output[index - start] = sanitizeSample(input[index]);
  }
  return output;
}

/**
 * Apply a short raised-cosine fade-in and fade-out to a PCM buffer copy.
 * Fade length is clamped to half the buffer so tiny buffers stay intact.
 */
export function applyRaisedCosineFade(
  pcm: Float32Array,
  sampleRate: number,
  fadeMs: number = PCM_FADE_MS,
): Float32Array {
  const input = pcm instanceof Float32Array ? pcm : new Float32Array(0);
  const output = new Float32Array(input.length);
  for (let index = 0; index < input.length; index += 1) {
    output[index] = sanitizeSample(input[index]);
  }
  if (input.length === 0) return output;
  const rate = sanitizeWavSampleRate(sampleRate);
  const requested = Number.isFinite(fadeMs) ? Math.max(0, fadeMs) : 0;
  const fadeSamples = Math.min(
    Math.round((requested / 1000) * rate),
    Math.floor(input.length / 2),
  );
  if (fadeSamples <= 0) return output;
  for (let index = 0; index < fadeSamples; index += 1) {
    const gainIn = 0.5 * (1 - Math.cos((Math.PI * index) / fadeSamples));
    output[index] *= gainIn;
    const reverseIndex = input.length - 1 - index;
    const gainOut = 0.5 * (1 - Math.cos((Math.PI * index) / fadeSamples));
    output[reverseIndex] *= gainOut;
  }
  return output;
}

/** Trim edge silence then apply ~15 ms raised-cosine fades to one clause. */
export function prepareKittenClausePcm(
  pcm: Float32Array,
  sampleRate: number,
  options: { padMs?: number; fadeMs?: number; threshold?: number } = {},
): Float32Array {
  const trimmed = trimPcmSilence(pcm, sampleRate, {
    padMs: options.padMs ?? PCM_TRIM_PAD_MS,
    threshold: options.threshold ?? PCM_SILENCE_THRESHOLD,
  });
  if (trimmed.length === 0) return trimmed;
  return applyRaisedCosineFade(
    trimmed,
    sampleRate,
    options.fadeMs ?? PCM_FADE_MS,
  );
}

/** Concatenate PCM segments in order. */
export function concatPcm(parts: ArrayLike<Float32Array>): Float32Array {
  let total = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part instanceof Float32Array) total += part.length;
  }
  const output = new Float32Array(total);
  let offset = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!(part instanceof Float32Array)) continue;
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

/**
 * Join synthesized clauses with controlled breath pacing: ~40 ms between
 * clauses and ~150 ms at the sentence end. Each clause is edge-trimmed and
 * faded before joining so transitions never click.
 */
export function concatKittenClauses(
  clauses: ArrayLike<Float32Array>,
  sampleRate: number,
  options: {
    clauseGapMs?: number;
    sentenceEndMs?: number;
    padMs?: number;
    fadeMs?: number;
  } = {},
): Float32Array {
  const rate = sanitizeWavSampleRate(sampleRate);
  const clauseGapMs =
    typeof options.clauseGapMs === "number"
      ? Math.max(0, options.clauseGapMs)
      : PCM_CLAUSE_JOIN_MS;
  const sentenceEndMs =
    typeof options.sentenceEndMs === "number"
      ? Math.max(0, options.sentenceEndMs)
      : PCM_SENTENCE_END_MS;
  const gapSamples = Math.round((clauseGapMs / 1000) * rate);
  const endSamples = Math.round((sentenceEndMs / 1000) * rate);
  const prepared: Float32Array[] = [];
  for (let index = 0; index < clauses.length; index += 1) {
    const part = clauses[index];
    if (!(part instanceof Float32Array) || part.length === 0) continue;
    prepared.push(
      prepareKittenClausePcm(part, rate, {
        padMs: options.padMs,
        fadeMs: options.fadeMs,
      }),
    );
  }
  if (prepared.length === 0) return new Float32Array(0);
  let total = endSamples;
  for (const part of prepared) total += part.length;
  total += gapSamples * Math.max(prepared.length - 1, 0);
  const output = new Float32Array(total);
  let offset = 0;
  for (let index = 0; index < prepared.length; index += 1) {
    output.set(prepared[index], offset);
    offset += prepared[index].length;
    if (index < prepared.length - 1) offset += gapSamples;
  }
  // Trailing zeros implement the sentence-end breath.
  return output;
}

/** Decode a canonical mono 16-bit PCM WAV buffer back to Float32 PCM. */
export function decodePcm16Wav(
  input: ArrayBuffer | Uint8Array,
): { pcm: Float32Array; sampleRate: number; channels: number } | null {
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : null;
  if (!bytes || bytes.length < WAV_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let offset = 12;
  let sampleRate = 0;
  let channels = 1;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let dataStart = -1;
  let dataLength = 0;
  while (offset + 8 <= bytes.length) {
    const chunkId = tag(offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (chunkId === "fmt " && chunkSize >= 16 && body + 16 <= bytes.length) {
      audioFormat = view.getUint16(body, true);
      channels = Math.max(1, view.getUint16(body + 2, true));
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (chunkId === "data") {
      dataStart = body;
      dataLength = Math.min(chunkSize, bytes.length - body);
      break;
    }
    offset = body + chunkSize + (chunkSize % 2);
  }
  if (
    audioFormat !== 1 ||
    bitsPerSample !== 16 ||
    sampleRate <= 0 ||
    dataStart < 0 ||
    dataLength < 2
  ) {
    return null;
  }
  const frameCount = Math.floor(dataLength / (2 * channels));
  const pcm = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const byteOffset = dataStart + frame * 2 * channels;
    const sample = view.getInt16(byteOffset, true);
    pcm[frame] = sample / 32767;
  }
  return { pcm, sampleRate, channels };
}
