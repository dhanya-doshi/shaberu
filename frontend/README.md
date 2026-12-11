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
