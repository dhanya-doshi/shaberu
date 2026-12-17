import { describe, expect, it } from "vitest";

import { buildProceduralCover, documentCover } from "./covers";

describe("cover fallbacks", () => {
  it("builds a valid SVG data URL with title and opening lines", () => {
    const cover = buildProceduralCover({
      title: "The Quantitative Study of Listening",
      excerpt: "First page opens with a clear sentence about memory.",
      sourceType: "txt",
    });

    expect(cover.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    const svg = decodeURIComponent(cover.slice("data:image/svg+xml;charset=utf-8,".length));
    expect(svg).toContain("<svg");
    expect(svg).toContain("The Quantitative");
    expect(svg).toContain("First page opens");
    expect(svg).not.toContain("<script");
  });

  it("prefers a stored server cover and falls back procedurally", () => {
    expect(
      documentCover({
        title: "Stored",
        url: "https://example.test/covers/stored.webp",
      }),
    ).toBe("https://example.test/covers/stored.webp");
    expect(documentCover({ title: "Fallback" })).toContain("data:image/svg+xml");
  });
});
