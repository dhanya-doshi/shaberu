"""Tests for the Batch 17 chapter-prep endpoints (``/api/tts/cloud-prep``).

Guarantees:
- the status report is honest and side-effect-free (never probes the worker),
- a clean 503 while the worker is unset keeps the frontend's local fallback
  instant,
- a configured worker is queued through with a bounded proxy call, and
- worker rejections / network failures map to honest error codes.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import get_settings
from app.main import app
from app.services import tts

client = TestClient(app)


@pytest.fixture(autouse=True)
def isolated_cloud_prep(monkeypatch: pytest.MonkeyPatch):
    """Keep the prep worker env + settings cache isolated per test."""
    monkeypatch.delenv("CLOUD_PREP_WORKER_URL", raising=False)
    get_settings.cache_clear()
    try:
        yield
    finally:
        get_settings.cache_clear()


def configure_worker(monkeypatch: pytest.MonkeyPatch, url: str = "https://prep.example") -> None:
    monkeypatch.setenv("CLOUD_PREP_WORKER_URL", url)
    get_settings.cache_clear()


class TestCloudPrepStatus:
    def test_reports_unconfigured_without_probing(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def fail_call(*_args: Any, **_kwargs: Any) -> Any:
            raise AssertionError("status must never call the worker")

        monkeypatch.setattr(tts.httpx, "post", fail_call)
        response = client.get("/api/tts/cloud-prep/status")
        assert response.status_code == 200
        body = response.json()
        assert body["configured"] is False
        assert body["provider"] == "none"
        assert "CLOUD_PREP_WORKER_URL" in body["message"]

    def test_reports_configured_when_worker_url_set(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_worker(monkeypatch)
        response = client.get("/api/tts/cloud-prep/status")
        assert response.status_code == 200
        body = response.json()
        assert body["configured"] is True
        assert body["provider"] == "azure_kokoro"


class TestCloudPrepQueue:
    def test_clean_503_when_worker_unset(self) -> None:
        response = client.post(
            "/api/tts/cloud-prep",
            json={"document_id": "doc-1", "from_page": 1, "to_page": 3},
        )
        assert response.status_code == 503
        assert "local preparation" in response.json()["detail"].lower()

    def test_queues_through_configured_worker(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_worker(monkeypatch, "https://prep.example")
        captured: dict[str, Any] = {}

        class FakeResponse:
            status_code = 202

        def fake_post(url: str, **kwargs: Any) -> FakeResponse:
            captured["url"] = url
            captured["json"] = kwargs.get("json")
            return FakeResponse()

        monkeypatch.setattr(tts.httpx, "post", fake_post)
        response = client.post(
            "/api/tts/cloud-prep",
            json={"document_id": "doc-1", "from_page": 2, "to_page": 5},
        )
        assert response.status_code == 200
        body = response.json()
        assert body["queued"] is True
        assert body["document_id"] == "doc-1"
        assert captured["url"] == "https://prep.example/prep"
        assert captured["json"] == {
            "document_id": "doc-1",
            "from_page": 2,
            "to_page": 5,
        }

    def test_worker_rejection_maps_to_422(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_worker(monkeypatch)

        class FakeResponse:
            status_code = 500

        monkeypatch.setattr(
            tts.httpx, "post", lambda *_a, **_k: FakeResponse()
        )
        response = client.post(
            "/api/tts/cloud-prep",
            json={"document_id": "doc-1", "from_page": 1, "to_page": 1},
        )
        assert response.status_code == 422

    def test_network_failure_maps_to_503(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        configure_worker(monkeypatch)

        def boom(*_args: Any, **_kwargs: Any) -> Any:
            raise OSError("network down")

        monkeypatch.setattr(tts.httpx, "post", boom)
        response = client.post(
            "/api/tts/cloud-prep",
            json={"document_id": "doc-1", "from_page": 1, "to_page": 2},
        )
        assert response.status_code == 503