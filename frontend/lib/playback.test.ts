import { describe, expect, it } from "vitest";

import {
  applyPlaybackSpeed,
  buildPlaybackQueue,
  clampPlaybackSpeed,
  enforcePlaybackSpeed,
  formatPlaybackPosition,
  nextReadableSentenceIndex,
  PLAYBACK_SPEED_STORAGE_KEY,
  readResumePosition,
  readStoredPlaybackSpeed,
  resolveNaturalEndAdvance,
  storePlaybackSpeed,
  writeResumePosition,
  type PlaybackQueueItem,
  type SpeedableAudio,
  type StringStorage,
} from "./playback";

class MemoryStorage implements StringStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function fakeAudio(rate = 1): SpeedableAudio {
  return {
    defaultPlaybackRate: rate,
    playbackRate: rate,
    preservesPitch: false,
  };
}

describe("playback speed", () => {
  it("sets defaultPlaybackRate, playbackRate and preservesPitch", () => {
    const audio = fakeAudio();
    const applied = applyPlaybackSpeed(audio, 1.6);
    expect(applied).toBe(1.6);
    expect(audio.defaultPlaybackRate).toBe(1.6);
    expect(audio.playbackRate).toBe(1.6);
    expect(audio.preservesPitch).toBe(true);
  });

  it("clamps and rounds out-of-range speeds", () => {
    expect(clampPlaybackSpeed(0.1)).toBe(0.5);
    expect(clampPlaybackSpeed(9)).toBe(3);
    expect(clampPlaybackSpeed(1.24)).toBe(1.2);
    expect(clampPlaybackSpeed(Number.NaN)).toBe(1);
  });

  it("keeps the chosen speed across sentence changes", () => {
    const storage = new MemoryStorage();
    expect(storePlaybackSpeed(1.7, storage)).toBe(1.7);
    expect(storage.getItem(PLAYBACK_SPEED_STORAGE_KEY)).toBe("1.7");

    // A pre-buffered next-sentence Audio object starts from the persisted rate.
    const stored = readStoredPlaybackSpeed(storage);
    const active = fakeAudio();
    const prebuffered = fakeAudio();
    applyPlaybackSpeed(active, stored);
    applyPlaybackSpeed(prebuffered, stored);

    expect(active.playbackRate).toBe(1.7);
    expect(active.defaultPlaybackRate).toBe(1.7);
    expect(prebuffered.playbackRate).toBe(1.7);
    expect(prebuffered.defaultPlaybackRate).toBe(1.7);
  });

  it("re-asserts the speed when a browser resets it to 1.0x", () => {
    const audio = fakeAudio();
    applyPlaybackSpeed(audio, 2);
    // Browsers reset playbackRate on loadedmetadata / canplay / play.
    audio.playbackRate = 1;
    expect(enforcePlaybackSpeed(audio, 2)).toBe(true);
    expect(audio.playbackRate).toBe(2);
    expect(audio.defaultPlaybackRate).toBe(2);
  });

  it("does not loop when ratechange fires while the speed already matches", () => {
    const audio = fakeAudio();
    applyPlaybackSpeed(audio, 1.5);
    expect(enforcePlaybackSpeed(audio, 1.5)).toBe(false);
  });

  it("falls back to 1.0x for missing or malformed storage", () => {
    const storage = new MemoryStorage();
    storage.setItem(PLAYBACK_SPEED_STORAGE_KEY, "not-a-number");
    expect(readStoredPlaybackSpeed(storage)).toBe(1);

    const broken: StringStorage = {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    };
    expect(readStoredPlaybackSpeed(broken)).toBe(1);
    expect(() => storePlaybackSpeed(1.3, broken)).not.toThrow();
  });
});

describe("sentence resume", () => {
  it("persists and reads the exact page and sentence offset", () => {
    const storage = new MemoryStorage();
    writeResumePosition("doc-1", { page: 4, sentence: 9 }, storage);

    expect(readResumePosition("doc-1", storage)).toEqual({ page: 4, sentence: 9 });
    expect(readResumePosition("doc-2", storage)).toBeNull();
    expect(formatPlaybackPosition(4, 9)).toBe("Page 4 · Line 10");
  });

  it("clamps negative resume values", () => {
    const storage = new MemoryStorage();
    expect(writeResumePosition("doc", { page: 0, sentence: -3 }, storage)).toEqual({
      page: 1,
      sentence: 0,
    });
    expect(readResumePosition("doc", storage)).toEqual({ page: 1, sentence: 0 });
  });
});

describe("buildPlaybackQueue", () => {
  const pages = [
    { page: 1, sentences: ["One.", "Two."] },
    { page: 2, sentences: ["Three.", "Four.", "Five."] },
    { page: 3, sentences: ["Six."] },
  ];

  it("starts at the resumed page and sentence", () => {
    expect(buildPlaybackQueue(pages, 2, 1)).toEqual([
      { text: "Four.", page: 2, sentence: 1 },
      { text: "Five.", page: 2, sentence: 2 },
      { text: "Six.", page: 3, sentence: 0 },
    ]);
  });

  it("auto-advances from the last sentence of a page to sentence 0 of the next page", () => {
    const queue = buildPlaybackQueue(pages, 1, 0);
    const lastSentenceOnPageTwo = queue.findIndex(
      (item) => item.page === 2 && item.sentence === 2,
    );
    expect(lastSentenceOnPageTwo).toBeGreaterThanOrEqual(0);
    expect(queue[lastSentenceOnPageTwo + 1]).toEqual({
      text: "Six.",
      page: 3,
      sentence: 0,
    });
  });

  it("falls back to the first page for unknown start pages", () => {
    expect(buildPlaybackQueue(pages, 99, 0)[0]).toEqual({
      text: "One.",
      page: 1,
      sentence: 0,
    });
  });

  it("skips empty / non-readable items when advancing across pages", () => {
    const queue: PlaybackQueueItem[] = [
      { text: "First.", page: 1, sentence: 0 },
      { text: "", page: 1, sentence: 1 },
      { text: "   ", page: 2, sentence: 0 },
      { text: "Next page.", page: 2, sentence: 1 },
      { text: "Last.", page: 3, sentence: 0 },
    ];
    expect(nextReadableSentenceIndex(queue, 0, 1)).toBe(3);
    expect(nextReadableSentenceIndex(queue, 3, 1)).toBe(4);
    expect(nextReadableSentenceIndex(queue, 4, 1)).toBe(-1);
    expect(nextReadableSentenceIndex(queue, 4, -1)).toBe(3);
    expect(
      nextReadableSentenceIndex(queue, 1, 1, { includeCurrent: true }),
    ).toBe(3);
    expect(
      nextReadableSentenceIndex(queue, 0, 1, { includeCurrent: true }),
    ).toBe(0);
  });

  it("guards natural-end advancing by the playback token and stops once at the end", () => {
    const queue: PlaybackQueueItem[] = [
      { text: "First.", page: 1, sentence: 0 },
      { text: "", page: 1, sentence: 1 },
      { text: "Second.", page: 2, sentence: 0 },
    ];
    expect(resolveNaturalEndAdvance(queue, 0, 5, 5)).toBe(2);
    expect(resolveNaturalEndAdvance(queue, 0, 4, 5)).toBeNull();
    expect(resolveNaturalEndAdvance(queue, 2, 5, 5)).toBeNull();
  });
});
