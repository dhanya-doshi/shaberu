import { describe, expect, it } from "vitest";

import {
  TTS_AUDIO_CACHE_LIMIT_BYTES,
  buildTtsAudioKey,
  createTtsAudioCache,
  hashNormalizedTtsText,
  planTtsCacheEvictions,
  type TtsAudioCacheEntry,
  type TtsAudioCacheStore,
} from "./tts-audio-cache";

/**
 * Batch 13 speed-agnostic neural audio cache guarantees:
 *
 * 1. The cache key is `(voiceId, modelVersion, normalizedTextHash)` and can
 *    NEVER include `playbackSpeed` — one render serves every speed.
 * 2. The store is LRU-bounded (~60 MB): the oldest-accessed entries are
 *    evicted first when the cap is exceeded.
 * 3. Quota/storage errors are no-ops: reads miss, writes report false, and
 *    playback is never broken.
 */

function memoryStore(
  initial: TtsAudioCacheEntry[] = [],
): TtsAudioCacheStore & { entries: Map<string, TtsAudioCacheEntry> } {
  const entries = new Map<string, TtsAudioCacheEntry>();
  for (const entry of initial) entries.set(entry.key, entry);
  return {
    entries,
    async get(key: string) {
      return entries.get(key) ?? null;
    },
    async getAll() {
      return [...entries.values()];
    },
    async put(entry: TtsAudioCacheEntry) {
      entries.set(entry.key, entry);
    },
    async delete(key: string) {
      entries.delete(key);
    },
    async clear() {
      entries.clear();
    },
  };
}

function blobWithSize(size: number): Blob {
  // A Blob whose `.size` is exactly `size` (structured-clone friendly).
  return new Blob([new Uint8Array(size)]);
}

describe("buildTtsAudioKey (speed-agnostic key)", () => {
  it("keys on (voiceId, modelVersion, normalizedTextHash)", () => {
    const key = buildTtsAudioKey({
      voiceId: "Bella",
      modelVersion: "kitten-nano-0.8-int8",
      text: "Hello there.",
    });
    expect(key).toContain("Bella");
    expect(key).toContain("kitten-nano-0.8-int8");
    expect(key).toContain(hashNormalizedTtsText("Hello there."));
  });

  it("EXCLUDES playbackSpeed: the same text renders once at any speed", () => {
    const base = {
      voiceId: "Bella",
      modelVersion: "kitten-nano-0.8-int8",
      text: "The quick brown fox jumps.",
    };
    const withoutSpeed = buildTtsAudioKey(base);
    // A stray speed field (or any other extra property) must not change the
    // key — speed is applied by the audio element, never re-synthesized.
    const withSlowSpeed = buildTtsAudioKey({
      ...base,
      playbackSpeed: 0.5,
    } as typeof base);
    const withFastSpeed = buildTtsAudioKey({
      ...base,
      playbackSpeed: 2,
    } as typeof base);
    expect(withSlowSpeed).toBe(withoutSpeed);
    expect(withFastSpeed).toBe(withoutSpeed);
    // The key never carries a speed component at all.
    expect(withoutSpeed).not.toContain("playbackSpeed");
    expect(withoutSpeed.split("\u0000")).toHaveLength(3);
  });

  it("normalizes case, punctuation, and whitespace before hashing", () => {
    const a = buildTtsAudioKey({
      voiceId: "Jasper",
      modelVersion: "v1",
      text: "Hello,   world!",
    });
    const b = buildTtsAudioKey({
      voiceId: "Jasper",
      modelVersion: "v1",
      text: "hello world",
    });
    expect(a).toBe(b);
  });

  it("separates voices and model versions", () => {
    const base = { modelVersion: "v1", text: "same text" };
    expect(
      buildTtsAudioKey({ ...base, voiceId: "Bella" }),
    ).not.toBe(buildTtsAudioKey({ ...base, voiceId: "Jasper" }));
    expect(
      buildTtsAudioKey({ ...base, voiceId: "Bella", modelVersion: "v2" }),
    ).not.toBe(buildTtsAudioKey({ ...base, voiceId: "Bella", modelVersion: "v1" }));
  });
});

