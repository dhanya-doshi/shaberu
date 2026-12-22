export const MIN_PLAYBACK_SPEED = 0.5;export const MAX_PLAYBACK_SPEED = 3;
export const PLAYBACK_SPEED_STEP = 0.1;
export const PLAYBACK_SPEED_STORAGE_KEY = "shaberu.speed";
export const PLAYBACK_VOICE_STORAGE_KEY = "shaberu.voice";

/**
 * The bits of ``HTMLAudioElement`` the speed helpers touch. Keeping this
 * structural makes the helpers testable with a plain object.
 */
export interface SpeedableAudio {
  defaultPlaybackRate: number;
  playbackRate: number;
  preservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  mozPreservesPitch?: boolean;
}

export interface StringStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface ResumePosition {
  page: number;
  sentence: number;
}

export interface PlaybackPageSentences {
  page: number;
  sentences: string[];
  /** Structured semantic blocks used for block-level auto-skip. */
  blocks?: import("./types").SemanticBlock[];
}

export interface PlaybackQueueItem {
  text: string;
  page: number;
  /** 0-based index of the sentence within its page. */
  sentence: number;
}

export function clampPlaybackSpeed(value: number): number {
  if (!Number.isFinite(value)) return 1;
  const clamped = Math.min(
    Math.max(value, MIN_PLAYBACK_SPEED),
    MAX_PLAYBACK_SPEED,
  );
  return Math.round(clamped * 10) / 10;
}

/**
 * Set every rate the browser consults when starting or resuming playback.
 *
 * Browsers reset ``playbackRate`` to ``1`` more often than expected: a new
 * ``src``, a fresh ``Audio`` element, and some mobile browsers after
 * ``loadedmetadata``. Setting ``defaultPlaybackRate`` too means the reset
 * lands on the chosen speed instead of 1.0x, and pitch preservation keeps the
 * narrator sounding natural.
 */
export function applyPlaybackSpeed(
  audio: SpeedableAudio,
  speed: number,
): number {
  const next = clampPlaybackSpeed(speed);
  audio.defaultPlaybackRate = next;
  audio.playbackRate = next;
  // Pitch-preserving speed is what keeps KittenTTS/Kokoro narrators from
  // sounding high-pitched at 1.25x-2.00x: the element resamples with time
  // stretching instead of a turntable-style pitch shift. Set every vendor
  // prefix explicitly (mobile Safari / Firefox safety) — the standard flag
  // defaults to true, but some engines still honor the prefixed ones.
  audio.preservesPitch = true;
  if ("webkitPreservesPitch" in audio) {
    audio.webkitPreservesPitch = true;
  }
  if ("mozPreservesPitch" in audio) {
    audio.mozPreservesPitch = true;
  }
  return next;
}

/**
 * Re-assert the speed only when it drifted.
 *
 * Used by ``loadedmetadata`` / ``canplay`` / ``play`` / ``ratechange``
 * listeners: returning ``false`` when nothing changed prevents ``ratechange``
 * from retriggering itself forever.
 */
export function enforcePlaybackSpeed(
  audio: SpeedableAudio,
  speed: number,
): boolean {
  const target = clampPlaybackSpeed(speed);
  const current = Number.isFinite(audio.playbackRate) ? audio.playbackRate : 1;
  const fallback = Number.isFinite(audio.defaultPlaybackRate)
    ? audio.defaultPlaybackRate
    : 1;
  if (Math.abs(current - target) < 0.001 && Math.abs(fallback - target) < 0.001) {
    return false;
  }
  applyPlaybackSpeed(audio, target);
  return true;
}

