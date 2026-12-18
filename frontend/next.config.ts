import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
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
        ],
      },
    ];
  },
};

export default nextConfig;