describe("planTtsCacheEvictions (LRU over the byte cap)", () => {
  const MB = 1024 * 1024;

  it("evicts oldest-accessed entries first until the incoming blob fits", () => {
    const entries = [
      { key: "old-1", size: 20 * MB, lastAccessed: 100, savedAt: 100 },
      { key: "old-2", size: 20 * MB, lastAccessed: 200, savedAt: 200 },
      { key: "recent", size: 20 * MB, lastAccessed: 900, savedAt: 900 },
    ];
    const evictions = planTtsCacheEvictions(
      entries,
      "incoming",
      25 * MB,
      60 * MB,
    );
    // 60 MB existing + 25 MB incoming = 85 MB > 60 MB cap: evict oldest.
    expect(evictions).toEqual(["old-1", "old-2"]);
  });

  it("does nothing when the incoming blob fits under the cap", () => {
    const entries = [
      { key: "a", size: 10 * MB, lastAccessed: 100, savedAt: 100 },
    ];
    expect(
      planTtsCacheEvictions(entries, "b", 20 * MB, 60 * MB),
    ).toEqual([]);
  });

  it("overwrites an existing key without double-counting it", () => {
    const entries = [
      { key: "same", size: 30 * MB, lastAccessed: 100, savedAt: 100 },
      { key: "other", size: 25 * MB, lastAccessed: 200, savedAt: 200 },
    ];
    // 55 MB total; replacing "same" with 30 MB stays at 55 MB ≤ 60 MB.
    expect(planTtsCacheEvictions(entries, "same", 30 * MB, 60 * MB)).toEqual([]);
  });

  it("defaults to the ~60 MB ceiling", () => {
    expect(TTS_AUDIO_CACHE_LIMIT_BYTES).toBe(60 * 1024 * 1024);
    const entries = [
      { key: "a", size: 40 * MB, lastAccessed: 100, savedAt: 100 },
      { key: "b", size: 30 * MB, lastAccessed: 200, savedAt: 200 },
    ];
    expect(planTtsCacheEvictions(entries, "c", 10 * MB)).toEqual(["a"]);
  });
});

describe("createTtsAudioCache (get/save/evict/clear, quota-safe)", () => {
  const MB = 1024 * 1024;

  it("saves and reads back a render, refreshing LRU recency", async () => {
    const store = memoryStore();
    let clock = 1_000;
    const cache = createTtsAudioCache(store, { now: () => clock });
    const key = {
      voiceId: "Bella",
      modelVersion: "v1",
      text: "Saved render.",
    };
    expect(await cache.save(key, blobWithSize(1024))).toBe(true);
    clock = 2_000;
    const blob = await cache.get(key);
    expect(blob).not.toBeNull();
    expect(blob?.size).toBe(1024);
    // The read refreshed lastAccessed.
    const stored = store.entries.get(buildTtsAudioKey(key));
    expect(stored?.lastAccessed).toBe(2_000);
  });

  it("evicts LRU entries over the byte cap on save", async () => {
    const store = memoryStore();
    // Deterministic clock: each operation gets a distinct timestamp so the
    // LRU order is unambiguous.
    let clock = 1_000;
    const cache = createTtsAudioCache(store, {
      limitBytes: 2.5 * MB,
      now: () => clock,
    });
    const a = { voiceId: "v", modelVersion: "m", text: "alpha" };
    const b = { voiceId: "v", modelVersion: "m", text: "beta" };
    const c = { voiceId: "v", modelVersion: "m", text: "gamma" };
    expect(await cache.save(a, blobWithSize(MB))).toBe(true);
    clock = 2_000;
    expect(await cache.save(b, blobWithSize(MB))).toBe(true);
    // Touch `a` so `b` becomes the oldest.
    clock = 3_000;
    expect(await cache.get(a)).not.toBeNull();
    clock = 4_000;
    expect(await cache.save(c, blobWithSize(MB))).toBe(true);
    // 2.5 MB cap: the oldest untouched entry (b) was evicted to fit c.
    expect(await cache.get(b)).toBeNull();
    expect(await cache.get(a)).not.toBeNull();
    expect(await cache.get(c)).not.toBeNull();
  });

  it("missing keys read as null and corrupt/failed stores are no-ops", async () => {
    const cache = createTtsAudioCache(memoryStore());
    expect(
      await cache.get({ voiceId: "x", modelVersion: "y", text: "never saved" }),
    ).toBeNull();

    const brokenStore: TtsAudioCacheStore = {
      async get() {
        throw new Error("quota exceeded");
      },
      async getAll() {
        throw new Error("quota exceeded");
      },
      async put() {
        throw new Error("quota exceeded");
      },
      async delete() {
        throw new Error("quota exceeded");
      },
      async clear() {
        throw new Error("quota exceeded");
      },
    };
    const broken = createTtsAudioCache(brokenStore);
    // Reads miss, writes report false — playback simply synthesizes fresh.
    expect(
      await broken.get({ voiceId: "x", modelVersion: "y", text: "hi" }),
    ).toBeNull();
    expect(
      await broken.save(
        { voiceId: "x", modelVersion: "y", text: "hi" },
        blobWithSize(16),
      ),
    ).toBe(false);
    const stats = await broken.stats();
    expect(stats.count).toBe(0);
    expect(stats.totalBytes).toBe(0);
  });

  it("clear() empties the cache and stats() reports the byte total", async () => {
    const store = memoryStore();
    const cache = createTtsAudioCache(store);
    await cache.save(
      { voiceId: "v", modelVersion: "m", text: "one" },
      blobWithSize(512),
    );
    await cache.save(
      { voiceId: "v", modelVersion: "m", text: "two" },
      blobWithSize(256),
    );
    const stats = await cache.stats();
    expect(stats.count).toBe(2);
    expect(stats.totalBytes).toBe(768);
    await cache.clear();
    const after = await cache.stats();
    expect(after.count).toBe(0);
    expect(after.totalBytes).toBe(0);
  });
});