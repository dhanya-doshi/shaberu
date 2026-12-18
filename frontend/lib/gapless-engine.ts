/**
 * Gapless Web Audio scheduler for the Kokoro sentence queue.
 *
 * The speech worker returns raw 24 kHz PCM per sentence. Instead of encoding
 * each sentence to a WAV blob and handing it to an <audio> element (which
 * introduces a decode + element-swap gap between sentences), this engine turns
 * the PCM straight into `AudioBuffer`s and schedules consecutive sentences
 * back-to-back on the Web Audio clock (`source.start(nextStartTime)`), so a
 * sentence begins at the exact sample the previous one ends.
 *
 * Design goals:
 * - **Rolling lookahead cache.** The provider synthesizes the next few readable
 *   sentences ahead; the engine buffers them and evicts each one the moment it
 *   finishes playing, keeping RAM flat.
 * - **Zero re-synthesis on speed changes.** `setRate()` reschedules the timing
 *   (and restarts the current sentence from its offset at the new
 *   `playbackRate`) but never throws away cached buffers.
 * - **Instant voice hot-swaps.** `invalidate()` bumps a generation token, stops
 *   every scheduled source, and clears the cache; stale `onended` callbacks
 *   from the old voice are ignored via the generation guard.
 *
 * The audio context is injected so the scheduling logic is unit-testable
 * without a browser (see `gapless-engine.test.ts`).
 */

/** Minimal surface of `AudioBuffer` this engine uses. */
export interface GaplessAudioBuffer {
  readonly duration: number;
  readonly sampleRate: number;
  getChannelData(channel: number): Float32Array;
  copyToChannel(source: Float32Array, channelNumber: number): void;
}

/** Minimal surface of `AudioBufferSourceNode` this engine uses. */
export interface GaplessAudioSourceNode {
  buffer: GaplessAudioBuffer | null;
  playbackRate: { value: number };
  connect(destination: unknown): void;
  disconnect(): void;
  start(when?: number, offset?: number): void;
  stop(when?: number): void;
  onended: (() => void) | null;
}

/** Minimal surface of `AudioContext` this engine uses. */
export interface GaplessAudioContext {
  readonly currentTime: number;
  readonly state: string;
  readonly destination: unknown;
  createBuffer(
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ): GaplessAudioBuffer;
  createBufferSource(): GaplessAudioSourceNode;
  resume(): Promise<void>;
}

export interface GaplessEngineCallbacks {
  /** Fired when playback begins (or restarts) on a sentence. */
  onSentenceStart?: (index: number) => void;
  /** Fired when a sentence finishes playing naturally. */
  onSentenceEnd?: (index: number) => void;
}

/** Small lead-in so the first `start()` never lands in the past. */
const HEADROOM_SECONDS = 0.08;
/** Hard ceiling on cached buffers so a long prefetch can't grow RAM. */
const MAX_CACHED_BUFFERS = 6;

interface ScheduledSentence {
  index: number;
  source: GaplessAudioSourceNode;
  /** AudioContext time the source was started at. */
  startTime: number;
  /** Portion of the buffer scheduled (duration / rate, minus any offset). */
  scheduledSpan: number;
  generation: number;
  ended: boolean;
}

export interface GaplessPosition {
  /** Global sentence index currently sounding. */
  index: number;
  /** Seconds elapsed inside that sentence. */
  offsetSec: number;
  /** Seconds the current sentence spans at the active rate. */
  durationSec: number;
}

export class GaplessAudioEngine {
  private readonly ctx: GaplessAudioContext;
  private readonly callbacks: GaplessEngineCallbacks;

  /** Rolling cache: sentence index -> decoded PCM buffer. */
  private readonly cache = new Map<number, GaplessAudioBuffer>();
  /** Sources scheduled on the clock (past + future). */
  private scheduled: ScheduledSentence[] = [];

  private generation = 0;
  private playing = false;
  private rate = 1;

  /** Next sentence index to schedule. */
  private scheduleCursor = 0;
  /** AudioContext time at which ``scheduleCursor`` will start. */
  private nextStartTime = 0;
  /** Sentence playback was started from (first scheduled uses the offset). */
  private startedIndex = -1;
  private startOffsetSec = 0;

