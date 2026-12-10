"""Pydantic models shared by the API layer."""

from __future__ import annotations

from pydantic import BaseModel, Field


class Page(BaseModel):
    """A single page of extracted text."""

    page: int = Field(..., ge=1, description="1-based page number")
    text: str


class DocumentUploadResponse(BaseModel):
    """Response returned after a PDF/TXT upload is parsed."""

    filename: str
    kind: str = Field(..., description="Detected document type: 'pdf' or 'txt'")
    page_count: int
    pages: list[Page]
    text: str
    char_count: int


class UrlRequest(BaseModel):
    """Payload for scraping a pasted article URL."""

    url: str = Field(..., min_length=1, max_length=2048, examples=["https://example.com/article"])


class ArticleResponse(BaseModel):
    """Clean article extracted from a URL."""

    url: str
    title: str
    authors: list[str]
    text: str
    char_count: int


class HealthResponse(BaseModel):
    """Service liveness probe payload."""

    status: str
    service: str
    version: str
    uptime_seconds: float
    uptime: str
