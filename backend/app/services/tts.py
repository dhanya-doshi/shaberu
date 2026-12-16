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
import hashlib
import logging
import math
import re
import tempfile
import uuid
from collections.abc import AsyncIterator, Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from functools import lru_cache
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

EDGE_VOICE_RE = re.compile(r"^[a-z]{2,3}-[A-Z]{2}(?:-[a-z]+)?-\w+Neural$")
RATE_RE = re.compile(r"^[+-]?\d{1,3}%$")
PITCH_RE = re.compile(r"^[+-]?\d{1,3}Hz$")

TTS_CACHE_PREFIX = "tts-cache/"
DEFAULT_RATE = "+0%"
DEFAULT_PITCH = "+0Hz"


class TTSError(ValueError):
    """Raised when a speech request cannot be fulfilled."""


@dataclass(frozen=True)
class VoicePreset:
    """A curated, ready-to-use neural voice or instant persona."""

    id: str
    name: str
    language: str
    gender: str
    voice: str
    description: str
    engine: str = "edge-tts"
    category: str = "English"
    rate: str = DEFAULT_RATE
    pitch: str = DEFAULT_PITCH


# Curated presets grouped by accent/language. Every preset is an edge-tts
# neural voice; personas such as "Jarvis" reuse a neural voice with a baked-in
# rate/pitch so the client only needs to send the preset id.
VOICE_PRESETS: tuple[VoicePreset, ...] = (
    # -- US English ---------------------------------------------------------
    VoicePreset(
        id="us-aria",
        name="Aria — Natural US",
        language="en-US",
        gender="Female",
        voice="en-US-AriaNeural",
        description="Warm, natural US English narrator.",
        category="US English",
    ),
    VoicePreset(
        id="us-guy",
        name="Guy — Natural US",
        language="en-US",
        gender="Male",
        voice="en-US-GuyNeural",
        description="Clear, neutral US English narrator.",
        category="US English",
    ),
    # -- UK English ---------------------------------------------------------
    VoicePreset(
        id="uk-ryan",
        name="Ryan — Natural UK",
        language="en-GB",
        gender="Male",
        voice="en-GB-RyanNeural",
        description="Conversational British English narrator.",
        category="UK English",
    ),
    VoicePreset(
        id="uk-thomas",
        name="Thomas — Natural UK",
        language="en-GB",
        gender="Male",
        voice="en-GB-ThomasNeural",
        description="Calm, articulate British English narrator.",
        category="UK English",
    ),
    VoicePreset(
        id="uk-sonia",
        name="Sonia — Natural UK",
        language="en-GB",
        gender="Female",
        voice="en-GB-SoniaNeural",
        description="Refined British English narrator.",
        category="UK English",
    ),
    VoicePreset(
        id="uk-libby",
        name="Libby — Natural UK",
        language="en-GB",
        gender="Female",
        voice="en-GB-LibbyNeural",
        description="Bright, friendly British English narrator.",
        category="UK English",
    ),
    VoicePreset(
        id="uk-jarvis",
        name="Jarvis (British AI)",
        language="en-GB",
        gender="Male",
        voice="en-GB-RyanNeural",
        description=(
            "Instant British AI persona: lowered pitch and a measured, "
            "deliberate cadence for a butler-like assistant."
        ),
        category="UK English",
        rate="-3%",
        pitch="-8Hz",
    ),
    # -- Indian English & Hindi --------------------------------------------
    VoicePreset(
        id="in-prabhat",
        name="Prabhat — Indian English",
        language="en-IN",
        gender="Male",
        voice="en-IN-PrabhatNeural",
        description="Natural Indian English narrator for books and articles.",
        category="Indian English & Hindi",
    ),
    VoicePreset(
        id="in-neerja",
        name="Neerja — Indian English",
        language="en-IN",
        gender="Female",
        voice="en-IN-NeerjaExpressiveNeural",
        description="Expressive Indian English narrator for books and articles.",
        category="Indian English & Hindi",
    ),
    VoicePreset(
        id="hi-madhur",
        name="Madhur — Hindi",
        language="hi-IN",
        gender="Male",
        voice="hi-IN-MadhurNeural",
        description="Hindi neural voice for Devanagari text.",
        category="Indian English & Hindi",
    ),
    VoicePreset(
        id="hi-swara",
        name="Swara — Hindi",
        language="hi-IN",
        gender="Female",
        voice="hi-IN-SwaraNeural",
        description="Hindi neural voice for Devanagari text.",
        category="Indian English & Hindi",
    ),
    # -- Japanese -----------------------------------------------------------
    VoicePreset(
        id="ja-nanami",
        name="Nanami — Japanese",
        language="ja-JP",
        gender="Female",
        voice="ja-JP-NanamiNeural",
        description="Natural Japanese narrator for kana and kanji text.",
        category="Japanese",
    ),
    VoicePreset(
        id="ja-keita",
        name="Keita — Japanese",
        language="ja-JP",
        gender="Male",
        voice="ja-JP-KeitaNeural",
        description="Calm Japanese narrator for kana and kanji text.",
        category="Japanese",
    ),
    # -- Mandarin -----------------------------------------------------------
    VoicePreset(
        id="zh-yunxi",
        name="Yunxi — Mandarin",
        language="zh-CN",
        gender="Male",
        voice="zh-CN-YunxiNeural",
        description="Clear Mandarin narrator (Mainland China).",
        category="Mandarin",
    ),
    VoicePreset(
        id="zh-xiaoxiao",
        name="Xiaoxiao — Mandarin",
        language="zh-CN",
        gender="Female",
        voice="zh-CN-XiaoxiaoNeural",
        description="Warm Mandarin narrator (Mainland China).",
        category="Mandarin",
    ),
    VoicePreset(
        id="zh-tw-yunjhe",
        name="YunJhe — Mandarin (Taiwan)",
        language="zh-TW",
        gender="Male",
        voice="zh-TW-YunJheNeural",
        description="Taiwanese Mandarin narrator.",
        category="Mandarin",
    ),
    VoicePreset(
        id="zh-liaoning-xiaobei",
        name="Xiaobei — Northeastern Mandarin",
        language="zh-CN",
        gender="Female",
        voice="zh-CN-liaoning-XiaobeiNeural",
        description="Northeastern (Liaoning) Mandarin narrator.",
        category="Mandarin",
    ),
    # -- Cantonese ----------------------------------------------------------
    VoicePreset(
        id="yue-wanlung",
        name="WanLung — Cantonese",
        language="zh-HK",
        gender="Male",
        voice="zh-HK-WanLungNeural",
        description="Natural Cantonese narrator (Hong Kong).",
        category="Cantonese",
    ),
    VoicePreset(
        id="yue-hiumaan",
        name="HiuMaan — Cantonese",
        language="zh-HK",
        gender="Female",
        voice="zh-HK-HiuMaanNeural",
        description="Bright Cantonese narrator (Hong Kong).",
        category="Cantonese",
    ),
    VoicePreset(
        id="yue-hiugaai",
        name="HiuGaai — Cantonese",
        language="zh-HK",
        gender="Female",
        voice="zh-HK-HiuGaaiNeural",
        description="Warm Cantonese narrator (Hong Kong).",
        category="Cantonese",
    ),
    # -- Sanskrit / Devanagari ---------------------------------------------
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
        category="Sanskrit / Devanagari",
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
        category="Sanskrit / Devanagari",
    ),
)

