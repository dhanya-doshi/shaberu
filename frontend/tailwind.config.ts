import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // Theme tokens resolve through CSS variables set by AppearanceProvider
        // so every surface/panel/modal switches between Black & Blue and Warm.
        black: "rgb(var(--shaberu-bg-rgb) / <alpha-value>)",
        white: "rgb(var(--shaberu-ink-rgb) / <alpha-value>)",
        ink: "rgb(var(--shaberu-bg-rgb) / <alpha-value>)",
        paper: "rgb(var(--shaberu-ink-rgb) / <alpha-value>)",
        line: "rgb(var(--shaberu-line-rgb) / <alpha-value>)",
        accent: {
          DEFAULT: "rgb(var(--shaberu-accent-rgb) / <alpha-value>)",
          strong: "rgb(var(--shaberu-accent-strong-rgb) / <alpha-value>)",
        },
      },
      fontFamily: {
        sans: [
          "-apple-system",
          "BlinkMacSystemFont",
          "Segoe UI",
          "Roboto",
          "Helvetica Neue",
          "Arial",
          "Noto Sans",
          "sans-serif",
        ],
        serif: ["Georgia", "Times New Roman", "Noto Serif", "serif"],
      },
      boxShadow: {
        glow: "0 0 40px rgba(59, 130, 246, 0.18)",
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
