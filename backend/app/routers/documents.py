"""Ingestion endpoints for PDF/TXT uploads and pasted URLs."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, File, HTTPException, UploadFile, status

from app.config import get_settings
from app.schemas import ArticleResponse, DocumentUploadResponse, Page, UrlRequest
from app.services import parser

router = APIRouter(prefix="/api/documents", tags=["documents"])

PDF_SUFFIXES = {".pdf"}
TEXT_SUFFIXES = {".txt", ".text", ".md"}
UNPROCESSABLE_CONTENT = 422


@router.post(
    "/upload",
    response_model=DocumentUploadResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload and parse a PDF or TXT document",
)
async def upload_document(file: Annotated[UploadFile, File()]) -> DocumentUploadResponse:
    filename = Path(file.filename or "upload").name
    suffix = Path(filename).suffix.lower()
    if suffix not in PDF_SUFFIXES | TEXT_SUFFIXES:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Only PDF and plain-text (.txt) files are supported.",
        )

    data = await file.read()
    settings = get_settings()
    if len(data) > settings.max_upload_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"File exceeds the {settings.max_upload_bytes // (1024 * 1024)} MB limit.",
        )

    try:
        document = parser.extract_pdf(data) if suffix in PDF_SUFFIXES else parser.extract_plain_text(data)
    except parser.ParserError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    return DocumentUploadResponse(
        filename=filename,
        kind=document.kind,
        page_count=document.page_count,
        pages=[Page(page=page.number, text=page.text) for page in document.pages],
        text=document.text,
        char_count=document.char_count,
    )


@router.post(
    "/url",
    response_model=ArticleResponse,
    summary="Extract a clean article from a URL",
)
def ingest_url(payload: UrlRequest) -> ArticleResponse:
    try:
        article = parser.extract_article(payload.url)
    except parser.ParserError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    return ArticleResponse(
        url=article.url,
        title=article.title,
        authors=list(article.authors),
        text=article.text,
        char_count=article.char_count,
    )
