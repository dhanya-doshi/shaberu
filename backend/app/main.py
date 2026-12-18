"""Shaberu ingestion API entry point."""

from __future__ import annotations

import logging
import time
from typing import Annotated

from fastapi import Depends, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import get_settings
from app.routers import ai, documents, support, tts, usage
from app.schemas import HealthResponse
from app.services.memory import MemoryError, MemoryService, get_memory_service

logger = logging.getLogger(__name__)
settings = get_settings()
STARTED_AT = time.monotonic()

# Anchored origin patterns for the CORS middleware:
# - any Vercel-hosted frontend (production + preview deployments);
# - local dev servers on any loopback host/port, so `npm run dev` works
#   against the deployed API without touching ALLOWED_ORIGINS. Loopback
#   origins can only be scripts running on the developer's own machine.
# Anchoring matters: an unanchored pattern would also match lookalike
# origins such as ``https://shaberu.vercel.app.evil.com``.
ALLOWED_ORIGIN_REGEX = (
    r"^https://[a-z0-9.-]+\.vercel\.app$"
    r"|^http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$"
)

MemoryDep = Annotated[MemoryService, Depends(get_memory_service)]

app = FastAPI(
    title="Shaberu API",
    version=settings.version,
    summary="Document ingestion, library, reading and AI services for Shaberu.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.allowed_origins),
    allow_origin_regex=ALLOWED_ORIGIN_REGEX,
    allow_credentials=settings.allow_credentials,
    # "*" includes DELETE (document removal) and the OPTIONS preflight browsers
    # send before it, so cross-origin library mutations are never blocked.
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(documents.router)
app.include_router(tts.router)
app.include_router(ai.router)
app.include_router(usage.router)
app.include_router(support.router)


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
def health(service: MemoryDep) -> HealthResponse:
    """Report service status, uptime and where documents are being stored."""
    try:
        storage_mode, storage_error = service.storage_status()
    except MemoryError as exc:
        # Health must stay 200 even when the storage probe fails.
        logger.warning("Storage status probe failed", exc_info=True)
        storage_mode, storage_error = "memory", str(exc)

    uptime_seconds = time.monotonic() - STARTED_AT
    return HealthResponse(
        status="ok",
        service=settings.service_name,
        version=settings.version,
        uptime_seconds=round(uptime_seconds, 3),
        uptime=_format_uptime(uptime_seconds),
        storage_mode=storage_mode,
        storage_error=storage_error,
    )
