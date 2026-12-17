# Third-Party Notices

Shaberu's narration is built exclusively on permissively licensed,
copyright-clean components. Unofficial, scraped text-to-speech services and
trademarked voice names have been removed from the codebase.

## Neural voices: Kokoro-82M (Apache-2.0)

- **Model:** [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) by
  hexgrad — an 82M-parameter StyleTTS 2 text-to-speech model.
- **License:** Apache License 2.0
  (<https://www.apache.org/licenses/LICENSE-2.0>).
- **ONNX weights:** [onnx-community/Kokoro-82M-ONNX](https://huggingface.co/onnx-community/Kokoro-82M-ONNX)
  (Apache-2.0), quantized `q8` weights downloaded at runtime by the browser.
- **JavaScript runtime:** [kokoro-js](https://www.npmjs.com/package/kokoro-js)
  (Apache-2.0), executed inside `frontend/src/workers/ttsWorker.ts`.
- **Inference:** [Transformers.js](https://github.com/huggingface/transformers.js)
  (Apache-2.0) on top of [ONNX Runtime Web](https://github.com/microsoft/onnxruntime)
  (MIT). Model weights are cached in the browser's Cache Storage after the
  first load; voice style vectors are cached in a dedicated `kokoro-voices`
  Cache Storage bucket.
- Kokoro was trained exclusively on permissive/non-copyrighted audio data and
  IPA phoneme labels (see the model card for the CC-BY audio acknowledgements).

### Shaberu voice catalog

Shaberu's voice presets (Ava, Maya, Quinn, Isla, Hikari, Ling, Tara, Céleste,
Luna, and others) are original Shaberu creations mapped to Kokoro-82M's
built-in Apache-2.0 voices (`af_heart`, `bf_emma`, `jf_alpha`, `zf_xiaoxiao`,
`hf_beta`, `ff_siwis`, `ef_dora`, …). No trademarked TTS voice names from any
provider are used as Shaberu voice presets.

## Grapheme-to-phoneme: phonemizer / eSpeak NG

- [phonemizer](https://www.npmjs.com/package/phonemizer) (Apache-2.0) wraps
  [eSpeak NG](https://espeak-ng.org/) for English phonemization inside the
  TTS worker. eSpeak NG itself is distributed under the **GNU General Public
  License v3 or later**; it is used unmodified as a bundled phonemization
  library and does not link Shaberu's code with it.

## Instant fallback: Web Speech API

The native [Web Speech API](https://developer.mozilla.org/docs/Web/API/Web_Speech_API)
(`window.speechSynthesis`) is a browser platform feature (no third-party
license applies). Shaberu uses it to:

- narrate instantly while the Kokoro-82M weights download on a first visit,
- cover locales Kokoro does not ship (e.g. Cantonese `zh-HK`, Indian English
  `en-IN`), and
- fall back gracefully if in-browser synthesis fails for a sentence.

Device voices are whatever the user's operating system provides; their
licensing is governed by the browser/OS vendor, not by Shaberu.

## Removed: scraped TTS and trademarked voice names

Earlier Shaberu versions proxied Microsoft Edge's public neural TTS endpoint
(`edge-tts`) and exposed Microsoft trademarked voice names (e.g. Aria, Guy,
Ryan, Sonia, Libby, Xiaoxiao, WanLung, …) plus a "Jarvis" persona. All of
that has been removed:

- the `edge-tts` dependency and every scraping code path are gone from
  `backend/`,
- `/api/voices` now serves only the copyright-clean catalog above,
- `/api/tts/speak` and `/api/tts/speak/timed` (edge-tts proxies) no longer
  exist, and
- the backend voice-cloning endpoint no longer falls back to any scraped
  engine; it requires the explicitly configured Hugging Face cloning Space.

## Other notable dependencies

| Component | License | Use |
| --- | --- | --- |
| FastAPI / Pydantic / Uvicorn | MIT | Backend API |
| Supabase Python client | Apache-2.0 | Storage & database |
| Mutagen | MIT | Reference-clip duration validation |
| gradio_client | Apache-2.0 | Optional zero-shot cloning Space |
| Next.js / React | MIT | Frontend |
