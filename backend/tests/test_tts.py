"""Tests for the voice studio: presets, streaming TTS, caching, and cloning."""

from __future__ import annotations

import asyncio
import base64
import uuid
import wave
from io import BytesIO
from types import SimpleNamespace
from typing import Any, ClassVar

import pytest
from app.main import app
from app.services import tts
from app.services.tts import (
    SpeechService,
    TTSCache,
    TTSError,
    VoiceCloneService,
    cache_key,
)
from fastapi.testclient import TestClient


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def make_wav(seconds: float, framerate: int = 8000) -> bytes:
    """Build a silent mono WAV clip of the requested duration."""
    buffer = BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(framerate)
        handle.writeframes(b"\x00\x00" * int(framerate * seconds))
    return buffer.getvalue()


class FakeCommunicate:
    instances: ClassVar[list[FakeCommunicate]] = []

    def __init__(
        self,
        text: str,
        voice: str,
        rate: str = "+0%",
        pitch: str = "+0Hz",
    ) -> None:
        self.text = text
        self.voice = voice
        self.rate = rate
        self.pitch = pitch
        FakeCommunicate.instances.append(self)

    async def stream(self) -> Any:
        yield {"type": "audio", "data": b"ID3-first"}
        yield {"type": "WordBoundary", "text": "hello"}
        yield {"type": "audio", "data": b"second"}


class FakeWordCommunicate:
    """Emits real WordBoundary events with millisecond-ed offset/duration."""

    instances: ClassVar[list[FakeWordCommunicate]] = []

    def __init__(
        self,
        text: str,
        voice: str,
        rate: str = "+0%",
        pitch: str = "+0Hz",
        boundary: str = "SentenceBoundary",
    ) -> None:
        self.text = text
        self.voice = voice
        self.rate = rate
        self.pitch = pitch
        self.boundary = boundary
        FakeWordCommunicate.instances.append(self)

    async def stream(self) -> Any:
        yield {"type": "audio", "data": b"ID3-timed"}
        for index, word in enumerate(self.text.split()):
            # edge-tts reports offsets/durations in 100ns ticks.
            yield {
                "type": "WordBoundary",
                "text": word.strip(".,!?"),
                "offset": (index + 1) * 10_000_000,
                "duration": 4_000_000,
            }
        yield {"type": "audio", "data": b"-tail"}


class FakeNoBoundaryCommunicate(FakeWordCommunicate):
    async def stream(self) -> Any:
        yield {"type": "audio", "data": b"ID3-silent"}
        yield {"type": "audio", "data": b"-tail"}


class FakeCache:
    def __init__(self) -> None:
        self.data: dict[str, bytes] = {}
        self.gets = 0
        self.puts = 0

    def get(self, key: str) -> bytes | None:
        self.gets += 1
        return self.data.get(key)

    def put(self, key: str, data: bytes) -> bool:
        self.puts += 1
        self.data[key] = data
        return True


class CacheBucket:
    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.uploads: list[tuple[str, dict[str, str] | None]] = []

    def download(self, path: str) -> bytes:
        if path not in self.files:
            raise RuntimeError("object not found")
        return self.files[path]

    def upload(
        self,
        path: str,
        data: bytes,
        options: dict[str, str] | None = None,
    ) -> None:
        self.files[path] = data
        self.uploads.append((path, options))


class CacheStorage:
    def __init__(self) -> None:
        self.bucket = CacheBucket()

    def from_(self, name: str) -> CacheBucket:
        return self.bucket


class CacheClient:
    def __init__(self) -> None:
        self.storage = CacheStorage()


class FakeBucket:
    def __init__(self) -> None:
        self.uploads: dict[str, bytes] = {}

    def upload(self, path: str, data: bytes, file_options: dict[str, str] | None = None) -> None:
        self.uploads[path] = data

    def get_public_url(self, path: str) -> str:
        return f"https://storage.test/voice-samples/{path}"


class FakeStorage:
    def __init__(self) -> None:
        self.bucket = FakeBucket()
        self.created: list[dict[str, Any] | None] = []

    def get_bucket(self, bucket: str) -> None:
        raise RuntimeError("bucket not found")

    def create_bucket(self, bucket: str, options: dict[str, Any] | None = None) -> None:
        self.created.append(options)

    def from_(self, bucket: str) -> FakeBucket:
        return self.bucket


