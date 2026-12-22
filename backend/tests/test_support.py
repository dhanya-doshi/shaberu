"""Tests for issue reporting delivery, fallback and rate limiting."""

from __future__ import annotations

from dataclasses import replace
from typing import Any
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient

from app.config import Settings, get_settings
from app.main import app
from app.routers import support as support_router
from app.schemas import SupportReportRequest
from app.services.support import IssueReporter, ReportRateLimiter


@pytest.fixture
def make_support_client() -> Any:
    def factory(
        settings: Settings,
        limiter: ReportRateLimiter | None = None,
        resend_error: Exception | None = None,
        smtp_error: Exception | None = None,
    ) -> tuple[TestClient, dict[str, list[tuple[str, str]]]]:
        sent: dict[str, list[tuple[str, str]]] = {"resend": [], "smtp": []}

        def fake_resend(settings: Settings, subject: str, body: str) -> None:
            if resend_error is not None:
                raise resend_error
            sent["resend"].append((subject, body))

        def fake_smtp(settings: Settings, subject: str, body: str) -> None:
            if smtp_error is not None:
                raise smtp_error
            sent["smtp"].append((subject, body))

        reporter = IssueReporter(
            settings=settings,
            limiter=limiter or ReportRateLimiter(),
            resend_sender=fake_resend,
            smtp_sender=fake_smtp,
        )
        app.dependency_overrides[support_router.get_issue_reporter] = lambda: reporter
        return TestClient(app), sent

    try:
        yield factory
    finally:
        app.dependency_overrides.pop(support_router.get_issue_reporter, None)


def _base_settings(**overrides: Any) -> Settings:
    values: dict[str, Any] = {
        "owner_report_email": "owner@example.com",
        "resend_api_key": "re_test_key",
        "smtp_host": None,
    }
    values.update(overrides)
    return replace(get_settings(), **values)


def _payload(**overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "category": "bug",
        "description": "Playback stops after changing chapters.",
        "email": "listener@example.com",
        "metadata": {
            "user_agent": "TestBrowser/1.0",
            "platform": "TestOS",
            "viewport": "1280x720",
        },
    }
    payload.update(overrides)
    return payload


def test_report_forwards_via_resend_and_includes_metadata(
    make_support_client: Any,
) -> None:
    client, sent = make_support_client(_base_settings())
    response = client.post("/api/support/report", json=_payload())

    assert response.status_code == 200
    body = response.json()
    assert body["delivered"] is True
    assert body["delivery"] == "resend"
    assert body["mailto_url"] is None
    assert "sent" in body["message"].lower()

    assert len(sent["resend"]) == 1
    subject, message = sent["resend"][0]
    assert "Bug" in subject
    assert "Playback stops after changing chapters." in message
    assert "listener@example.com" in message
    assert "user_agent: TestBrowser/1.0" in message
    assert "platform: TestOS" in message
    assert "viewport: 1280x720" in message
    assert sent["smtp"] == []


def test_report_uses_smtp_when_resend_is_not_configured(
    make_support_client: Any,
) -> None:
    settings = _base_settings(
        resend_api_key=None,
        smtp_host="smtp.example.com",
        smtp_port=587,
    )
    client, sent = make_support_client(settings)
    response = client.post(
        "/api/support/report",
        json=_payload(category="audio", description="Voice crackles at 2x speed."),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["delivered"] is True
    assert body["delivery"] == "smtp"
    assert body["mailto_url"] is None
    assert len(sent["smtp"]) == 1
    subject, message = sent["smtp"][0]
    assert "Audio Issue" in subject
    assert "Voice crackles at 2x speed." in message


def test_report_returns_clean_mailto_fallback_when_unconfigured(
    make_support_client: Any,
) -> None:
    settings = _base_settings(resend_api_key=None, smtp_host=None)
    client, sent = make_support_client(settings)
    response = client.post(
        "/api/support/report",
        json=_payload(category="feature", description="Add chapter bookmarks."),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["delivered"] is False
    assert body["delivery"] == "mailto"
    assert body["mailto_url"]
    assert body["mailto_url"].startswith("mailto:owner@example.com?")
    parsed = urlparse(body["mailto_url"])
    query = parse_qs(parsed.query)
    assert "Feature Request" in query["subject"][0]
    assert "Add chapter bookmarks." in query["body"][0]
    assert "user_agent: TestBrowser/1.0" in query["body"][0]
    assert sent["resend"] == []
    assert sent["smtp"] == []


def test_report_falls_back_to_mailto_when_provider_fails(
    make_support_client: Any,
) -> None:
    client, sent = make_support_client(
        _base_settings(), resend_error=RuntimeError("Resend down")
    )
    response = client.post("/api/support/report", json=_payload())

    assert response.status_code == 200
    body = response.json()
    assert body["delivered"] is False
    assert body["delivery"] == "mailto"
    assert body["mailto_url"].startswith("mailto:owner@example.com?")
    assert sent["resend"] == []


def test_report_rate_limit_returns_429_with_retry_after(
    make_support_client: Any,
) -> None:
    limiter = ReportRateLimiter(max_reports=2, window_seconds=600)
    client, sent = make_support_client(_base_settings(), limiter=limiter)

    for _ in range(2):
        response = client.post("/api/support/report", json=_payload())
        assert response.status_code == 200

    limited = client.post("/api/support/report", json=_payload())
    assert limited.status_code == 429
    assert "Too many reports" in limited.json()["detail"]
    assert int(limited.headers["Retry-After"]) >= 1
    assert len(sent["resend"]) == 2


def test_report_rate_limit_resets_after_window() -> None:
    limiter = ReportRateLimiter(max_reports=1, window_seconds=60)
    first = limiter.check("1.2.3.4", now=100.0)
    assert first is None
    assert limiter.check("1.2.3.4", now=130.0) is not None
    assert limiter.check("1.2.3.4", now=161.0) is None
    # A different client is unaffected.
    assert limiter.check("5.6.7.8", now=161.0) is None


def test_report_validation_rejects_bad_inputs(make_support_client: Any) -> None:
    client, _ = make_support_client(_base_settings())

    bad_category = client.post(
        "/api/support/report", json=_payload(category="billing")
    )
    assert bad_category.status_code == 422

    short_description = client.post(
        "/api/support/report", json=_payload(description="  hi  ")
    )
    assert short_description.status_code == 422

    bad_email = client.post(
        "/api/support/report", json=_payload(email="not-an-email")
    )
    assert bad_email.status_code == 422


def test_report_accepts_blank_optional_fields(make_support_client: Any) -> None:
    client, sent = make_support_client(_base_settings())
    response = client.post(
        "/api/support/report",
        json={"category": "bug", "description": "Something broke.", "email": ""},
    )
    assert response.status_code == 200
    assert len(sent["resend"]) == 1
    assert "From: Not provided" in sent["resend"][0][1]


def test_report_metadata_is_trimmed() -> None:
    payload = SupportReportRequest(
        category="bug",
        description="Lots of metadata attached.",
        metadata={f"key{index}": "v" * 700 for index in range(30)},
    )
    assert len(payload.metadata) == 25
    assert all(len(value) == 500 for value in payload.metadata.values())
