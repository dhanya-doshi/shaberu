import { describe, expect, it } from "vitest";

import { SUPPORT_CATEGORIES, collectSupportMetadata } from "./support";

describe("support helpers", () => {
  it("offers bug, feature and audio report categories", () => {
    expect(SUPPORT_CATEGORIES.map((category) => category.id)).toEqual([
      "bug",
      "feature",
      "audio",
    ]);
    expect(SUPPORT_CATEGORIES[1].label).toBe("Feature Request");
  });

  it("collects browser and device metadata for reports", () => {
    const metadata = collectSupportMetadata({
      userAgent: "TestBrowser/1.0",
      platform: "TestOS",
      language: "en-GB",
      timezone: "Europe/London",
      pageUrl: "https://shaberu.example/library",
      screen: { width: 1440, height: 900 },
      viewport: { width: 390, height: 844 },
      coarsePointer: true,
      standalone: true,
    });
    expect(metadata).toEqual({
      user_agent: "TestBrowser/1.0",
      platform: "TestOS",
      language: "en-GB",
      timezone: "Europe/London",
      page_url: "https://shaberu.example/library",
      screen: "1440x900",
      viewport: "390x844",
      touch: "yes",
      display_mode: "standalone",
    });
  });

  it("falls back to unknown values for missing fields", () => {
    expect(collectSupportMetadata({})).toEqual({
      user_agent: "unknown",
      platform: "unknown",
      language: "unknown",
      timezone: "unknown",
      page_url: "unknown",
    });
  });
});
