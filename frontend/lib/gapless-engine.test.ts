import { describe, expect, it, vi } from "vitest";

import {
  GaplessAudioEngine,
  type GaplessAudioBuffer,
  type GaplessAudioContext,
  type GaplessAudioSourceNode,
} from "./gapless-engine";

/**
 * The scheduling logic is exercised against a mock AudioContext so the
 * gapless behaviour (back-to-back start times, eviction, hot-swap
 * invalidation, rate re-timing) is verified without a browser.
 */

const SAMPLE_RATE = 8000; // 8000 samples => exactly 1.0s buffers

class MockBuffer implements GaplessAudioBuffer {
  data: Float32Array;

  constructor(
    public readonly duration: number,
    public readonly sampleRate: number,
  ) {
    this.data = new Float32Array(Math.round(duration * sampleRate));
  }

  getChannelData(): Float32Array {
    return this.data;
  }

  copyToChannel(source: Float32Array): void {
    this.data = source.slice();
  }
}

class MockSource implements GaplessAudioSourceNode {
  buffer: GaplessAudioBuffer | null = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  started = false;
  stopped = false;
  startWhen: number | undefined;
  startOffset: number | undefined;
  connects = 0;
  disconnects = 0;

  connect(): void {
    this.connects += 1;
  }

  disconnect(): void {
    this.disconnects += 1;
  }

  start(when?: number, offset?: number): void {
    if (this.started) throw new Error("source already started");
    this.started = true;
    this.startWhen = when;
    this.startOffset = offset;
  }

  stop(): void {
    this.stopped = true;
  }

  /** Simulate the browser firing `ended` for this source. */
  fireEnded(): void {
    this.onended?.();
  }
}

class MockContext implements GaplessAudioContext {
  currentTime = 100; // arbitrary non-zero clock
  state = "running";
  destination = { kind: "destination" };
  sources: MockSource[] = [];
  bufferCount = 0;

  createBuffer(_channels: number, length: number, sampleRate: number): GaplessAudioBuffer {
    this.bufferCount += 1;
    return new MockBuffer(length / sampleRate, sampleRate);
  }

  createBufferSource(): GaplessAudioSourceNode {
    const source = new MockSource();
    this.sources.push(source);
    return source;
  }

  async resume(): Promise<void> {
    this.state = "running";
  }
}

function oneSecondPcm(): Float32Array {
  return new Float32Array(SAMPLE_RATE);
}

function buildEngine(
  callbacks: { onSentenceStart?: (i: number) => void; onSentenceEnd?: (i: number) => void } = {},
) {
  const ctx = new MockContext();
  const engine = new GaplessAudioEngine(ctx, callbacks);
  return { ctx, engine };
}

