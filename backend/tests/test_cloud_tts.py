"""Tests for the optional Cloud Neural TTS proxy (``/api/tts``).

Covers the four guarantees required for the mobile-timeout fix on the backend
side: honest status when ``TTS_API_URL`` is unset, proxying valid requests to
an OpenAI-compatible endpoint, clean prompt ``503`` when the endpoint is
unconfigured/sleeping/timed out, and the bounded in-memory LRU cache.
"""

from __future__ import annotations

import time
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import get_settings
from app.main import app
from app.services import tts

# Minimal valid RIFF/WAVE header (enough for Content-Type sniffing).
WAV_BYTES = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"
MP3_BYTES = b"ID3\x04\x00\x00\x00\x00\x00\x00"


class FakeResponse:
    def __init__(
        self,
        status_code: int = 200,
        content: bytes = b"",
        headers: dict[str, str] | None = None,
        text: str = "",
    ) -> None:
        self.status_code = status_code
        self.content = content
        self.headers = headers or {}
        self.text = text


@pytest.fixture(autouse=True)
def isolated_cloud_tts(monkeypatch: pytest.MonkeyPatch):
    """Keep env + module caches isolated for every test in this module."""
    monkeypatch.delenv("TTS_API_URL", raising=False)
    monkeypatch.delenv("TTS_API_KEY", raising=False)
    monkeypatch.delenv("TTS_API_FORMAT", raising=False)
    monkeypatch.delenv("TTS_API_TIMEOUT", raising=False)
    monkeypatch.delenv("TTS_API_CONNECT_TIMEOUT", raising=False)
    tts.clear_cloud_tts_status_cache()
    tts.clear_cloud_tts_cache()
    get_settings.cache_clear()
    try:
        yield
    finally:
        get_settings.cache_clear()
        tts.clear_cloud_tts_status_cache()
        tts.clear_cloud_tts_cache()


def configure_cloud(
    monkeypatch: pytest.MonkeyPatch,
    url: str = "https://kokoro.example",
    **env: str,
) -> None:
    monkeypatch.setenv("TTS_API_URL", url)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    tts.clear_cloud_tts_status_cache()
    tts.clear_cloud_tts_cache()


