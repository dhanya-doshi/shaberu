/**
 * Client identity headers.
 *
 * Every visitor gets a persistent guest UUID so the library works without an
 * account. Signing in adds the Supabase user id; the backend then filters by
 * user and migrates the guest's documents on claim.
 */

const GUEST_KEY = "shaberu_guest_id";
const USER_KEY = "shaberu_auth_user_id";

let memoryGuestId: string | null = null;
let memoryUserId: string | null = null;

function randomUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Older Safari: build an RFC 4122 v4 UUID from random bytes.
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

function readStorage(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Private mode / quota: the in-memory value still keeps this tab working.
  }
}

/** Return the stable guest id, creating and persisting one on first use. */
export function ensureGuestId(): string {
  const stored = readStorage(GUEST_KEY);
  if (stored) {
    memoryGuestId = stored;
    return stored;
  }
  if (memoryGuestId) return memoryGuestId;
  const generated = randomUuid();
  memoryGuestId = generated;
  writeStorage(GUEST_KEY, generated);
  return generated;
}

export function getAuthUserId(): string | null {
  const stored = readStorage(USER_KEY);
  if (stored) {
    memoryUserId = stored;
    return stored;
  }
  return memoryUserId;
}

/** Called by the auth provider whenever Supabase reports a session change. */
export function setAuthUserId(userId: string | null): void {
  memoryUserId = userId;
  writeStorage(USER_KEY, userId);
}

/** Headers attached to every API request. */
export function getRequestHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "X-Guest-Id": ensureGuestId() };
  const userId = getAuthUserId();
  if (userId) {
    // Send the same identity twice so older backends (X-User-Id) and any
    // bearer-token middleware (Authorization) agree on who is calling.
    headers["X-User-Id"] = userId;
    headers["Authorization"] = `Bearer ${userId}`;
  }
  return headers;
}
