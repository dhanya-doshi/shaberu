"""Issue report delivery via Resend, SMTP or a clean mailto fallback."""

from __future__ import annotations

import logging
import smtplib
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from email.message import EmailMessage
from typing import Literal
from urllib.parse import quote

import httpx

from app.config import Settings, get_settings
from app.schemas import SupportReportRequest

logger = logging.getLogger(__name__)

CATEGORY_LABELS: dict[str, str] = {
    "bug": "Bug",
    "feature": "Feature Request",
    "audio": "Audio Issue",
}

DEFAULT_RATE_LIMIT_REPORTS = 5
DEFAULT_RATE_LIMIT_WINDOW_SECONDS = 600

EmailSender = Callable[[Settings, str, str], None]
DELIVERY_ERRORS = (
    httpx.HTTPError,
    OSError,
    smtplib.SMTPException,
    RuntimeError,
)


class SupportRateLimitError(Exception):
    """Raised when the caller has submitted too many reports recently."""

    def __init__(self, retry_after: float) -> None:
        super().__init__(
            f"Too many reports. Please try again in {max(int(retry_after), 1)} seconds."
        )
        self.retry_after = retry_after


@dataclass(frozen=True)
class ReportDelivery:
    """Outcome of one support report submission."""

    delivered: bool
    delivery: Literal["resend", "smtp", "mailto"]
    message: str
    mailto_url: str | None = None


class ReportRateLimiter:
    """Sliding-window in-memory limiter keyed by client address."""

    def __init__(
        self,
        max_reports: int = DEFAULT_RATE_LIMIT_REPORTS,
        window_seconds: int = DEFAULT_RATE_LIMIT_WINDOW_SECONDS,
    ) -> None:
        self.max_reports = max_reports
        self.window_seconds = window_seconds
        self._events: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def check(self, key: str, now: float | None = None) -> float | None:
        """Return retry-after seconds when limited, otherwise record and allow."""
        current = time.monotonic() if now is None else now
        with self._lock:
            events = self._events.setdefault(key, deque())
            cutoff = current - self.window_seconds
            while events and events[0] <= cutoff:
                events.popleft()
            if len(events) >= self.max_reports:
                retry_after = max(events[0] + self.window_seconds - current, 1.0)
                return retry_after
            events.append(current)
            return None

    def reset(self) -> None:
        with self._lock:
            self._events.clear()


def build_report_body(payload: SupportReportRequest) -> str:
    """Format the report as a plain-text email body."""
    lines = [
        "New Shaberu issue report",
        "",
        f"Category: {CATEGORY_LABELS[payload.category]}",
        f"From: {payload.email or 'Not provided'}",
        "",
        "Description:",
        payload.description,
    ]
    if payload.metadata:
        lines.extend(["", "Browser / device metadata:"])
        for key in sorted(payload.metadata):
            lines.append(f"- {key}: {payload.metadata[key]}")
    return "\n".join(lines)


def build_report_subject(payload: SupportReportRequest) -> str:
    label = CATEGORY_LABELS[payload.category]
    preview = " ".join(payload.description.split())[:72]
    return f"[Shaberu] {label}: {preview}"


def build_mailto_url(recipient: str | None, subject: str, body: str) -> str:
    """Create a clean mailto: link pre-filled with the report."""
    target = quote((recipient or "").strip(), safe="@")
    return f"mailto:{target}?subject={quote(subject)}&body={quote(body)}"


def _send_via_resend(settings: Settings, subject: str, body: str) -> None:
    if not settings.resend_api_key or not settings.owner_report_email:
        raise RuntimeError("Resend is not configured.")
    response = httpx.post(
        "https://api.resend.com/emails",
        headers={
            "Authorization": f"Bearer {settings.resend_api_key}",
            "Content-Type": "application/json",
        },
        json={
            "from": settings.resend_from_email,
            "to": [settings.owner_report_email],
            "subject": subject,
            "text": body,
        },
        timeout=10.0,
    )
    if response.status_code >= 400:
        raise RuntimeError(
            f"Resend returned HTTP {response.status_code}: {response.text[:200]}"
        )


def _send_via_smtp(settings: Settings, subject: str, body: str) -> None:
    if not settings.smtp_host or not settings.owner_report_email:
        raise RuntimeError("SMTP is not configured.")
    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = (
        settings.smtp_from_email
        or settings.smtp_username
        or "shaberu@localhost"
    )
    message["To"] = settings.owner_report_email
    message.set_content(body)

    if settings.smtp_port == 465:
        client: smtplib.SMTP = smtplib.SMTP_SSL(
            settings.smtp_host, settings.smtp_port, timeout=10
        )
    else:
        client = smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=10)
    with client:
        if settings.smtp_port != 465:
            client.ehlo()
            if client.has_extn("starttls"):
                client.starttls()
                client.ehlo()
        if settings.smtp_username and settings.smtp_password:
            client.login(settings.smtp_username, settings.smtp_password)
        client.send_message(message)


class IssueReporter:
    """Forwards issue reports to the configured owner address."""

    def __init__(
        self,
        settings: Settings | None = None,
        limiter: ReportRateLimiter | None = None,
        resend_sender: EmailSender | None = None,
        smtp_sender: EmailSender | None = None,
    ) -> None:
        self.settings = settings or get_settings()
        self.limiter = limiter or ReportRateLimiter()
        self._resend_sender = resend_sender or _send_via_resend
        self._smtp_sender = smtp_sender or _send_via_smtp

    def submit(
        self,
        payload: SupportReportRequest,
        client_key: str,
        now: float | None = None,
    ) -> ReportDelivery:
        retry_after = self.limiter.check(client_key, now=now)
        if retry_after is not None:
            raise SupportRateLimitError(retry_after)

        subject = build_report_subject(payload)
        body = build_report_body(payload)
        owner = self.settings.owner_report_email

        if owner:
            if self.settings.resend_api_key:
                try:
                    self._resend_sender(self.settings, subject, body)
                    return ReportDelivery(
                        delivered=True,
                        delivery="resend",
                        message="Your report was sent. Thank you for helping Shaberu improve.",
                    )
                except DELIVERY_ERRORS as exc:
                    logger.warning("Resend issue report delivery failed: %s", exc)
            elif self.settings.smtp_host:
                try:
                    self._smtp_sender(self.settings, subject, body)
                    return ReportDelivery(
                        delivered=True,
                        delivery="smtp",
                        message="Your report was sent. Thank you for helping Shaberu improve.",
                    )
                except DELIVERY_ERRORS as exc:
                    logger.warning("SMTP issue report delivery failed: %s", exc)

        mailto_url = build_mailto_url(owner, subject, body)
        return ReportDelivery(
            delivered=False,
            delivery="mailto",
            message=(
                "Email forwarding is not configured yet. "
                "Your mail app was opened with the report ready to send."
            ),
            mailto_url=mailto_url,
        )


_reporter: IssueReporter | None = None


def get_issue_reporter() -> IssueReporter:
    """Return a process-wide reporter so the rate limiter keeps its state."""
    global _reporter
    if _reporter is None:
        _reporter = IssueReporter()
    return _reporter