class TestCloudStatus:
    def test_reports_unconfigured_when_url_unset(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def fail_probe(*_args: Any, **_kwargs: Any) -> Any:
            raise AssertionError("status must not probe when TTS_API_URL is unset")

        monkeypatch.setattr(tts.httpx, "get", fail_probe)

        with TestClient(app) as client:
            response = client.get("/api/tts/status")

        assert response.status_code == 200
        assert response.json() == {
            "configured": False,
            "reachable": False,
            "provider": "none",
            "voices": [],
        }
        assert response.headers["cache-control"] == "no-store"

    def test_reports_reachable_when_health_probe_succeeds(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_cloud(monkeypatch)
        calls: list[tuple[str, dict[str, str]]] = []

        def fake_get(url: str, headers: dict[str, str] | None = None, timeout: Any = None):
            calls.append((url, headers or {}))
            assert timeout is not None
            return FakeResponse(200, b'{"status":"ok"}', text='{"status":"ok"}')

        monkeypatch.setattr(tts.httpx, "get", fake_get)

        with TestClient(app) as client:
            response = client.get("/api/tts/status")

        assert response.status_code == 200
        body = response.json()
        assert body["configured"] is True
        assert body["reachable"] is True
        assert body["provider"] == "cloud_kokoro"
        assert "af_heart" in body["voices"]
        assert "bm_george" in body["voices"]
        assert calls and calls[0][0] == "https://kokoro.example/health"

    def test_reports_unreachable_on_timeout_within_probe_budget(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_cloud(monkeypatch)

        def fake_get(url: str, headers: Any = None, timeout: Any = None):
            raise httpx.ConnectTimeout("upstream sleeping")

        monkeypatch.setattr(tts.httpx, "get", fake_get)

        with TestClient(app) as client:
            started = time.monotonic()
            response = client.get("/api/tts/status")
            elapsed = time.monotonic() - started

        assert response.status_code == 200
        body = response.json()
        assert body["configured"] is True
        assert body["reachable"] is False
        assert body["provider"] == "cloud_kokoro"
        assert body["voices"] == []
        assert elapsed < 1.5

    def test_status_probe_is_cached_briefly(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_cloud(monkeypatch)
        probes = 0

        def fake_get(url: str, headers: Any = None, timeout: Any = None):
            nonlocal probes
            probes += 1
            return FakeResponse(200, b"ok")

        monkeypatch.setattr(tts.httpx, "get", fake_get)

        with TestClient(app) as client:
            first = client.get("/api/tts/status")
            second = client.get("/api/tts/status")

        assert first.status_code == second.status_code == 200
        assert probes == 1

    def test_probe_falls_back_to_models_when_health_404s(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_cloud(monkeypatch)
        paths: list[str] = []

        def fake_get(url: str, headers: Any = None, timeout: Any = None):
            paths.append(url)
            if url.endswith("/health"):
                return FakeResponse(404, text="not found")
            return FakeResponse(200, b'{"data":[]}')

        monkeypatch.setattr(tts.httpx, "get", fake_get)

        report = tts.cloud_tts_status(force=True)

        assert report["reachable"] is True
        assert paths == [
            "https://kokoro.example/health",
            "https://kokoro.example/v1/models",
        ]


class TestCloudEndpointResolution:
    @pytest.mark.parametrize(
        ("raw", "speech"),
        [
            ("https://space.hf.space", "https://space.hf.space/v1/audio/speech"),
            ("https://space.hf.space/", "https://space.hf.space/v1/audio/speech"),
            ("https://space.hf.space/v1", "https://space.hf.space/v1/audio/speech"),
            (
                "https://space.hf.space/v1/audio/speech",
                "https://space.hf.space/v1/audio/speech",
            ),
            (
                "https://space.hf.space/api/v1/audio/speech",
                "https://space.hf.space/api/v1/audio/speech",
            ),
        ],
    )
    def test_accepts_base_or_full_url_without_doubling(
        self, raw: str, speech: str
    ) -> None:
        endpoint = tts.resolve_cloud_tts_endpoint(raw)
        assert endpoint is not None
        assert endpoint.speech_url == speech

    def test_unset_url_resolves_to_none(self) -> None:
        assert tts.resolve_cloud_tts_endpoint("") is None
        assert tts.resolve_cloud_tts_endpoint("   ") is None
        assert tts.resolve_cloud_tts_endpoint(None) is None


class TestCloudSynthesis:
    def test_unconfigured_returns_503_promptly(self) -> None:
        with TestClient(app) as client:
            started = time.monotonic()
            response = client.post(
                "/api/tts",
                json={"text": "Hello there.", "voice_id": "us-ava", "speed": 1.0},
            )
            elapsed = time.monotonic() - started

        assert response.status_code == 503
        assert "TTS_API_URL" in response.json()["detail"]
        assert elapsed < 1.0

    def test_proxies_valid_request_with_mapped_voice(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_cloud(monkeypatch, TTS_API_KEY="secret-token")
        requests: list[dict[str, Any]] = []

        def fake_post(
            url: str,
            *,
            headers: dict[str, str],
            json: dict[str, Any],
            timeout: Any,
        ) -> FakeResponse:
            requests.append(
                {"url": url, "headers": headers, "json": json, "timeout": timeout}
            )
            return FakeResponse(200, WAV_BYTES, headers={"content-type": "audio/wav"})

        monkeypatch.setattr(tts.httpx, "post", fake_post)

        with TestClient(app) as client:
            response = client.post(
                "/api/tts",
                json={
                    "text": "  Hello there.  ",
                    "voice_id": "uk-arthur",
                    "speed": 1.25,
                },
            )

        assert response.status_code == 200
        assert response.content == WAV_BYTES
        assert response.headers["content-type"].startswith("audio/wav")
        assert response.headers["cache-control"] == "private, max-age=86400"

        assert len(requests) == 1
        request = requests[0]
        assert request["url"] == "https://kokoro.example/v1/audio/speech"
        assert request["headers"]["Authorization"] == "Bearer secret-token"
        assert request["json"] == {
            "model": "kokoro",
            "input": "Hello there.",
            "voice": "bm_george",
            "response_format": "mp3",
            "speed": 1.25,
        }
        # Short connect timeout so sleeping Spaces fail fast.
        assert request["timeout"].connect == 4.0
        assert request["timeout"].read == 12.0

    def test_accepts_raw_kokoro_voice_id(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_cloud(monkeypatch)
        seen: list[dict[str, Any]] = []

        def fake_post(url: str, *, headers: Any, json: dict[str, Any], timeout: Any):
            seen.append(json)
            return FakeResponse(200, MP3_BYTES)

        monkeypatch.setattr(tts.httpx, "post", fake_post)

        with TestClient(app) as client:
            response = client.post(
                "/api/tts",
                json={"text": "Raw voice id.", "voice_id": "bf_emma", "speed": 1.0},
            )

        assert response.status_code == 200
        assert response.headers["content-type"].startswith("audio/mpeg")
        assert seen[0]["voice"] == "bf_emma"

    def test_timeout_returns_503_promptly(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_cloud(monkeypatch)

        def fake_post(url: str, *, headers: Any, json: Any, timeout: Any):
            assert timeout.connect <= 4.0
            raise httpx.ConnectTimeout("connect timed out")

        monkeypatch.setattr(tts.httpx, "post", fake_post)

        with TestClient(app) as client:
            started = time.monotonic()
            response = client.post(
                "/api/tts",
                json={"text": "Hello.", "voice_id": "us-ava", "speed": 1.0},
            )
            elapsed = time.monotonic() - started

        assert response.status_code == 503
        assert "timed out" in response.json()["detail"].lower()
        assert elapsed < 1.0

    def test_upstream_503_returns_503(self, monkeypatch: pytest.MonkeyPatch) -> None:
        configure_cloud(monkeypatch)
        monkeypatch.setattr(
            tts.httpx,
            "post",
            lambda *args, **kwargs: FakeResponse(503, text="sleeping"),
        )

        with TestClient(app) as client:
            response = client.post(
                "/api/tts",
                json={"text": "Hello.", "voice_id": "us-ava", "speed": 1.0},
            )

        assert response.status_code == 503
        assert "503" in response.json()["detail"]

    def test_retries_wav_when_upstream_rejects_mp3(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_cloud(monkeypatch)
        formats: list[str] = []

        def fake_post(url: str, *, headers: Any, json: dict[str, Any], timeout: Any):
            formats.append(json["response_format"])
            if json["response_format"] == "mp3":
                return FakeResponse(400, text="unsupported response_format")
            return FakeResponse(200, WAV_BYTES, headers={"content-type": "audio/wav"})

        monkeypatch.setattr(tts.httpx, "post", fake_post)

        with TestClient(app) as client:
            response = client.post(
                "/api/tts",
                json={"text": "Hello.", "voice_id": "us-ava", "speed": 1.0},
            )

        assert response.status_code == 200
        assert response.content == WAV_BYTES
        assert response.headers["content-type"].startswith("audio/wav")
        assert formats == ["mp3", "wav"]

    def test_caches_identical_requests_and_varies_by_voice_and_speed(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_cloud(monkeypatch)
        calls: list[dict[str, Any]] = []

        def fake_post(url: str, *, headers: Any, json: dict[str, Any], timeout: Any):
            calls.append(json)
            return FakeResponse(200, WAV_BYTES, headers={"content-type": "audio/wav"})

        monkeypatch.setattr(tts.httpx, "post", fake_post)

        with TestClient(app) as client:
            first = client.post(
                "/api/tts",
                json={"text": "Cached sentence.", "voice_id": "us-ava", "speed": 1.0},
            )
            second = client.post(
                "/api/tts",
                json={"text": "Cached sentence.", "voice_id": "us-ava", "speed": 1.0},
            )
            different_voice = client.post(
                "/api/tts",
                json={"text": "Cached sentence.", "voice_id": "us-maya", "speed": 1.0},
            )
            different_speed = client.post(
                "/api/tts",
                json={"text": "Cached sentence.", "voice_id": "us-ava", "speed": 1.1},
            )

        assert first.status_code == second.status_code == 200
        assert first.content == second.content == WAV_BYTES
        assert different_voice.status_code == different_speed.status_code == 200
        assert len(calls) == 3
        assert [call["voice"] for call in calls] == ["af_heart", "af_bella", "af_heart"]
        assert [call["speed"] for call in calls] == [1.0, 1.0, 1.1]

    def test_audio_cache_is_bounded(self, monkeypatch: pytest.MonkeyPatch) -> None:
        configure_cloud(monkeypatch)
        monkeypatch.setattr(tts, "CLOUD_TTS_CACHE_MAX_ENTRIES", 2)
        monkeypatch.setattr(
            tts.httpx,
            "post",
            lambda *args, **kwargs: FakeResponse(
                200, WAV_BYTES, headers={"content-type": "audio/wav"}
            ),
        )

        for text in ("One.", "Two.", "Three."):
            audio, _ = tts.synthesize_cloud_tts(text, "us-ava", 1.0)
            assert audio == WAV_BYTES

        assert len(tts._cloud_tts_cache) == 2

    def test_validation_errors_return_422(self) -> None:
        with TestClient(app) as client:
            blank = client.post(
                "/api/tts",
                json={"text": "   ", "voice_id": "us-ava", "speed": 1.0},
            )
            unknown_voice = client.post(
                "/api/tts",
                json={"text": "Hello.", "voice_id": "not-a-voice", "speed": 1.0},
            )
            device_only = client.post(
                "/api/tts",
                json={"text": "Hello.", "voice_id": "in-veda", "speed": 1.0},
            )
            oversized = client.post(
                "/api/tts",
                json={
                    "text": "x" * (tts.MAX_TEXT_CHARS + 1),
                    "voice_id": "us-ava",
                    "speed": 1.0,
                },
            )

        assert blank.status_code == 422
        assert unknown_voice.status_code == 422
        assert device_only.status_code == 422
        assert "device-only" in device_only.json()["detail"]
        assert oversized.status_code == 422

    def test_preset_to_kokoro_voice_mapping(self) -> None:
        expected = {
            "us-ava": "af_heart",
            "us-maya": "af_bella",
            "uk-isla": "bf_emma",
            "uk-arthur": "bm_george",
            "jp-hikari": "jf_alpha",
            "jp-kumo": "jm_kumo",
            "cn-ling": "zf_xiaoxiao",
            "cn-wei": "zm_yunxi",
            "in-tara": "hf_alpha",
            "in-arjun": "hm_omega",
            "fr-celeste": "ff_siwis",
            "es-luna": "ef_dora",
            "es-mateo": "em_alex",
        }
        for preset_id, kokoro_voice in expected.items():
            assert tts.resolve_cloud_tts_voice(preset_id) == kokoro_voice

    def test_speed_is_clamped(self) -> None:
        assert tts.normalize_cloud_tts_speed(9.0) == 2.0
        assert tts.normalize_cloud_tts_speed(0.1) == 0.5
        assert tts.normalize_cloud_tts_speed(float("nan")) == 1.0
        assert tts.normalize_cloud_tts_speed(None) == 1.0
