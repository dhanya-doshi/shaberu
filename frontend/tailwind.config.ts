import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // Theme tokens resolve through CSS variables set by AppearanceProvider
        // so every surface/panel/modal switches between the OpenFolio dark
        // (Midnight Folio) and light (Warm Ivory) palettes.
        black: "rgb(var(--shaberu-bg-rgb) / <alpha-value>)",
        white: "rgb(var(--shaberu-ink-rgb) / <alpha-value>)",
        ink: "rgb(var(--shaberu-bg-rgb) / <alpha-value>)",
        paper: "rgb(var(--shaberu-ink-rgb) / <alpha-value>)",
        line: "rgb(var(--shaberu-line-rgb) / <alpha-value>)",
        accent: {
          DEFAULT: "rgb(var(--shaberu-accent-rgb) / <alpha-value>)",
          strong: "rgb(var(--shaberu-accent-strong-rgb) / <alpha-value>)",
        },
        // OpenFolio semantic roles: burnt ochre for active highlights and
        // bookmarks, deep slate-blue for citations/technical metadata, and
        // parchment container tiers for sidebars, docks, and cards.
        ochre: "rgb(var(--shaberu-secondary-rgb) / <alpha-value>)",
        tertiary: "rgb(var(--shaberu-tertiary-rgb) / <alpha-value>)",
        "surface-low": "rgb(var(--shaberu-surface-low-rgb) / <alpha-value>)",
        "surface-variant":
          "rgb(var(--shaberu-surface-variant-rgb) / <alpha-value>)",
      },
      fontFamily: {
        // Bimodal editorial pairing: Source Serif 4 for literary prose and
        // titles, Commissioner for crisp UI controls, Source Code Pro for
        // tabular timestamps and WPM readouts.
        sans: [
          "Commissioner",
          "-apple-system",
          "BlinkMacSystemFont",
          "Segoe UI",
          "Roboto",
          "Helvetica Neue",
          "Arial",
          "Noto Sans",
          "sans-serif",
        ],
        serif: [
          '"Source Serif 4"',
          "Georgia",
          "Cambria",
          "Times New Roman",
          "serif",
        ],
        display: ['"Source Serif 4"', "Georgia", "serif"],
        headline: ['"Source Serif 4"', "Georgia", "serif"],
        prose: ['"Source Serif 4"', "Georgia", "serif"],
        title: ["Commissioner", "system-ui", "sans-serif"],
        body: ["Commissioner", "system-ui", "sans-serif"],
        label: ["Commissioner", "system-ui", "sans-serif"],
        mono: [
          '"Source Code Pro"',
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "Consolas",
          "monospace",
        ],
      },
      fontSize: {
        "display-lg": ["40px", { lineHeight: "48px", letterSpacing: "-0.5px" }],
        "display-lg-mobile": [
          "28px",
          { lineHeight: "34px", letterSpacing: "-0.25px" },
        ],
        "headline-lg": ["28px", { lineHeight: "36px", letterSpacing: "-0.25px" }],
        "headline-md": ["22px", { lineHeight: "28px", letterSpacing: "0px" }],
        "title-lg": ["18px", { lineHeight: "26px", letterSpacing: "0px" }],
        "title-md": ["16px", { lineHeight: "24px", letterSpacing: "0px" }],
        "prose-lg": ["20px", { lineHeight: "34px", letterSpacing: "0px" }],
        "label-lg": ["14px", { lineHeight: "20px", letterSpacing: "0.1px" }],
        "label-sm": ["12px", { lineHeight: "16px", letterSpacing: "0.25px" }],
        "mono-sm": ["12px", { lineHeight: "16px", letterSpacing: "0px" }],
      },
      spacing: {
        "gutter-xs": "4px",
        "gutter-sm": "8px",
        "gutter-md": "16px",
        "gutter-lg": "24px",
        "gutter-xl": "32px",
        section: "48px",
        "page-margin": "24px",
      },
      transitionDuration: {
        "state-change": "100ms",
        "surface-enter": "240ms",
        "surface-exit": "160ms",
      },
      transitionDelay: {
        "state-change": "0ms",
        "surface-enter": "0ms",
        "surface-exit": "0ms",
      },
      transitionTimingFunction: {
        "state-change": "ease-out",
        "surface-enter": "cubic-bezier(0.2, 0, 0, 1)",
        "surface-exit": "cubic-bezier(0.3, 0, 1, 1)",
      },
      boxShadow: {
        glow: "0 0 40px rgb(var(--shaberu-accent-rgb) / 0.16)",
        dock: "0 12px 34px rgb(var(--shaberu-bg-rgb) / 0.45)",
      },
      keyframes: {
        "slide-up": {
          "0%": { transform: "translateY(16px)", opacity: "0" },
          "100%": { transform: "translateY(0)", opacity: "1" },
        },
        "fade-in": {
          "0%": { opacity: "0" },
          "100%": { opacity: "1" },
        },
      },
      animation: {
        "slide-up": "slide-up 220ms ease-out",
        "fade-in": "fade-in 180ms ease-out",
      },
    },
  },
  plugins: [],
};

export default config;
