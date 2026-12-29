# Shaberu — Voice Cloning Architecture & Viability Report

> Batch 17 audit. Sources read: `backend/app/services/tts.py`,
> `backend/app/routers/tts.py`, `backend/app/config.py`,
> `backend/app/schemas.py`, `frontend/components/voice-studio-modal.tsx`,
> `frontend/lib/api.ts`, `supabase/migrations/002_voice_samples_bucket.sql`,
> `supabase/migrations/012_voice_chunk_grants_rls.sql`.

---

## 1. Exact architecture & provider

```
Voice Studio (modal)                     FastAPI backend                    Configurable HF Space
┌─────────────────────┐   multipart   ┌──────────────────────────┐  gradio_client  ┌──────────────────────┐
│ name, language,     │──────────────▶│ POST /api/voices/clone   │────────────────▶│ zero-shot TTS Space   │
│ 10–30s clip,        │               │ 1. validate_reference()  │  predict(text,  │ (api_name /generate)  │
│ optional preview    │               │    (mutagen duration,    │   handle_file,  │ returns audio file    │
│ text                │               │    15MB cap, wav/mp3/m4a)│   language)     │ path/bytes            │
└─────────────────────┘               │ 2. upload clip → Supabase│                  └──────────────────────┘
        ▲                             │    Storage (public       │
        │ GET /api/voices/clone/status│    bucket "voice-samples",│
        │ (honest, never calls Space) │    auto-created)          │
        │                             │ 3. _build_preview():      │
        │                             │    ThreadPoolExecutor +   │
        │                             │    HF_VOICE_TIMEOUT (25s) │
        │                             │ 4. preview MP3 → Storage  │
        │                             │    previews/{uuid}.mp3    │
        │                             │ 5. voice_profiles row     │
        │                             │    (engine "gradio-space",│
        │                             │    voice_id = Space URL)  │
        └─────────────────────────────┴──────────────────────────┘
```

**Provider:** there is **no built-in cloning provider**. Cloning runs through a
*dynamically configured* Hugging Face Space:

| Setting | Env var | Default | Notes |
| :-- | :-- | :-- | :-- |
| Space id/URL | `HF_VOICE_SPACE` | **unset** | `configured` is false until set; the Create button stays disabled and the UI says exactly this |
| Gradio API name | `HF_VOICE_API` | `/generate` | `client.predict(text, handle_file(reference), language, api_name=...)` |
| Preview timeout | `HF_VOICE_TIMEOUT` | `25` s | enforced via `ThreadPoolExecutor` future |
| Storage bucket | `VOICE_STORAGE_BUCKET` | `voice-samples` | public bucket, auto-created on first use |

**Upload format & limits:** reference clips must be `.wav` / `.mp3` / `.m4a`
(M4A included because iOS records it by default), **10–30 seconds** measured
with `mutagen`, **≤ 15 MB** (`MAX_CLIP_BYTES`), preview text ≤ 5000 chars
(`MAX_TEXT_CHARS`). The Space is expected to accept
`(text, reference_audio, language)` and return a path to generated audio; the
service reads the file bytes. Previews come back as **MP3**
(`MP3_MEDIA_TYPE = audio/mpeg`).

**Storage/persistence:**
- Reference clip → Supabase Storage `voice-samples/samples/{uuid}{suffix}` (public URL stored).
- Preview → `voice-samples/previews/{uuid}.mp3`.
- Profile row → Supabase table `voice_profiles` (`id`, `name`, `engine`,
  `voice_id`, `reference_audio_url`, `language`); migrations `002` (bucket)
  and `012` (grants/RLS) cover it. Delete removes the row + best-effort
  removes the stored clip (orphan tolerated over a 500).

**Error handling:** `TTSError` → clean `422` (bad clip, timeout, Space
failure with the exact env-var guidance); Supabase `MemoryError` → `503`.
`GET /api/voices/clone/status` **never calls the Space** (it cannot hang a
free-tier container); it only reads env config and returns the exact message
naming `HF_VOICE_SPACE` / `HF_VOICE_API`. There is deliberately **no scraped
or trademarked fallback engine** — when the Space is unconfigured or fails,
the request fails cleanly.

**Crucial product fact:** cloned voices are **preview-only**. The reader's
`handleCloned()` documents it: *"Cloned voices are preview-only for now:
narration runs on the copyright-clean Kokoro catalog and on-device voices."*
Document narration never routes through the cloning Space.

---

## 2. Latency, speed, reliability & mobile experience

