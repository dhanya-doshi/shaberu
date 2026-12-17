"use client";

import {
  AUTO_SKIP_BLOCK_CATEGORIES,
  AUTO_SKIP_INLINE_CATEGORIES,
} from "@/lib/annotations";
import type { AutoSkipMode, AutoSkipOverrides } from "@/lib/types";

const BLOCK_HINTS: Record<string, string> = {
  skipHeaders: "Running headers and page tops",
  skipFooters: "Running footers and page bottoms",
  skipFootnotes: "Footnotes and endnotes",
  skipTables: "Data tables and pipe grids",
  skipFormulas: "Equations and math expressions",
  skipCitations: "Citation lines, DOIs and reference markers",
};

const INLINE_HINTS: Record<string, string> = {
  skipUrls: "Links inside sentences",
  skipParentheses: "Parenthetical asides (...)",
  skipBrackets: "Bracketed references [...]",
  skipBraces: "Braced annotations {...}",
};

interface AutoSkipSettingsPanelProps {
  overrides: AutoSkipOverrides;
  onChange: (next: AutoSkipOverrides) => void;
}

function ToggleRow({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={`flex items-start justify-between gap-3 text-xs text-white/75 ${
        disabled ? "opacity-45" : ""
      }`}
    >
      <span>
        {label}
        <span className="mt-0.5 block text-[10px] leading-snug text-white/35">
          {hint}
        </span>
      </span>
      <input
        type="checkbox"
        className="mt-0.5 accent-accent"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

export function AutoSkipSettingsPanel({
  overrides,
  onChange,
}: AutoSkipSettingsPanelProps) {
  const setMode = (mode: AutoSkipMode) => onChange({ ...overrides, mode });

  return (
    <div className="space-y-4 rounded-xl border border-line bg-white/[0.02] p-3">
      <div>
        <div
          className="grid grid-cols-2 gap-1.5 rounded-xl border border-line bg-black/40 p-1"
          role="group"
          aria-label="Auto-skip detection mode"
        >
          <button
            type="button"
            aria-pressed={overrides.mode === "classic"}
            onClick={() => setMode("classic")}
            className={`rounded-lg px-2.5 py-2 text-left text-[11px] font-semibold transition ${
              overrides.mode === "classic"
                ? "bg-accent text-white shadow-glow"
                : "text-white/55 hover:text-white"
            }`}
          >
            Classic
            <span className="mt-0.5 block text-[9px] font-normal opacity-75">
              Deterministic patterns
            </span>
          </button>
          <button
            type="button"
            aria-pressed={overrides.mode === "ai"}
            onClick={() => setMode("ai")}
            className={`rounded-lg px-2.5 py-2 text-left text-[11px] font-semibold transition ${
              overrides.mode === "ai"
                ? "bg-accent text-white shadow-glow"
                : "text-white/55 hover:text-white"
            }`}
          >
            AI-Enhanced
            <span className="mt-0.5 block text-[9px] font-normal opacity-90">
              Uses structural tags
            </span>
          </button>
        </div>
        <p className="mt-2 text-[10px] leading-relaxed text-white/35">
          {overrides.mode === "ai"
            ? "AI-Enhanced trusts semantic block tags assigned during AI formatting; pattern heuristics are off."
            : "Classic uses deterministic font, margin and text-pattern heuristics."}
        </p>
      </div>

      <div>
        <p className="mb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-white/40">
          Structural blocks
        </p>
        <div className="space-y-2.5">
          {AUTO_SKIP_BLOCK_CATEGORIES.map((category) => (
            <ToggleRow
              key={category.key}
              label={category.label}
              hint={BLOCK_HINTS[category.key] ?? ""}
              checked={overrides[category.key]}
              onChange={(checked) =>
                onChange({ ...overrides, [category.key]: checked })
              }
            />
          ))}
        </div>
      </div>

      <div className="border-t border-line pt-3">
        <p className="mb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-white/40">
          Inline text
        </p>
        <div className="space-y-2.5">
          {AUTO_SKIP_INLINE_CATEGORIES.map((category) => (
            <ToggleRow
              key={category.key}
              label={category.label}
              hint={INLINE_HINTS[category.key] ?? ""}
              checked={overrides[category.key]}
              onChange={(checked) =>
                onChange({ ...overrides, [category.key]: checked })
              }
            />
          ))}
        </div>
      </div>

      <div className="border-t border-line pt-3">
        <p className="mb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-white/40">
          Page hygiene
        </p>
        <div className="space-y-2.5">
          <ToggleRow
            label="Skip front matter pages"
            hint="Ignore narration on the first pages"
            checked={overrides.skipFrontMatter}
            onChange={(checked) =>
              onChange({ ...overrides, skipFrontMatter: checked })
            }
          />
          <label className="flex items-center justify-between gap-3 pl-0 text-[11px] text-white/50">
            <span>Front matter page count</span>
            <input
              type="number"
              min={0}
              max={50}
              value={overrides.frontMatterPages}
              disabled={!overrides.skipFrontMatter}
              onChange={(event) =>
                onChange({
                  ...overrides,
                  frontMatterPages: Number(event.target.value),
                })
              }
              className="w-16 rounded-lg border border-line bg-black px-2 py-1 text-right text-xs text-white outline-none focus:border-accent/60 disabled:opacity-40"
            />
          </label>
          <ToggleRow
            label="Skip page numbers"
            hint="Ignore standalone lines like “Page 4” or “12”"
            checked={overrides.skipPageNumbers}
            onChange={(checked) =>
              onChange({ ...overrides, skipPageNumbers: checked })
            }
          />
          <ToggleRow
            label="Skip repeated headers & footers"
            hint="Drop short lines repeated across pages"
            checked={overrides.skipRepeatedHeadersFooters}
            onChange={(checked) =>
              onChange({ ...overrides, skipRepeatedHeadersFooters: checked })
            }
          />
        </div>
      </div>
    </div>
  );
}
