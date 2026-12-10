"""Application configuration read from environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass
from functools import lru_cache

DEFAULT_ORIGINS = ("http://localhost:3000", "http://localhost:5173")


def _split_csv(value: str | None) -> tuple[str, ...]:
    if not value:
        return ()
    return tuple(item.strip() for item in value.split(",") if item.strip())


@dataclass(frozen=True)
class Settings:
    """Runtime settings for the Shaberu API."""

    service_name: str
    version: str
    allowed_origins: tuple[str, ...]
    max_upload_bytes: int

    @property
    def allow_credentials(self) -> bool:
        # Browsers reject credentialed requests when the wildcard origin is used.
        return "*" not in self.allowed_origins


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached settings derived from the environment."""
    origins = _split_csv(os.getenv("ALLOWED_ORIGINS")) or DEFAULT_ORIGINS
    max_upload_mb = int(os.getenv("MAX_UPLOAD_MB", "25"))
    return Settings(
        service_name=os.getenv("SERVICE_NAME", "shaberu-backend"),
        version=os.getenv("SERVICE_VERSION", "0.1.0"),
        allowed_origins=origins,
        max_upload_bytes=max_upload_mb * 1024 * 1024,
    )
