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
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import get_settings
from app.main import app
from app.services import tts
from app.services.tts import TTSError, VoiceCloneService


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
        self.removed: list[str] = []

    def upload(self, path: str, data: bytes, file_options: dict[str, str] | None = None) -> None:
        self.uploads[path] = data

    def get_public_url(self, path: str) -> str:
        return f"https://storage.test/voice-samples/{path}"

    def remove(self, paths: list[str]) -> None:
        self.removed.extend(paths)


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
    """Minimal chainable stand-in for the supabase-py query builder.

    Supports the insert/select/delete + ``eq`` chains the clone service uses,
    so list/delete can be exercised without a database.
    """

    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows
        self.pending: dict[str, Any] | None = None
        self._operation: str | None = None
        self._filters: list[tuple[str, Any]] = []

    def insert(self, row: dict[str, Any]) -> FakeTable:
        self.pending = dict(row)
        self._operation = "insert"
        return self

    def select(self, _columns: str | None = None) -> FakeTable:
        self._operation = "select"
        return self

    def delete(self) -> FakeTable:
        self._operation = "delete"
        return self

    def eq(self, column: str, value: Any) -> FakeTable:
        self._filters.append((column, value))
        return self

    def _matches(self, row: dict[str, Any]) -> bool:
        return all(row.get(column) == value for column, value in self._filters)

    def execute(self) -> SimpleNamespace:
        if self._operation == "select":
            return SimpleNamespace(
                data=[dict(row) for row in self.rows if self._matches(row)]
            )
        if self._operation == "delete":
            self.rows[:] = [row for row in self.rows if not self._matches(row)]
            return SimpleNamespace(data=[])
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

# Every real voice id shipped by `onnx-community/Kokoro-82M-v1.0-ONNX`
# (hexgrad/Kokoro-82M, Apache-2.0). Keep in sync with
# `frontend/lib/voices.ts` (`KOKORO_MODEL_VOICES`).
KNOWN_KOKORO_VOICES = {
    # American English
    "af_alloy",
    "af_aoede",
    "af_bella",
    "af_heart",
    "af_jessica",
    "af_kore",
    "af_nicole",
    "af_nova",
    "af_river",
    "af_sarah",
    "af_sky",
    "am_adam",
    "am_echo",
    "am_eric",
    "am_fenrir",
    "am_liam",
    "am_michael",
    "am_onyx",
    "am_puck",
    "am_santa",
    # British English
    "bf_alice",
    "bf_emma",
    "bf_isabella",
    "bf_lily",
    "bm_daniel",
    "bm_fable",
    "bm_george",
    "bm_lewis",
    # Spanish
    "ef_dora",
    "em_alex",
    "em_santa",
    # French
    "ff_siwis",
    # Hindi
    "hf_alpha",
    "hf_beta",
    "hm_omega",
    "hm_psi",
    # Italian
    "if_sara",
    "im_nicola",
    # Japanese
    "jf_alpha",
    "jf_gongitsune",
    "jf_nezumi",
    "jf_tebukuro",
    "jm_kumo",
    # Brazilian Portuguese
    "pf_dora",
    "pm_alex",
    "pm_santa",
    # Mandarin Chinese
    "zf_xiaobei",
    "zf_xiaoni",
    "zf_xiaoxiao",
    "zf_xiaoyi",
    "zm_yunjian",
    "zm_yunxi",
    "zm_yunxia",
    "zm_yunyang",
}