function browserStorage(): StringStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function safeParse(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function readStoredPlaybackSpeed(
  storage: StringStorage | null = browserStorage(),
): number {
  try {
    const raw = storage?.getItem(PLAYBACK_SPEED_STORAGE_KEY);
    if (raw === null || raw === undefined) return 1;
    return clampPlaybackSpeed(Number(raw));
  } catch {
    return 1;
  }
}

export function storePlaybackSpeed(
  speed: number,
  storage: StringStorage | null = browserStorage(),
): number {
  const next = clampPlaybackSpeed(speed);
  try {
    storage?.setItem(PLAYBACK_SPEED_STORAGE_KEY, String(next));
  } catch {
    // Private browsing modes can reject writes; the in-memory rate still wins.
  }
  return next;
}

export function resumeStorageKey(documentId: string): string {
  return `shaberu.resume.${documentId}`;
}

export function readResumePosition(
  documentId: string,
  storage: StringStorage | null = browserStorage(),
): ResumePosition | null {
  try {
    const row = safeParse(storage?.getItem(resumeStorageKey(documentId)) ?? null);
    if (!row) return null;
    const page = Number(row.page);
    const sentence = Number(row.sentence);
    if (!Number.isFinite(page) || !Number.isFinite(sentence)) return null;
    return {
      page: Math.max(Math.trunc(page), 1),
      sentence: Math.max(Math.trunc(sentence), 0),
    };
  } catch {
    return null;
  }
}

export function writeResumePosition(
  documentId: string,
  position: ResumePosition,
  storage: StringStorage | null = browserStorage(),
): ResumePosition {
  const next: ResumePosition = {
    page: Math.max(Math.trunc(position.page) || 1, 1),
    sentence: Math.max(Math.trunc(position.sentence) || 0, 0),
  };
  try {
    storage?.setItem(resumeStorageKey(documentId), JSON.stringify(next));
  } catch {
    // Ignore quota/private-mode failures; the server copy is still written.
  }
  return next;
}

export function clearResumePosition(
  documentId: string,
  storage: StringStorage | null = browserStorage(),
): void {
  try {
    storage?.removeItem?.(resumeStorageKey(documentId));
  } catch {
    // Ignore storage failures.
  }
}

export function formatPlaybackPosition(page: number, sentence: number): string {
  return `Page ${Math.max(page, 1)} · Line ${Math.max(sentence, 0) + 1}`;
}

/**
 * Turn a page list into the flat sentence queue played from ``startPage``.
 *
 * The sentences are supplied by the caller (usually ``buildParagraphs``) so
 * the queue indices align exactly with the reader's highlight indices.
 */
export function buildPlaybackQueue(
  pages: PlaybackPageSentences[],
  startPage: number,
  startSentence = 0,
): PlaybackQueueItem[] {
  const ordered = [...pages]
    .filter((page) => Array.isArray(page.sentences))
    .sort((left, right) => left.page - right.page);
  if (ordered.length === 0) return [];

  let startIndex = ordered.findIndex((page) => page.page === startPage);
  if (startIndex < 0) startIndex = 0;

  const queue: PlaybackQueueItem[] = [];
  ordered.forEach((page, pageIndex) => {
    if (pageIndex < startIndex) return;
    const first =
      pageIndex === startIndex
        ? Math.min(Math.max(Math.trunc(startSentence) || 0, 0), page.sentences.length)
        : 0;
    page.sentences.slice(first).forEach((text, offset) => {
      if (!text.trim()) return;
      queue.push({ text, page: page.page, sentence: first + offset });
    });
  });
  return queue;
}

/**
 * Find the next non-empty (readable/not auto-skipped) queue item.
 * Returns -1 when the queue has no more spoken sentences after ``fromIndex``.
 */
export function resolveNaturalEndAdvance(
  items: PlaybackQueueItem[],
  fromIndex: number,
  runToken: number,
  currentToken: number,
): number | null {
  if (!Number.isFinite(runToken) || runToken !== currentToken) return null;
  const next = nextReadableSentenceIndex(items, fromIndex, 1);
  return next >= 0 ? next : null;
}

export function nextReadableSentenceIndex(
  items: PlaybackQueueItem[],
  fromIndex: number,
  direction: 1 | -1 = 1,
  options?: { includeCurrent?: boolean },
): number {
  if (!Array.isArray(items) || items.length === 0) return -1;
  const step = direction < 0 ? -1 : 1;
  const safeFrom = Math.max(Math.min(Math.trunc(fromIndex), items.length - 1), 0);
  let cursor = options?.includeCurrent ? safeFrom : safeFrom + step;
  while (cursor >= 0 && cursor < items.length) {
    if (String(items[cursor]?.text ?? "").trim()) return cursor;
    cursor += step;
  }
  return -1;
}
