"""Application configuration read from environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass
from functools import lru_cache

DEFAULT_ORIGINS = ("http://localhost:3000", "http://localhost:5173")


def _split_csv(value: str | None) -> tuple[str, ...]:
    if not value:
        return ()
    # Origins copied from dashboards often carry a trailing slash; Starlette
    # compares them verbatim, so normalise before they reach CORSMiddleware.
    return tuple(
        item.strip().rstrip("/") for item in value.split(",") if item.strip()
    )


@dataclass(frozen=True)
class Settings:
    """Runtime settings for the Shaberu API."""

    service_name: str
    version: str
    allowed_origins: tuple[str, ...]
    max_upload_bytes: int
    supabase_url: str | None
    supabase_key: str | None
    gemini_api_key: str | None
    embedding_model: str
    embedding_dimensions: int
    hf_voice_space: str | None
    hf_voice_api: str
    hf_voice_timeout: float
    voice_storage_bucket: str
    groq_api_key: str | None
    gemini_model_primary: str
    gemini_model_secondary: str
    groq_model: str
    llm_timeout_seconds: float
    owner_report_email: str | None
    resend_api_key: str | None
    resend_from_email: str
    smtp_host: str | None
    smtp_port: int
    smtp_username: str | None
    smtp_password: str | None
    smtp_from_email: str | None
    tts_api_url: str | None
    tts_api_key: str | None
    tts_api_timeout: float
    tts_api_connect_timeout: float
    tts_api_format: str
    cloud_prep_worker_url: str | None

    @property
    def allow_credentials(self) -> bool:
        # Browsers reject credentialed requests when the wildcard origin is used.
        return "*" not in self.allowed_origins


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached settings derived from the environment."""
    origins = _split_csv(os.getenv("ALLOWED_ORIGINS")) or DEFAULT_ORIGINS
    # Supabase Free tier caps a single Storage object at 50 MB; never allow a
    # larger upload to reach the bucket (it would fail there after parsing).
    try:
        requested_upload_mb = int(os.getenv("MAX_UPLOAD_MB", "50"))
    except ValueError:
        requested_upload_mb = 50
    max_upload_mb = max(1, min(requested_upload_mb, 50))
    try:
        smtp_port = int(os.getenv("SMTP_PORT", "587"))
    except ValueError:
        smtp_port = 587
    try:
        tts_api_timeout = float(os.getenv("TTS_API_TIMEOUT", "12"))
    except ValueError:
        tts_api_timeout = 12.0
    try:
        tts_api_connect_timeout = float(os.getenv("TTS_API_CONNECT_TIMEOUT", "4"))
    except ValueError:
        tts_api_connect_timeout = 4.0
    return Settings(
        service_name=os.getenv("SERVICE_NAME", "shaberu-backend"),
        version=os.getenv("SERVICE_VERSION", "0.1.0"),
        allowed_origins=origins,
        max_upload_bytes=max_upload_mb * 1024 * 1024,
        supabase_url=os.getenv("SUPABASE_URL"),
        supabase_key=(
            os.getenv("SUPABASE_SERVICE_ROLE_KEY")
            or os.getenv("SUPABASE_SERVICE_KEY")
            or os.getenv("SUPABASE_KEY")
        ),
        gemini_api_key=os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY"),
        embedding_model=os.getenv("EMBEDDING_MODEL", "gemini-embedding-001"),
        embedding_dimensions=int(os.getenv("EMBEDDING_DIMENSIONS", "768")),
        hf_voice_space=os.getenv("HF_VOICE_SPACE") or None,
        hf_voice_api=os.getenv("HF_VOICE_API", "/generate"),
        hf_voice_timeout=float(os.getenv("HF_VOICE_TIMEOUT", "25")),
        voice_storage_bucket=os.getenv("VOICE_STORAGE_BUCKET", "voice-samples"),
        groq_api_key=os.getenv("GROQ_API_KEY"),
        gemini_model_primary=os.getenv("GEMINI_MODEL_PRIMARY", "gemini-3.8-flash"),
        gemini_model_secondary=os.getenv("GEMINI_MODEL_SECONDARY", "gemini-3.5-flash-lite"),
        groq_model=os.getenv("GROQ_MODEL", "llama-3.3-70b-versatile"),
        llm_timeout_seconds=float(os.getenv("LLM_TIMEOUT_SECONDS", "30")),
        owner_report_email=(
            os.getenv("OWNER_REPORT_EMAIL") or ""
        ).strip()
        or None,
        resend_api_key=(os.getenv("RESEND_API_KEY") or "").strip() or None,
        resend_from_email=(
            os.getenv("RESEND_FROM_EMAIL") or "Shaberu <onboarding@resend.dev>"
        ).strip(),
        smtp_host=(os.getenv("SMTP_HOST") or "").strip() or None,
        smtp_port=smtp_port,
        smtp_username=(os.getenv("SMTP_USERNAME") or "").strip() or None,
        smtp_password=os.getenv("SMTP_PASSWORD") or None,
        smtp_from_email=(os.getenv("SMTP_FROM_EMAIL") or "").strip() or None,
        tts_api_url=(os.getenv("TTS_API_URL") or "").strip().rstrip("/") or None,
        tts_api_key=(os.getenv("TTS_API_KEY") or "").strip() or None,
        tts_api_timeout=tts_api_timeout,
        tts_api_connect_timeout=tts_api_connect_timeout,
        tts_api_format=(os.getenv("TTS_API_FORMAT") or "mp3").strip().lower() or "mp3",
        # Batch 17: optional Azure Container Apps Kokoro worker that prepares
        # whole chapters server-side (phone can close). Unset today — the
        # frontend honestly falls back to local on-device preparation.
        cloud_prep_worker_url=(
            os.getenv("CLOUD_PREP_WORKER_URL") or ""
        ).strip().rstrip("/")
        or None,
    )
