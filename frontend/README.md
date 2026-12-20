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
- "Download Chapter for Offline" stores chapter audio in IndexedDB for zero-data playback (synthesized locally by the Kokoro engine).
- Neural narration runs 100% client-side on the Apache-2.0 [Kokoro-82M v1.0](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) model inside a dedicated Web Worker (`src/workers/ttsWorker.ts`), with automatic WebGPU detection (fp32), WebAssembly fallback (q8), local `/onnx/` runtime assets, and model weights cached in browser storage after the first load. See `docs/THIRD_PARTY_NOTICES.md`.
- The native Web Speech API covers locales Kokoro does not ship (Cantonese `zh-HK`, Indian English `en-IN`) and is available as an explicit "Fast Native Voice" opt-in (off by default). Kokoro voice selections never silently switch to it while the model loads; a genuine crash surfaces as a visible `Fallback: Browser TTS` badge.
- The player splits pages into sentences, pre-buffers the next sentence in the worker while the current one plays, and re-applies playback speed on every sentence transition for gapless, pitch-preserving playback.
- The Voice Studio groups the curated, copyright-clean catalog by language tabs (American/British English, Japanese, Mandarin, Hindi, French, Spanish, device voices), shows each voice's style badge and Apache-2.0 license tag, and exposes an "Auto-Detect Language" switch (Japanese kana, Devanagari, Han).
