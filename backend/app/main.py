"""Shaberu ingestion API entry point."""

from __future__ import annotations

import time

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import get_settings
from app.routers import ai, documents, tts
from app.schemas import HealthResponse

settings = get_settings()
STARTED_AT = time.monotonic()

app = FastAPI(
    title="Shaberu API",
    version=settings.version,
    summary="Document ingestion service for PDF uploads and pasted article URLs.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.allowed_origins),
    allow_credentials=settings.allow_credentials,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(documents.router)
app.include_router(tts.router)
app.include_router(ai.router)


def _format_uptime(seconds: float) -> str:
    total = int(seconds)
    hours, remainder = divmod(total, 3600)
    minutes, secs = divmod(remainder, 60)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}"


@app.get("/health", response_model=HealthResponse, tags=["system"])
def health() -> HealthResponse:
    """Report service status and uptime."""
    uptime_seconds = time.monotonic() - STARTED_AT
    return HealthResponse(
        status="ok",
        service=settings.service_name,
        version=settings.version,
        uptime_seconds=round(uptime_seconds, 3),
        uptime=_format_uptime(uptime_seconds),
    )
