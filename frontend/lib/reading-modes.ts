/**
 * Per-document Fiction / Non-fiction reading-mode badges.
 *
 * The library never guesses a genre: readers tag documents themselves (via
 * the card menu) and the badge + filter tabs read from this tiny localStorage
 * registry. Documents without a tag only appear under the "All reading" tab.
 */

export type ReadingMode = "fiction" | "nonfiction";

export const READING_MODES_STORAGE_KEY = "shaberu.reading_modes";

export interface ReadingModeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type ModeRegistry = Record<string, ReadingMode>;

function browserStorage(): ReadingModeStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isReadingMode(value: unknown): value is ReadingMode {
  return value === "fiction" || value === "nonfiction";
}

function readRegistry(storage: ReadingModeStorage | null): ModeRegistry {
  if (!storage) return {};
  try {
    const raw = storage.getItem(READING_MODES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const registry: ModeRegistry = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isReadingMode(value)) registry[key] = value;
    }
    return registry;
  } catch {
    return {};
  }
}

function writeRegistry(storage: ReadingModeStorage | null, registry: ModeRegistry): void {
  if (!storage) return;
  try {
    storage.setItem(READING_MODES_STORAGE_KEY, JSON.stringify(registry));
  } catch {
    // Private browsing modes can reject storage writes; keep in-memory state.
  }
}

export function getReadingMode(
  id: string,
  storage: ReadingModeStorage | null = browserStorage(),
): ReadingMode | null {
  const cleanId = (id ?? "").trim();
  if (!cleanId) return null;
  return readRegistry(storage)[cleanId] ?? null;
}

/** Read the whole registry at once (library grid + filter tabs). */
export function listReadingModes(
  storage: ReadingModeStorage | null = browserStorage(),
): ModeRegistry {
  return readRegistry(storage);
}

export function setReadingMode(
  id: string,
  mode: ReadingMode,
  storage: ReadingModeStorage | null = browserStorage(),
): void {
  const cleanId = (id ?? "").trim();
  if (!cleanId || !isReadingMode(mode)) return;
  const registry = readRegistry(storage);
  registry[cleanId] = mode;
  writeRegistry(storage, registry);
}

export function clearReadingMode(
  id: string,
  storage: ReadingModeStorage | null = browserStorage(),
): void {
  const cleanId = (id ?? "").trim();
  if (!cleanId) return;
  const registry = readRegistry(storage);
  if (!(cleanId in registry)) return;
  delete registry[cleanId];
  writeRegistry(storage, registry);
}

export function readingModeLabel(mode: ReadingMode): string {
  return mode === "fiction" ? "Fiction" : "Non-fiction";
}
