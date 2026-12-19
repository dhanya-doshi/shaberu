import { afterEach, describe, expect, it, vi } from "vitest";

import { API_URL } from "./api";
import {
  buildProceduralCover,
  documentCover,
  isApiAssetUrl,
  isPdfSource,
  loadServerCover,
  readCachedCover,
  resolveCoverUrl,
  sourceBadge,
  writeCachedCover,
} from "./covers";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("cover URL resolution", () => {
  it("keeps absolute, data and blob URLs and resolves API-relative paths", () => {
    expect(resolveCoverUrl("https://cdn.test/cover.webp")).toBe(
      "https://cdn.test/cover.webp",
    );
    expect(resolveCoverUrl("data:image/webp;base64,AA")).toBe(
      "data:image/webp;base64,AA",
    );
    expect(resolveCoverUrl("blob:https://app.test/id")).toBe(
      "blob:https://app.test/id",
    );
    expect(resolveCoverUrl("/api/documents/abc/cover")).toBe(
      `${API_URL}/api/documents/abc/cover`,
    );
    expect(resolveCoverUrl("api/documents/abc/cover")).toBe(
      `${API_URL}/api/documents/abc/cover`,
    );
    expect(resolveCoverUrl("  ")).toBeNull();
    expect(resolveCoverUrl(null)).toBeNull();
  });

  it("only marks URLs on this API as identity-protected assets", () => {
    expect(isApiAssetUrl(`${API_URL}/api/documents/abc/cover`)).toBe(true);
    expect(isApiAssetUrl("https://cdn.test/cover.webp")).toBe(false);
    expect(isApiAssetUrl(null)).toBe(false);
  });
});

describe("loadServerCover", () => {
  it("uses external and data URLs directly without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      loadServerCover("https://cdn.test/signed-cover.webp"),
    ).resolves.toEqual({ src: "https://cdn.test/signed-cover.webp" });
    await expect(loadServerCover("data:image/webp;base64,AA")).resolves.toEqual({
      src: "data:image/webp;base64,AA",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches API covers with identity headers and returns a revocable object URL", async () => {
    const blob = new Blob(["cover"], { type: "image/webp" });
    const fetchMock = vi.fn(async () => new Response(blob, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:cover-object");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const loaded = await loadServerCover("/api/documents/abc/cover");
    expect(loaded?.src).toBe("blob:cover-object");
    expect(fetchMock).toHaveBeenCalledOnce();

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      { headers: Headers; credentials: string },
    ];
    expect(url).toBe(`${API_URL}/api/documents/abc/cover`);
    expect(init.credentials).toBe("omit");
    expect(init.headers.get("x-guest-id")).toBeTruthy();

    loaded?.revoke?.();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:cover-object");
  });

  it("returns null on API errors so the PDF/typographic fallback can advance", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
    await expect(
      loadServerCover("/api/documents/private/cover"),
    ).resolves.toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(
      loadServerCover("/api/documents/private/cover"),
    ).resolves.toBeNull();
  });
});

describe("typographic mini-book fallback", () => {
  it("builds a valid SVG data URL with title, excerpt and file badge", () => {
    const cover = buildProceduralCover({
      title: "The Quantitative Study of Listening",
      excerpt: "First page opens with a clear sentence about memory.",
      sourceType: "txt",
    });

    expect(cover.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    const svg = decodeURIComponent(
      cover.slice("data:image/svg+xml;charset=utf-8,".length),
    );
    expect(svg).toContain("<svg");
    expect(svg).toContain("The Quantitative");
    expect(svg).toContain("First page opens");
    expect(svg).toContain(">TXT<");
    expect(svg).not.toContain("<script");
  });

  it("escapes markup and never fabricates an author", () => {
    const cover = buildProceduralCover({
      title: '<img src=x onerror="alert(1)"> & Other Stories',
      sourceType: "pdf",
    });
    const svg = decodeURIComponent(
      cover.slice("data:image/svg+xml;charset=utf-8,".length),
    );
    expect(svg).not.toContain("<img");
    expect(svg).toContain("&lt;img");
    expect(svg).toContain("&amp;");
    expect(svg).toContain(">PDF<");
    expect(svg.toLowerCase()).not.toContain("author");
  });

  it("maps source types to compact badges", () => {
    expect(sourceBadge("pdf")).toBe("PDF");
    expect(sourceBadge("docx")).toBe("DOC");
    expect(sourceBadge("url")).toBe("WEB");
    expect(sourceBadge("txt")).toBe("TXT");
    expect(sourceBadge("markdown")).toBe("MARK");
    expect(sourceBadge(null)).toBe("TXT");
  });

  it("prefers a stored server cover and falls back procedurally", () => {
    expect(
      documentCover({
        title: "Stored",
        url: "https://example.test/covers/stored.webp",
      }),
    ).toBe("https://example.test/covers/stored.webp");
    expect(documentCover({ title: "Fallback" })).toContain(
      "data:image/svg+xml",
    );
  });
});

describe("cover cache and source helpers", () => {
  it("degrades to no cache when IndexedDB is unavailable", async () => {
    await expect(readCachedCover("doc-1")).resolves.toBeNull();
    await expect(writeCachedCover("doc-1", "data:image/webp;base64,AA")).resolves.toBeUndefined();
  });

  it("only allows PDF sources to render a page-1 cover", () => {
    expect(isPdfSource({ source_type: "pdf" })).toBe(true);
    expect(isPdfSource({ source_type: "txt" })).toBe(false);
    expect(isPdfSource({ source_type: "url" })).toBe(false);
  });
});
