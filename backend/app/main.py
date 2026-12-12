"""Shaberu ingestion API entry point."""

from __future__ import annotations

import logging
import time

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import get_settings
from app.routers import ai, documents, tts
from app.schemas import HealthResponse

logger = logging.getLogger(__name__)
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
    allow_origin_regex=r"https://.*\.vercel\.app",
    allow_credentials=settings.allow_credentials,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(documents.router)
app.include_router(tts.router)
app.include_router(ai.router)


def _cors_headers(request: Request) -> dict[str, str]:
    """Recreate CORS headers for errors raised outside the CORS middleware."""
    allowed = settings.allowed_origins
    origin = request.headers.get("origin")
    if not origin or not ("*" in allowed or origin in allowed):
        return {}
    headers = {
        "Access-Control-Allow-Origin": "*" if "*" in allowed else origin,
        "Vary": "Origin",
    }
    if settings.allow_credentials and "*" not in allowed:
        headers["Access-Control-Allow-Credentials"] = "true"
    return headers


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    """Always answer with JSON so the frontend never sees an opaque HTML/network error."""
    logger.exception("Unhandled error on %s %s", request.method, request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": "Internal server error."},
        headers=_cors_headers(request),
    )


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
