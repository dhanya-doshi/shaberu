import { describe, expect, it } from "vitest";

import {
  APPEARANCE_STORAGE_KEY,
  clampReaderFontSize,
  contrastTextColor,
  DEFAULT_APPEARANCE,
  normalizeHexColor,
  readAppearanceSettings,
  READER_FONTS,
  readerFontFamily,
  sanitizeAppearanceSettings,
  writeAppearanceSettings,
} from "./appearance";

class MemoryStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

describe("appearance settings", () => {
  it("exposes the Google Fonts reader options with Source Serif 4 first", () => {
    expect(READER_FONTS.map((font) => font.label)).toEqual([
      "Source Serif 4",
      "Inter",
      "Literata",
      "Atkinson Hyperlegible",
      "Merriweather",
      "JetBrains Mono",
    ]);
    expect(readerFontFamily("source-serif")).toContain("Source Serif 4");
    expect(readerFontFamily("literata")).toContain("Literata");
    expect(DEFAULT_APPEARANCE.font).toBe("source-serif");
  });

  it("normalizes colors and clamps font sizes", () => {
    expect(normalizeHexColor("#abc")).toBe("#AABBCC");
    expect(normalizeHexColor("not-a-color", "#123456")).toBe("#123456");
    expect(clampReaderFontSize(2)).toBe(13);
    expect(clampReaderFontSize(99)).toBe(24);
    expect(clampReaderFontSize("18")).toBe(18);
  });

  it("sanitizes invalid persisted settings", () => {
    const settings = sanitizeAppearanceSettings({
      theme: "warm",
      applyThemeToPdf: true,
      font: "atkinson",
      fontSize: 19,
      bold: true,
      cursorColor: "#f59e0b",
    });
    expect(settings).toEqual({
      theme: "warm",
      applyThemeToPdf: true,
      font: "atkinson",
      fontSize: 19,
      bold: true,
      cursorColor: "#F59E0B",
    });

    expect(
      sanitizeAppearanceSettings({
        theme: "hacker",
        applyThemeToPdf: "yes",
        font: "comic-sans",
        fontSize: "huge",
        cursorColor: "red",
      }),
    ).toEqual(DEFAULT_APPEARANCE);
  });

  it("persists and restores settings through the storage key", () => {
    const storage = new MemoryStorage();
    const saved = writeAppearanceSettings(
      { ...DEFAULT_APPEARANCE, theme: "warm", applyThemeToPdf: true },
      storage,
    );
    expect(storage.getItem(APPEARANCE_STORAGE_KEY)).toContain('"theme":"warm"');
    expect(readAppearanceSettings(storage)).toEqual(saved);
  });

  it("keeps white text on dark cursors and dark text on light cursors", () => {
    expect(contrastTextColor("#3B82F6")).toBe("#FFFFFF");
    expect(contrastTextColor("#FDE68A")).toBe("#1A120B");
  });
});
