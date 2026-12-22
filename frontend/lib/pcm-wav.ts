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
