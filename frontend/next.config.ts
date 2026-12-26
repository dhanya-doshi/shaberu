import path from "node:path";
import { createRequire } from "node:module";
import type { NextConfig } from "next";

const require = createRequire(path.join(process.cwd(), "package.json"));
const uccharanWasmGlue = path.join(
  path.dirname(require.resolve("uccharan")),
  "dist",
  "uccharan_wasm.js",
);

const nextConfig: NextConfig = {
  reactStrictMode: true,
  webpack(config) {
    config.resolve = config.resolve ?? {};
    config.resolve.alias = {
      ...(config.resolve.alias ?? {}),
      // The uccharan package's `exports` map doesn't expose its wasm-bindgen
      // glue; the TTS worker imports it via this alias so webpack can bundle it.
      "uccharan-wasm": uccharanWasmGlue,
    };
    return config;
  },
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      {
        // Cross-origin isolation unlocks `SharedArrayBuffer`, which lets
        // onnxruntime-web run Kokoro on multi-threaded WASM (much faster
        // synthesis => fewer gaps between sentences). `credentialless` COEP
        // keeps Hugging Face weight downloads, Google Fonts and Supabase
        // Storage working without them needing CORP. Supabase Google OAuth
        // already uses the PKCE full-page redirect flow (no popup), so
        // `COOP: same-origin` does not break sign-in.
        source: "/:path*",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
          {
            key: "Document-Isolation-Policy",
            value: "isolate-and-credentialless",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
