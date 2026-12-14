"""Ingestion and library endpoints for documents and their memory."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status

from app.config import get_settings
from app.schemas import (
    ArticleResponse,
    ChatMessage,
    ClaimResponse,
    DeleteResponse,
    DocumentDetail,
    DocumentSummary,
    DocumentUploadResponse,
    Page,
    ProgressOut,
    ProgressUpdate,
    RenameRequest,
    TextRequest,
    TextResponse,
    UrlRequest,
)
from app.services import parser
from app.services.identity import Identity, get_identity
from app.services.memory import (
    DocumentNotFoundError,
    MemoryError,
    MemoryService,
    get_memory_service,
)
from app.services.parser import Page as ParsedPage
from app.services.parser import ParsedDocument

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/documents", tags=["documents"])

PDF_SUFFIXES = {".pdf"}
DOCX_SUFFIXES = {".docx"}
TEXT_SUFFIXES = {".txt", ".text", ".md", ".markdown"}
UNPROCESSABLE_CONTENT = 422

MemoryDep = Annotated[MemoryService, Depends(get_memory_service)]
IdentityDep = Annotated[Identity, Depends(get_identity)]


def _persistence_enabled() -> bool:
    settings = get_settings()
    return bool(settings.supabase_url and settings.supabase_key)


def _persist_document(
    document: ParsedDocument,
    *,
    title: str,
    source_url: str | None = None,
    identity: Identity | None = None,
) -> str | None:
    """Best-effort persistence: parsing still succeeds if memory is offline."""
    if not _persistence_enabled():
        return None
    try:
        return get_memory_service().ingest_document(
            document,
            title=title,
            source_url=source_url,
            identity=identity,
        )
    except MemoryError as exc:
        logger.warning("Document persistence failed: %s", exc)
        return None


def _memory_unavailable(exc: MemoryError) -> HTTPException:
    logger.warning("Memory operation failed: %s", exc)
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="The document memory service is unavailable.",
    )


@router.post(
    "/upload",
    response_model=DocumentUploadResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload and parse a PDF, Word, or text document",
)
async def upload_document(
    file: Annotated[UploadFile, File()],
    identity: IdentityDep,
) -> DocumentUploadResponse:
    filename = Path(file.filename or "upload").name
    suffix = Path(filename).suffix.lower()
    if suffix not in PDF_SUFFIXES | DOCX_SUFFIXES | TEXT_SUFFIXES:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Only PDF, Word (.docx), and text (.txt/.md) files are supported.",
        )

    data = await file.read()
    settings = get_settings()
    if len(data) > settings.max_upload_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"File exceeds the {settings.max_upload_bytes // (1024 * 1024)} MB limit.",
        )

    try:
        if suffix in PDF_SUFFIXES:
            document = parser.extract_pdf(data)
        elif suffix in DOCX_SUFFIXES:
            document = parser.extract_docx(data)
        else:
            document = parser.extract_plain_text(data)
    except parser.ParserError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    document_id = _persist_document(document, title=filename, identity=identity)

    return DocumentUploadResponse(
        filename=filename,
        kind=document.kind,
        page_count=document.page_count,
        pages=[Page(page=page.number, text=page.text) for page in document.pages],
        text=document.text,
        char_count=document.char_count,
        document_id=document_id,
        persisted=document_id is not None,
    )


@router.post(
    "/text",
    response_model=TextResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create a document from pasted text",
)
def create_text_document(payload: TextRequest, identity: IdentityDep) -> TextResponse:
    text = parser.clean_text(payload.text)
    if not text:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail="The pasted text is empty.",
        )

    title = (payload.title or "").strip() or "Untitled note"
    parsed = ParsedDocument(kind="txt", pages=(ParsedPage(number=1, text=text),))
    document_id = _persist_document(parsed, title=title, identity=identity)

    return TextResponse(
        document_id=document_id,
        persisted=document_id is not None,
        title=title,
        word_count=len(text.split()),
        char_count=len(text),
    )


@router.post(
    "/url",
    response_model=ArticleResponse,
    summary="Extract a clean article from a URL",
)
def ingest_url(payload: UrlRequest, identity: IdentityDep) -> ArticleResponse:
    try:
        article = parser.extract_article(payload.url)
    except parser.ParserError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    parsed = ParsedDocument(kind="url", pages=(ParsedPage(number=1, text=article.text),))
    document_id = _persist_document(
        parsed,
        title=article.title or "Untitled article",
        source_url=article.url,
        identity=identity,
    )

    return ArticleResponse(
        url=article.url,
        title=article.title,
        authors=list(article.authors),
        text=article.text,
        char_count=article.char_count,
        document_id=document_id,
        persisted=document_id is not None,
    )


@router.get(
    "",
    response_model=list[DocumentSummary],
    summary="List stored documents",
)
def list_documents(service: MemoryDep, identity: IdentityDep) -> list[DocumentSummary]:
    try:
        documents = service.list_documents(identity)
    except MemoryError as exc:
        raise _memory_unavailable(exc) from exc
    return [DocumentSummary.model_validate(row) for row in documents]


@router.post(
    "/claim",
    response_model=ClaimResponse,
    summary="Move this guest's documents onto the signed-in account",
)
def claim_documents(service: MemoryDep, identity: IdentityDep) -> ClaimResponse:
    if not identity.user_id or not identity.guest_id:
        return ClaimResponse(claimed=0)
    try:
        claimed = service.claim_guest_documents(
            guest_id=identity.guest_id,
            user_id=identity.user_id,
        )
    except MemoryError as exc:
        raise _memory_unavailable(exc) from exc
    return ClaimResponse(claimed=claimed)


@router.get(
    "/{document_id}",
    response_model=DocumentDetail,
    summary="Get a document with pages and reading progress",
)
def get_document(
    document_id: str,
    service: MemoryDep,
    identity: IdentityDep,
) -> DocumentDetail:
    try:
        result = service.get_document(document_id, identity, touch=True)
    except MemoryError as exc:
        raise _memory_unavailable(exc) from exc

    if result is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Document {document_id} was not found.",
        )

    document = result["document"]
    source_url = document.get("source_url")
    if isinstance(source_url, str) and source_url.strip().lower().startswith(
        ("blob:", "data:", "javascript:")
    ):
        # Defensive cleanup for rows saved by older builds: a browser-only
        # handle must never reach the reader.
        document = {**document, "source_url": None}
    pages = _ordered_pages(result.get("pages", []))
    progress = result.get("progress")
    return DocumentDetail(
        **document,
        pages=pages,
        progress=ProgressOut.model_validate(progress) if progress else None,
    )


@router.patch(
    "/{document_id}",
    response_model=DocumentSummary,
    summary="Rename a document",
)
def rename_document(
    document_id: str,
    payload: RenameRequest,
    service: MemoryDep,
    identity: IdentityDep,
) -> DocumentSummary:
    try:
        document = service.rename_document(document_id, payload.title, identity)
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        raise _memory_unavailable(exc) from exc
    return DocumentSummary.model_validate(document)


@router.delete(
    "",
    include_in_schema=False,
)
@router.delete(
    "/",
    include_in_schema=False,
)
def delete_document_without_id() -> None:
    """Answer an id-less DELETE with JSON instead of a slash redirect.

    Starlette's ``redirect_slashes`` would rewrite ``DELETE /api/documents/``
    to ``DELETE /api/documents``; the only route there is ``GET``, so the client
    sees an opaque ``405 Method Not Allowed``. Failing early keeps the error
    actionable and never downgrades the method.
    """
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="A document id is required to delete a document.",
    )


@router.delete(
    "/{document_id}",
    response_model=DeleteResponse,
    status_code=status.HTTP_200_OK,
    summary="Delete a document with its pages, progress and chats",
)
@router.delete(
    "/{document_id}/",
    response_model=DeleteResponse,
    status_code=status.HTTP_200_OK,
    include_in_schema=False,
)
def delete_document(
    document_id: str,
    service: MemoryDep,
    identity: IdentityDep,
) -> DeleteResponse:
    """Delete a document regardless of whether the caller sent a trailing slash.

    Returning ``200`` with a small JSON body (instead of a bare ``204``) makes
    the outcome easy to assert in tests and explicit for older clients.
    """
    clean_id = (document_id or "").strip()
    if not clean_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A document id is required to delete a document.",
        )
    try:
        service.delete_document(clean_id, identity)
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        raise _memory_unavailable(exc) from exc
    return DeleteResponse(deleted=True, document_id=clean_id)


def _ordered_pages(rows: list[dict[str, object]]) -> list[Page]:
    """Map stored page rows to API pages, ordered by page number.

    Supabase ``order`` clauses are a hint; sorting here guarantees the reader
    always receives a monotonic 1..N sequence even if a row is out of order,
    missing a number, or stores its text under ``text`` instead of ``content``.
    """
    numbered: list[tuple[int, str]] = []
    for index, row in enumerate(rows, start=1):
        raw_number = row.get("page_number")
        try:
            number = int(raw_number) if raw_number not in (None, "") else index
        except (TypeError, ValueError):
            number = index
        if number < 1:
            number = index
        text = row.get("content") or row.get("text") or ""
        numbered.append((number, str(text)))

    numbered.sort(key=lambda item: item[0])
    return [Page(page=number, text=text) for number, text in numbered]


@router.put(
    "/{document_id}/progress",
    response_model=ProgressOut,
    summary="Create or update reading progress",
)
def update_progress(
    document_id: str,
    payload: ProgressUpdate,
    service: MemoryDep,
    identity: IdentityDep,
) -> ProgressOut:
    try:
        progress = service.update_progress(
            document_id,
            current_page=payload.current_page,
            current_paragraph=payload.current_paragraph,
            identity=identity,
        )
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        raise _memory_unavailable(exc) from exc

    return ProgressOut.model_validate(progress)


@router.get(
    "/{document_id}/chats",
    response_model=list[ChatMessage],
    summary="Get the full chat history for a document",
)
def list_chats(
    document_id: str,
    service: MemoryDep,
    identity: IdentityDep,
) -> list[ChatMessage]:
    try:
        messages = service.list_chat_messages(document_id, identity)
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        raise _memory_unavailable(exc) from exc

    return [ChatMessage.model_validate(row) for row in messages]
