export type ThemeId =
  | "black-blue"
  | "warm"
  | "editorial-light"
  | "editorial-dark";

export type ReaderFontId =
  | "source-serif"
  | "inter"
  | "literata"
  | "atkinson"
  | "merriweather"
  | "jetbrains-mono";

export interface ReaderFontOption {
  id: ReaderFontId;
  label: string;
  family: string;
}

/** The reader types loaded from Google Fonts in the root layout. */
export const READER_FONTS: ReaderFontOption[] = [
  {
    id: "source-serif",
    label: "Source Serif 4",
    family:
      "'Source Serif 4', Georgia, Cambria, 'Times New Roman', serif",
  },
  {
    id: "inter",
    label: "Inter",
    family:
      "'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
  },
  {
    id: "literata",
    label: "Literata",
    family: "'Literata', Georgia, Cambria, 'Times New Roman', serif",
  },
  {
    id: "atkinson",
    label: "Atkinson Hyperlegible",
    family:
      "'Atkinson Hyperlegible', 'Atkinson Hyperlegible Next', Verdana, Tahoma, sans-serif",
  },
  {
    id: "merriweather",
    label: "Merriweather",
    family: "'Merriweather', Georgia, 'Times New Roman', serif",
  },
  {
    id: "jetbrains-mono",
    label: "JetBrains Mono",
    family:
      "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  },
];

export interface ThemeOption {
  id: ThemeId;
  label: string;
  description: string;
  swatches: [string, string, string];
  /** Optional miniature editorial preview swatch metadata. */
  editorial?: "light" | "dark";
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: "black-blue",
    label: "Midnight Folio",
    description: "Deep charcoal paper with rose-crimson and ochre accents.",
    swatches: ["#141310", "#20201C", "#FFB4AC"],
  },
  {
    id: "warm",
    label: "Warm Ivory",
    description: "Ivory paper with crimson ink and burnt-ochre highlights.",
    swatches: ["#FDF9F3", "#F1EDE7", "#760009"],
  },
  {
    id: "editorial-light",
    label: "Editorial Light",
    description:
      "Warm cream paper, matte black rules, highlighter yellow and blueprint cobalt.",
    swatches: ["#F2EFE9", "#FFFFFF", "#FFD000"],
    editorial: "light",
  },
  {
    id: "editorial-dark",
    label: "Editorial Dark",
    description:
      "Dark drafting canvas, warm off-white ink, hard offset shadows, yellow and emerald.",
    swatches: ["#111110", "#1B1B19", "#FFD000"],
    editorial: "dark",
  },
];

/** True for the optional Swiss / neo-brutalist editorial themes. */
export function isEditorialTheme(theme: ThemeId): boolean {
  return theme === "editorial-light" || theme === "editorial-dark";
}

/** Background color painted during the radial theme wipe for each theme. */
export function themeWipeColor(theme: ThemeId): string {
  if (theme === "warm") return "#FDF9F3";
  if (theme === "editorial-light") return "#F2EFE9";
  if (theme === "editorial-dark") return "#111110";
  return "#141310";
}

/** Soft alpha for the active sentence / spoken-word cursor halo. */
export function cursorSoftAlpha(theme: ThemeId): number {
  return theme === "warm" || theme === "editorial-light" ? 0.24 : 0.3;
}

/** CSS class applied to the filtered PDF canvas frame when PDF theming is on. */
export function pdfThemeClass(theme: ThemeId, applyThemeToPdf: boolean): string {
  return applyThemeToPdf ? `pdf-theme-${theme}` : "";
}

export const CURSOR_COLOR_PRESETS = [
  "#9B4500",
  "#760009",
  "#3B82F6",
  "#A84E0B",
  "#F59E0B",
  "#10B981",
  "#EC4899",
  "#8B5CF6",
  "#EF4444",
] as const;

export const MIN_READER_FONT_SIZE = 13;
export const MAX_READER_FONT_SIZE = 24;
export const DEFAULT_READER_FONT_SIZE = 15;
export const APPEARANCE_STORAGE_KEY = "shaberu.appearance";

