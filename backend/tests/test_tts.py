"""Tests for the copyright-clean voice catalog and zero-shot cloning.

Neural synthesis runs client-side (Apache-2.0 Kokoro-82M + Web Speech), so
these tests cover the served catalog, its licensing metadata, request
validation, and the optional cloning Space — and guard against the removal of
the old scraped edge-tts pipeline.
"""

from __future__ import annotations

import uuid
import wave
from io import BytesIO
from types import SimpleNamespace
from typing import Any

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
# Catalog
# ---------------------------------------------------------------------------
# Microsoft Edge neural voice names and the Marvel "Jarvis" persona were
# removed with the scraped edge-tts pipeline; none may reappear.
FORBIDDEN_VOICE_NAMES = (
    "aria",
    "guy",
    "ryan",
    "thomas",
    "sonia",
    "libby",
    "prabhat",
    "neerja",
    "madhur",
    "swara",
    "nanami",
    "keita",
    "yunxi",
    "xiaoxiao",
    "yunjhe",
    "xiaobei",
    "wanlung",
    "hiumaan",
    "hiugaai",
    "jarvis",
    "edge",
    "neural",
)

# Kokoro-82M voice ids shipped by the Apache-2.0 model (hexgrad/Kokoro-82M).
KNOWN_KOKORO_VOICES = {
    "af_heart",
    "af_bella",
    "am_michael",
    "am_fenrir",
    "bf_emma",
    "bf_isabella",
    "bm_george",
    "jf_alpha",
    "jm_kumo",
    "zf_xiaoxiao",
    "zm_yunxi",
    "hf_beta",
    "hm_psi",
    "ff_siwis",
    "ef_dora",
    "em_alex",
}


class TestVoicePresets:
    def test_catalog_covers_every_required_language(self) -> None:
        categories = {preset.category for preset in tts.list_presets()}
        for category in (
            "American English",
            "British English",
            "Japanese",
            "Mandarin Chinese",
            "Hindi",
            "French",
            "Spanish",
        ):
            assert category in categories

    def test_kokoro_presets_reference_real_apache_voices(self) -> None:
        kokoro = [p for p in tts.list_presets() if p.engine == "kokoro"]
        assert kokoro, "expected in-browser Kokoro presets"
        for preset in kokoro:
            assert preset.voice in KNOWN_KOKORO_VOICES
            assert preset.license == "Apache-2.0"

    def test_device_presets_are_locale_based(self) -> None:
        device = [p for p in tts.list_presets() if p.engine == "web-speech"]
        assert device
        locales = {preset.language for preset in device}
        # The fallback catalog must cover the extra Web Speech locales.
        assert {"en-IN", "zh-HK"} <= locales
        for preset in device:
            assert preset.license == "On-device"
            assert preset.web_speech_locales

    def test_no_trademarked_voice_names_survive(self) -> None:
        # User-facing preset names/descriptions must be original Shaberu
        # creations. Kokoro voice ids (``preset.voice``) are the Apache-2.0
        # model's own public voice table and are checked separately above.
        for preset in tts.list_presets():
            haystack = f"{preset.name} {preset.description}".lower()
            for forbidden in FORBIDDEN_VOICE_NAMES:
                assert forbidden not in haystack, (
                    f"preset {preset.id} mentions removed voice '{forbidden}'"
                )

    def test_preset_ids_are_unique(self) -> None:
        ids = [preset.id for preset in tts.list_presets()]
        assert len(ids) == len(set(ids))

    def test_every_preset_has_a_style_badge(self) -> None:
        for preset in tts.list_presets():
            assert preset.style.strip()

    def test_find_preset_resolves_ids(self) -> None:
        preset = tts.find_preset("us-ava")
        assert preset is not None
        assert preset.voice == "af_heart"
        assert tts.find_preset("does-not-exist") is None


class TestVoicesEndpoint:
    def test_lists_grouped_catalog_with_license_metadata(self) -> None:
        with TestClient(app) as client:
            response = client.get("/api/voices")

        assert response.status_code == 200
        body = response.json()
        assert body
        engines = {voice["engine"] for voice in body}
        assert engines <= {"kokoro", "web-speech"}
        for voice in body:
            assert voice["license"]
            assert voice["style"]
            assert voice["category"]

        ava = next(voice for voice in body if voice["id"] == "us-ava")
        assert ava["voice_id"] == "af_heart"
        assert ava["engine"] == "kokoro"
        assert ava["license"] == "Apache-2.0"

    def test_scraped_tts_endpoints_are_gone(self) -> None:
        with TestClient(app) as client:
            speak = client.post(
                "/api/tts/speak",
                json={"text": "Hello", "voice_id": "us-ava"},
            )
            timed = client.post(
                "/api/tts/speak/timed",
                json={"text": "Hello", "voice_id": "us-ava"},
            )

        assert speak.status_code == 404
        assert timed.status_code == 404


