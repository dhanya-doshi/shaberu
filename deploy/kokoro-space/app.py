"""Minimal OpenAI-compatible Kokoro-82M speech server for Hugging Face Spaces.

Wraps the Apache-2.0 ``kokoro`` Python package (``KPipeline``) behind two routes:

* ``GET  /health``          — liveness + which voice pipelines are loaded
* ``POST /v1/audio/speech`` — ``{model, input, voice, response_format, speed}``

The model is loaded once at startup and reused for every request; outputs are
24 kHz mono WAV, or MP3 when ``response_format == "mp3"`` and ``ffmpeg`` is
available in the container (otherwise it honestly returns WAV with an
``audio/wav`` Content-Type).

Shaberu's backend points ``TTS_API_URL`` at this Space and proxies sentences
through ``POST /api/tts``, so mobile browsers stream tiny audio files instead
of downloading a large WASM model.
"""

from __future__ import annotations

import io
import logging
import os
import re
import shutil
import subprocess
import threading
from contextlib import asynccontextmanager
from typing import Any, Literal

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

logger = logging.getLogger("kokoro_space")
logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))

MODEL_NAME = "Kokoro-82M"
SAMPLE_RATE = 24000
DEFAULT_VOICE = "af_heart"
DEFAULT_LANG_CODE = "a"
MAX_INPUT_CHARS = 2000
MP3_BITRATE = "64k"

# Kokoro-82M v1.0 voices are ``<lang><gender>_<name>`` where lang is one of
# a=American English, b=British English, e=Spanish, f=French, h=Hindi,
# i=Italian, j=Japanese, p=Portuguese, z=Mandarin Chinese.
_VOICE_PATTERN = re.compile(r"^[abefhijpz][fm]_[a-z0-9]+$")

FFMPEG = shutil.which("ffmpeg")

# One KPipeline per language code, created lazily and reused forever.
_pipelines: dict[str, Any] = {}
_pipeline_lock = threading.Lock()
# KPipeline/torch inference is not safe to run concurrently on one model.
_infer_lock = threading.Lock()


def _load_pipeline(lang_code: str) -> Any:
    """Return (and cache) the singleton ``KPipeline`` for ``lang_code``."""
    pipeline = _pipelines.get(lang_code)
    if pipeline is not None:
        return pipeline
    with _pipeline_lock:
        pipeline = _pipelines.get(lang_code)
        if pipeline is None:
            from kokoro import KPipeline

            logger.info("Loading %s pipeline lang_code=%s", MODEL_NAME, lang_code)
            pipeline = KPipeline(lang_code=lang_code)
            _pipelines[lang_code] = pipeline
            logger.info("Loaded %s pipeline lang_code=%s", MODEL_NAME, lang_code)
        return pipeline


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Warm the default English pipeline once when the Space boots."""
    _load_pipeline(os.getenv("KOKORO_DEFAULT_LANG", DEFAULT_LANG_CODE))
    try:
        yield
    finally:
        _pipelines.clear()


app = FastAPI(title="Shaberu Kokoro TTS Space", version="1.0.0", lifespan=lifespan)


class SpeechRequest(BaseModel):
    """OpenAI-compatible ``/v1/audio/speech`` request body."""

    model: str = "kokoro"
    input: str = Field(min_length=1, max_length=MAX_INPUT_CHARS)
    voice: str = DEFAULT_VOICE
    response_format: Literal["wav", "mp3"] = "wav"
    speed: float = Field(default=1.0, ge=0.5, le=2.0)


def _tensor_to_float32(audio: Any) -> np.ndarray:
    if hasattr(audio, "detach"):
        audio = audio.detach().cpu().numpy()
    return np.asarray(audio, dtype=np.float32).reshape(-1)


def _wav_bytes(samples: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    sf.write(buffer, samples, SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return buffer.getvalue()


def _to_mp3(wav_bytes: bytes) -> bytes | None:
    """Encode WAV to MP3 with ffmpeg, or return None if unavailable/failed."""
    if not FFMPEG:
        return None
    try:
        completed = subprocess.run(
            [
                FFMPEG,
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "wav",
                "-i",
                "pipe:0",
                "-f",
                "mp3",
                "-b:a",
                MP3_BITRATE,
                "pipe:1",
            ],
            input=wav_bytes,
            capture_output=True,
            check=True,
            timeout=45,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        logger.warning("ffmpeg MP3 encode failed, returning WAV: %s", exc)
        return None
    return completed.stdout or None


def _synthesize(text: str, voice: str, speed: float) -> np.ndarray:
    """Run the Kokoro pipeline and concatenate every chunk into one waveform."""
    pipeline = _load_pipeline(voice[0])
    chunks: list[np.ndarray] = []
    with _infer_lock:
        for _graphemes, _phonemes, audio in pipeline(
            text, voice=voice, speed=speed, split_pattern=r"\n+"
        ):
            if audio is None:
                continue
            chunks.append(_tensor_to_float32(audio))
    if not chunks:
        raise RuntimeError("Kokoro produced no audio for this input.")
    return np.concatenate(chunks)


@app.get("/health")
def health() -> dict[str, Any]:
    """Liveness probe used by Shaberu's ``GET /api/tts/status``."""
    return {
        "status": "ok",
        "model": MODEL_NAME,
        "sample_rate": SAMPLE_RATE,
        "loaded_languages": sorted(_pipelines),
        "mp3": bool(FFMPEG),
    }


@app.post("/v1/audio/speech")
def speech(body: SpeechRequest) -> Response:
    """Synthesize ``body.input`` in ``body.voice`` and return audio bytes."""
    text = body.input.strip()
    if not text:
        raise HTTPException(status_code=422, detail="input must not be blank.")
    voice = (body.voice or DEFAULT_VOICE).strip().lower()
    if not _VOICE_PATTERN.match(voice):
        raise HTTPException(
            status_code=422,
            detail=(
                "Unknown Kokoro voice id. Expected e.g. 'af_heart', 'bf_emma', "
                "'am_adam', 'bm_george', 'jf_alpha', 'zf_xiaoxiao'."
            ),
        )
    try:
        samples = _synthesize(text, voice, body.speed)
        wav_bytes = _wav_bytes(samples)
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Kokoro synthesis failed for voice=%s", voice)
        raise HTTPException(
            status_code=500,
            detail=f"Kokoro synthesis failed: {exc}",
        ) from exc

    if body.response_format == "mp3":
        mp3_bytes = _to_mp3(wav_bytes)
        if mp3_bytes:
            return Response(
                content=mp3_bytes,
                media_type="audio/mpeg",
                headers={"Cache-Control": "private, max-age=3600"},
            )
    return Response(
        content=wav_bytes,
        media_type="audio/wav",
        headers={"Cache-Control": "private, max-age=3600"},
    )