PRESETS_BY_ID = {preset.id: preset for preset in VOICE_PRESETS}
FAILBACK_LANGUAGE_CATEGORIES = {
    "en": "English",
    "ja": "Japanese",
    "zh": "Mandarin",
    "hi": "Indian English & Hindi",
    "sa": "Sanskrit / Devanagari",
}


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
            category=FAILBACK_LANGUAGE_CATEGORIES.get(
                language.split("-")[0], "Other"
            ),
        )
    raise TTSError(
        f"Unknown voice_id {voice_id!r}. Call GET /api/voices for curated presets."
    )


def normalise_rate(rate: str | None) -> str:
    """Validate and normalise an edge-tts rate such as ``+0%``."""
    candidate = (rate or DEFAULT_RATE).strip()
    if not RATE_RE.match(candidate):
        raise TTSError("rate must look like '+0%', '-10%', or '+25%'.")
    value = int(candidate.rstrip("%"))
    if abs(value) > 100:
        raise TTSError("rate must be between -100% and +100%.")
    return f"{value:+d}%"


def normalise_pitch(pitch: str | None) -> str:
    """Validate and normalise an edge-tts pitch such as ``-8Hz``."""
    candidate = (pitch or DEFAULT_PITCH).strip()
    if not PITCH_RE.match(candidate):
        raise TTSError("pitch must look like '+0Hz', '-8Hz', or '+40Hz'.")
    value = int(candidate.rstrip("Hz"))
    if abs(value) > 100:
        raise TTSError("pitch must be between -100Hz and +100Hz.")
    return f"{value:+d}Hz"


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