  /** Remembered position while paused (index + offset into it). */
  private pausedPosition: GaplessPosition | null = null;
  private disposed = false;

  constructor(ctx: GaplessAudioContext, callbacks: GaplessEngineCallbacks = {}) {
    this.ctx = ctx;
    this.callbacks = callbacks;
  }

  // -- introspection (also used by tests) --------------------------------

  getGeneration(): number {
    return this.generation;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  getRate(): number {
    return this.rate;
  }

  cacheSize(): number {
    return this.cache.size;
  }

  scheduledCount(): number {
    return this.scheduled.length;
  }

  /** Current listening position, or null when idle/paused-at-start. */
  position(): GaplessPosition | null {
    if (this.pausedPosition) return this.pausedPosition;
    if (!this.playing || this.startedIndex < 0) return null;
    const now = this.ctx.currentTime;
    // The sounding sentence is the latest scheduled one that has begun.
    let current: ScheduledSentence | null = null;
    for (const record of this.scheduled) {
      if (record.startTime <= now && !record.ended) current = record;
      else if (record.startTime > now) break;
    }
    if (!current) {
      // Between sentences (or before the first begins): report the next one.
      const next = this.scheduled.find(
        (record) => record.startTime > now && !record.ended,
      );
      if (next) {
        const buffer = this.cache.get(next.index);
        return {
          index: next.index,
          offsetSec: 0,
          durationSec: buffer ? buffer.duration / this.rate : 0,
        };
      }
      return null;
    }
    const offset = Math.min(Math.max(now - current.startTime, 0), current.scheduledSpan);
    return { index: current.index, offsetSec: offset, durationSec: current.scheduledSpan };
  }

  // -- feeding audio ------------------------------------------------------

  /**
   * Cache one synthesized sentence. PCM is copied into an AudioBuffer; the
   * caller's Float32Array may be reused/freed afterwards. When the pushed
   * sentence is the next one to play, it is scheduled immediately so the queue
   * stays gapless as synthesis finishes ahead of playback.
   */
  push(index: number, pcm: Float32Array, sampleRate: number): void {
    if (this.disposed || !Number.isFinite(index)) return;
    const length = Math.max(pcm.length, 1);
    const buffer = this.ctx.createBuffer(1, length, sampleRate || 24000);
    buffer.copyToChannel(pcm, 0);
    this.cache.set(index, buffer);
    this.enforceCacheCap();
    if (this.playing && index === this.scheduleCursor) this.scheduleAvailable();
  }

  /** Drop a cached sentence (e.g. its synthesis was cancelled). */
  drop(index: number): void {
    this.cache.delete(index);
  }

  // -- transport -----------------------------------------------------------

  /** Begin (or restart) playback from ``startIndex`` at an optional offset. */
  start(startIndex: number, offsetSec = 0): void {
    if (this.disposed) return;
    this.stopSources();
    this.pausedPosition = null;
    this.playing = true;
    this.startedIndex = startIndex;
    this.startOffsetSec = Math.max(offsetSec, 0);
    this.scheduleCursor = startIndex;
    this.nextStartTime = this.ctx.currentTime + HEADROOM_SECONDS;
    this.scheduleAvailable();
    this.callbacks.onSentenceStart?.(startIndex);
    void this.ctx.resume?.();
  }

  pause(): void {
    if (this.disposed || !this.playing) return;
    const position = this.position();
    this.pausedPosition = position;
    this.playing = false;
    this.stopSources();
  }

  resume(): void {
    if (this.disposed || this.playing) return;
    const position = this.pausedPosition;
    this.pausedPosition = null;
    if (!position) {
      this.start(this.scheduleCursor);
      return;
    }
    this.start(position.index, position.offsetSec);
  }

  stop(): void {
    if (this.disposed) return;
    this.playing = false;
    this.pausedPosition = null;
    this.stopSources();
    this.cache.clear();
    this.startedIndex = -1;
    this.scheduleCursor = 0;
  }

  /**
   * Change playback speed without re-synthesizing. The current sentence is
   * restarted from its present offset at the new rate and every cached buffer
   * is re-timed; nothing is decoded again.
   */
  setRate(rate: number): void {
    if (this.disposed) return;
    const next = Math.min(Math.max(rate, 0.5), 3);
    if (next === this.rate) return;
    const position = this.playing ? this.position() : this.pausedPosition;
    this.rate = next;
    if (!this.playing) {
      this.pausedPosition = position;
      return;
    }
    if (position) this.start(position.index, position.offsetSec);
    else this.scheduleAvailable();
  }

  /** Jump to a sentence (optionally part-way in) and keep playing. */
  seek(index: number, offsetSec = 0): void {
    if (this.disposed) return;
    if (this.playing) this.start(index, offsetSec);
    else this.pausedPosition = { index, offsetSec, durationSec: 0 };
  }

  /**
   * Invalidate everything for a voice hot-swap: bump the generation so stale
   * callbacks are ignored, stop all sources, and clear cached buffers.
   */
  invalidate(): void {
    this.generation += 1;
    this.playing = false;
    this.pausedPosition = null;
    this.stopSources();
    this.cache.clear();
    this.startedIndex = -1;
    this.scheduleCursor = 0;
    this.nextStartTime = 0;
    this.startOffsetSec = 0;
  }

  dispose(): void {
    this.invalidate();
    this.disposed = true;
  }

  // -- internals -----------------------------------------------------------

  /** Schedule every contiguous cached sentence from the cursor, back-to-back. */
  private scheduleAvailable(): void {
    const generation = this.generation;
    while (this.cache.has(this.scheduleCursor)) {
      const index = this.scheduleCursor;
      const buffer = this.cache.get(index);
      if (!buffer) break;
      const isFirst = index === this.startedIndex;
      const offset = isFirst ? Math.min(this.startOffsetSec, buffer.duration) : 0;
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = this.rate;
      source.connect(this.ctx.destination);
      const when = Math.max(this.nextStartTime, this.ctx.currentTime);
      const record: ScheduledSentence = {
        index,
        source,
        startTime: when,
        scheduledSpan: (buffer.duration - offset) / this.rate,
        generation,
        ended: false,
      };
      source.onended = () => this.handleEnded(record);
      try {
        source.start(when, offset);
      } catch {
        // A source can only be started once; ignore double-start races.
      }
      this.scheduled.push(record);
      this.nextStartTime = when + record.scheduledSpan;
      this.scheduleCursor = index + 1;
      this.startOffsetSec = 0;
    }
  }

  private handleEnded(record: ScheduledSentence): void {
    // Ignore callbacks from sources stopped by an invalidation/seek.
    if (record.generation !== this.generation || this.disposed) return;
    record.ended = true;
    this.callbacks.onSentenceEnd?.(record.index);
    this.evictPlayed();
  }

  /** Evict buffers whose sentence has finished, keeping RAM flat. */
  private evictPlayed(): void {
    this.scheduled = this.scheduled.filter((record) => {
      if (!record.ended) return true;
      this.cache.delete(record.index);
      return false;
    });
    this.enforceCacheCap();
  }

  private enforceCacheCap(): void {
    // Never hold more than the lookahead window plus a small margin.
    while (this.cache.size > MAX_CACHED_BUFFERS) {
      let oldest: number | null = null;
      for (const index of this.cache.keys()) {
        if (oldest === null || index < oldest) oldest = index;
      }
      if (oldest === null) break;
      this.cache.delete(oldest);
    }
  }

  private stopSources(): void {
    for (const record of this.scheduled) {
      record.source.onended = null;
      try {
        record.source.stop();
      } catch {
        // Stopping an already-stopped/never-started source is a no-op error.
      }
      try {
        record.source.disconnect();
      } catch {
        // Ignore disconnect races.
      }
    }
    this.scheduled = [];
  }
}

/** Create the shared AudioContext, or null when Web Audio is unavailable. */
export function createGaplessContext(): GaplessAudioContext | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as {
    AudioContext?: new () => GaplessAudioContext;
    webkitAudioContext?: new () => GaplessAudioContext;
  };
  const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}