export interface AppearanceSettings {
  theme: ThemeId;
  /** When true, rendered PDF pages receive a theme-matching CSS filter. */
  applyThemeToPdf: boolean;
  font: ReaderFontId;
  fontSize: number;
  bold: boolean;
  /** Hex color used for the active sentence and spoken-word cursor. */
  cursorColor: string;
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  theme: "black-blue",
  applyThemeToPdf: false,
  font: "source-serif",
  fontSize: DEFAULT_READER_FONT_SIZE,
  bold: false,
  cursorColor: "#9B4500",
};

export interface AppearanceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): AppearanceStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isThemeId(value: unknown): value is ThemeId {
  return (
    value === "black-blue" ||
    value === "warm" ||
    value === "editorial-light" ||
    value === "editorial-dark"
  );
}

export function isReaderFontId(value: unknown): value is ReaderFontId {
  return READER_FONTS.some((font) => font.id === value);
}

export function clampReaderFontSize(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_READER_FONT_SIZE;
  return Math.min(
    Math.max(Math.round(numeric), MIN_READER_FONT_SIZE),
    MAX_READER_FONT_SIZE,
  );
}

export function normalizeHexColor(
  value: unknown,
  fallback = DEFAULT_APPEARANCE.cursorColor,
): string {
  if (typeof value !== "string") return fallback;
  const candidate = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(candidate)) return candidate.toUpperCase();
  if (/^#[0-9a-fA-F]{3}$/.test(candidate)) {
    return `#${candidate
      .slice(1)
      .split("")
      .map((char) => `${char}${char}`)
      .join("")}`.toUpperCase();
  }
  return fallback;
}

export function sanitizeAppearanceSettings(value: unknown): AppearanceSettings {
  const row =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  return {
    theme: isThemeId(row.theme) ? row.theme : DEFAULT_APPEARANCE.theme,
    applyThemeToPdf: row.applyThemeToPdf === true,
    font: isReaderFontId(row.font) ? row.font : DEFAULT_APPEARANCE.font,
    fontSize: clampReaderFontSize(
      row.fontSize ?? DEFAULT_APPEARANCE.fontSize,
    ),
    bold: row.bold === true,
    cursorColor: normalizeHexColor(
      row.cursorColor,
      DEFAULT_APPEARANCE.cursorColor,
    ),
  };
}

export function readAppearanceSettings(
  storage: AppearanceStorage | null = browserStorage(),
): AppearanceSettings {
  try {
    const raw = storage?.getItem(APPEARANCE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    return sanitizeAppearanceSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function writeAppearanceSettings(
  settings: AppearanceSettings,
  storage: AppearanceStorage | null = browserStorage(),
): AppearanceSettings {
  const next = sanitizeAppearanceSettings(settings);
  try {
    storage?.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Private browsing modes can reject storage writes; keep in-memory state.
  }
  return next;
}

export function readerFontFamily(font: ReaderFontId): string {
  return (
    READER_FONTS.find((option) => option.id === font)?.family ??
    READER_FONTS[0].family
  );
}

export function themeLabel(theme: ThemeId): string {
  return THEME_OPTIONS.find((option) => option.id === theme)?.label ?? "Midnight Folio";
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const normalized = normalizeHexColor(hex, "#000000");
  return {
    r: parseInt(normalized.slice(1, 3), 16),
    g: parseInt(normalized.slice(3, 5), 16),
    b: parseInt(normalized.slice(5, 7), 16),
  };
}

export function hexToRgba(hex: string, alpha: number): string {
  const { r, g, b } = hexToRgb(hex);
  const safeAlpha = Number.isFinite(alpha)
    ? Math.min(Math.max(alpha, 0), 1)
    : 1;
  return `rgba(${r}, ${g}, ${b}, ${safeAlpha})`;
}

function channelLuminance(channel: number): number {
  const value = channel / 255;
  return value <= 0.03928
    ? value / 12.92
    : Math.pow((value + 0.055) / 1.055, 2.4);
}

/** Pick crisp dark or light text for the active spoken-word highlight. */
export function contrastTextColor(hex: string): string {
  const { r, g, b } = hexToRgb(hex);
  const luminance =
    0.2126 * channelLuminance(r) +
    0.7152 * channelLuminance(g) +
    0.0722 * channelLuminance(b);
  return luminance > 0.45 ? "#1A120B" : "#FFFFFF";
}
