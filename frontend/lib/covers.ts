import { API_URL } from "./api";
import { getRequestHeaders } from "./identity";
import type { DocumentSummary } from "./types";

/**
 * Cover helpers for the visual library grid.
 *
 * Server-rendered WebP covers are preferred. Cover URLs served by the local API
 * require guest/user identity headers, so they are fetched and exposed as blob
 * URLs instead of being dropped straight into an <img> (which cannot attach
 * X-Guest-Id). Old PDFs without a usable cover are rendered once on the client
 * with pdf.js and cached in IndexedDB. Text sources (and any failed cover) get
 * a crisp SVG typographic mini-book cover without a broken-image icon.
 */

export const COVER_CACHE_DB = "shaberu-covers";
export const COVER_CACHE_STORE = "page1";
const COVER_CACHE_LIMIT = 24;

export interface CoverSource {
  /** Absolute or proxy URL for a server-rendered cover. */
  url?: string | null;
  /** Original PDF URL used to render a missing cover lazily. */
  pdfUrl?: string | null;
  title: string;
  /** Optional opening lines for the typographic fallback. */
  excerpt?: string | null;
  sourceType?: string | null;
}

function resolveUrl(url: string | null | undefined): string | null {
  const value = (url ?? "").trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value) || value.startsWith("data:") || value.startsWith("blob:")) {
    return value;
  }
  if (value.startsWith("/")) return `${API_URL}${value}`;
  return `${API_URL}/${value}`;
}

/** Resolve a stored cover path (relative, proxy, or absolute) to a URL. */
export function resolveCoverUrl(url: string | null | undefined): string | null {
  return resolveUrl(url);
}

/** True when the URL belongs to the Shaberu API and needs identity headers. */
export function isApiAssetUrl(url: string | null | undefined): boolean {
  const value = (url ?? "").trim();
  if (!value) return false;
  return value.startsWith(`${API_URL}/`);
}

function identityHeaders(): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(getRequestHeaders())) {
    headers.set(name, value);
  }
  return headers;
}

export interface LoadedServerCover {
  /** Usable image src (direct URL, data URI, or object URL). */
  src: string;
  /** Revoke the temporary object URL, when one was created. */
  revoke?: () => void;
}

/**
 * Load a stored server cover.
 *
 * - API-served covers are fetched with identity headers and converted to an
 *   object URL, so private covers load reliably instead of 401-ing in <img>.
 * - External / signed URLs and data URIs are usable directly.
 * - Returns null when the API fetch fails so the caller can advance to the
 *   PDF page-1 render or typographic mini-book fallback.
 */