class FakeTable:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows
        self.pending: dict[str, Any] | None = None

    def insert(self, row: dict[str, Any]) -> FakeTable:
        self.pending = dict(row)
        return self

    def execute(self) -> SimpleNamespace:
        assert self.pending is not None
        self.pending.setdefault("id", str(uuid.uuid4()))
        stored = dict(self.pending)
        self.rows.append(stored)
        return SimpleNamespace(data=[dict(stored)])


class FakeSupabase:
    def __init__(self) -> None:
        self.profiles: list[dict[str, Any]] = []
        self.storage = FakeStorage()

    def table(self, name: str) -> FakeTable:
        assert name == "voice_profiles"
        return FakeTable(self.profiles)


@pytest.fixture(autouse=True)
def clear_communicate() -> None:
    FakeCommunicate.instances.clear()
    FakeWordCommunicate.instances.clear()


@pytest.fixture
def cache() -> FakeCache:
    return FakeCache()


@pytest.fixture
def speech(cache: FakeCache) -> SpeechService:
    return SpeechService(cache=cache)  # type: ignore[arg-type]


@pytest.fixture
def speck_client(speech: SpeechService) -> TestClient:
    app.dependency_overrides[tts.get_speech_service] = lambda: speech
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.pop(tts.get_speech_service, None)


@pytest.fixture
def db() -> FakeSupabase:
    return FakeSupabase()


@pytest.fixture
def service(db: FakeSupabase) -> VoiceCloneService:
    return VoiceCloneService(
        client=db,
        space_synthesizer=lambda text, path, language: b"SPACE-PREVIEW",
        timeout=5,
    )


@pytest.fixture
def client(service: VoiceCloneService) -> TestClient:
    app.dependency_overrides[tts.get_voice_clone_service] = lambda: service
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.pop(tts.get_voice_clone_service, None)


# ---------------------------------------------------------------------------
# Presets and validation
# ---------------------------------------------------------------------------
class TestVoicePresets:
    def test_all_requested_voices_are_curated(self) -> None:
        voices = {preset.voice for preset in tts.VOICE_PRESETS}

        assert {
            "en-GB-RyanNeural",
            "en-GB-ThomasNeural",
            "en-GB-SoniaNeural",
            "en-GB-LibbyNeural",
            "ja-JP-NanamiNeural",
            "ja-JP-KeitaNeural",
            "zh-CN-YunxiNeural",
            "zh-CN-XiaoxiaoNeural",
            "zh-TW-YunJheNeural",
            "zh-CN-liaoning-XiaobeiNeural",
            "zh-HK-WanLungNeural",
            "zh-HK-HiuMaanNeural",
            "zh-HK-HiuGaaiNeural",
            "en-IN-PrabhatNeural",
            "en-IN-NeerjaExpressiveNeural",
            "hi-IN-MadhurNeural",
            "hi-IN-SwaraNeural",
        } <= voices

    def test_categories_cover_every_accent(self) -> None:
        categories = {preset.category for preset in tts.VOICE_PRESETS}

        assert {
            "US English",
            "UK English",
            "Japanese",
            "Mandarin",
            "Cantonese",
            "Indian English & Hindi",
            "Sanskrit / Devanagari",
        } <= categories

    def test_jarvis_persona_bakes_in_pitch_and_rate(self) -> None:
        preset = tts.resolve_voice("uk-jarvis")

        assert preset.name == "Jarvis (British AI)"
        assert preset.voice == "en-GB-RyanNeural"
        assert preset.pitch == "-8Hz"
        assert preset.rate == "-3%"
        assert preset.category == "UK English"

    def test_preset_ids_and_voices_are_unique(self) -> None:
        ids = [preset.id for preset in tts.VOICE_PRESETS]
        assert len(ids) == len(set(ids))

    def test_uses_compressed_mobile_friendly_format(self) -> None:
        assert tts.AUDIO_FORMAT == "audio-24khz-48kbitrate-mono-mp3"

    def test_resolve_preset_id(self) -> None:
        preset = tts.resolve_voice("in-prabhat")

        assert preset.voice == "en-IN-PrabhatNeural"
        assert preset.language == "en-IN"

    def test_resolve_native_edge_voice(self) -> None:
        preset = tts.resolve_voice("en-US-AriaNeural")

        assert preset.voice == "en-US-AriaNeural"
        assert preset.engine == "edge-tts"

    def test_resolve_native_voice_with_region_infix(self) -> None:
        preset = tts.resolve_voice("zh-CN-liaoning-XiaobeiNeural")

        assert preset.voice == "zh-CN-liaoning-XiaobeiNeural"
        assert preset.language == "zh-CN"

    def test_unknown_voice_raises(self) -> None:
        with pytest.raises(TTSError):
            tts.resolve_voice("jarvis-but-not-a-real-voice")


