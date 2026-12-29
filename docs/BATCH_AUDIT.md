# Shaberu — Batch Audit (state of the codebase)

> Batch 17 audit. Sources: `git log --oneline -n 40`, `supabase/migrations/`
> (001–013), `backend/app/` (routers/services/config/schemas), `frontend/`
> (app/components/lib), `deploy/kokoro-space/`. Companion report:
> `docs/VOICE_CLONING_REPORT.md`.

## Status table

| Feature | Status | Evidence / gaps |
| :-- | :-- | :-- |
| **Auth / Sign-in** | **Partial + Env-Not-Set** | Frontend is complete: `auth-provider.tsx` (Supabase PKCE client, email/password `signIn`, Google OAuth full-page-redirect `signInWithGoogle`, `signOut`, `onAuthStateChange` session sync, guest mode via `isAuthConfigured`), `auth-button.tsx`, `auth-modal.tsx`. Backend: `services/identity.py` resolves a signed-in Supabase user and/or persistent guest id; ownership + guest→user migration live in `004_auth_ownership_crud.sql`; RLS/grants in `011_rls_grants.sql` + `012_voice_chunk_grants_rls.sql`. **Gaps:** no Magic Link / OTP (`signInWithOtp`) path — Google OAuth + password only; **Env-Not-Set:** `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` are absent (no `.env`/`.env.example` in the repo), so every deployment today runs guest-only. Dashboard checklist below. |
| **Permanent PDF Storage (Supabase Storage + IndexedDB)** | **Done** | `013_private_pdf_storage.sql`: private `documents` bucket at `documents/{owner_id}/{document_id}.pdf`, `storage_path` + `file_available` columns, 50 MB cap. Frontend: `lib/pdf-blob-cache.ts` (IndexedDB, ~250 MB LRU, quota-safe), cache-first open in `pdf-viewer.tsx`, `savePdfBlob` on upload (`add-content-modal.tsx`), restore-missing-PDF flow (File tab of the More sheet + viewer banner). |
| **IndexedDB neural audio cache + dual `<audio>` screen-off playback** | **Done** | Batch 13: `lib/tts-audio-cache.ts` (`shaberu-tts-audio`, speed-agnostic `(voiceId, modelVersion, textHash)` keys, ~60 MB LRU, quota no-ops), `lib/dual-audio-player.ts` (ping-pong swap on `ended`, wake-lock manager, `Page X/Y` media-session album), full mediaSession handlers incl. `seekto`, hidden-visibility never pauses, "Prepare this page" pre-renderer, Batch 17 adds resumable chapter prep on top. |
| **Usage & Book stats** | **Done** | `009_usage_analytics.sql`; `lib/usage-analytics.ts` (active vs passive classification, local mirror), usage heartbeat in the playback provider + reader, `/statistics` page, `getBookUsageStats` surfaced in the More sheet's Study tab (Batch 17). |
| **Onboarding** | **Done** | `components/onboarding.tsx` (welcome screen, interactive walkthrough, tour anchors `data-tour="reader-toc"` / `add-content` / etc.), first-run gating via localStorage. |
| **Issue reporting** | **Done + Env-Not-Set** | `components/report-issue.tsx` + `routers/support.py` (diagnostics bundle). Delivery needs `RESEND_API_KEY` (or SMTP host) — **Env-Not-Set** in this repo; a mailto/owner-email fallback exists via `OWNER_REPORT_EMAIL`. |
| **Clean Text reader + Auto-Skip + Highlights + Bookmarks** | **Done** | Clean Text View with markdown token rendering (Batch 17 fixes stray `*italic*` markers), `auto-skip-settings.tsx` (Classic/AI rules: citations, URLs, parentheses, brackets, braces, front matter, page numbers, repeated headers/footers), multi-color highlights + sub-sentence selection (`007_annotations.sql`, `lib/annotations.ts`), bookmarks (hold-to-confirm delete, TOC integration). |
| **KittenTTS WASM + diagnostics** | **Done** | `kittenWorker.ts` (singleton worker, SIMD, isolation-aware threads 1/2/4, patched `InferenceSession.create` capturing `graphOptimizationLevel: "all"` + `["wasm"]`), `lib/kitten-tts.ts` (integrity-checked ~25 MB pack, warm-up RTF gate, circuit-breaker, auto-retry), diagnostics `RTF · Threads · SIMD · Isolated · Phonemize · Infer · Post` (Batch 16/17 sheet Audio tab). |
| **Azure Container Apps Kokoro-82M worker (`worker/kokoro-azure/`)** | **Missing** | The directory **does not exist** — no Azure worker code anywhere in the repo. The current cloud option is `deploy/kokoro-space/` (Docker HF Space: OpenAI-compatible `/v1/audio/speech` + `/health`, wired via `TTS_API_URL`). Batch 17 added the honest plumbing for the future worker: `CLOUD_PREP_WORKER_URL` config, `GET /api/tts/cloud-prep/status` + `POST /api/tts/cloud-prep` (clean 503 while unset) and the frontend "Prepare chapter before opening" flow that falls back to resumable local IndexedDB prep. Building `worker/kokoro-azure/` (Container Apps job/service + prep queue) remains the missing piece. |