class TestParameters:
    @pytest.mark.parametrize("text", ["", "   ", "\n\t "])
    def test_rejects_blank_text(self, text: str) -> None:
        with pytest.raises(TTSError, match="non-empty"):
            tts.validate_text(text)

    def test_rejects_oversized_text(self) -> None:
        with pytest.raises(TTSError, match="5000"):
            tts.validate_text("x" * (tts.MAX_TEXT_CHARS + 1))

    def test_strips_surrounding_whitespace(self) -> None:
        assert tts.validate_text("  Hello  ") == "Hello"


class TestVoiceCloning:
    def test_stores_sample_preview_and_profile(
        self, service: VoiceCloneService, db: FakeSupabase
    ) -> None:
        result = service.create_voice(
            name="Sage",
            audio=make_wav(15),
            filename="sage.wav",
            language="en",
        )

        assert result["name"] == "Sage"
        assert result["engine"] == "gradio-space"
        assert result["sample_url"].startswith(
            "https://storage.test/voice-samples/samples/"
        )
        assert result["preview_url"].endswith(".mp3")
        assert "used_fallback" not in result
        assert len(db.profiles) == 1
        assert db.profiles[0]["reference_audio_url"] == result["sample_url"]
        assert db.storage.created == [{"public": True}]

        uploads = db.storage.bucket.uploads
        assert any(path.endswith(".wav") for path in uploads)
        assert b"SPACE-PREVIEW" in uploads.values()

    def test_space_failure_raises_without_scraped_fallback(
        self, db: FakeSupabase
    ) -> None:
        def broken_space(text: str, path: Any, language: str) -> bytes:
            raise RuntimeError("Space is busy")

        service = VoiceCloneService(client=db, space_synthesizer=broken_space, timeout=5)

        with pytest.raises(TTSError, match="could not generate a preview"):
            service.create_voice(name="Sage", audio=make_wav(12), filename="sage.mp3")

    def test_space_configuration_errors_propagate_cleanly(
        self, db: FakeSupabase
    ) -> None:
        def unconfigured_space(text: str, path: Any, language: str) -> bytes:
            raise TTSError("HF_VOICE_SPACE is not configured.")

        service = VoiceCloneService(
            client=db, space_synthesizer=unconfigured_space, timeout=5
        )

        with pytest.raises(TTSError, match="not configured"):
            service.create_voice(name="Sage", audio=make_wav(12), filename="sage.wav")

    @pytest.mark.parametrize("seconds", [5.0, 31.0])
    def test_rejects_clips_outside_duration(
        self, service: VoiceCloneService, seconds: float
    ) -> None:
        with pytest.raises(TTSError, match="between"):
            service.create_voice(name="Short", audio=make_wav(seconds), filename="clip.wav")

    def test_rejects_unsupported_extension(self, service: VoiceCloneService) -> None:
        with pytest.raises(TTSError, match=".wav or .mp3"):
            service.create_voice(name="Sage", audio=b"data", filename="clip.ogg")

    def test_rejects_empty_or_corrupt_audio(self, service: VoiceCloneService) -> None:
        with pytest.raises(TTSError):
            service.create_voice(name="Sage", audio=b"not audio", filename="clip.wav")

    def test_requires_name(self, service: VoiceCloneService) -> None:
        with pytest.raises(TTSError, match="name"):
            service.create_voice(name="   ", audio=make_wav(15), filename="clip.wav")

    def test_clone_endpoint_returns_profile(self, client: TestClient) -> None:
        response = client.post(
            "/api/voices/clone",
            data={"name": "Sage", "language": "en"},
            files={"file": ("sage.wav", make_wav(15), "audio/wav")},
        )

        assert response.status_code == 201
        body = response.json()
        assert body["name"] == "Sage"
        assert body["engine"] == "gradio-space"
        assert body["sample_url"]
        assert body["preview_url"]
        assert "used_fallback" not in body

    def test_clone_endpoint_rejects_short_clip(self, client: TestClient) -> None:
        response = client.post(
            "/api/voices/clone",
            data={"name": "Sage"},
            files={"file": ("sage.wav", make_wav(3), "audio/wav")},
        )

        assert response.status_code == 422
        assert "between" in response.json()["detail"]
