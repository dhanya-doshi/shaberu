import { API_URL } from "./api";
import { getRequestHeaders } from "./identity";
import type { DocumentSummary } from "./types";

/**
 * Cover helpers for the visual library grid.
 *
 * Server-rendered WebP covers are preferred. Old PDFs without one are rendered
 * once on the client with pdf.js and cached in IndexedDB. Text sources get a
 * crisp SVG typographic mini-page instead of a text-only card.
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
  if (/^https?:\/\//i.test(value) || value.startsWith("data:")) return value;
  if (value.startsWith("/")) return `${API_URL}${value}`;
  return `${API_URL}/${value}`;
}

async function fetchPdfBytes(url: string): Promise<Uint8Array> {
  const headers = new Headers();
  // Signed Storage URLs do not need identity; the local API proxy does.
  if (url.startsWith(`${API_URL}/`)) {
    for (const [name, value] of Object.entries(getRequestHeaders())) {
      headers.set(name, value);
    }
  }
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
      void store.count();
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
    const data = await fetchPdfBytes(resolveUrl(pdfUrl)!);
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

/**
 * Build a deterministic typographic mini-page cover for text/article sources.
 * The SVG is an inline data URL, so it renders instantly and works offline.
 */
export function buildProceduralCover(source: CoverSource): string {
  const titleLines = wrapText(source.title.trim() || "Untitled", 22, 4);
  const bodyLines = wrapText(
    (source.excerpt ?? "").replace(/\s+/g, " ").trim() ||
      "Open the book to begin listening.",
    38,
    6,
  );
  const titleMarkup = titleLines
    .map(
      (line, index) =>
        `<text x="34" y="${96 + index * 40}" class="title">${escapeSvg(line)}</text>`,
    )
    .join("");
  const bodyMarkup = bodyLines
    .map(
      (line, index) =>
        `<text x="34" y="${250 + index * 24}" class="body">${escapeSvg(line)}</text>`,
    )
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 560" role="img" aria-label="${escapeSvg(source.title)}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fffaf1"/><stop offset="1" stop-color="#eadcc5"/></linearGradient></defs>
<rect width="420" height="560" rx="26" fill="url(#g)" stroke="#cbb38f" stroke-width="2"/>
<rect x="24" y="24" width="372" height="512" rx="18" fill="#fffdf8" stroke="#e1d2b8"/>
<style>.title{font:700 31px Georgia,serif;fill:#2a1c11}.body{font:400 15px Georgia,serif;fill:#6b5844}.rule{stroke:#c98a2b;stroke-width:3}</style>
<line class="rule" x1="34" y1="58" x2="126" y2="58"/>
<text x="34" y="46" style="font:600 12px system-ui,sans-serif;letter-spacing:.18em;fill:#a8620b">SHABERU</text>
${titleMarkup}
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