BACKEND_ROOT = Path(__file__).resolve().parents[1]
APP_ROOT = BACKEND_ROOT / "app"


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
        assert tts.KOKORO_MODEL_VOICES == frozenset(KNOWN_KOKORO_VOICES)
        kokoro = [p for p in tts.list_presets() if p.engine == "kokoro"]
        assert kokoro, "expected in-browser Kokoro presets"
        for preset in kokoro:
            assert preset.voice in KNOWN_KOKORO_VOICES
            assert preset.license == "Apache-2.0"
            assert preset.kokoro_support == "full"

    def test_kokoro_presets_map_one_to_one_with_matching_gender(self) -> None:
        kokoro = [p for p in tts.list_presets() if p.engine == "kokoro"]
        voices = [preset.voice for preset in kokoro]
        assert len(voices) == len(set(voices)), "duplicate Kokoro voice mapping"

        for preset in kokoro:
            derived = "Female" if preset.voice[1] == "f" else "Male"
            assert preset.gender == derived, (
                f"{preset.id} declares {preset.gender} but {preset.voice} is {derived}"
            )
            assert tts.kokoro_voice_gender(preset.voice) == derived
            assert preset.gender in {"Female", "Male"}

        by_id = {preset.id: preset for preset in kokoro}
        assert by_id["in-tara"].voice == "hf_alpha"
        assert by_id["in-arjun"].voice == "hm_omega"
        assert by_id["jp-hikari"].voice == "jf_alpha"
        assert by_id["jp-kumo"].voice == "jm_kumo"
        assert by_id["cn-ling"].voice == "zf_xiaoxiao"
        assert by_id["cn-wei"].voice == "zm_yunxi"
        assert by_id["fr-celeste"].voice == "ff_siwis"
        assert by_id["es-luna"].voice == "ef_dora"
        assert by_id["es-mateo"].voice == "em_alex"

    def test_kokoro_gender_helper_is_strict(self) -> None:
        assert tts.kokoro_voice_gender("af_heart") == "Female"
        assert tts.kokoro_voice_gender("am_michael") == "Male"
        assert tts.kokoro_voice_gender("hf_alpha") == "Female"
        assert tts.kokoro_voice_gender("hm_omega") == "Male"
        assert tts.kokoro_voice_gender("ef_dora") == "Female"
        assert tts.kokoro_voice_gender("em_alex") == "Male"
        # Unknown ids never fall back to a default gender.
        with pytest.raises(TTSError):
            tts.kokoro_voice_gender("female")
        with pytest.raises(TTSError):
            tts.kokoro_voice_gender("zz_unknown")

    def test_device_presets_are_locale_based(self) -> None:
        device = [p for p in tts.list_presets() if p.engine == "web-speech"]
        assert device
        locales = {preset.language for preset in device}
        # The fallback catalog must cover the extra Web Speech locales.
        assert {"en-IN", "zh-HK"} <= locales
        for preset in device:
            assert preset.license == "On-device"
            assert preset.kokoro_support == "device"
            assert preset.web_speech_locales

    def test_removed_edge_tts_dependency_and_endpoints_stay_gone(self) -> None:
        requirements = (BACKEND_ROOT / "requirements.txt").read_text(encoding="utf-8").lower()
        assert "edge-tts" not in requirements
        assert "edge_tts" not in requirements

        for source_path in APP_ROOT.rglob("*.py"):
            source = source_path.read_text(encoding="utf-8").lower()
            assert "edge_tts" not in source
            assert "edge-tts" not in source
            assert "/api/tts/speak" not in source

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
        assert ava["kokoro_support"] == "full"

        tara = next(voice for voice in body if voice["id"] == "in-tara")
        assert tara["voice_id"] == "hf_alpha"
        assert tara["kokoro_support"] == "full"
        arjun = next(voice for voice in body if voice["id"] == "in-arjun")
        assert arjun["voice_id"] == "hm_omega"
        assert arjun["kokoro_support"] == "full"

        for voice in body:
            if voice["engine"] == "kokoro":
                assert voice["kokoro_support"] == "full"
                assert voice["license"] == "Apache-2.0"
            else:
                assert voice["kokoro_support"] == "device"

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
        with pytest.raises(TTSError, match=r"\.wav, \.mp3, or \.m4a"):
            service.create_voice(name="Sage", audio=b"data", filename="clip.ogg")

    def test_accepts_m4a_reference(self) -> None:
        # M4A/AAC is the default phone recording format. mutagen sniffs the
        # container from the bytes, so a valid clip named .m4a passes both the
        # suffix gate and the duration check.
        assert ".m4a" in tts.CLIP_SUFFIXES
        tts.validate_reference(make_wav(15), "reference.m4a")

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


class TestCloneStatus:
    """`GET /api/voices/clone/status` must be honest — never fake a Space."""

    def test_reports_unconfigured_when_space_env_missing(self, monkeypatch) -> None:
        monkeypatch.delenv("HF_VOICE_SPACE", raising=False)
        get_settings.cache_clear()
        try:
            with TestClient(app) as client:
                response = client.get("/api/voices/clone/status")
        finally:
            get_settings.cache_clear()

        assert response.status_code == 200
        body = response.json()
        assert body["configured"] is False
        assert body["space"] is None
        # The message must name the exact env var so the UI can explain itself.
        assert "HF_VOICE_SPACE" in body["message"]
        assert "not configured" in body["message"].lower()

    def test_reports_configured_when_space_env_set(self, monkeypatch) -> None:
        monkeypatch.setenv("HF_VOICE_SPACE", "owner/my-voice-space")
        get_settings.cache_clear()
        try:
            with TestClient(app) as client:
                response = client.get("/api/voices/clone/status")
        finally:
            get_settings.cache_clear()

        assert response.status_code == 200
        body = response.json()
        assert body["configured"] is True
        assert body["space"] == "owner/my-voice-space"


class TestClonedVoiceManagement:
    """Stored clones can be listed, auditioned (sample_url), and deleted."""

    def test_lists_stored_clones(self, service: VoiceCloneService) -> None:
        service.create_voice(
            name="Sage", audio=make_wav(15), filename="sage.wav", language="en"
        )
        rows = service.list_cloned_voices()
        assert len(rows) == 1
        assert rows[0]["name"] == "Sage"
        assert rows[0]["language"] == "en"
        assert rows[0]["sample_url"]

    def test_deletes_stored_clone(self, service: VoiceCloneService, db) -> None:
        service.create_voice(
            name="Sage", audio=make_wav(15), filename="sage.wav", language="en"
        )
        voice_id = db.profiles[0]["id"]
        service.delete_cloned_voice(voice_id)
        assert db.profiles == []

    def test_delete_missing_clone_raises(self, service: VoiceCloneService) -> None:
        with pytest.raises(TTSError, match="does not exist"):
            service.delete_cloned_voice("missing-id")

    def test_list_endpoint(
        self, client: TestClient, service: VoiceCloneService
    ) -> None:
        service.create_voice(
            name="Sage", audio=make_wav(15), filename="sage.wav", language="en"
        )
        response = client.get("/api/voices/clone")
        assert response.status_code == 200
        body = response.json()
        assert len(body) == 1
        assert body[0]["name"] == "Sage"

    def test_delete_endpoint(
        self, client: TestClient, service: VoiceCloneService, db
    ) -> None:
        service.create_voice(
            name="Sage", audio=make_wav(15), filename="sage.wav", language="en"
        )
        voice_id = db.profiles[0]["id"]
        response = client.delete(f"/api/voices/clone/{voice_id}")
        assert response.status_code == 200
        assert response.json() == {"deleted": True, "id": voice_id}
        assert db.profiles == []

    def test_delete_missing_clone_endpoint_returns_404(self, client: TestClient) -> None:
        response = client.delete("/api/voices/clone/does-not-exist")
        assert response.status_code == 404