async def stream_speech(
    text: str,
    voice_id: str,
    rate: str | None = None,
    pitch: str | None = None,
) -> AsyncIterator[bytes]:
    """Yield MP3 bytes from edge-tts as they arrive.

    ``rate`` and ``pitch`` fall back to the preset's persona defaults when
    omitted, so presets such as "Jarvis" sound right without extra parameters.
    """
    cleaned = validate_text(text)
    preset = resolve_voice(voice_id)
    effective_rate = normalise_rate(rate if rate is not None else preset.rate)
    effective_pitch = normalise_pitch(pitch if pitch is not None else preset.pitch)
    communicate = edge_tts.Communicate(
        text=cleaned,
        voice=preset.voice,
        rate=effective_rate,
        pitch=effective_pitch,
    )
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            yield chunk["data"]


TICKS_PER_MILLISECOND = 10_000
DEFAULT_MS_PER_CHAR = 60
MIN_ESTIMATED_SPEECH_MS = 240
WORD_TOKEN_RE = re.compile(r"\S+")


@dataclass(frozen=True)
class WordTiming:
    """A single spoken word and its position in the synthesized audio."""

    text: str
    offset_ms: int
    duration_ms: int

    def as_dict(self) -> dict[str, Any]:
        return {
            "text": self.text,
            "offset_ms": self.offset_ms,
            "duration_ms": self.duration_ms,
        }


@dataclass(frozen=True)
class TimedSpeech:
    """Synthesized MP3 audio plus word-level timing metadata."""

    audio: bytes
    voice: str
    rate: str
    pitch: str
    cache_hit: bool
    duration_ms: int
    word_boundaries: list[WordTiming]


def split_word_tokens(text: str) -> list[str]:
    """Split text into whitespace-delimited words, mirroring the reader UI."""
    return WORD_TOKEN_RE.findall(text or "")


def fallback_word_boundaries(
    text: str,
    duration_seconds: float | None = None,
) -> list[WordTiming]:
    """Estimate word timings proportionally to each word's character length.

    Used when edge-tts does not emit ``WordBoundary`` events (for example on a
    cache hit where only the MP3 bytes are stored) or when the events cannot be
    aligned with the visible words.
    """
    tokens = split_word_tokens(text)
    if not tokens:
        return []

    if (
        duration_seconds is not None
        and math.isfinite(duration_seconds)
        and duration_seconds > 0
    ):
        total_ms = max(round(duration_seconds * 1000), len(tokens))
    else:
        estimated = len(" ".join(tokens)) * DEFAULT_MS_PER_CHAR
        total_ms = max(estimated, MIN_ESTIMATED_SPEECH_MS, len(tokens))

    weights = [max(len(token), 1) for token in tokens]
    total_weight = sum(weights)
    boundaries: list[WordTiming] = []
    elapsed = 0.0
    for token, weight in zip(tokens, weights, strict=True):
        start_ms = round(elapsed / total_weight * total_ms)
        elapsed += weight
        end_ms = round(elapsed / total_weight * total_ms)
        boundaries.append(
            WordTiming(
                text=token,
                offset_ms=start_ms,
                duration_ms=max(end_ms - start_ms, 1),
            )
        )
    return boundaries


def _boundaries_total_ms(boundaries: list[WordTiming]) -> int:
    if not boundaries:
        return 0
    return max(boundary.offset_ms + boundary.duration_ms for boundary in boundaries)