- **Cold start:** a free-tier HF Space sleeps after inactivity. Waking it
  typically takes **30 s – 3+ minutes** (container boot + model load). The
  25 s `HF_VOICE_TIMEOUT` will usually **expire during a cold start**, so the
  first clone attempt on a sleeping Space fails with a clean `TTSError`
  ("could not generate a preview") even though the Space would eventually
  warm. A retry after wake usually succeeds.
- **Synthesis speed / RTF:** zero-shot cloning models (XTTS-family, OpenVoice,
  F5-TTS class) run **~0.5×–5× real-time on CPU** and **~0.1×–0.5× RTF on a
  GPU**. A 30 s preview clip therefore takes roughly **3 s – 150 s** depending
  on the Space's hardware — the 25 s budget only fits warm GPU runs.
- **Reliability / free-tier risks:** sleep-after-idle (above), queueing under
  load, `gradio_client` view-API version drift (the Space must keep the
  `/generate` signature), and Space rebuilds silently changing the model.
- **Mobile playback:** **no stalls from cloning** — cloned audio is never used
  for narration. Mobile listening runs on Cloud Neural (`TTS_API_URL`,
  bounded status probe + instant Web Speech fallback), local Kokoro-82M WASM
  (desktop opt-in), KittenTTS local pack, or native Web Speech. The only
  mobile-facing cloning touchpoint is the Studio preview playback, which is
  correctly gated behind the honest `configured` status.

**Verdict:** the architecture is honest and safe (no fake "ready" state, no
scraped fallback), but the *experience* of cloning on a free-tier Space is
poor: most first attempts time out during cold start.

---

## 3. Commercial / IP licensing considerations

1. **The Space's model license is whatever the operator picks.** `HF_VOICE_SPACE`
   is an arbitrary URL: the common zero-shot options carry incompatible
   licenses — e.g. XTTS v2 weights are **Coqui Public Model License
   (non-commercial)**, some OpenVoice derivatives are research-only, while
   F5-TTS code is MIT with more permissive weight terms. Shaberu is explicitly
   a "100% free, copyright-clean" product (Apache-2.0 Kokoro catalog); routing
   user uploads through an unknown-license Space is a **compliance gap** the
   current code does not track (no license field on `voice_profiles`).
2. **Consent / deepfake risk:** zero-shot cloning of *any* 10–30 s clip lets a
   user synthesize a real person's voice. Even with a permissive model
   license, shipping cloning without an explicit consent attestation, a
   prohibition on cloning others without permission, and audible "AI voice"
   labeling is a legal/reputational liability (EU AI Act transparency duties,
   state right-of-publicity laws, platform TOS).
3. **Reference clips are stored in a PUBLIC bucket** (`voice-samples` public
   URLs). Voice samples are biometric-adjacent personal data; public-read
   storage of user recordings is the weakest link in the current design and
   should move to a private/signed-URL bucket regardless of the engine choice.
4. **"Replace with Kyutai Pocket TTS (MIT)"** would remove the cloning
   *feature* entirely (Pocket TTS is a compact general-purpose TTS, not a
   zero-shot voice converter). It is a clean license story for *narration*,
   but it is not a drop-in for cloning — it would mean deleting the Studio's
   clone tab, not swapping its engine.

### Concrete recommendation

**Gate behind a beta flag + consent flow (keep, but contained):**
1. Keep the existing architecture (it is already honest and fails cleanly),
   but hide the Clone tab behind an explicit `shaberu_voice_cloning_beta`
   opt-in flag until (2)–(4) are done.
2. Add a mandatory **consent attestation** ("I have the right to clone this
   voice; I will not clone others without permission") + visible "AI-generated
   voice" labeling on every preview.
3. Record the **Space model license** on `voice_profiles` (a `license` column
   surfaced in the Studio) and refuse Spaces whose license is not
   commercial-safe; prefer an MIT/Apache zero-shot engine self-hosted or on a
   paid GPU endpoint with a **60–90 s** timeout + warm-ping to survive
   cold starts.
4. Move clips/previews to a **private bucket with signed URLs**.
5. Long term: if cloning stays beta-only and low-volume, the simplest
   compliant path is to keep it as a *studio novelty* (preview-only, as today)
   and invest the effort in the Apache-2.0 Kokoro / KittenTTS catalogs, which
   already cover every narration surface Shaberu ships.

---

## 4. Env vars required (summary)

| Var | Purpose |
| :-- | :-- |
| `HF_VOICE_SPACE` | Cloning Space id/URL — **without it cloning is disabled (honest 422/status)** |
| `HF_VOICE_API` | Gradio API name (default `/generate`) |
| `HF_VOICE_TIMEOUT` | Preview budget seconds (default 25) |
| `VOICE_STORAGE_BUCKET` | Supabase Storage bucket (default `voice-samples`) |
| `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | Storage + `voice_profiles` persistence |