class TestParameters:
    @pytest.mark.parametrize(
        ("given", "expected"),
        [("+0%", "+0%"), ("10%", "+10%"), ("-25%", "-25%"), ("+100%", "+100%")],
    )
    def test_normalises_rate(self, given: str, expected: str) -> None:
        assert tts.normalise_rate(given) == expected

    @pytest.mark.parametrize("rate", ["fast", "0", "+101%", "-150%", "10%%"])
    def test_rejects_invalid_rate(self, rate: str) -> None:
        with pytest.raises(TTSError):
            tts.normalise_rate(rate)

    @pytest.mark.parametrize(
        ("given", "expected"),
        [("+0Hz", "+0Hz"), ("-8Hz", "-8Hz"), ("8Hz", "+8Hz"), ("+40Hz", "+40Hz")],
    )
    def test_normalises_pitch(self, given: str, expected: str) -> None:
        assert tts.normalise_pitch(given) == expected

    @pytest.mark.parametrize("pitch", ["low", "0", "+101Hz", "-200Hz", "8%%"])
    def test_rejects_invalid_pitch(self, pitch: str) -> None:
        with pytest.raises(TTSError):
            tts.normalise_pitch(pitch)

    def test_rejects_blank_text(self) -> None:
        with pytest.raises(TTSError):
            tts.validate_text("   ")

    def test_rejects_oversized_text(self) -> None:
        with pytest.raises(TTSError):
            tts.validate_text("x" * (tts.MAX_TEXT_CHARS + 1))


