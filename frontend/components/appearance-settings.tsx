"use client";

import { useEffect, useState } from "react";

import { useAppearance } from "@/components/appearance-provider";
import { AutoSkipSettingsPanel } from "@/components/auto-skip-settings";
import {
  CheckIcon,
  CompassIcon,
  MinusIcon,
  PaletteIcon,
  PlusIcon,
  XIcon,
} from "@/components/icons";
import { useOnboarding } from "@/components/onboarding";
import { ReportIssueButton } from "@/components/report-issue";
import {
  DEFAULT_AUTO_SKIP_OVERRIDES,
  readGlobalAutoSkipOverrides,
  writeGlobalAutoSkipOverrides,
} from "@/lib/annotations";
import type { AutoSkipOverrides } from "@/lib/types";
import {
  clampReaderFontSize,
  contrastTextColor,
  CURSOR_COLOR_PRESETS,
  hexToRgba,
  MAX_READER_FONT_SIZE,
  MIN_READER_FONT_SIZE,
  READER_FONTS,
  readerFontFamily,
  THEME_OPTIONS,
} from "@/lib/appearance";

export function AppearanceSettingsPanel({
  onReplayGuide,
}: {
  onReplayGuide?: () => void;
} = {}) {
  const { settings, updateSettings, resetSettings } = useAppearance();
  const { startTour } = useOnboarding();
  const [colorDraft, setColorDraft] = useState(settings.cursorColor);
  const [autoSkipDefaults, setAutoSkipDefaults] = useState<AutoSkipOverrides>(
    () => ({ ...DEFAULT_AUTO_SKIP_OVERRIDES }),
  );

  useEffect(() => {
    setColorDraft(settings.cursorColor);
  }, [settings.cursorColor]);

  useEffect(() => {
    setAutoSkipDefaults(readGlobalAutoSkipOverrides());
  }, []);

  const changeAutoSkipDefaults = (next: AutoSkipOverrides) => {
    setAutoSkipDefaults(writeGlobalAutoSkipOverrides(next));
  };

  const stepFontSize = (delta: number) => {
    updateSettings({
      fontSize: clampReaderFontSize(settings.fontSize + delta),
    });
  };

  return (
    <div className="space-y-6">
      {/* Global theme */}
      <section aria-label="Theme">
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/45">
          Theme
        </h3>
        <div className="mt-2.5 grid grid-cols-2 gap-2.5">
          {THEME_OPTIONS.map((theme) => {
            const active = settings.theme === theme.id;
            return (
              <button
                key={theme.id}
                type="button"
                data-theme-option={theme.id}
                aria-pressed={active}
                onClick={(event) =>
                  updateSettings(
                    { theme: theme.id },
                    { x: event.clientX, y: event.clientY },
                  )
                }
                className={`rounded-2xl border p-3 text-left transition ${
                  active
                    ? "border-accent bg-accent/10 shadow-glow"
                    : "border-line bg-white/[0.02] hover:border-accent/50"
                }`}
              >
                <span className="flex items-center gap-1.5">
                  {theme.swatches.map((color) => (
                    <span
                      key={color}
                      className="h-4 w-4 rounded-full border border-black/20"
                      style={{ backgroundColor: color }}
                    />
                  ))}
                  {active && (
                    <CheckIcon className="ml-auto h-4 w-4 text-accent" />
                  )}
                </span>
                <span className="mt-2 block text-xs font-semibold text-white">
                  {theme.label}
                </span>
                <span className="mt-1 block text-[10px] leading-relaxed text-white/50">
                  {theme.description}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* PDF theming */}
      <section aria-label="Apply theme to PDF">
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5">
          <span>
            <span className="block text-xs font-semibold text-white">
              Apply theme to PDF
            </span>
            <span className="mt-0.5 block text-[10px] leading-relaxed text-white/45">
              Tint rendered PDF pages to match the active theme while keeping
              text crisp.
            </span>
          </span>
          <input
            type="checkbox"
            data-pdf-theme-toggle="true"
            checked={settings.applyThemeToPdf}
            onChange={(event) =>
              updateSettings({ applyThemeToPdf: event.target.checked })
            }
            className="h-4 w-4 shrink-0 accent-accent"
          />
        </label>
      </section>

      {/* Reader typography */}
      <section aria-label="Reader typography">
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/45">
          Reader Typography
        </h3>
        <div className="mt-2.5 grid gap-1.5">
          {READER_FONTS.map((font) => {
            const active = settings.font === font.id;
            return (
              <button
                key={font.id}
                type="button"
                data-font-option={font.id}
                aria-pressed={active}
                onClick={() => updateSettings({ font: font.id })}
                className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left transition ${
                  active
                    ? "border-accent/70 bg-accent/10 text-accent"
                    : "border-line bg-white/[0.02] text-white/75 hover:border-accent/50"
                }`}
                style={{ fontFamily: font.family }}
              >
                <span className="text-sm">{font.label}</span>
                <span className="text-xs opacity-70">
                  The quick brown fox
                </span>
                {active && <CheckIcon className="h-4 w-4 shrink-0" />}
              </button>
            );
          })}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <div className="flex flex-1 items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-2.5 py-2">
            <button
              type="button"
              className="icon-button h-7 w-7"
              aria-label="Decrease font size"
              disabled={settings.fontSize <= MIN_READER_FONT_SIZE}
              onClick={() => stepFontSize(-1)}
            >
              <MinusIcon className="h-3.5 w-3.5" />
            </button>
            <input
              type="range"
              data-font-size-slider="true"
              min={MIN_READER_FONT_SIZE}
              max={MAX_READER_FONT_SIZE}
              step={1}
              value={settings.fontSize}
              aria-label="Font size"
              onChange={(event) =>
                updateSettings({
                  fontSize: clampReaderFontSize(event.target.value),
                })
              }
              className="h-1 min-w-0 flex-1 accent-accent"
            />
            <button
              type="button"
              className="icon-button h-7 w-7"
              aria-label="Increase font size"
              disabled={settings.fontSize >= MAX_READER_FONT_SIZE}
              onClick={() => stepFontSize(1)}
            >
              <PlusIcon className="h-3.5 w-3.5" />
            </button>
            <span className="w-9 text-right text-[11px] font-semibold text-white/70">
              {settings.fontSize}px
            </span>
          </div>

          <button
            type="button"
            data-bold-toggle="true"
            aria-pressed={settings.bold}
            onClick={() => updateSettings({ bold: !settings.bold })}
            className={`rounded-xl border px-3 py-2 text-xs font-bold transition ${
              settings.bold
                ? "border-accent/70 bg-accent/10 text-accent"
                : "border-line bg-white/[0.02] text-white/70 hover:border-accent/50"
            }`}
          >
            Bold
          </button>
        </div>
      </section>

      {/* Cursor / highlight color */}
      <section aria-label="Highlight and cursor color">
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/45">
          Highlight / Cursor Color
        </h3>
        <p className="mt-1.5 text-[10px] leading-relaxed text-white/45">
          Used for the active sentence and the word currently being spoken.
        </p>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {CURSOR_COLOR_PRESETS.map((color) => {
            const active =
              settings.cursorColor.toUpperCase() === color.toUpperCase();
            return (
              <button
                key={color}
                type="button"
                data-cursor-swatch={color}
                aria-label={`Use cursor color ${color}`}
                aria-pressed={active}
                onClick={() => updateSettings({ cursorColor: color })}
                className={`h-8 w-8 rounded-full border-2 transition ${
                  active
                    ? "scale-110 border-white shadow-glow"
                    : "border-transparent hover:scale-105"
                }`}
                style={{ backgroundColor: color }}
              />
            );
          })}
          <label className="inline-flex items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-2.5 py-1.5 text-[11px] text-white/65">
            <input
              type="color"
              aria-label="Custom highlight or cursor color"
              value={settings.cursorColor}
              onChange={(event) => {
                setColorDraft(event.target.value);
                updateSettings({ cursorColor: event.target.value });
              }}
              className="h-6 w-7 cursor-pointer rounded border-0 bg-transparent p-0"
            />
            <span className="font-mono uppercase">{colorDraft}</span>
          </label>
        </div>

        <div
          className="mt-3 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-xs"
          style={{
            fontFamily: readerFontFamily(settings.font),
            fontSize: `${settings.fontSize}px`,
            fontWeight: settings.bold ? 700 : 400,
          }}
        >
          <span
            className="rounded px-1 py-0.5 text-white"
            style={{
              backgroundColor: hexToRgba(
                settings.cursorColor,
                settings.theme === "warm" ? 0.24 : 0.3,
              ),
            }}
          >
            Active sentence preview{" "}
            <span
              className="rounded px-1 py-0.5 font-semibold"
              style={{
                backgroundColor: settings.cursorColor,
                color: contrastTextColor(settings.cursorColor),
              }}
            >
              spoken word
            </span>
          </span>
        </div>
      </section>

      <section aria-label="Global Auto-Skip Defaults">
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/45">
          Auto-Skip Defaults
        </h3>
        <p className="mt-1.5 text-[10px] leading-relaxed text-white/45">
          Applied to every book without a per-book override. Readers can adjust
          this from the More menu for a single book.
        </p>
        <div className="mt-2.5">
          <AutoSkipSettingsPanel
            overrides={autoSkipDefaults}
            onChange={changeAutoSkipDefaults}
          />
        </div>
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            onClick={() => changeAutoSkipDefaults(DEFAULT_AUTO_SKIP_OVERRIDES)}
            className="text-[11px] font-medium text-white/45 underline-offset-2 transition hover:text-accent hover:underline"
          >
            Restore default auto-skip
          </button>
        </div>
      </section>

      <section aria-label="Help and Guide" className="border-t border-line pt-4">
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/45">
          Help &amp; Guide
        </h3>
        <p className="mt-1.5 text-[10px] leading-relaxed text-white/45">
          Take the interactive walkthrough again, or send a bug, feature idea, or
          audio issue directly to the Shaberu team.
        </p>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-tour="replay-guide"
            className="btn-ghost px-3 py-2 text-xs"
            onClick={() => {
              onReplayGuide?.();
              startTour();
            }}
          >
            <CompassIcon className="h-3.5 w-3.5" />
            Replay Guide
          </button>
          <ReportIssueButton />
        </div>
      </section>

      <div className="flex justify-end border-t border-line pt-3">
        <button
          type="button"
          onClick={resetSettings}
          className="text-[11px] font-medium text-white/45 underline-offset-2 transition hover:text-accent hover:underline"
        >
          Reset appearance
        </button>
      </div>
    </div>
  );
}

export function AppearanceSettingsModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center px-3 py-4 sm:items-center">
      <button
        type="button"
        aria-label="Close appearance settings"
        onClick={onClose}
        className="absolute inset-0 bg-black/80 backdrop-blur-sm"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Appearance Settings"
        className="relative flex max-h-[90vh] w-full max-w-lg flex-col overflow-y-auto rounded-3xl border border-line bg-black p-5 shadow-2xl"
      >
        <header className="mb-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <PaletteIcon className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-semibold">Appearance Settings</h2>
          </div>
          <button
            type="button"
            className="icon-button h-9 w-9"
            aria-label="Close appearance settings"
            onClick={onClose}
          >
            <XIcon className="h-4 w-4" />
          </button>
        </header>
        <AppearanceSettingsPanel onReplayGuide={onClose} />
      </div>
    </div>
  );
}
