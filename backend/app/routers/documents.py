"""Ingestion and library endpoints for documents and their memory."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Annotated, Literal

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
    status,
)
from fastapi.responses import Response

from app.config import get_settings
from app.schemas import (
    ArticleResponse,
    BookmarkCreate,
    BookmarkOut,
    ChatMessage,
    ClaimResponse,
    DeleteResponse,
    DocumentDetail,
    DocumentFileRestoreResponse,
    DocumentSummary,
    DocumentUploadResponse,
    HighlightCreate,
    HighlightErase,
    HighlightOut,
    ImageDocumentCreateResponse,
    Page,
    PageOcrRequest,
    PageOcrResponse,
    ProgressOut,
    ProgressUpdate,
    RenameRequest,
    SemanticBlockOut,
    TextRequest,
    TextResponse,
    TocEntry,
    UrlRequest,
)
from app.services import parser
from app.services.identity import Identity, get_identity
from app.services.llm import LLMError, format_document, get_llm_service
from app.services.memory import (
    MAX_IMAGE_PAGE_BYTES,
    MAX_IMAGE_PAGES,
    MAX_OCR_PAGE_TEXT_CHARS,
    AnnotationNotFoundError,
    DocumentNotFoundError,
    MemoryError,
    MemoryService,
    StorageUnavailableError,
    get_memory_service,
    normalize_toc,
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


def _normalize_format_mode(value: str | None) -> str:
    """Return ``ai`` only for explicit AI-Enhanced requests."""
    cleaned = str(value or "").strip().lower().replace("_", "-")
    return "ai" if cleaned in {"ai", "ai-enhanced", "ai-enhanced-formatting"} else "classic"


def _apply_format_mode(document: ParsedDocument, *, title: str, mode: str) -> ParsedDocument:
    """Run the AI formatting pass when requested, falling back to Classic.

    Extraction must still succeed if the model is unavailable or the response
    is unusable; the deterministic blocks are already complete.
    """
    if mode != "ai":
        return document
    try:
        result = format_document(get_llm_service(), title=title, document=document)
    except (LLMError, Exception) as exc:  # noqa: BLE001 - AI pass is best effort
        logger.warning(
            "AI-Enhanced formatting failed for %r; using deterministic extraction: %s",
            title,
            exc,
        )
        return document.with_pages(document.pages, format_mode="classic")
    return result.document


def _schema_page(page: ParsedPage) -> Page:
    blocks = [
        SemanticBlockOut(
            block_type=block.block_type,
            text=block.text,
            level=block.level,
            rows=[list(row) for row in block.rows],
            html=block.html,
            markdown=block.markdown,
            source=block.source,
        )
        for block in page.blocks
    ]
    data: dict[str, object] = {"page": page.number, "text": page.text}
    if blocks:
        data["blocks"] = blocks
    if page.clean_html:
        data["clean_html"] = page.clean_html
    if page.markdown:
        data["markdown"] = page.markdown
    return Page(**data)


def _persist_document(
    document: ParsedDocument,
    *,
    title: str,
    source_url: str | None = None,
    identity: Identity | None = None,
    toc: list[dict[str, object]] | None = None,
    pdf_bytes: bytes | None = None,
) -> str | None:
    """Persist through the unified layer: Supabase first, in-memory fallback.

    Parsing still succeeds if the storage layer rejects the document, so a
    malformed row never turns an upload into a server error.
    """
    try:
        return get_memory_service().ingest_document(
            document,
            title=title,
            source_url=source_url,
            identity=identity,
            toc=toc,
            pdf_bytes=pdf_bytes,
        )
    except MemoryError as exc:
        logger.warning("Document persistence failed: %s", exc)
        return None


def _finalize_upload(
    service: MemoryService,
    document_id: str,
    *,
    document: ParsedDocument,
    title: str,
    pdf_bytes: bytes | None,
    cover_bytes: bytes | None,
    ai_mode: bool,
) -> None:
    """Background completion for a fast upload (runs after the 201 is sent).

    Re-extracts the PDF with full semantic parsing (the fast path only stored
    raw text + paragraph blocks), optionally runs the AI-Enhanced formatting
    pass, then lets the memory service archive the original/cover and embed
    chunks. Never raises: every step degrades to the text-only document that
    is already readable and playable.
    """
    final_document = document
    replace_pages = False
    if pdf_bytes is not None and document.kind == "pdf":
        try:
            final_document = parser.extract_pdf(pdf_bytes)
            replace_pages = True
        except parser.ParserError as exc:
            logger.warning(
                "Background PDF re-extraction failed for %r: %s", title, exc
            )
    if ai_mode:
        enhanced = _apply_format_mode(final_document, title=title, mode="ai")
        if enhanced is not final_document:
            final_document = enhanced
            replace_pages = True
    try:
        service.finalize_document_ingest(
            document_id,
            document=final_document,
            pdf_bytes=pdf_bytes,
            cover_bytes=cover_bytes,
            replace_pages=replace_pages,
        )
    except Exception as exc:  # noqa: BLE001 - background work must never crash
        logger.warning("Document finalization failed for %r: %s", title, exc)


@router.post(
    "/upload",
    response_model=DocumentUploadResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload and parse a PDF, Word, or text document",
)
async def upload_document(
    file: Annotated[UploadFile, File()],
    background_tasks: BackgroundTasks,
    identity: IdentityDep,
    memory: MemoryDep,
    format_mode: Annotated[str, Form()] = "classic",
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
        limit_mb = settings.max_upload_bytes // (1024 * 1024)
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=(
                f"File exceeds the {limit_mb} MB limit "
                "(Supabase Storage Free-tier single-file maximum is 50 MB)."
            ),
        )

    # --- Fast path: page 1 readable + playable within seconds --------------
    toc: list[dict[str, object]] = []
    cover_bytes: bytes | None = None
    pdf_bytes: bytes | None = None
    try:
        if suffix in PDF_SUFFIXES:
            pdf_bytes = data
            # ONE PyMuPDF open yields raw text + outline + a compact 320px
            # cover; the rich semantic pass is deferred to the background.
            fast = parser.extract_pdf_fast(data)
            document = fast.document
            toc = fast.toc
            cover_bytes = fast.cover_bytes
        elif suffix in DOCX_SUFFIXES:
            document = parser.extract_docx(data)
        else:
            document = parser.extract_plain_text(data)
    except parser.ParserError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    mode = _normalize_format_mode(format_mode)
    heading = parser.first_heading(document)

    # Persist the fast document (documents row + ONE batched page-row insert)
    # so the library and reader work immediately — no inline embeddings.
    # For PDFs the original bytes are uploaded to Supabase Storage inside
    # ``ingest_document_fast`` before this returns; a missing storage
    # configuration/upload failure becomes an explicit 503 instead of a fake
    # 201 whose Document View dies on the next container restart.
    try:
        document_id = memory.ingest_document_fast(
            document,
            title=filename,
            identity=identity,
            toc=toc,
            pdf_bytes=pdf_bytes,
            cover_bytes=cover_bytes,
        )
    except StorageUnavailableError as exc:
        logger.warning("PDF storage failed for %r: %s", filename, exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        logger.warning("Document persistence failed: %s", exc)
        document_id = None

    if suffix in PDF_SUFFIXES and document_id is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "The original PDF could not be persisted to Supabase Storage. "
                "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY and try again."
            ),
        )

    # --- Slow path: everything below runs AFTER the 201 is sent ------------
    processing_status: Literal["ready", "enhancing"] = "ready"
    if document_id is not None and memory.is_persistent():
        background_tasks.add_task(
            _finalize_upload,
            memory,
            document_id,
            document=document,
            title=filename,
            pdf_bytes=pdf_bytes,
            cover_bytes=cover_bytes,
            ai_mode=mode == "ai",
        )
        processing_status = "enhancing"

    return DocumentUploadResponse(
        filename=filename,
        kind=document.kind,
        page_count=document.page_count,
        pages=[_schema_page(page) for page in document.pages],
        text=document.text,
        char_count=document.char_count,
        document_id=document_id,
        persisted=document_id is not None,
        first_heading=heading,
        processing_status=processing_status,
    )


@router.post(
    "/text",
    response_model=TextResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create a document from pasted text",
)
def create_text_document(payload: TextRequest, identity: IdentityDep) -> TextResponse:
    try:
        parsed = parser.extract_paste_text(payload.text)
    except parser.ParserError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc) or "The pasted text is empty.",
        ) from exc

    title = (payload.title or "").strip() or "Untitled note"
    mode = _normalize_format_mode(payload.format_mode)
    parsed = _apply_format_mode(parsed, title=title, mode=mode)
    text = parsed.text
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

    try:
        structured = parser.extract_paste_text(article.text)
        parsed = ParsedDocument(kind="url", pages=structured.pages)
    except parser.ParserError:
        parsed = ParsedDocument(
            kind="url",
            pages=(ParsedPage(number=1, text=article.text),),
        )
    mode = _normalize_format_mode(payload.format_mode)
    parsed = _apply_format_mode(
        parsed,
        title=article.title or "Untitled article",
        mode=mode,
    )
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
    documents = service.list_documents(identity)
    summaries: list[DocumentSummary] = []
    for row in documents:
        normalized = _normalized_document(row)
        document_id = str(normalized.get("id") or "")
        normalized.pop("pdf_path", None)
        normalized.pop("cover_path", None)
        try:
            normalized["cover_url"] = _resolve_cover_url(
                service, document_id, row if isinstance(row, dict) else None
            )
        except Exception as exc:  # noqa: BLE001 - metadata must never break the list
            logger.warning("Could not resolve cover metadata for %s: %s", document_id, exc)
            normalized["cover_url"] = None
        summaries.append(DocumentSummary.model_validate(normalized))
    return summaries


@router.post(
    "/claim",
    response_model=ClaimResponse,
    summary="Move this guest's documents onto the signed-in account",
)
def claim_documents(service: MemoryDep, identity: IdentityDep) -> ClaimResponse:
    if not identity.user_id or not identity.guest_id:
        return ClaimResponse(claimed=0)
    claimed = service.claim_guest_documents(
        guest_id=identity.guest_id,
        user_id=identity.user_id,
    )
    return ClaimResponse(claimed=claimed)


@router.get(
    "/{document_id}",
    response_model=DocumentDetail,
    response_model_exclude_unset=True,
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
        # The storage layer already falls back to the in-memory store; a
        # remaining error means the id is unavailable, never a server fault.
        logger.warning("Document %s could not be opened: %s", document_id, exc)
        result = None

    if not result:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Document {document_id} was not found.",
        )

    document = _normalized_document(result.get("document"), document_id)
    stored_toc = document.pop("toc", None)
    document.pop("pdf_path", None)
    document.pop("cover_path", None)
    toc = [TocEntry(**entry) for entry in normalize_toc(stored_toc)]
    source_url = document.get("source_url")
    if isinstance(source_url, str) and source_url.strip().lower().startswith(
        ("blob:", "data:", "javascript:")
    ):
        # Defensive cleanup for rows saved by older builds: a browser-only
        # handle must never reach the reader.
        document = {**document, "source_url": None}
    pages = _ordered_pages(result.get("pages"))
    progress = _safe_progress(result.get("progress"))
    pdf_url: str | None = None
    raw_document = result.get("document")
    resolver = getattr(service, "pdf_url", None)
    if isinstance(raw_document, dict) and callable(resolver):
        try:
            pdf_url = resolver(document_id, raw_document)
        except Exception as exc:  # noqa: BLE001 - signing must never block opening
            logger.warning("Could not build a PDF URL for %s: %s", document_id, exc)
    cover_url = _resolve_cover_url(
        service, document_id, raw_document if isinstance(raw_document, dict) else None
    )
    try:
        return DocumentDetail(
            **document,
            pages=pages,
            progress=progress,
            toc=toc,
            pdf_url=pdf_url,
            cover_url=cover_url,
        )
    except ValueError as exc:
        # Last-resort guard: never surface response-validation details as 500.
        logger.warning(
            "Document %s metadata was invalid; returning a minimal payload: %s",
            document_id,
            exc,
        )
        return DocumentDetail(
            id=str(document.get("id") or document_id),
            title=str(document.get("title") or "Untitled document"),
            source_type=str(document.get("source_type") or "txt"),
            pages=pages,
            progress=progress,
            toc=toc,
            pdf_url=pdf_url,
            cover_url=cover_url,
        )


@router.get(
    "/{document_id}/cover",
    summary="Stream the rendered WebP cover image",
    response_class=Response,
)
def get_document_cover(
    document_id: str,
    service: MemoryDep,
    identity: IdentityDep,
) -> Response:
    """Serve the stored WebP first-page cover for a PDF document."""
    try:
        data = service.get_cover(document_id, identity)
    except MemoryError as exc:
        logger.warning("Could not load the cover for %s: %s", document_id, exc)
        data = None
    if not data:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"No cover is stored for document {document_id}.",
        )
    return Response(
        content=data,
        media_type="image/webp",
        headers={
            "Cache-Control": "private, max-age=3600",
        },
    )


def _parse_byte_range(header: str, total: int) -> tuple[int, int]:
    """Parse a single ``Range: bytes=start-end`` header into inclusive bounds."""
    value = (header or "").strip()
    if not value:
        raise ValueError("Empty Range header.")
    if not value.lower().startswith("bytes="):
        raise ValueError("Only byte ranges are supported.")
    spec = value[6:].split(",", 1)[0].strip()
    if "-" not in spec:
        raise ValueError("Malformed byte range.")
    start_text, end_text = (part.strip() for part in spec.split("-", 1))
    if start_text == "":
        if not end_text:
            raise ValueError("Malformed suffix range.")
        suffix = int(end_text)
        if suffix <= 0 or total <= 0:
            raise ValueError("Invalid suffix range.")
        start = max(total - suffix, 0)
        end = total - 1
    else:
        start = int(start_text)
        end = int(end_text) if end_text else total - 1
    if total <= 0 or start < 0 or end < start or start >= total:
        raise ValueError("Range is not satisfiable.")
    return start, min(end, total - 1)


def _serve_document_pdf(
    document_id: str,
    request: Request,
    service: MemoryService,
    identity: Identity,
) -> Response:
    try:
        data = service.get_pdf(document_id, identity)
    except StorageUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        logger.warning("Could not load the PDF for %s: %s", document_id, exc)
        data = None
    if not data:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"The original PDF for document {document_id} is missing from the server.",
        )
    payload = bytes(data)
    total = len(payload)
    headers = {
        "Cache-Control": "private, max-age=3600",
        "Content-Disposition": 'inline; filename="document.pdf"',
        "Accept-Ranges": "bytes",
    }
    range_header = request.headers.get("range")
    if range_header:
        try:
            start, end = _parse_byte_range(range_header, total)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
                detail=str(exc),
                headers={"Content-Range": f"bytes */{total}"},
            ) from exc
        chunk = payload[start : end + 1]
        headers["Content-Range"] = f"bytes {start}-{end}/{total}"
        headers["Content-Length"] = str(len(chunk))
        return Response(
            content=chunk,
            status_code=status.HTTP_206_PARTIAL_CONTENT,
            media_type="application/pdf",
            headers=headers,
        )
    headers["Content-Length"] = str(total)
    return Response(
        content=payload,
        media_type="application/pdf",
        headers=headers,
    )


@router.get(
    "/{document_id}/file",
    summary="Stream the original uploaded PDF (with range support)",
    response_class=Response,
)
def get_document_file(
    document_id: str,
    request: Request,
    service: MemoryDep,
    identity: IdentityDep,
) -> Response:
    """Serve the original PDF from permanent Supabase Storage."""
    return _serve_document_pdf(document_id, request, service, identity)


@router.get(
    "/{document_id}/pdf",
    summary="Stream the original uploaded PDF (legacy alias)",
    response_class=Response,
    include_in_schema=False,
)
def get_document_pdf(
    document_id: str,
    request: Request,
    service: MemoryDep,
    identity: IdentityDep,
) -> Response:
    """Backward-compatible alias for ``GET /api/documents/{id}/file``."""
    return _serve_document_pdf(document_id, request, service, identity)


# ---------------------------------------------------------------------------
# Batch 18: image documents (photos/screenshots) + on-device OCR commits
# ---------------------------------------------------------------------------

IMAGE_UPLOAD_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
IMAGE_CONTENT_TYPES = {
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/webp",
    "image/bmp",
}


def _sniff_image_content_type(data: bytes) -> str:
    """Detect the original image format from magic bytes.

    Photo pages are stored byte-for-byte under a fixed ``.jpg`` label (so the
    storage path is deterministic across restarts), which means the real MIME
    type is recovered here when serving.
    """
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"BM"):
        return "image/bmp"
    return "application/octet-stream"


def _validate_ocr_boxes(boxes: object) -> dict[str, object] | None:
    """Guard the compact box payload (``{l: [[text,x,y,w,h]], w: [...]}``).

    Malformed or oversized payloads fail with a clean 422 instead of ever
    reaching JSONB.
    """
    if boxes is None:
        return None
    if not isinstance(boxes, dict):
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail="OCR boxes must be an object with 'l' and 'w' lists.",
        )
    total = 0
    for key in ("l", "w"):
        entries = boxes.get(key)
        if entries is None:
            continue
        if not isinstance(entries, list):
            raise HTTPException(
                status_code=UNPROCESSABLE_CONTENT,
                detail=f"OCR boxes '{key}' must be a list.",
            )
        if len(entries) > 10_000:
            raise HTTPException(
                status_code=UNPROCESSABLE_CONTENT,
                detail=f"OCR boxes '{key}' exceed the 10,000-entry cap.",
            )
        for entry in entries:
            if (
                not isinstance(entry, list)
                or len(entry) < 5
                or not isinstance(entry[0], str)
                or not all(isinstance(value, (int, float)) for value in entry[1:5])
            ):
                raise HTTPException(
                    status_code=UNPROCESSABLE_CONTENT,
                    detail="Each OCR box must be [text, x, y, w, h].",
                )
        total += len(entries)
    if total > 20_000:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail="Too many OCR boxes for one page.",
        )
    return boxes


def _finalize_image_document(
    service: MemoryService,
    document_id: str,
    pages: list[dict[str, object]],
) -> None:
    """Background completion for image documents: embed OCR text for search.

    Search, Recap and the AI Companion retrieve through ``document_chunks``,
    so the freshly OCR'd page texts are chunked + embedded after the 201.
    Never raises: a failure leaves the document fully readable.
    """
    try:
        parsed = ParsedDocument(
            kind="image",
            pages=tuple(
                ParsedPage(
                    number=int(page["page_number"]),
                    text=str(page.get("text") or ""),
                )
                for page in pages
                if str(page.get("text") or "").strip()
            ),
        )
        if parsed.pages:
            service.finalize_document_ingest(document_id, document=parsed)
    except Exception as exc:  # noqa: BLE001 - background work must never surface
        logger.warning(
            "Image document finalization failed for %s: %s", document_id, exc
        )


@router.post(
    "/images",
    response_model=ImageDocumentCreateResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create a multi-page image document from client-side OCR results",
)
async def create_images_document(
    title: Annotated[str, Form()],
    pages: Annotated[str, Form()],
    files: list[Annotated[UploadFile, File()]],
    background_tasks: BackgroundTasks,
    service: MemoryDep,
    identity: IdentityDep,
) -> ImageDocumentCreateResponse:
    """Persist photos + their on-device OCR text as one image document.

    The frontend runs Tesseract.js entirely on-device and posts the cleaned
    text/boxes here together with the ORIGINAL image bytes (Batch 12 permanent
    storage pattern), so Document View, Clean Text, TTS, search and the
    timeline all work immediately. No OCR runs on the server.
    """
    try:
        parsed_pages = json.loads(pages) if pages.strip() else []
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail="The pages payload is not valid JSON.",
        ) from exc
    if not isinstance(parsed_pages, list) or not parsed_pages:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail="At least one OCR page is required.",
        )
    if len(parsed_pages) > MAX_IMAGE_PAGES:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=f"An image document is limited to {MAX_IMAGE_PAGES} pages.",
        )
    if len(files) != len(parsed_pages):
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail="Every page needs its original image file.",
        )

    limit_mb = MAX_IMAGE_PAGE_BYTES // (1024 * 1024)
    normalized: list[dict[str, object]] = []
    image_bytes: list[bytes] = []
    content_types: list[str | None] = []
    for index, (page, upload) in enumerate(
        zip(parsed_pages, files, strict=True), start=1
    ):
        if not isinstance(page, dict):
            raise HTTPException(
                status_code=UNPROCESSABLE_CONTENT,
                detail="Each OCR page must be an object.",
            )
        filename = Path(upload.filename or f"page-{index}.png").name
        suffix = Path(filename).suffix.lower()
        content_type = (upload.content_type or "").lower()
        if (
            suffix not in IMAGE_UPLOAD_SUFFIXES
            and content_type not in IMAGE_CONTENT_TYPES
        ):
            raise HTTPException(
                status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                detail=(
                    "Only PNG, JPG, JPEG, WEBP and BMP images are supported "
                    "for OCR documents."
                ),
            )
        data = await upload.read()
        if not data:
            raise HTTPException(
                status_code=UNPROCESSABLE_CONTENT,
                detail=f"Page {index}: the image file is empty or corrupt.",
            )
        if len(data) > MAX_IMAGE_PAGE_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"Page {index} exceeds the {limit_mb} MB image limit.",
            )
        normalized.append(
            {
                "page_number": index,
                "text": str(page.get("text") or "")[:MAX_OCR_PAGE_TEXT_CHARS],
                "ocr_boxes": _validate_ocr_boxes(page.get("boxes")),
                "ocr_confidence": (
                    float(page["confidence"])
                    if isinstance(page.get("confidence"), (int, float))
                    else None
                ),
                "ocr_language": (
                    str(page.get("language") or "").strip()[:16] or None
                ),
            }
        )
        image_bytes.append(data)
        content_types.append(content_type or None)

    try:
        result = service.create_image_document(
            title=title,
            pages=normalized,
            images=image_bytes,
            content_types=content_types,
            identity=identity,
        )
    except StorageUnavailableError as exc:
        logger.warning("Image document storage failed for %r: %s", title, exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    document_id = result.get("document_id")
    if document_id and result.get("persisted") and service.is_persistent():
        background_tasks.add_task(
            _finalize_image_document,
            service,
            str(document_id),
            normalized,
        )
    return ImageDocumentCreateResponse(
        document_id=document_id,
        page_count=int(result.get("page_count") or 0),
        persisted=bool(result.get("persisted")),
    )


@router.get(
    "/{document_id}/pages/{page_number}/image",
    summary="Stream one photo page's original image (image documents)",
    response_class=Response,
)
def get_document_page_image(
    document_id: str,
    page_number: int,
    service: MemoryDep,
    identity: IdentityDep,
) -> Response:
    """Serve the original photo bytes from permanent Supabase Storage."""
    try:
        data = service.get_page_image(document_id, page_number, identity)
    except StorageUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        logger.warning(
            "Could not load the page image for %s: %s", document_id, exc
        )
        data = None
    if not data:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=(
                f"No image is stored for page {page_number} "
                f"of document {document_id}."
            ),
        )
    payload = bytes(data)
    return Response(
        content=payload,
        media_type=_sniff_image_content_type(payload),
        headers={
            "Cache-Control": "private, max-age=3600",
            "Content-Length": str(len(payload)),
        },
    )


@router.post(
    "/{document_id}/pages/ocr",
    response_model=PageOcrResponse,
    summary="Commit client-side OCR results for a batch of pages",
)
def save_page_ocr(
    document_id: str,
    payload: PageOcrRequest,
    service: MemoryDep,
    identity: IdentityDep,
) -> PageOcrResponse:
    """Save OCR text/boxes for up to 60 pages in one batched call.

    The client commits after EVERY page, so canceling a run halfway keeps the
    finished pages permanently converted. When the 014 migration has not been
    applied yet, the text still saves and the response carries
    ``columns_missing`` — the client keeps the boxes in IndexedDB and warns
    instead of failing silently.
    """
    pages: list[dict[str, object]] = []
    for item in payload.pages:
        pages.append(
            {
                "page_number": item.page_number,
                "text": item.text,
                "ocr_boxes": _validate_ocr_boxes(item.boxes),
                "ocr_confidence": item.confidence,
                "ocr_language": item.language,
            }
        )
    try:
        result = service.update_page_ocr(document_id, pages, identity=identity)
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    return PageOcrResponse(
        updated=int(result.get("updated") or 0),
        columns_missing=bool(result.get("columns_missing")),
        warning=result.get("warning"),
    )


@router.post(
    "/{document_id}/file",
    response_model=DocumentFileRestoreResponse,
    summary="Re-upload the original PDF for an existing document",
)
@router.post(
    "/{document_id}/restore",
    response_model=DocumentFileRestoreResponse,
    include_in_schema=False,
)
@router.post(
    "/{document_id}/pdf",
    response_model=DocumentFileRestoreResponse,
    include_in_schema=False,
)
async def restore_document_file(
    document_id: str,
    file: Annotated[UploadFile, File()],
    service: MemoryDep,
    identity: IdentityDep,
) -> DocumentFileRestoreResponse:
    """Attach a replacement PDF to an existing document id.

    Pages, reading progress, highlights, bookmarks and chats are left intact.
    """
    filename = Path(file.filename or "restore.pdf").name
    if Path(filename).suffix.lower() not in PDF_SUFFIXES:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Only PDF files can be restored.",
        )
    data = await file.read()
    settings = get_settings()
    if len(data) > settings.max_upload_bytes:
        limit_mb = settings.max_upload_bytes // (1024 * 1024)
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=(
                f"File exceeds the {limit_mb} MB limit "
                "(Supabase Storage Free-tier single-file maximum is 50 MB)."
            ),
        )
    cover_bytes: bytes | None = None
    try:
        fast = parser.extract_pdf_fast(data)
        cover_bytes = fast.cover_bytes
    except parser.ParserError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    try:
        result = service.restore_pdf(
            document_id,
            data,
            identity=identity,
            cover_bytes=cover_bytes,
        )
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except StorageUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc
    return DocumentFileRestoreResponse(**result)


@router.patch(
    "/{document_id}",
    response_model=DocumentSummary,
    summary="Rename a document",
)
@router.patch(
    "/{document_id}/",
    response_model=DocumentSummary,
    include_in_schema=False,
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
    return DeleteResponse(deleted=True, id=clean_id)


def _as_int(value: object, default: int = 0) -> int:
    """Best-effort int conversion for nullable/legacy Supabase values."""
    try:
        return int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default


def _resolve_cover_url(
    service: MemoryService,
    document_id: str,
    raw_document: dict[str, object] | None,
) -> str | None:
    resolver = getattr(service, "cover_url", None)
    if isinstance(raw_document, dict) and callable(resolver):
        try:
            return resolver(document_id, raw_document)
        except Exception as exc:  # noqa: BLE001 - signing must never block listing
            logger.warning("Could not build a cover URL for %s: %s", document_id, exc)
    return None


def _normalized_document(
    document: dict[str, object] | None, fallback_id: str = ""
) -> dict[str, object]:
    """Coerce stored metadata into a shape ``DocumentSummary`` always accepts.

    Supabase rows written before a migration can have ``NULL`` counts, an empty
    title or a UUID-ish ``id``. Normalising here means response validation can
    never turn opening a document into an HTTP 500.
    """
    row = dict(document or {})
    row["id"] = str(row.get("id") or fallback_id or "")
    row["title"] = str(row.get("title") or "Untitled document")
    row["source_type"] = str(row.get("source_type") or "txt")
    row["total_pages"] = max(_as_int(row.get("total_pages")), 0)
    row["word_count"] = max(_as_int(row.get("word_count")), 0)
    row["source_url"] = row.get("source_url") or None
    for key in ("created_at", "updated_at", "last_opened_at"):
        if row.get(key) in ("", 0):
            row[key] = None
    raw_storage_path = row.get("storage_path") or row.get("pdf_path") or None
    row["storage_path"] = raw_storage_path
    raw_available = row.get("file_available")
    if isinstance(raw_available, bool):
        row["file_available"] = raw_available
    else:
        # Older schemas had no file_available column; infer from a path.
        row["file_available"] = bool(raw_storage_path)
    return row


def _safe_progress(progress: dict[str, object] | None) -> ProgressOut | None:
    """Validate reading progress without ever raising on legacy rows."""
    if not progress:
        return None
    try:
        return ProgressOut(
            document_id=str(progress.get("document_id") or ""),
            current_page=max(_as_int(progress.get("current_page"), 1), 1),
            current_paragraph=max(_as_int(progress.get("current_paragraph")), 0),
            sentence_index=max(_as_int(progress.get("sentence_index")), 0),
            updated_at=progress.get("updated_at") or None,  # type: ignore[arg-type]
        )
    except (TypeError, ValueError):
        logger.warning("Ignoring unreadable reading progress row")
        return None


def _parse_blocks(value: object) -> list[SemanticBlockOut]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (TypeError, ValueError):
            return []
    if not isinstance(value, (list, tuple)):
        return []
    blocks: list[SemanticBlockOut] = []
    for row in value:
        if not isinstance(row, dict):
            continue
        block_type = str(row.get("block_type") or "paragraph")
        text = str(row.get("text") or "")
        rows_raw = row.get("rows")
        rows: list[list[str]] = []
        if isinstance(rows_raw, (list, tuple)):
            for table_row in rows_raw:
                if isinstance(table_row, (list, tuple)):
                    rows.append([str(cell or "") for cell in table_row])
        try:
            level = int(row.get("level") or 0)
        except (TypeError, ValueError):
            level = 0
        blocks.append(
            SemanticBlockOut(
                block_type=block_type,
                text=text,
                level=max(level, 0),
                rows=rows,
                html=str(row.get("html") or ""),
                markdown=str(row.get("markdown") or ""),
                source=str(row.get("source") or "deterministic"),
            )
        )
    return blocks


def _ordered_pages(rows: list[dict[str, object]] | None) -> list[Page]:
    """Map stored page rows to API pages, ordered by page number.

    Supabase ``order`` clauses are a hint; sorting here guarantees the reader
    always receives a monotonic 1..N sequence even if a row is out of order,
    missing a number, or stores its text under ``text`` instead of ``content``.
    ``None`` or malformed rows are treated as an empty page list.
    """
    numbered: list[tuple[int, dict[str, object], str]] = []
    for index, row in enumerate(rows or [], start=1):
        if not isinstance(row, dict):
            continue
        raw_number = row.get("page_number")
        try:
            number = int(raw_number) if raw_number not in (None, "") else index
        except (TypeError, ValueError):
            number = index
        if number < 1:
            number = index
        text = row.get("content") or row.get("text") or ""
        numbered.append((number, row, str(text)))

    numbered.sort(key=lambda item: item[0])
    pages: list[Page] = []
    for number, row, text in numbered:
        blocks = _parse_blocks(row.get("blocks"))
        clean_html = str(row.get("clean_html") or "")
        markdown = str(row.get("markdown") or "")
        data: dict[str, object] = {"page": number, "text": text}
        if blocks:
            data["blocks"] = blocks
        if clean_html:
            data["clean_html"] = clean_html
        if markdown:
            data["markdown"] = markdown
        # Batch 18: OCR metadata (migration 014). Absent on native-text pages,
        # so ``response_model_exclude_unset`` keeps the payload lean.
        ocr_source = row.get("ocr_source")
        if ocr_source:
            data["ocr_source"] = str(ocr_source)
        ocr_language = row.get("ocr_language")
        if ocr_language:
            data["ocr_language"] = str(ocr_language)
        ocr_confidence = row.get("ocr_confidence")
        if isinstance(ocr_confidence, (int, float)):
            data["ocr_confidence"] = float(ocr_confidence)
        ocr_boxes = row.get("ocr_boxes")
        if isinstance(ocr_boxes, dict):
            data["ocr_boxes"] = ocr_boxes
        pages.append(Page(**data))
    return pages


def _save_progress(
    document_id: str,
    payload: ProgressUpdate,
    service: MemoryService,
    identity: Identity | None,
) -> ProgressOut:
    try:
        progress = service.update_progress(
            document_id,
            current_page=payload.current_page,
            current_paragraph=payload.current_paragraph,
            sentence_index=payload.sentence_index,
            identity=identity,
        )
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc

    return ProgressOut.model_validate(progress)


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
    return _save_progress(document_id, payload, service, identity)


@router.patch(
    "/{document_id}/progress",
    response_model=ProgressOut,
    summary="Update reading progress (alias for PUT)",
)
def patch_progress(
    document_id: str,
    payload: ProgressUpdate,
    service: MemoryDep,
    identity: IdentityDep,
) -> ProgressOut:
    """PATCH alias so clients can send only the changed position fields."""
    return _save_progress(document_id, payload, service, identity)


def _not_found(exc: Exception) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail=str(exc),
    )


@router.get(
    "/{document_id}/highlights",
    response_model=list[HighlightOut],
    summary="List saved text highlights for a document",
)
def list_highlights(
    document_id: str,
    service: MemoryDep,
    identity: IdentityDep,
) -> list[HighlightOut]:
    try:
        rows = service.list_highlights(document_id, identity)
    except (DocumentNotFoundError, AnnotationNotFoundError) as exc:
        raise _not_found(exc) from exc
    return [HighlightOut.model_validate(row) for row in rows]


@router.post(
    "/{document_id}/highlights",
    response_model=HighlightOut,
    status_code=status.HTTP_201_CREATED,
    summary="Save a colored text highlight",
)
def create_highlight(
    document_id: str,
    payload: HighlightCreate,
    service: MemoryDep,
    identity: IdentityDep,
) -> HighlightOut:
    try:
        row = service.add_highlight(
            document_id,
            page_number=payload.page_number,
            text=payload.text,
            color=payload.color,
            offsets=payload.offsets,
            identity=identity,
        )
    except (DocumentNotFoundError, AnnotationNotFoundError) as exc:
        raise _not_found(exc) from exc
    except MemoryError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc
    return HighlightOut.model_validate(row)


@router.post(
    "/{document_id}/highlights/erase",
    response_model=list[HighlightOut],
    summary="Clear a page-relative range of saved highlights",
)
def erase_highlight(
    document_id: str,
    payload: HighlightErase,
    service: MemoryDep,
    identity: IdentityDep,
) -> list[HighlightOut]:
    try:
        rows = service.erase_highlight(
            document_id,
            page_number=payload.page_number,
            start_offset=payload.start_offset,
            end_offset=payload.end_offset,
            identity=identity,
        )
    except (DocumentNotFoundError, AnnotationNotFoundError) as exc:
        raise _not_found(exc) from exc
    except MemoryError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc
    return [HighlightOut.model_validate(row) for row in rows]


@router.delete(
    "/{document_id}/highlights/{highlight_id}",
    response_model=DeleteResponse,
    summary="Delete a saved highlight",
)
def delete_highlight(
    document_id: str,
    highlight_id: str,
    service: MemoryDep,
    identity: IdentityDep,
) -> DeleteResponse:
    try:
        service.delete_highlight(document_id, highlight_id, identity)
    except (DocumentNotFoundError, AnnotationNotFoundError) as exc:
        raise _not_found(exc) from exc
    return DeleteResponse(deleted=True, id=highlight_id)


@router.get(
    "/{document_id}/bookmarks",
    response_model=list[BookmarkOut],
    summary="List bookmarked pages for a document",
)
def list_bookmarks(
    document_id: str,
    service: MemoryDep,
    identity: IdentityDep,
) -> list[BookmarkOut]:
    try:
        rows = service.list_bookmarks(document_id, identity)
    except (DocumentNotFoundError, AnnotationNotFoundError) as exc:
        raise _not_found(exc) from exc
    return [BookmarkOut.model_validate(row) for row in rows]


@router.post(
    "/{document_id}/bookmarks",
    response_model=BookmarkOut,
    status_code=status.HTTP_201_CREATED,
    summary="Bookmark a page",
)
def create_bookmark(
    document_id: str,
    payload: BookmarkCreate,
    service: MemoryDep,
    identity: IdentityDep,
) -> BookmarkOut:
    try:
        row = service.add_bookmark(
            document_id,
            page_number=payload.page_number,
            label=payload.label,
            identity=identity,
        )
    except (DocumentNotFoundError, AnnotationNotFoundError) as exc:
        raise _not_found(exc) from exc
    except MemoryError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc
    return BookmarkOut.model_validate(row)


@router.delete(
    "/{document_id}/bookmarks/{bookmark_id}",
    response_model=DeleteResponse,
    summary="Delete a page bookmark",
)
def delete_bookmark(
    document_id: str,
    bookmark_id: str,
    service: MemoryDep,
    identity: IdentityDep,
) -> DeleteResponse:
    try:
        service.delete_bookmark(document_id, bookmark_id, identity)
    except (DocumentNotFoundError, AnnotationNotFoundError) as exc:
        raise _not_found(exc) from exc
    return DeleteResponse(deleted=True, id=bookmark_id)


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

    return [ChatMessage.model_validate(row) for row in messages]
