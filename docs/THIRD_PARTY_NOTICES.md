# Third-Party Notices

Shaberu's narration is built exclusively on permissively licensed,
copyright-clean components. Unofficial, scraped text-to-speech services and
trademarked voice names have been removed from the codebase.

## Neural voices: Kokoro-82M v1.0 (Apache-2.0)

- **Model:** [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) by
  hexgrad — an 82M-parameter StyleTTS 2 text-to-speech model.
- **License:** Apache License 2.0
  (<https://www.apache.org/licenses/LICENSE-2.0>).
- **ONNX weights:** [onnx-community/Kokoro-82M-v1.0-ONNX](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX)
  (Apache-2.0). The worker loads `q8` weights on WebAssembly by default and
  full-precision `fp32` weights on WebGPU only when a GPU adapter probe
  succeeds. Weights are downloaded at runtime by the browser and cached in
  Cache Storage; voice style vectors are cached in a dedicated `kokoro-voices`
  Cache Storage bucket.
- **JavaScript runtime:** [kokoro-js](https://www.npmjs.com/package/kokoro-js)
  (Apache-2.0), executed inside `frontend/src/workers/ttsWorker.ts`.
- **Inference:** [Transformers.js](https://github.com/huggingface/transformers.js)
  (Apache-2.0) on top of [ONNX Runtime Web](https://github.com/microsoft/onnxruntime)
  (MIT). The matching ONNX Runtime Web loader and WASM binary are copied from
  the exact installed `onnxruntime-web` package into the same-origin
  `/onnx/` directory by `frontend/scripts/copy-tts-assets.mjs`
  (`postinstall` / `predev` / `prebuild`), so playback never depends on a
  remote CDN for its WASM runtime.
- Kokoro was trained exclusively on permissive/non-copyrighted audio data and
  IPA phoneme labels (see the model card for the CC-BY audio acknowledgements).

### Shaberu voice catalog

Shaberu's voice presets (Ava, Maya, Quinn, Isla, Hikari, Ling, Tara, Céleste,
Luna, and others) are original Shaberu creations mapped one-to-one to
Kokoro-82M-v1.0's built-in Apache-2.0 voices (`af_heart`, `bf_emma`,
`jf_alpha`, `zf_xiaoxiao`, `hf_alpha`, `hm_omega`, `ff_siwis`, `ef_dora`, …).
No trademarked TTS voice names from any provider are used as Shaberu voice
presets.

## Grapheme-to-phoneme: uccharan (Apache-2.0)

- [uccharan](https://www.npmjs.com/package/uccharan) 1.2.2 (Apache-2.0) is a
  WASM grapheme-to-phoneme engine that phonemizes every Kokoro-82M v1.0
  language family used in the catalog (American/British English, Japanese,
  Mandarin Chinese, Hindi, French, Spanish, with Italian and Brazilian
  Portuguese mappings available for the model's other voice families). It
  contains no eSpeak NG or phonemizer source code. Its WASM core and language
  data packs are copied from the installed npm package into the same-origin
  `/uccharan/` directory at install/build time; the wasm-bindgen glue is
  bundled into the TTS worker.
- The Japanese data pack (`ja.ucd`) is not shipped in the npm package and is
  vendored at `frontend/assets/uccharan/ja.ucd`. It is compiled from Open
  JTalk 1.11 / mecab-naist-jdic; the NAIST-jdic BSD-3-Clause terms and Open
  JTalk BSD-style notice are reproduced in
  `frontend/assets/uccharan/NOTICE.uccharan.txt`.
- uccharan's full Apache-2.0 license is at
  `frontend/assets/uccharan/LICENSE.uccharan.txt`; third-party data
  attributions are included there and in
  `frontend/assets/uccharan/NOTICE.uccharan.txt`. Notable included data:
  English pronunciation lexicons derived from the CMU Pronouncing Dictionary
  (Carnegie Mellon University BSD-style terms), English Kokoro dictionaries
  from misaki 0.9.4 (Apache-2.0), Mandarin segmentation data from jieba (MIT)
  and PinyinIME (Apache-2.0), and Unicode / CLDR data (Unicode License v3).

## Explicit opt-in / fallback: Web Speech API

The native [Web Speech API](https://developer.mozilla.org/docs/Web/API/Web_Speech_API)
(`window.speechSynthesis`) is a browser platform feature (no third-party
license applies). Shaberu uses it only to:

- narrate the explicit device-only catalog extras for locales Kokoro does not
  ship (Cantonese `zh-HK`, Indian English `en-IN`),
- honor the user's explicit **Fast Native Voice** opt-in (off by default), and
- provide immediate fallback whenever Cloud Neural TTS is unconfigured,
  sleeping, or returns `503`, or if in-browser Kokoro WASM genuinely crashes,
  visibly labelled `Browser TTS · Instant` with the short reason in the voice
  picker.

## Cloud Neural TTS (self-hosted Kokoro-82M)

`deploy/kokoro-space/` packages the Apache-2.0
[`kokoro`](https://pypi.org/project/kokoro/) Python library behind an
OpenAI-compatible `POST /v1/audio/speech` endpoint (24 kHz mono WAV, optional
MP3 via ffmpeg). The Shaberu backend proxies it through `/api/tts` using the
`TTS_API_URL` and `TTS_API_KEY` environment variables. Any OpenAI-compatible
Kokoro/Piper speech server can be substituted.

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
| uccharan | Apache-2.0 | Client-side G2P WASM for Kokoro voices |