describe("GaplessAudioEngine", () => {
  it("schedules prefetched sentences back-to-back with zero gap", () => {
    const { ctx, engine } = buildEngine();
    // Prefetch three sentences ahead of playback.
    engine.push(0, oneSecondPcm(), SAMPLE_RATE);
    engine.push(1, oneSecondPcm(), SAMPLE_RATE);
    engine.push(2, oneSecondPcm(), SAMPLE_RATE);

    engine.start(0);

    expect(ctx.sources).toHaveLength(3);
    const t0 = ctx.sources[0].startWhen as number;
    // Each sentence starts exactly when the previous one ends (1.0s each).
    expect(ctx.sources[1].startWhen).toBeCloseTo(t0 + 1, 6);
    expect(ctx.sources[2].startWhen).toBeCloseTo(t0 + 2, 6);
    // Every source is connected to the destination and carries its buffer.
    for (const source of ctx.sources) {
      expect(source.connects).toBe(1);
      expect(source.buffer).not.toBeNull();
    }
  });

  it("schedules a sentence the moment its buffer arrives mid-playback", () => {
    const { ctx, engine } = buildEngine();
    engine.push(0, oneSecondPcm(), SAMPLE_RATE);
    engine.start(0);
    expect(ctx.sources).toHaveLength(1);

    // Sentence 1 is synthesized while 0 plays; it must be chained onto 0's end.
    engine.push(1, oneSecondPcm(), SAMPLE_RATE);
    expect(ctx.sources).toHaveLength(2);
    const t0 = ctx.sources[0].startWhen as number;
    expect(ctx.sources[1].startWhen).toBeCloseTo(t0 + 1, 6);
  });

  it("evicts played buffers (via context sources)", () => {
    const ctx = new MockContext();
    const onSentenceEnd = vi.fn();
    const engine = new GaplessAudioEngine(ctx, { onSentenceEnd });
    engine.push(0, oneSecondPcm(), SAMPLE_RATE);
    engine.push(1, oneSecondPcm(), SAMPLE_RATE);
    engine.start(0);
    expect(engine.cacheSize()).toBe(2);

    ctx.sources[0].fireEnded();
    expect(onSentenceEnd).toHaveBeenCalledWith(0);
    // Buffer 0 evicted; buffer 1 still cached.
    expect(engine.cacheSize()).toBe(1);
  });

  it("cancels stale buffers and sources on voice hot-swap invalidate()", () => {
    const ctx = new MockContext();
    const onSentenceEnd = vi.fn();
    const engine = new GaplessAudioEngine(ctx, { onSentenceEnd });
    engine.push(0, oneSecondPcm(), SAMPLE_RATE);
    engine.push(1, oneSecondPcm(), SAMPLE_RATE);
    engine.start(0);
    const generationBefore = engine.getGeneration();
    const staleEnded = ctx.sources[0].onended as (() => void) | null;

    engine.invalidate();

    expect(engine.getGeneration()).toBe(generationBefore + 1);
    expect(engine.cacheSize()).toBe(0);
    expect(engine.isPlaying()).toBe(false);
    for (const source of ctx.sources) expect(source.stopped).toBe(true);

    // A late callback from the old voice must be ignored (generation guard).
    staleEnded?.();
    expect(onSentenceEnd).not.toHaveBeenCalled();
  });

  it("re-times playback on speed change without re-decoding buffers", () => {
    const ctx = new MockContext();
    const engine = new GaplessAudioEngine(ctx);
    engine.push(0, oneSecondPcm(), SAMPLE_RATE);
    engine.push(1, oneSecondPcm(), SAMPLE_RATE);
    engine.start(0);
    expect(engine.cacheSize()).toBe(2);

    // Move halfway into sentence 0 (measured from its real start time), then
    // double the speed.
    const t0 = ctx.sources[0].startWhen as number;
    ctx.currentTime = t0 + 0.5;
    const sourcesBefore = ctx.sources.length;
    engine.setRate(2);

    expect(engine.getRate()).toBe(2);
    // Cached buffers are kept (no re-synthesis): still two buffers.
    expect(engine.cacheSize()).toBe(2);
    // setRate restarts sentence 0 from its offset, then re-times sentence 1,
    // so the two newest sources are [sentence0@0.5, sentence1] at rate 2.
    const restart = ctx.sources[ctx.sources.length - 2];
    const next = ctx.sources[ctx.sources.length - 1];
    expect(restart.playbackRate.value).toBe(2);
    expect(restart.startOffset).toBeCloseTo(0.5, 6);
    expect(next.playbackRate.value).toBe(2);
    expect(next.startOffset).toBe(0);
    expect(ctx.sources.length).toBeGreaterThan(sourcesBefore);
  });

  it("pauses and resumes at the same offset", () => {
    const ctx = new MockContext();
    const engine = new GaplessAudioEngine(ctx);
    engine.push(0, oneSecondPcm(), SAMPLE_RATE);
    engine.start(0);
    const t0 = ctx.sources[0].startWhen as number;
    ctx.currentTime = t0 + 0.4;
    engine.pause();
    expect(engine.isPlaying()).toBe(false);
    const position = engine.position();
    expect(position?.index).toBe(0);
    expect(position?.offsetSec).toBeCloseTo(0.4, 6);

    const sourcesBefore = ctx.sources.length;
    engine.resume();
    expect(engine.isPlaying()).toBe(true);
    const restarted = ctx.sources[ctx.sources.length - 1];
    expect(restarted.startOffset).toBeCloseTo(0.4, 6);
    expect(ctx.sources.length).toBeGreaterThan(sourcesBefore);
  });

  it("reports the sounding sentence position for word highlighting", () => {
    const ctx = new MockContext();
    const engine = new GaplessAudioEngine(ctx);
    engine.push(0, oneSecondPcm(), SAMPLE_RATE);
    engine.push(1, oneSecondPcm(), SAMPLE_RATE);
    engine.start(0);
    const t0 = ctx.sources[0].startWhen as number;

    ctx.currentTime = t0 + 0.25;
    expect(engine.position()?.index).toBe(0);
    expect(engine.position()?.offsetSec).toBeCloseTo(0.25, 6);

    ctx.currentTime = t0 + 1.2; // now inside sentence 1 (starts at t0 + 1)
    expect(engine.position()?.index).toBe(1);
  });

  it("stops cleanly and disposes", () => {
    const ctx = new MockContext();
    const engine = new GaplessAudioEngine(ctx);
    engine.push(0, oneSecondPcm(), SAMPLE_RATE);
    engine.start(0);
    engine.stop();
    expect(engine.isPlaying()).toBe(false);
    expect(engine.cacheSize()).toBe(0);
    for (const source of ctx.sources) expect(source.stopped).toBe(true);
    engine.dispose();
    expect(engine.getGeneration()).toBeGreaterThan(0);
  });
});