### Env-Not-Set inventory (deployment gaps, not code gaps)

| Var | Blocks |
| :-- | :-- |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Sign-in (guest-only until set) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Permanent PDF storage, voice profiles, ownership RLS |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `GROQ_API_KEY` | Recap + Companion (LLM 502s without one) |
| `TTS_API_URL` (+`TTS_API_KEY`) | Cloud Neural TTS (falls back to instant browser TTS) |
| `HF_VOICE_SPACE` (+`HF_VOICE_API`, `HF_VOICE_TIMEOUT`) | Voice cloning (Create stays disabled, honestly) |
| `RESEND_API_KEY` / `SMTP_*` (+`OWNER_REPORT_EMAIL`) | Issue-report email delivery |
| `CLOUD_PREP_WORKER_URL` | App-closed chapter prep (local fallback runs) |

## Supabase dashboard checklist — turning sign-in on

1. **Create/confirm the project** and run migrations `001`–`013` in order
   (SQL editor or `supabase db push`); verify `documents.user_id/guest_id`,
   the `documents` storage bucket (private), `voice-samples`, and
   `usage_sessions`/`voice_profiles` tables exist.
2. **Auth → Providers:** enable **Email** (password sign-in) and **Google**.
   For Google: create an OAuth client (Google Cloud Console), paste the
   Client ID/Secret, and add the redirect URI Supabase shows
   (`https://<project-ref>.supabase.co/auth/v1/callback`).
3. **Auth → URL Configuration:** set **Site URL** to the production origin
   (e.g. `https://shaberu.app`) and add localhost dev origins
   (`http://localhost:3000`) to **Redirect URLs** — the frontend uses the
   full-page-redirect PKCE flow, so the post-OAuth landing origin must be
   allow-listed.
4. **Auth → Providers → Email:** leave confirmations on for production;
   optionally enable **Magic Link** here if you later add `signInWithOtp`
   (the frontend has no OTP path yet — that's the auth "Partial" gap).
5. **Database → RLS:** confirm RLS is enabled on `documents`, `pages`,
   `chunks`, `progress`, `annotations`, `bookmarks`, `chat_messages`,
   `usage_sessions`, `voice_profiles` (migrations `011`/`012` ship the
   policies + grants; re-run them if the project predates them).
6. **Storage:** create the private `documents` bucket (migration 013 expects
   it) and keep `voice-samples` public only until the cloning report's
   private-bucket recommendation lands.
7. **Frontend env:** set `NEXT_PUBLIC_SUPABASE_URL` +
   `NEXT_PUBLIC_SUPABASE_ANON_KEY` (anon/publishable key) and redeploy; the
   app flips from guest mode to full sign-in automatically (`isAuthConfigured`).
8. **Verify:** sign up → Google OAuth round-trip → library ownership follows
   the user → guest→user migration on first sign-in (migration 004 logic) →
   sign out returns to guest mode.