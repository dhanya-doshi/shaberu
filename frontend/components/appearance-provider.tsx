"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import {
  cursorSoftAlpha,
  DEFAULT_APPEARANCE,
  hexToRgba,
  readAppearanceSettings,
  themeWipeColor,
  writeAppearanceSettings,
  type AppearanceSettings,
} from "@/lib/appearance";
import { runThemeWipe, type WipeOrigin } from "@/lib/radial-theme";

interface AppearanceContextValue {
  settings: AppearanceSettings;
  /** True after the saved client preferences have loaded from localStorage. */
  ready: boolean;
  updateSettings: (
    patch: Partial<AppearanceSettings>,
    origin?: WipeOrigin,
  ) => void;
  resetSettings: () => void;
}

const AppearanceContext = createContext<AppearanceContextValue | null>(null);

export function useAppearance(): AppearanceContextValue {
  const context = useContext(AppearanceContext);
  if (!context) {
    throw new Error("useAppearance must be used inside AppearanceProvider");
  }
  return context;
}

function applyDocumentAppearance(settings: AppearanceSettings): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = settings.theme;
  root.dataset.pdfTheme = settings.applyThemeToPdf
    ? settings.theme
    : "none";
  root.style.setProperty("--reader-cursor", settings.cursorColor);
  root.style.setProperty(
    "--reader-cursor-soft",
    hexToRgba(settings.cursorColor, cursorSoftAlpha(settings.theme)),
  );
}

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] =
    useState<AppearanceSettings>(DEFAULT_APPEARANCE);
  const [ready, setReady] = useState(false);

  // Load persisted preferences after hydration so SSR and client agree first.
  useEffect(() => {
    const stored = readAppearanceSettings();
    setSettings(stored);
    applyDocumentAppearance(stored);
    setReady(true);
  }, []);

  useEffect(() => {
    applyDocumentAppearance(settings);
  }, [settings]);

  const updateSettings = useCallback(
    (patch: Partial<AppearanceSettings>, origin?: WipeOrigin) => {
      const next = writeAppearanceSettings({ ...settings, ...patch });
      const themeChanged = Boolean(patch.theme && patch.theme !== settings.theme);
      if (themeChanged && origin) {
        runThemeWipe(
          () => setSettings(next),
          origin,
          themeWipeColor(next.theme),
        );
        return;
      }
      setSettings(next);
    },
    [settings],
  );

  const resetSettings = useCallback(() => {
    const next = writeAppearanceSettings({ ...DEFAULT_APPEARANCE });
    setSettings(next);
    applyDocumentAppearance(next);
  }, []);

  const value = useMemo<AppearanceContextValue>(
    () => ({ settings, ready, updateSettings, resetSettings }),
    [ready, resetSettings, settings, updateSettings],
  );

  return (
    <AppearanceContext.Provider value={value}>
      {children}
    </AppearanceContext.Provider>
  );
}