def normalize_word_boundaries(
    text: str,
    events: list[dict[str, Any]],
    duration_seconds: float | None = None,
) -> list[WordTiming]:
    """Convert raw edge-tts ``WordBoundary`` chunks into millisecond timings.

    Falls back to character-proportional timing whenever the events are absent,
    lack timing data, or do not line up one-to-one with the visible words.
    """
    tokens = split_word_tokens(text)
    parsed: list[WordTiming] = []
    for event in events or []:
        raw_text = str(event.get("text") or "").strip()
        if not raw_text:
            continue
        offset_ticks = float(
            event.get("offset_ticks", event.get("offset", 0)) or 0
        )
        duration_ticks = float(
            event.get("duration_ticks", event.get("duration", 0)) or 0
        )
        parsed.append(
            WordTiming(
                text=raw_text,
                offset_ms=max(round(offset_ticks / TICKS_PER_MILLISECOND), 0),
                duration_ms=max(
                    round(duration_ticks / TICKS_PER_MILLISECOND), 1
                ),
            )
        )

    has_timing = any(
        boundary.offset_ms > 0 or boundary.duration_ms > 1 for boundary in parsed
    )
    if tokens and len(parsed) == len(tokens) and has_timing:
        return parsed
    return fallback_word_boundaries(text, duration_seconds)


def _safe_audio_duration(audio: bytes) -> float | None:
    if not audio:
        return None
    try:
        return audio_duration(audio)
    except Exception:  # noqa: BLE001 - malformed/offline fixtures use fallback
        return None


async def collect_timed_speech(
    text: str,
    voice: str,
    rate: str,
    pitch: str,
) -> tuple[bytes, list[dict[str, Any]]]:
    """Collect audio bytes and raw WordBoundary events from edge-tts."""
    audio = bytearray()
    events: list[dict[str, Any]] = []
    kwargs: dict[str, Any] = {
        "text": text,
        "voice": voice,
        "rate": rate,
        "pitch": pitch,
    }
    try:
        communicate = edge_tts.Communicate(**kwargs, boundary="WordBoundary")
    except TypeError:
        # Older/fake Communicate implementations may not accept ``boundary``.
        communicate = edge_tts.Communicate(**kwargs)
    async for chunk in communicate.stream():
        chunk_type = chunk.get("type")
        if chunk_type == "audio" and chunk.get("data"):
            audio.extend(chunk["data"])
        elif chunk_type == "WordBoundary":
            events.append(
                {
                    "text": chunk.get("text", ""),
                    "offset_ticks": chunk.get("offset", 0),
                    "duration_ticks": chunk.get("duration", 0),
                }
            )
    return bytes(audio), events


async def _collect_edge_audio(
    text: str,
    voice: str,
    rate: str,
    pitch: str = DEFAULT_PITCH,
) -> bytes:
    audio = bytearray()
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate, pitch=pitch)
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            audio.extend(chunk["data"])
    return bytes(audio)


def synthesize_edge_tts(
    text: str,
    voice_id: str,
    rate: str | None = None,
    pitch: str | None = None,
) -> bytes:
    """Synthesize and return complete MP3 audio (used for clone previews)."""
    cleaned = validate_text(text)
    preset = resolve_voice(voice_id)
    return asyncio.run(
        _collect_edge_audio(
            cleaned,
            preset.voice,
            normalise_rate(rate if rate is not None else preset.rate),
            normalise_pitch(pitch if pitch is not None else preset.pitch),
        )
    )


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


def cache_key(text: str, voice: str, rate: str, pitch: str) -> str:
    """Deterministic SHA-256 key for a speech request."""
    payload = f"{text}\x1f{voice}\x1f{rate}\x1f{pitch}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


class TTSCache:
    """Content-addressed MP3 cache backed by Supabase Storage.

    Keys are ``voice-samples/tts-cache/<sha256>.mp3`` by default. Every storage
    operation is best-effort: a missing bucket, network failure, or missing
    credentials simply disables caching for that request.
    """

    def __init__(
        self,
        client: Client | None = None,
        bucket: str | None = None,
        prefix: str = TTS_CACHE_PREFIX,
    ) -> None:
        self._client = client
        self.bucket = bucket or get_settings().voice_storage_bucket
        self.prefix = prefix

    @property
    def client(self) -> Client:
        if self._client is None:
            self._client = get_supabase_client()
        return self._client

    def path(self, key: str) -> str:
        return f"{self.prefix}{key}.mp3"

    def get(self, key: str) -> bytes | None:
        """Return cached MP3 bytes, or ``None`` on a miss/any failure."""
        try:
            data = self.client.storage.from_(self.bucket).download(self.path(key))
        except Exception as exc:  # noqa: BLE001 - cache misses are normal
            logger.debug("TTS cache miss for %s: %s", key, exc)
            return None
        return bytes(data) if data else None

    def put(self, key: str, data: bytes) -> bool:
        """Store MP3 bytes, returning ``False`` when caching is unavailable."""
        if not data:
            return False
        try:
            self.client.storage.from_(self.bucket).upload(
                self.path(key),
                data,
                {"content-type": MP3_MEDIA_TYPE, "upsert": "true"},
            )
        except Exception as exc:  # noqa: BLE001 - caching must never fail a request
            logger.debug("TTS cache write failed for %s: %s", key, exc)
            return False
        return True


