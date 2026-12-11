"""Text-to-speech and zero-shot voice cloning services.

Two zero-cost engines are supported:

* ``edge-tts`` — Microsoft Edge's public neural TTS. Audio is always streamed
  as ``audio-24khz-48kbitrate-mono-mp3`` so mobile clients can start playback
  immediately without downloading a full file.
* ``gradio_client`` — calls a configurable public Hugging Face voice-cloning
  Space for zero-shot character voices, with an automatic edge-tts fallback
  when the Space is busy or unavailable.
"""

from __future__ import annotations

import asyncio
import logging
import re
import tempfile
import uuid
from collections.abc import AsyncIterator, Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Any

import edge_tts
from mutagen import File as MutagenFile

from app.config import get_settings
from app.services.memory import get_supabase_client
from supabase import Client

logger = logging.getLogger(__name__)

# edge-tts streams this format for every request (48 kbps CBR, 24 kHz mono).
AUDIO_FORMAT = "audio-24khz-48kbitrate-mono-mp3"
MP3_MEDIA_TYPE = "audio/mpeg"

MIN_CLIP_SECONDS = 10.0
MAX_CLIP_SECONDS = 30.0
MAX_CLIP_BYTES = 15 * 1024 * 1024
MAX_TEXT_CHARS = 5000

CLIP_SUFFIXES = {".wav", ".mp3"}
EDGE_FALLBACK_VOICE = "en-US-AriaNeural"
DEFAULT_PREVIEW_TEXT = (
    "Hello! This is how my cloned voice sounds when reading your documents."
)

EDGE_VOICE_RE = re.compile(r"^[a-z]{2,3}-[A-Z]{2}-\w+Neural$")
RATE_RE = re.compile(r"^[+-]?\d{1,3}%$")


class TTSError(ValueError):
    """Raised when a speech request cannot be fulfilled."""


@dataclass(frozen=True)
class VoicePreset:
    """A curated, ready-to-use neural voice."""

    id: str
    name: str
    language: str
    gender: str
    voice: str
    description: str
    engine: str = "edge-tts"


# Curated presets: natural US/UK voices, Indian English, Hindi, and
# Devanagari-compatible voices for texts such as the Bhagavad Gita.
VOICE_PRESETS: tuple[VoicePreset, ...] = (
    VoicePreset(
        id="us-aria",
        name="Aria — Natural US",
        language="en-US",
        gender="Female",
        voice="en-US-AriaNeural",
        description="Warm, natural US English narrator.",
    ),
    VoicePreset(
        id="us-guy",
        name="Guy — Natural US",
        language="en-US",
        gender="Male",
        voice="en-US-GuyNeural",
        description="Clear, neutral US English narrator.",
    ),
    VoicePreset(
        id="uk-sonia",
        name="Sonia — Natural UK",
        language="en-GB",
        gender="Female",
        voice="en-GB-SoniaNeural",
        description="Refined British English narrator.",
    ),
    VoicePreset(
        id="uk-ryan",
        name="Ryan — Natural UK",
        language="en-GB",
        gender="Male",
        voice="en-GB-RyanNeural",
        description="Conversational British English narrator.",
    ),
    VoicePreset(
        id="in-prabhat",
        name="Prabhat — Indian English",
        language="en-IN",
        gender="Male",
        voice="en-IN-PrabhatNeural",
        description="Natural Indian English narrator for books and articles.",
    ),
    VoicePreset(
        id="in-neerja",
        name="Neerja — Indian English",
        language="en-IN",
        gender="Female",
        voice="en-IN-NeerjaNeural",
        description="Natural Indian English narrator for books and articles.",
    ),
    VoicePreset(
        id="hi-madhur",
        name="Madhur — Hindi",
        language="hi-IN",
        gender="Male",
        voice="hi-IN-MadhurNeural",
        description="Hindi neural voice for Devanagari text.",
    ),
    VoicePreset(
        id="hi-swara",
        name="Swara — Hindi",
        language="hi-IN",
        gender="Female",
        voice="hi-IN-SwaraNeural",
        description="Hindi neural voice for Devanagari text.",
    ),
    VoicePreset(
        id="sa-madhur",
        name="Madhur — Sanskrit / Devanagari",
        language="sa-IN",
        gender="Male",
        voice="hi-IN-MadhurNeural",
        description=(
            "Devanagari-compatible voice for Sanskrit readings such as the "
            "Bhagavad Gita (rendered with the Hindi neural voice)."
        ),
    ),
    VoicePreset(
        id="sa-swara",
        name="Swara — Sanskrit / Devanagari",
        language="sa-IN",
        gender="Female",
        voice="hi-IN-SwaraNeural",
        description=(
            "Devanagari-compatible voice for Sanskrit readings such as the "
            "Bhagavad Gita (rendered with the Hindi neural voice)."
        ),
    ),
)

