import { describe, expect, it } from "vitest";

import {
  APPEARANCE_STORAGE_KEY,
  clampReaderFontSize,
  contrastTextColor,
  cursorSoftAlpha,
  DEFAULT_APPEARANCE,
  isEditorialTheme,
  isThemeId,
  normalizeHexColor,
  pdfThemeClass,
  readAppearanceSettings,
  READER_FONTS,
  readerFontFamily,
  sanitizeAppearanceSettings,
  THEME_OPTIONS,
  themeLabel,
  themeWipeColor,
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

  it("registers the optional editorial themes without changing defaults", () => {
    expect(THEME_OPTIONS.map((theme) => theme.id)).toEqual([
      "black-blue",
      "warm",
      "editorial-light",
      "editorial-dark",
    ]);
    expect(THEME_OPTIONS.find((theme) => theme.id === "editorial-light")).toMatchObject({
      label: "Editorial Light",
      editorial: "light",
      swatches: ["#F2EFE9", "#FFFFFF", "#FFD000"],
    });
    expect(THEME_OPTIONS.find((theme) => theme.id === "editorial-dark")).toMatchObject({
      label: "Editorial Dark",
      editorial: "dark",
      swatches: ["#111110", "#1B1B19", "#FFD000"],
    });
    expect(isThemeId("editorial-light")).toBe(true);
    expect(isThemeId("editorial-dark")).toBe(true);
    expect(isThemeId("sepia")).toBe(false);
    expect(isEditorialTheme("editorial-light")).toBe(true);
    expect(isEditorialTheme("editorial-dark")).toBe(true);
    expect(isEditorialTheme("warm")).toBe(false);
    expect(isEditorialTheme("black-blue")).toBe(false);
    expect(themeLabel("editorial-light")).toBe("Editorial Light");
    expect(themeLabel("editorial-dark")).toBe("Editorial Dark");
    expect(DEFAULT_APPEARANCE.theme).toBe("black-blue");
  });

  it("provides per-theme wipe colors and cursor soft alpha", () => {
    expect(themeWipeColor("warm")).toBe("#FDF9F3");
    expect(themeWipeColor("editorial-light")).toBe("#F2EFE9");
    expect(themeWipeColor("editorial-dark")).toBe("#111110");
    expect(themeWipeColor("black-blue")).toBe("#141310");

    expect(cursorSoftAlpha("warm")).toBe(0.24);
    expect(cursorSoftAlpha("editorial-light")).toBe(0.24);
    expect(cursorSoftAlpha("editorial-dark")).toBe(0.3);
    expect(cursorSoftAlpha("black-blue")).toBe(0.3);
  });

  it("maps each theme to its PDF tint class when enabled", () => {
    expect(pdfThemeClass("warm", false)).toBe("");
    expect(pdfThemeClass("warm", true)).toBe("pdf-theme-warm");
    expect(pdfThemeClass("black-blue", true)).toBe("pdf-theme-black-blue");
    expect(pdfThemeClass("editorial-light", true)).toBe(
      "pdf-theme-editorial-light",
    );
    expect(pdfThemeClass("editorial-dark", true)).toBe(
      "pdf-theme-editorial-dark",
    );
  });

  it("sanitizes and persists both editorial themes", () => {
    for (const theme of ["editorial-light", "editorial-dark"] as const) {
      const storage = new MemoryStorage();
      const saved = writeAppearanceSettings(
        { ...DEFAULT_APPEARANCE, theme, applyThemeToPdf: true },
        storage,
      );
      expect(storage.getItem(APPEARANCE_STORAGE_KEY)).toContain(
        `"theme":"${theme}"`,
      );
      expect(readAppearanceSettings(storage)).toEqual(saved);
      expect(sanitizeAppearanceSettings({ theme }).theme).toBe(theme);
    }
  });
});
