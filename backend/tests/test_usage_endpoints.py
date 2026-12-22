"""API tests for usage analytics endpoints."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.routers import documents as documents_router
from app.services import memory
from app.services.memory import MemoryService


@pytest.fixture
def usage_client(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setattr(
        memory,
        "get_settings",
        lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
    )
    service = MemoryService()
    monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
    app.dependency_overrides[memory.get_memory_service] = lambda: service
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.pop(memory.get_memory_service, None)


def _guest_headers() -> dict[str, str]:
    return {"X-Guest-Id": str(uuid.uuid4())}


def _create_document(
    client: TestClient, headers: dict[str, str], title: str, text: str
) -> str:
    response = client.post(
        "/api/documents/text",
        json={"title": title, "text": text},
        headers=headers,
    )
    assert response.status_code == 201
    document_id = response.json()["document_id"]
    assert document_id
    return str(document_id)


def test_record_usage_session_and_fetch_book_stats(usage_client: TestClient) -> None:
    headers = _guest_headers()
    document_id = _create_document(
        usage_client, headers, "Tracked Book", "alpha beta gamma delta"
    )

    created = usage_client.post(
        "/api/usage/sessions",
        json={
            "document_id": document_id,
            "mode": "active",
            "seconds": 15,
            "words_processed": 50,
        },
        headers=headers,
    )

    assert created.status_code == 201
    body = created.json()
    assert body["document_id"] == document_id
    assert body["mode"] == "active"
    assert body["seconds"] == 15
    assert body["words_processed"] == 50
    assert body["id"]
    assert body["recorded_at"]

    passive = usage_client.post(
        "/api/usage/sessions",
        json={
            "document_id": document_id,
            "mode": "passive",
            "seconds": 10,
            "words_processed": 5,
        },
        headers=headers,
    )
    assert passive.status_code == 201

    stats = usage_client.get(
        f"/api/usage/books/{document_id}", headers=headers
    )

    assert stats.status_code == 200
    assert stats.json() == {
        "document_id": document_id,
        "title": "Tracked Book",
        "active_seconds": 15.0,
        "passive_seconds": 10.0,
        "total_seconds": 25.0,
        "active_words": 50.0,
        "passive_words": 5.0,
    }


def test_dashboard_and_statistics_endpoints(usage_client: TestClient) -> None:
    headers = _guest_headers()
    document_id = _create_document(
        usage_client, headers, "Dashboard Book", "alpha beta gamma"
    )

    recorded = usage_client.post(
        "/api/usage/sessions",
        json={
            "document_id": document_id,
            "mode": "active",
            "seconds": 15,
            "words_processed": 50,
        },
        headers=headers,
    )
    assert recorded.status_code == 201

    dashboard = usage_client.get(
        "/api/usage/dashboard?tz_offset_minutes=0", headers=headers
    )

    assert dashboard.status_code == 200
    dashboard_body = dashboard.json()
    assert dashboard_body["today_input"]["today"] == {
        "documents": 1,
        "words": 3,
    }
    assert dashboard_body["today_input"]["previous"] == {
        "documents": 0,
        "words": 0,
    }
    assert dashboard_body["highlight_of_week"] == {
        "document_id": document_id,
        "title": "Dashboard Book",
        "total_seconds": 15,
        "active_seconds": 15,
        "passive_seconds": 0,
    }

    statistics = usage_client.get("/api/usage/statistics", headers=headers)

    assert statistics.status_code == 200
    stats_body = statistics.json()
    assert stats_body["daily"]["active_seconds"] == 15.0
    assert stats_body["daily"]["total_seconds"] == 15.0
    assert stats_body["weekly"]["active_seconds"] == pytest.approx(15 / 7, abs=0.01)
    assert stats_body["monthly"]["active_seconds"] == 15.0
    assert stats_body["yearly"]["active_seconds"] == 15.0
    assert stats_body["books"][0]["document_id"] == document_id
    assert stats_body["books"][0]["title"] == "Dashboard Book"
    assert stats_body["books"][0]["active_seconds"] == 15.0
    assert stats_body["books"][0]["passive_seconds"] == 0.0


def test_usage_session_validation_and_ownership(usage_client: TestClient) -> None:
    owner_headers = _guest_headers()
    other_headers = _guest_headers()
    document_id = _create_document(
        usage_client, owner_headers, "Private Book", "private words"
    )

    forbidden = usage_client.post(
        "/api/usage/sessions",
        json={
            "document_id": document_id,
            "mode": "active",
            "seconds": 15,
            "words_processed": 50,
        },
        headers=other_headers,
    )
    assert forbidden.status_code == 404

    unknown = usage_client.post(
        "/api/usage/sessions",
        json={
            "document_id": str(uuid.uuid4()),
            "mode": "active",
            "seconds": 15,
            "words_processed": 50,
        },
        headers=owner_headers,
    )
    assert unknown.status_code == 404

    invalid_mode = usage_client.post(
        "/api/usage/sessions",
        json={
            "document_id": document_id,
            "mode": "asleep",
            "seconds": 15,
            "words_processed": 50,
        },
        headers=owner_headers,
    )
    assert invalid_mode.status_code == 422

    invalid_seconds = usage_client.post(
        "/api/usage/sessions",
        json={
            "document_id": document_id,
            "mode": "active",
            "seconds": 0,
            "words_processed": 50,
        },
        headers=owner_headers,
    )
    assert invalid_seconds.status_code == 422

    no_document = usage_client.post(
        "/api/usage/sessions",
        json={
            "document_id": None,
            "mode": "passive",
            "seconds": 15,
            "words_processed": 25,
        },
        headers=owner_headers,
    )
    assert no_document.status_code == 201

    hidden_stats = usage_client.get(
        f"/api/usage/books/{document_id}", headers=other_headers
    )
    assert hidden_stats.status_code == 404

    shown_stats = usage_client.get(
        f"/api/usage/books/{document_id}", headers=owner_headers
    )
    assert shown_stats.status_code == 200
