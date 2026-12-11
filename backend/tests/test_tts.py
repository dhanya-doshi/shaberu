"""Tests for the voice studio: presets, streaming TTS, and cloning."""

from __future__ import annotations

import asyncio
import uuid
import wave
from io import BytesIO
from types import SimpleNamespace
from typing import Any, ClassVar

import pytest
from app.main import app
from app.services import tts
from app.services.tts import TTSError, VoiceCloneService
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

    def __init__(self, text: str, voice: str, rate: str = "+0%") -> None:
        self.text = text
        self.voice = voice
        self.rate = rate
        FakeCommunicate.instances.append(self)

    async def stream(self) -> Any:
        yield {"type": "audio", "data": b"ID3-first"}
        yield {"type": "WordBoundary", "text": "hello"}
        yield {"type": "audio", "data": b"second"}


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
    def test_required_voices_are_curated(self) -> None:
        voices = {preset.voice for preset in tts.VOICE_PRESETS}

        assert {
            "en-US-AriaNeural",
            "en-GB-SoniaNeural",
            "en-IN-PrabhatNeural",
            "en-IN-NeerjaNeural",
            "hi-IN-MadhurNeural",
        } <= voices
        assert {"en-US", "en-GB", "en-IN", "hi-IN", "sa-IN"} <= {
            preset.language for preset in tts.VOICE_PRESETS
        }

    def test_preset_ids_and_voices_are_unique(self) -> None:
        ids = [preset.id for preset in tts.VOICE_PRESETS]
        assert len(ids) == len(set(ids))
        assert len(tts.VOICE_PRESETS) >= 8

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
            return [chunk async for chunk in tts.stream_speech("Hello", "us-aria", "10%")]

        chunks = asyncio.run(collect())

        assert chunks == [b"ID3-first", b"second"]
        communicate = FakeCommunicate.instances[0]
        assert communicate.voice == "en-US-AriaNeural"
        assert communicate.rate == "+10%"

    def test_speak_endpoint_streams_mp3(self, monkeypatch: pytest.MonkeyPatch) -> None:
        async def fake_stream(text: str, voice_id: str, rate: str = "+0%") -> Any:
            assert text == "Namaste"
            assert voice_id == "hi-madhur"
            assert rate == "+0%"
            yield b"ID3-audio"

        monkeypatch.setattr(tts, "stream_speech", fake_stream)

        response = TestClient(app).post(
            "/api/tts/speak",
            json={"text": "Namaste", "voice_id": "hi-madhur", "rate": "+0%"},
        )

        assert response.status_code == 200
        assert response.headers["content-type"].startswith("audio/mpeg")
        assert response.headers["x-audio-format"] == tts.AUDIO_FORMAT
        assert response.content == b"ID3-audio"

    def test_speak_endpoint_rejects_unknown_voice(self) -> None:
        response = TestClient(app).post(
            "/api/tts/speak",
            json={"text": "Hello", "voice_id": "not-a-voice", "rate": "+0%"},
        )

        assert response.status_code == 422

    def test_speak_endpoint_rejects_invalid_rate(self) -> None:
        response = TestClient(app).post(
            "/api/tts/speak",
            json={"text": "Hello", "voice_id": "us-aria", "rate": "fast"},
        )

        assert response.status_code == 422

    def test_voices_endpoint_lists_presets(self) -> None:
        response = TestClient(app).get("/api/voices")

        assert response.status_code == 200
        body = response.json()
        assert any(voice["voice_id"] == "en-IN-NeerjaNeural" for voice in body)
        assert all(voice["engine"] == "edge-tts" for voice in body)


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
            lambda text, voice_id, rate="+0%": b"EDGE-FALLBACK",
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