export async function loadServerCover(
  url: string | null | undefined,
): Promise<LoadedServerCover | null> {
  const resolved = resolveUrl(url);
  if (!resolved) return null;
  if (/^(data|blob):/i.test(resolved) || !isApiAssetUrl(resolved)) {
    return { src: resolved };
  }
  try {
    const response = await fetch(resolved, {
      headers: identityHeaders(),
      credentials: "omit",
    });
    if (!response.ok) return null;
    const blob = await response.blob();
    if (!blob.size) return null;
    const objectUrl = URL.createObjectURL(blob);
    return {
      src: objectUrl,
      revoke: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    return null;
  }
}

async function fetchPdfBytes(url: string): Promise<Uint8Array> {
  const headers = isApiAssetUrl(url) ? identityHeaders() : new Headers();
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`Could not fetch PDF (${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

function openCoverDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(COVER_CACHE_DB, 1);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(COVER_CACHE_STORE)) {
        database.createObjectStore(COVER_CACHE_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
}

interface CachedCover {
  id: string;
  data: string;
  createdAt: string;
}

export async function readCachedCover(id: string): Promise<string | null> {
  const database = await openCoverDatabase();
  if (!database) return null;
  return new Promise((resolve) => {
    try {
      const transaction = database.transaction(COVER_CACHE_STORE, "readonly");
      const request = transaction.objectStore(COVER_CACHE_STORE).get(id);
      request.onsuccess = () => {
        const row = request.result as CachedCover | undefined;
        resolve(row?.data ?? null);
      };
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    } finally {
      database.close();
    }
  });
}

export async function writeCachedCover(id: string, data: string): Promise<void> {
  const database = await openCoverDatabase();
  if (!database) return;
  await new Promise<void>((resolve) => {
    try {
      const transaction = database.transaction(COVER_CACHE_STORE, "readwrite");
      const store = transaction.objectStore(COVER_CACHE_STORE);
      store.put({ id, data, createdAt: new Date().toISOString() } satisfies CachedCover);
      // Keep the cache small: a 480px WebP is usually well under 60 KB.
      const countRequest = store.count();
      countRequest.onsuccess = () => {
        const count = countRequest.result;
        if (count > COVER_CACHE_LIMIT) {
          let removed = 0;
          const cursorRequest = store.openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor || removed >= count - COVER_CACHE_LIMIT) return;
            cursor.delete();
            removed += 1;
            cursor.continue();
          };
        }
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
    } catch {
      resolve();
    } finally {
      database.close();
    }
  });
}

/** Render a PDF's first page to a compressed WebP data URL. */
export async function renderPdfPageCover(pdfUrl: string): Promise<string | null> {
  try {
    const pdfjs = await import("pdfjs-dist");
    if (!pdfjs.GlobalWorkerOptions.workerSrc) {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        "pdfjs-dist/build/pdf.worker.min.mjs",
        import.meta.url,
      ).toString();
    }
    const resolved = resolveUrl(pdfUrl);
    if (!resolved) return null;
    const data = await fetchPdfBytes(resolved);
    const pdfDocument = await pdfjs.getDocument({ data }).promise;
    try {
      const page = await pdfDocument.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(480 / Math.max(base.width, 1), 2);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(Math.round(viewport.width), 1);
      canvas.height = Math.max(Math.round(viewport.height), 1);
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) return null;
      await page.render({ canvas, canvasContext: context, viewport }).promise;
      return canvas.toDataURL("image/webp", 0.72);
    } finally {
      await pdfDocument.cleanup();
    }
  } catch {
    return null;
  }
}

function escapeSvg(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxChars && current) {
      lines.push(current);
      current = word;
      if (lines.length === maxLines) break;
    } else {
      current = candidate;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}

export function sourceBadge(sourceType?: string | null): string {
  const value = (sourceType ?? "").toLowerCase();
  if (value === "pdf") return "PDF";
  if (value === "docx") return "DOC";
  if (value === "url") return "WEB";
  if (value === "txt") return "TXT";
  if (!value) return "TXT";
  return value.slice(0, 4).toUpperCase();
}

/**
 * Build a deterministic typographic mini-book cover fallback.
 * The SVG is an inline data URL, so it renders instantly and works offline.
 * Shows a file-type badge, the title, and optional opening lines — no author
 * field exists on the library summary, so none is fabricated.
 */
export function buildProceduralCover(source: CoverSource): string {
  const title = source.title.trim() || "Untitled";
  const titleLines = wrapText(title, 20, 4);
  const bodyLines = wrapText(
    (source.excerpt ?? "").replace(/\s+/g, " ").trim() ||
      "Open this title to start its reading timeline.",
    36,
    5,
  );
  const badge = sourceBadge(source.sourceType);
  const badgeWidth = Math.max(46, badge.length * 10 + 20);
  const titleMarkup = titleLines
    .map(
      (line, index) =>
        `<text x="36" y="${138 + index * 38}" class="title">${escapeSvg(line)}</text>`,
    )
    .join("");
  const ruleY = 138 + titleLines.length * 38 + 6;
  const bodyStartY = ruleY + 30;
  const bodyMarkup = bodyLines
    .map(
      (line, index) =>
        `<text x="36" y="${bodyStartY + index * 24}" class="body">${escapeSvg(line)}</text>`,
    )
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 560" role="img" aria-label="${escapeSvg(title)}">
<defs>
<linearGradient id="mbg" x1="0" y1="0" x2="1" y2="1">
<stop offset="0" stop-color="#fffaf1"/>
<stop offset="1" stop-color="#eadbc2"/>
</linearGradient>
</defs>
<rect width="420" height="560" rx="26" fill="url(#mbg)" stroke="#cbb38f" stroke-width="2"/>
<rect x="24" y="24" width="372" height="512" rx="18" fill="#fffdf8" stroke="#e1d2b8"/>
<rect x="24" y="24" width="10" height="512" rx="5" fill="#c98a2b" opacity="0.85"/>
<style>.title{font:700 30px Georgia,serif;fill:#241711}.body{font:400 15px Georgia,serif;fill:#6b5844}.badge{font:700 11px system-ui,sans-serif;letter-spacing:.12em;fill:#7a3e06}.brand{font:600 10px system-ui,sans-serif;letter-spacing:.2em;fill:#a8620b}</style>
<rect x="52" y="48" width="${badgeWidth}" height="24" rx="12" fill="#f6e3c4" stroke="#d7a964"/>
<text x="${52 + badgeWidth / 2}" y="64" text-anchor="middle" class="badge">${escapeSvg(badge)}</text>
<text x="368" y="64" text-anchor="end" class="brand">SHABERU</text>
${titleMarkup}
<line x1="36" y1="${ruleY}" x2="122" y2="${ruleY}" stroke="#c98a2b" stroke-width="3"/>
${bodyMarkup}
</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Resolve the best cover URL/data URL for a stored document. */
export function documentCover(source: CoverSource): string | null {
  const url = resolveUrl(source.url);
  if (url) return url;
  return buildProceduralCover(source);
}

export function isPdfSource(document: Pick<DocumentSummary, "source_type">): boolean {
  return document.source_type === "pdf";
}