# ---------------------------------------------------------------------------
# Streaming
# ---------------------------------------------------------------------------
class TestStreaming:
    def test_streams_audio_chunks_only(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeCommunicate)

        async def collect() -> list[bytes]:
            return [
                chunk
                async for chunk in tts.stream_speech(
                    "Hello", "us-aria", "10%", "-8Hz"
                )
            ]

        chunks = asyncio.run(collect())

        assert chunks == [b"ID3-first", b"second"]
        communicate = FakeCommunicate.instances[0]
        assert communicate.voice == "en-US-AriaNeural"
        assert communicate.rate == "+10%"
        assert communicate.pitch == "-8Hz"

    def test_persona_defaults_apply_when_parameters_omitted(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeCommunicate)

        async def collect() -> list[bytes]:
            return [chunk async for chunk in tts.stream_speech("Hello", "uk-jarvis")]

        asyncio.run(collect())

        communicate = FakeCommunicate.instances[0]
        assert communicate.voice == "en-GB-RyanNeural"
        assert communicate.rate == "-3%"
        assert communicate.pitch == "-8Hz"

    def test_streams_chunks_before_synthesis_completes(
        self, speech: SpeechService, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeCommunicate)

        async def collect() -> list[bytes]:
            plan = await speech.prepare("Hello", "us-aria")
            generator = speech.stream(plan)
            first = await generator.__anext__()
            second = await generator.__anext__()
            await generator.aclose()
            return [first, second]

        assert asyncio.run(collect()) == [b"ID3-first", b"second"]

    def test_speak_endpoint_streams_mp3(
        self, speck_client: TestClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeCommunicate)
        response = speck_client.post(
            "/api/tts/speak",
            json={
                "text": "Namaste",
                "voice_id": "hi-madhur",
                "rate": "+5%",
                "pitch": "-4Hz",
            },
        )

        assert response.status_code == 200
        assert response.headers["content-type"].startswith("audio/mpeg")
        assert response.headers["x-audio-format"] == tts.AUDIO_FORMAT
        assert response.headers["x-tts-cache"] == "MISS"
        assert response.headers["x-voice"] == "hi-IN-MadhurNeural"
        assert response.headers["x-rate"] == "+5%"
        assert response.headers["x-pitch"] == "-4Hz"
        assert response.content == b"ID3-firstsecond"

    def test_speak_endpoint_rejects_unknown_voice(self, speck_client: TestClient) -> None:
        response = speck_client.post(
            "/api/tts/speak",
            json={"text": "Hello", "voice_id": "not-a-voice"},
        )

        assert response.status_code == 422

    def test_speak_endpoint_rejects_invalid_rate(self, speck_client: TestClient) -> None:
        response = speck_client.post(
            "/api/tts/speak",
            json={"text": "Hello", "voice_id": "us-aria", "rate": "fast"},
        )

        assert response.status_code == 422

    def test_speak_endpoint_rejects_invalid_pitch(self, speck_client: TestClient) -> None:
        response = speck_client.post(
            "/api/tts/speak",
            json={"text": "Hello", "voice_id": "us-aria", "pitch": "low"},
        )

        assert response.status_code == 422

    def test_voices_endpoint_lists_grouped_presets(self) -> None:
        response = TestClient(app).get("/api/voices")

        assert response.status_code == 200
        body = response.json()
        assert any(voice["voice_id"] == "en-IN-NeerjaExpressiveNeural" for voice in body)
        assert all(voice["engine"] == "edge-tts" for voice in body)
        assert {"UK English", "Japanese", "Mandarin", "Cantonese"} <= {
            voice["category"] for voice in body
        }
        jarvis = next(voice for voice in body if voice["id"] == "uk-jarvis")
        assert jarvis["pitch"] == "-8Hz"
        assert jarvis["rate"] == "-3%"

    def test_speech_endpoint_status_contract(
        self, speck_client: TestClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Both synthesis routes must answer 200 so the reader never sees 404."""
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeWordCommunicate)
        payload = {"text": "Status check", "voice_id": "us-aria"}

        assert speck_client.post("/api/tts/speak", json=payload).status_code == 200
        assert speck_client.post("/api/tts/speak/timed", json=payload).status_code == 200
        assert speck_client.get("/api/voices").status_code == 200


class TestTimedSpeech:
    def test_fallback_timing_is_proportional_to_word_length(self) -> None:
        boundaries = tts.fallback_word_boundaries("Hi wonderful", 2.0)

        assert [boundary.text for boundary in boundaries] == ["Hi", "wonderful"]
        assert boundaries[0].offset_ms == 0
        assert boundaries[1].offset_ms == boundaries[0].duration_ms
        assert boundaries[1].duration_ms > boundaries[0].duration_ms
        assert boundaries[-1].offset_ms + boundaries[-1].duration_ms == 2000

    def test_normalize_converts_ticks_to_milliseconds(self) -> None:
        events = [
            {"text": "Hello", "offset_ticks": 10_000_000, "duration_ticks": 5_000_000},
            {"text": "world", "offset_ticks": 20_000_000, "duration_ticks": 6_000_000},
        ]
        boundaries = tts.normalize_word_boundaries("Hello, world!", events)

        assert [(b.text, b.offset_ms, b.duration_ms) for b in boundaries] == [
            ("Hello", 1000, 500),
            ("world", 2000, 600),
        ]

    def test_normalize_falls_back_when_events_missing(self) -> None:
        boundaries = tts.normalize_word_boundaries("one two three", [], 1.5)

        assert len(boundaries) == 3
        assert boundaries[0].offset_ms == 0
        assert boundaries[-1].offset_ms + boundaries[-1].duration_ms == 1500

    def test_timed_endpoint_returns_audio_and_word_boundaries(
        self,
        speck_client: TestClient,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeWordCommunicate)

        response = speck_client.post(
            "/api/tts/speak/timed",
            json={"text": "Hello brave world", "voice_id": "us-aria"},
        )

        assert response.status_code == 200
        body = response.json()
        assert base64.b64decode(body["audio_base64"]) == b"ID3-timed-tail"
        assert body["audio_format"] == tts.AUDIO_FORMAT
        assert body["cache_hit"] is False
        assert [word["text"] for word in body["word_boundaries"]] == [
            "Hello",
            "brave",
            "world",
        ]
        assert body["word_boundaries"][0] == {
            "text": "Hello",
            "offset_ms": 1000,
            "duration_ms": 400,
        }
        assert body["word_boundaries"][2]["offset_ms"] == 3000
        assert body["duration_ms"] == 3400
        assert FakeWordCommunicate.instances[0].boundary == "WordBoundary"

    def test_timed_endpoint_uses_proportional_fallback_without_events(
        self,
        speck_client: TestClient,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeNoBoundaryCommunicate)

        response = speck_client.post(
            "/api/tts/speak/timed",
            json={"text": "one two three", "voice_id": "us-aria"},
        )

        assert response.status_code == 200
        words = response.json()["word_boundaries"]
        assert [word["text"] for word in words] == ["one", "two", "three"]
        assert words[0]["offset_ms"] == 0
        assert words[1]["offset_ms"] == words[0]["duration_ms"]
        assert words[2]["offset_ms"] == words[1]["offset_ms"] + words[1]["duration_ms"]
        assert words[2]["duration_ms"] > 0

    def test_timed_endpoint_reports_cache_hit_and_falls_back(
        self,
        speck_client: TestClient,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeWordCommunicate)
        payload = {"text": "Cache me now", "voice_id": "uk-jarvis"}

        first = speck_client.post("/api/tts/speak/timed", json=payload).json()
        second = speck_client.post("/api/tts/speak/timed", json=payload).json()

        assert first["cache_hit"] is False
        assert second["cache_hit"] is True
        assert len(second["word_boundaries"]) == 3
        assert second["duration_ms"] > 0
        assert len(FakeWordCommunicate.instances) == 1

    def test_timed_endpoint_rejects_unknown_voice(self, speck_client: TestClient) -> None:
        response = speck_client.post(
            "/api/tts/speak/timed",
            json={"text": "Hello", "voice_id": "not-a-voice"},
        )

        assert response.status_code == 422


# ---------------------------------------------------------------------------
# Caching
# ---------------------------------------------------------------------------
class TestCaching:
    def test_cache_key_is_deterministic_and_parameter_sensitive(self) -> None:
        base = cache_key("Hello", "en-US-AriaNeural", "+0%", "+0Hz")

        assert base == cache_key("Hello", "en-US-AriaNeural", "+0%", "+0Hz")
        assert base != cache_key("Hello", "en-US-AriaNeural", "+0%", "-8Hz")
        assert base != cache_key("Hello", "en-GB-RyanNeural", "+0%", "+0Hz")
        assert len(base) == 64

    def test_repeated_request_served_from_cache(
        self, speech: SpeechService, cache: FakeCache, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeCommunicate)

        async def run() -> tuple[list[bytes], list[bytes]]:
            first_plan = await speech.prepare("Hello", "us-aria")
            first = [chunk async for chunk in speech.stream(first_plan)]
            second_plan = await speech.prepare("Hello", "us-aria")
            second = [chunk async for chunk in speech.stream(second_plan)]
            return first, second

        first, second = asyncio.run(run())

        assert first == [b"ID3-first", b"second"]
        assert second == [b"ID3-firstsecond"]
        assert len(FakeCommunicate.instances) == 1
        assert cache.puts == 1

    def test_cache_hit_skips_synthesis(
        self, speech: SpeechService, cache: FakeCache, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeCommunicate)
        key = cache_key("Hello", "en-US-AriaNeural", "+0%", "+0Hz")
        cache.data[key] = b"CACHED-MP3"

        async def run() -> list[bytes]:
            plan = await speech.prepare("Hello", "us-aria")
            assert plan.cache_hit is True
            return [chunk async for chunk in speech.stream(plan)]

        assert asyncio.run(run()) == [b"CACHED-MP3"]
        assert FakeCommunicate.instances == []

    def test_endpoint_reports_cache_hit_on_repeat(
        self, speck_client: TestClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tts.edge_tts, "Communicate", FakeCommunicate)
        payload = {"text": "Repeat me", "voice_id": "uk-jarvis"}

        first = speck_client.post("/api/tts/speak", json=payload)
        second = speck_client.post("/api/tts/speak", json=payload)

        assert first.headers["x-tts-cache"] == "MISS"
        assert second.headers["x-tts-cache"] == "HIT"
        assert first.content == second.content == b"ID3-firstsecond"
        assert len(FakeCommunicate.instances) == 1
        assert FakeCommunicate.instances[0].pitch == "-8Hz"

    def test_supabase_cache_roundtrip(self) -> None:
        client = CacheClient()
        cache = TTSCache(client=client, bucket="voice-samples")  # type: ignore[arg-type]
        key = cache_key("Hello", "en-US-AriaNeural", "+0%", "+0Hz")

        assert cache.get(key) is None
        assert cache.put(key, b"MP3-BYTES") is True
        assert cache.get(key) == b"MP3-BYTES"

        path, options = client.storage.bucket.uploads[0]
        assert path == f"tts-cache/{key}.mp3"
        assert options == {"content-type": "audio/mpeg", "upsert": "true"}
        assert cache.get("missing-key") is None


# ---------------------------------------------------------------------------
# Voice cloning
# ---------------------------------------------------------------------------
class TestVoiceCloning:
    def test_stores_sample_preview_and_profile(self, service: VoiceCloneService, db: FakeSupabase) -> None:
        result = service.create_voice(
            name="Jarvis",
            audio=make_wav(15),
            filename="jarvis.wav",
            language="en",
        )

        assert result["name"] == "Jarvis"
        assert result["engine"] == "gradio-space"
        assert result["used_fallback"] is False
        assert result["sample_url"].startswith("https://storage.test/voice-samples/samples/")
        assert result["preview_url"].endswith(".mp3")
        assert len(db.profiles) == 1
        assert db.profiles[0]["reference_audio_url"] == result["sample_url"]
        assert db.storage.created == [{"public": True}]

        uploads = db.storage.bucket.uploads
        assert any(path.endswith(".wav") for path in uploads)
        assert b"SPACE-PREVIEW" in uploads.values()

    def test_falls_back_to_edge_tts_when_space_fails(
        self,
        db: FakeSupabase,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        def broken_space(text: str, path: Any, language: str) -> bytes:
            raise RuntimeError("Space is busy")

        monkeypatch.setattr(
            tts,
            "synthesize_edge_tts",
            lambda text, voice_id, rate=None, pitch=None: b"EDGE-FALLBACK",
        )
        service = VoiceCloneService(client=db, space_synthesizer=broken_space, timeout=5)

        result = service.create_voice(name="Jarvis", audio=make_wav(12), filename="jarvis.mp3")

        assert result["engine"] == "edge-tts"
        assert result["used_fallback"] is True
        assert result["voice_id"] == tts.EDGE_FALLBACK_VOICE
        assert b"EDGE-FALLBACK" in db.storage.bucket.uploads.values()

    @pytest.mark.parametrize("seconds", [5.0, 31.0])
    def test_rejects_clips_outside_duration(self, service: VoiceCloneService, seconds: float) -> None:
        with pytest.raises(TTSError, match="between"):
            service.create_voice(name="Short", audio=make_wav(seconds), filename="clip.wav")

    def test_rejects_unsupported_extension(self, service: VoiceCloneService) -> None:
        with pytest.raises(TTSError, match=".wav or .mp3"):
            service.create_voice(name="Jarvis", audio=b"data", filename="clip.ogg")

    def test_rejects_empty_or_corrupt_audio(self, service: VoiceCloneService) -> None:
        with pytest.raises(TTSError):
            service.create_voice(name="Jarvis", audio=b"not audio", filename="clip.wav")

    def test_requires_name(self, service: VoiceCloneService) -> None:
        with pytest.raises(TTSError, match="name"):
            service.create_voice(name="   ", audio=make_wav(15), filename="clip.wav")

    def test_clone_endpoint_returns_profile(self, client: TestClient) -> None:
        response = client.post(
            "/api/voices/clone",
            data={"name": "Jarvis", "language": "en"},
            files={"file": ("jarvis.wav", make_wav(15), "audio/wav")},
        )

        assert response.status_code == 201
        body = response.json()
        assert body["name"] == "Jarvis"
        assert body["engine"] == "gradio-space"
        assert body["sample_url"]
        assert body["preview_url"]

    def test_clone_endpoint_rejects_short_clip(self, client: TestClient) -> None:
        response = client.post(
            "/api/voices/clone",
            data={"name": "Jarvis"},
            files={"file": ("jarvis.wav", make_wav(3), "audio/wav")},
        )

        assert response.status_code == 422
        assert "between" in response.json()["detail"]
