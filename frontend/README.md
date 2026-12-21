# Shaberu frontend

Next.js (App Router) + TypeScript + Tailwind PWA for Shaberu (喋る).

```bash
cp .env.example .env.local
npm install
npm run dev
```

- `NEXT_PUBLIC_API_URL` points at the FastAPI backend (default `http://localhost:8000`).
- Installable on Android via Chrome's "Add to Home Screen" (manifest + service worker).
- Lock-screen playback uses the Media Session API with 15-second skip actions.
- "Download Chapter for Offline" stores chapter audio in IndexedDB for zero-data playback (synthesized by the active neural engine).
- **Cloud Neural TTS** is the primary engine on mobile and desktop: when `TTS_API_URL` is configured on the backend and reachable, `/api/tts` proxies Apache-2.0 [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) audio with rolling prefetch of the next two sentences, avoiding WASM downloads and timeouts on phones. See `deploy/kokoro-space/` for a deployable server.
- **Local Browser Kokoro WASM** runs the [Kokoro-82M v1.0 ONNX](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) model inside a dedicated Web Worker (`src/workers/ttsWorker.ts`) with WebGPU detection (fp32) and WebAssembly fallback (q8), local `/onnx/` runtime assets, and browser-cached weights. It is an explicit desktop-only opt-in (off by default) and is disabled on mobile (`Desktop only — heavy on mobile`).
- **Browser TTS** (`window.speechSynthesis`) covers locales Kokoro does not ship (Cantonese `zh-HK`, Indian English `en-IN`), honors the explicit "Fast Native Voice" opt-in (off by default), and is the instant zero-wait fallback whenever Cloud Neural is unconfigured/sleeping/`503` or local WASM fails, surfaced as a `Browser TTS · Instant` badge.
- The player splits pages into sentences, pre-buffers the next sentence in the worker while the current one plays, and re-applies playback speed on every sentence transition for gapless, pitch-preserving playback.
- The Voice Studio groups the curated, copyright-clean catalog by language tabs (American/British English, Japanese, Mandarin, Hindi, French, Spanish, device voices), shows each voice's style badge and Apache-2.0 license tag, and exposes an "Auto-Detect Language" switch (Japanese kana, Devanagari, Han).