PRESETS_BY_ID = {preset.id: preset for preset in VOICE_PRESETS}


def list_presets() -> tuple[VoicePreset, ...]:
    """Return the curated voice presets."""
    return VOICE_PRESETS


def resolve_voice(voice_id: str) -> VoicePreset:
    """Resolve a preset id or a native edge-tts voice name."""
    candidate = (voice_id or "").strip()
    preset = PRESETS_BY_ID.get(candidate)
    if preset is not None:
        return preset
    if EDGE_VOICE_RE.match(candidate):
        language = "-".join(candidate.split("-")[:2])
        return VoicePreset(
            id=candidate,
            name=candidate,
            language=language,
            gender="Neutral",
            voice=candidate,
            description="Native edge-tts neural voice.",
        )
    raise TTSError(
        f"Unknown voice_id {voice_id!r}. Call GET /api/voices for curated presets."
    )


def normalise_rate(rate: str) -> str:
    """Validate and normalise an edge-tts rate such as ``+0%``."""
    candidate = (rate or "+0%").strip()
    if not RATE_RE.match(candidate):
        raise TTSError("rate must look like '+0%', '-10%', or '+25%'.")
    value = int(candidate.rstrip("%"))
    if abs(value) > 100:
        raise TTSError("rate must be between -100% and +100%.")
    return f"{value:+d}%"


def validate_text(text: str) -> str:
    """Ensure the text is speakable and within limits."""
    cleaned = (text or "").strip()
    if not cleaned:
        raise TTSError("A non-empty text is required.")
    if len(cleaned) > MAX_TEXT_CHARS:
        raise TTSError(f"text must be at most {MAX_TEXT_CHARS} characters.")
    return cleaned


def audio_duration(data: bytes) -> float:
    """Return the duration of a WAV/MP3 clip in seconds."""
    try:
        audio = MutagenFile(BytesIO(data))
    except Exception as exc:
        raise TTSError("Could not read the reference clip.") from exc
    if audio is None or getattr(audio, "info", None) is None:
        raise TTSError("The reference clip must be a valid WAV or MP3 file.")
    return float(audio.info.length)


def validate_reference(data: bytes, filename: str) -> None:
    """Validate a 10–30 second WAV/MP3 reference clip."""
    suffix = Path(filename or "").suffix.lower()
    if suffix not in CLIP_SUFFIXES:
        raise TTSError("The reference clip must be a .wav or .mp3 file.")
    if not data:
        raise TTSError("The reference clip is empty.")
    if len(data) > MAX_CLIP_BYTES:
        raise TTSError("The reference clip must be smaller than 15 MB.")

    duration = audio_duration(data)
    if duration < MIN_CLIP_SECONDS or duration > MAX_CLIP_SECONDS:
        raise TTSError(
            "The reference clip must be between "
            f"{int(MIN_CLIP_SECONDS)} and {int(MAX_CLIP_SECONDS)} seconds."
        )


async def stream_speech(text: str, voice_id: str, rate: str = "+0%") -> AsyncIterator[bytes]:
    """Yield MP3 bytes from edge-tts as they arrive."""
    cleaned = validate_text(text)
    preset = resolve_voice(voice_id)
    communicate = edge_tts.Communicate(
        text=cleaned,
        voice=preset.voice,
        rate=normalise_rate(rate),
    )
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            yield chunk["data"]


async def _collect_edge_audio(text: str, voice: str, rate: str) -> bytes:
    audio = bytearray()
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate)
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            audio.extend(chunk["data"])
    return bytes(audio)


def synthesize_edge_tts(text: str, voice_id: str, rate: str = "+0%") -> bytes:
    """Synthesize and return complete MP3 audio (used for clone previews)."""
    cleaned = validate_text(text)
    preset = resolve_voice(voice_id)
    return asyncio.run(_collect_edge_audio(cleaned, preset.voice, normalise_rate(rate)))


def synthesize_with_space(text: str, reference_path: Path, language: str = "en") -> bytes:
    """Synthesize speech through a configurable Hugging Face cloning Space.

    The Space is expected to accept ``(text, reference_audio, language)`` and
    return a path to generated audio.
    """
    settings = get_settings()
    if not settings.hf_voice_space:
        raise TTSError("HF_VOICE_SPACE is not configured.")

    try:
        from gradio_client import Client, handle_file
    except ImportError as exc:  # pragma: no cover - dependency is installed in CI
        raise TTSError("gradio_client is not installed.") from exc

    client = Client(settings.hf_voice_space, verbose=False)
    result = client.predict(
        text,
        handle_file(str(reference_path)),
        language,
        api_name=settings.hf_voice_api,
    )

    candidates = result if isinstance(result, (list, tuple)) else [result]
    for candidate in candidates:
        if isinstance(candidate, (str, Path)):
            path = Path(candidate)
            if path.is_file():
                return path.read_bytes()
    raise TTSError("The voice cloning Space did not return an audio file.")