@dataclass(frozen=True)
class SpeechPlan:
    """A validated speech request with its cache key and optional cached audio."""

    text: str
    voice: str
    rate: str
    pitch: str
    key: str
    cached_audio: bytes | None = field(default=None)

    @property
    def cache_hit(self) -> bool:
        return self.cached_audio is not None


class SpeechService:
    """Validate speech requests, serve cache hits, and stream live synthesis."""

    def __init__(self, cache: TTSCache | None = None) -> None:
        self.cache = cache or TTSCache()

    async def prepare(
        self,
        text: str,
        voice_id: str,
        rate: str | None = None,
        pitch: str | None = None,
    ) -> SpeechPlan:
        """Validate parameters and look up the cache before streaming starts."""
        cleaned = validate_text(text)
        preset = resolve_voice(voice_id)
        effective_rate = normalise_rate(rate if rate is not None else preset.rate)
        effective_pitch = normalise_pitch(pitch if pitch is not None else preset.pitch)
        key = cache_key(cleaned, preset.voice, effective_rate, effective_pitch)
        cached = await self._cache_get(key)
        return SpeechPlan(
            text=cleaned,
            voice=preset.voice,
            rate=effective_rate,
            pitch=effective_pitch,
            key=key,
            cached_audio=cached,
        )

    async def stream(self, plan: SpeechPlan) -> AsyncIterator[bytes]:
        """Yield MP3 chunks immediately, buffering only to fill the cache."""
        if plan.cached_audio is not None:
            yield plan.cached_audio
            return

        audio = bytearray()
        async for chunk in stream_speech(
            plan.text,
            plan.voice,
            plan.rate,
            plan.pitch,
        ):
            audio.extend(chunk)
            yield chunk

        # Only reached when the client consumes the full stream.
        if audio:
            await self._cache_put(plan.key, bytes(audio))

    async def synthesize_timed(
        self,
        text: str,
        voice_id: str,
        rate: str | None = None,
        pitch: str | None = None,
    ) -> TimedSpeech:
        """Return complete MP3 audio together with word-by-word timings."""
        plan = await self.prepare(text, voice_id, rate, pitch)
        if plan.cached_audio is not None:
            duration = _safe_audio_duration(plan.cached_audio)
            boundaries = fallback_word_boundaries(plan.text, duration)
            return TimedSpeech(
                audio=plan.cached_audio,
                voice=plan.voice,
                rate=plan.rate,
                pitch=plan.pitch,
                cache_hit=True,
                duration_ms=(
                    round(duration * 1000)
                    if duration
                    else _boundaries_total_ms(boundaries)
                ),
                word_boundaries=boundaries,
            )

        audio, events = await collect_timed_speech(
            plan.text,
            plan.voice,
            plan.rate,
            plan.pitch,
        )
        duration = _safe_audio_duration(audio)
        boundaries = normalize_word_boundaries(plan.text, events, duration)
        if audio:
            await self._cache_put(plan.key, audio)
        return TimedSpeech(
            audio=audio,
            voice=plan.voice,
            rate=plan.rate,
            pitch=plan.pitch,
            cache_hit=False,
            duration_ms=(
                round(duration * 1000)
                if duration
                else _boundaries_total_ms(boundaries)
            ),
            word_boundaries=boundaries,
        )

    async def _cache_get(self, key: str) -> bytes | None:
        try:
            return await asyncio.to_thread(self.cache.get, key)
        except Exception as exc:  # noqa: BLE001 - cache failures are non-fatal
            logger.debug("TTS cache read failed: %s", exc)
            return None

    async def _cache_put(self, key: str, data: bytes) -> None:
        try:
            await asyncio.to_thread(self.cache.put, key, data)
        except Exception as exc:  # noqa: BLE001 - cache failures are non-fatal
            logger.debug("TTS cache write failed: %s", exc)


@lru_cache(maxsize=1)
def get_speech_service() -> SpeechService:
    """FastAPI dependency returning a cached speech service."""
    return SpeechService()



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
