---
title: Shaberu Kokoro TTS
emoji: 🗣️
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
license: apache-2.0
---

# Shaberu Kokoro TTS Space

Minimal OpenAI-compatible speech server wrapping the Apache-2.0
[Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) model with the
[`kokoro`](https://pypi.org/project/kokoro/) Python package.

Routes:

- `GET /health` — liveness, model name, loaded languages, MP3 support.
- `POST /v1/audio/speech` — request
  `{ "model": "kokoro", "input": "...", "voice": "af_heart", "response_format": "mp3" | "wav", "speed": 1.0 }`,
  returns `audio/mpeg` when ffmpeg is available, otherwise `audio/wav`
  (24 kHz mono).

The Space listens on port `7860` (override with `PORT`). Shaberu's backend
proxies sentences through `POST /api/tts`, so phones stream small audio clips
instead of downloading a large in-browser WASM model.

## Deploy in 4 steps

1. **Create the Space:** on [huggingface.co/new-space](https://huggingface.co/new-space)
   pick a name, choose **Docker** → **Blank** as the SDK, set visibility
   **Public** (recommended), and pick hardware. The free CPU tier works for
   testing; **CPU Upgrade** or a GPU is recommended for fast narration.
2. **Upload the four files** from this folder (`app.py`, `requirements.txt`,
   `Dockerfile`, `README.md`) to the root of the Space repository — via the
   web UI *Files → Add file → Upload files*, or with git:
   ```bash
   git clone https://huggingface.co/spaces/<owner>/<space>
   cp deploy/kokoro-space/{app.py,requirements.txt,Dockerfile,README.md} <space>/
   cd <space> && git add . && git commit -m "Add Kokoro-82M TTS server" && git push
   ```
3. **Wait for the build** (first boot downloads the Kokoro-82M weights) and
   verify the Space:
   ```bash
   curl https://<owner>-<space>.hf.space/health
   # {"status":"ok","model":"Kokoro-82M","sample_rate":24000,...}
   curl -X POST https://<owner>-<space>.hf.space/v1/audio/speech \
     -H "Content-Type: application/json" \
     -d '{"input":"Hello from Shaberu.","voice":"af_heart","response_format":"wav"}' \
     --output hello.wav
   ```
4. **Wire it into Shaberu's backend** (Render → Environment, or local
   `backend/.env`):
   ```env
   TTS_API_URL=https://<owner>-<space>.hf.space
   # Optional: bearer token if you front the Space with an auth proxy
   TTS_API_KEY=
   # Preferred response format: mp3 (falls back to wav automatically)
   TTS_API_FORMAT=mp3
   ```
   Restart the backend and check `GET /api/tts/status` — it should report
   `{"configured": true, "reachable": true, "provider": "cloud_kokoro", ...}`.
   The voice picker then shows **Cloud Neural · Active** on phones and
   desktops; if the Space is asleep/unreachable, the UI immediately falls back
   to **Browser TTS · Instant** instead of hanging.

`TTS_API_URL` may be either the Space base URL (`https://<owner>-<space>.hf.space`)
or the full speech endpoint (`.../v1/audio/speech`).

## Any OpenAI-compatible server works

You are not tied to this Space. Point `TTS_API_URL` at any server exposing
`POST /v1/audio/speech` with `{model, input, voice, response_format, speed}`
and returning audio bytes, for example:

- [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI)
- [openedai-speech](https://github.com/matatonic/openedai-speech)
- A Piper HTTP server or a reverse proxy in front of any of the above
  (set `TTS_API_KEY` if it expects `Authorization: Bearer <token>`).

Shaberu maps its preset ids (`us-ava`, `us-maya`, `uk-isla`, `uk-arthur`,
`jp-hikari`, `cn-ling`, …) to Kokoro-82M voice ids (`af_heart`, `af_bella`,
`bf_emma`, `bm_george`, `jf_alpha`, `zf_xiaoxiao`, …) before forwarding the
request.

## Attribution

Kokoro-82M by hexgrad is Apache-2.0 licensed; the `kokoro` Python package and
its `misaki` phonemizer are installed from PyPI. See
`docs/THIRD_PARTY_NOTICES.md` in the Shaberu repository.