SpaceSynthesizer = Callable[[str, Path, str], bytes]


class VoiceCloneService:
    """Store reference clips and synthesize zero-shot character voices."""

    def __init__(
        self,
        client: Client | None = None,
        space_synthesizer: SpaceSynthesizer | None = None,
        bucket: str | None = None,
        timeout: float | None = None,
    ) -> None:
        settings = get_settings()
        self._client = client
        self._space_synthesizer = space_synthesizer or synthesize_with_space
        self.bucket = bucket or settings.voice_storage_bucket
        self.timeout = settings.hf_voice_timeout if timeout is None else timeout
        self._bucket_ready = False

    @property
    def client(self) -> Client:
        if self._client is None:
            self._client = get_supabase_client()
        return self._client

    def create_voice(
        self,
        *,
        name: str,
        audio: bytes,
        filename: str,
        language: str = "en",
        preview_text: str | None = None,
    ) -> dict[str, Any]:
        """Store a reference clip, build a preview, and register the profile."""
        cleaned_name = (name or "").strip()
        if not cleaned_name:
            raise TTSError("A voice name is required.")
        validate_reference(audio, filename)

        suffix = Path(filename).suffix.lower()
        sample_url = self._upload(
            f"samples/{uuid.uuid4().hex}{suffix}",
            audio,
            "audio/wav" if suffix == ".wav" else "audio/mpeg",
        )

        spoken_text = validate_text(preview_text or DEFAULT_PREVIEW_TEXT)
        preview_audio, engine, voice_id, used_fallback = self._build_preview(
            spoken_text,
            audio,
            suffix,
            language or "en",
        )
        preview_url = self._upload(
            f"previews/{uuid.uuid4().hex}.mp3",
            preview_audio,
            MP3_MEDIA_TYPE,
        )

        row = {
            "id": str(uuid.uuid4()),
            "name": cleaned_name,
            "engine": engine,
            "voice_id": voice_id,
            "reference_audio_url": sample_url,
            "language": language or "en",
        }
        try:
            response = self.client.table("voice_profiles").insert(row).execute()
        except Exception as exc:
            raise TTSError("Could not save the voice profile.") from exc
        profile = dict(response.data[0]) if response.data else row

        return {
            "id": str(profile.get("id", row["id"])),
            "name": cleaned_name,
            "engine": engine,
            "voice_id": voice_id,
            "language": row["language"],
            "sample_url": sample_url,
            "preview_url": preview_url,
            "used_fallback": used_fallback,
        }

    def _build_preview(
        self,
        text: str,
        audio: bytes,
        suffix: str,
        language: str,
    ) -> tuple[bytes, str, str, bool]:
        reference_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as handle:
                handle.write(audio)
                reference_path = Path(handle.name)

            executor = ThreadPoolExecutor(max_workers=1)
            try:
                future = executor.submit(
                    self._space_synthesizer,
                    text,
                    reference_path,
                    language,
                )
                audio_bytes = future.result(timeout=self.timeout)
            finally:
                executor.shutdown(wait=False, cancel_futures=True)

            space_name = get_settings().hf_voice_space or "huggingface-space"
            return audio_bytes, "gradio-space", space_name, False
        except Exception as exc:  # noqa: BLE001 - any Space failure triggers fallback
            logger.warning("Falling back to edge-tts for voice preview: %s", exc)
            return synthesize_edge_tts(text, EDGE_FALLBACK_VOICE), "edge-tts", EDGE_FALLBACK_VOICE, True
        finally:
            if reference_path is not None:
                reference_path.unlink(missing_ok=True)

    def _ensure_bucket(self) -> None:
        if self._bucket_ready:
            return
        storage = self.client.storage
        try:
            storage.get_bucket(self.bucket)
        except Exception:  # noqa: BLE001 - missing bucket is expected on first use
            try:
                storage.create_bucket(self.bucket, options={"public": True})
            except Exception:  # noqa: BLE001, pragma: no cover - race or missing permission
                logger.debug("Could not create bucket %s", self.bucket)
        self._bucket_ready = True

    def _upload(self, path: str, data: bytes, content_type: str) -> str:
        self._ensure_bucket()
        try:
            bucket = self.client.storage.from_(self.bucket)
            bucket.upload(path, data, {"content-type": content_type, "upsert": "true"})
            return str(bucket.get_public_url(path))
        except Exception as exc:
            raise TTSError("Could not store the reference audio.") from exc


def get_voice_clone_service() -> VoiceCloneService:
    """FastAPI dependency returning a voice clone service."""
    return VoiceCloneService()
