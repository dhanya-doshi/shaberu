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
- "Download Chapter for Offline" stores chapter MP3s in IndexedDB for zero-data playback.
- The player splits pages into sentences, synthesises the current one while prefetching the next three in parallel, and caches blobs per `voice + sentence` to remove gaps between sentences.
- The Voice Studio groups presets by accent/language tabs, exposes an "Auto-Detect Language" switch (Japanese kana, Devanagari, Han), and includes the instant "Jarvis (British AI)" persona.
