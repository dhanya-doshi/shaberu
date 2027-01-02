"""Supabase-backed memory for documents, embeddings, progress and chats.

The service is intentionally thin around three collaborators:

* the official ``supabase`` Python client (Postgres + pgvector),
* the Google Gen AI SDK (``gemini-embedding-001`` at 768 dimensions),
* :mod:`app.services.parser` output (page-indexed text).

Both collaborators can be injected, which keeps the module testable without
network access or credentials.
"""

from __future__ import annotations

import json
import logging
import re
import uuid
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from typing import Any

from google import genai
from google.genai import types
from supabase import Client, create_client

from app.config import get_settings
from app.services.highlights import (
    erase_highlight_intervals,
    resolve_highlight_state,
)
from app.services.identity import Identity
from app.services.parser import Page as ParsedPage
from app.services.parser import ParsedDocument, render_pdf_cover

logger = logging.getLogger(__name__)

DEFAULT_CHUNK_SIZE = 1200
DEFAULT_CHUNK_OVERLAP = 200
# Small batches keep peak memory well below Render's 512 MB limit: hosted
# embedding providers materialise every vector in a batch before returning.
EMBED_BATCH_SIZE = 10
WRITE_BATCH_SIZE = 200
# Page rows carry JSON-serialized structured extraction (clean_html, markdown,
# per-block text), so one fat INSERT of hundreds of rich rows can spike past
# Render's 512 MB statement budget on a 500+ page PDF and fail the whole batch,
# silently dropping every page after it. Page rows go in much smaller batches
# so a 533-page upload round-trips completely instead of truncating.
PAGE_INSERT_BATCH_SIZE = 50

# Browsers cannot hand these URLs to another process; persisting them turns a
# temporary client-side handle into a permanently broken document.
NON_PERSISTABLE_URL_PREFIXES = ("blob:", "data:", "javascript:")

DOCUMENT_SOURCE_TYPES = {"pdf", "txt", "url", "docx", "image"}
CHAT_ROLES = {"system", "user", "assistant"}
HIGHLIGHT_COLORS = {"yellow", "blue", "green", "pink", "purple"}

# Columns needed by the library grid. Deliberately excludes page text and
# embeddings so listing a large shelf stays a small metadata round-trip.
DOCUMENT_LIST_COLUMNS = (
    "id,title,source_type,word_count,created_at,updated_at,last_opened_at,"
    "cover_path,storage_path,file_available"
)
# Used only when migration 003 has not reached a Supabase project yet. Still
# excludes page text and embeddings so the fallback stays lightweight.
DOCUMENT_LIST_FALLBACK_COLUMNS = "id,title,source_type,total_pages,created_at"

# Columns added by later migrations. Older Supabase projects may not have them;
# inserts are retried without whichever column PostgREST rejects.
OPTIONAL_DOCUMENT_COLUMNS = (
    "guest_id",
    "user_id",
    "word_count",
    "last_opened_at",
    "toc",
    "pdf_path",
    "cover_path",
    "storage_path",
    "file_available",
)
# Structured extraction columns on ``document_pages``. Missing columns are
# stripped on retry so older projects keep storing plain page content.
# The ``ocr_*`` columns arrive with migration 014; on projects that have not
# applied it yet, page rows degrade to text-only (the client keeps the boxes
# in IndexedDB and warns instead of failing silently).
OPTIONAL_PAGE_COLUMNS = (
    "blocks",
    "clean_html",
    "markdown",
    "ocr_source",
    "ocr_language",
    "ocr_confidence",
    "ocr_boxes",
)

# Storage bucket holding the original PDF bytes. Migration 013 makes it a
# private bucket; the service hands the reader short-lived signed URLs (or
# streams through the API) so objects are never publicly listed.
PDF_STORAGE_BUCKET = "documents"
PDF_CONTENT_TYPE = "application/pdf"
PDF_SIGNED_URL_TTL = 3600
COVER_CONTENT_TYPE = "image/webp"
COVER_SIGNED_URL_TTL = 3600
# Supabase Free-tier hard ceiling for a single Storage object.
MAX_PDF_UPLOAD_BYTES = 50 * 1024 * 1024
# Batch 18: original photo pages for ``image`` documents live under
# ``{owner}/{document_id}/page-{n}.jpg`` in the same private bucket. The
# extension is a fixed label — the ORIGINAL bytes are stored untouched and
# the content type is sniffed from magic numbers when serving.
IMAGE_PAGE_STORAGE_EXTENSION = ".jpg"
# Supabase Storage Free-tier single-file cap; the frontend validates the same
# limit before upload so an OCR'd photo can never 503 after the fact.
MAX_IMAGE_PAGE_BYTES = 25 * 1024 * 1024
# Hard caps so one request can never exhaust the service's memory budget.
MAX_IMAGE_PAGES = 60
MAX_OCR_PAGE_TEXT_CHARS = 200_000

_COLUMN_ERROR_PATTERNS = (
    re.compile(
        r"column\s+[\"']?([\w.]+)[\"']?\s+"
        r"(?:of relation\s+[\"']?[\w.]+[\"']?\s+)?does not exist",
        re.IGNORECASE,
    ),
    re.compile(r"find the\s+[\"']?([\w.]+)[\"']?\s+column", re.IGNORECASE),
)


def _missing_column_name(exc: BaseException) -> str | None:
    """Return the column PostgREST complained about, if any.

    Matches both Postgres (``column "guest_id" of relation ... does not
    exist``) and PostgREST's schema-cache message (``Could not find the
    'guest_id' column of 'documents' ...``).
    """
    message = str(exc.__cause__ or exc)
    lowered = message.lower()
    if "column" not in lowered and "schema cache" not in lowered:
        return None
    for pattern in _COLUMN_ERROR_PATTERNS:
        match = pattern.search(message)
        if match:
            return match.group(1).split(".")[-1].lower()
    return None

_PARAGRAPH_SPLIT = re.compile(r"\n\s*\n")
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?])\s+")


class MemoryError(RuntimeError):
    """Raised when a memory operation cannot be completed."""


class DocumentNotFoundError(MemoryError):
    """Raised when a document id does not exist."""


class AnnotationNotFoundError(MemoryError):
    """Raised when a highlight or bookmark id does not exist."""


class StorageUnavailableError(MemoryError):
    """Raised when an original PDF cannot be persisted in Supabase Storage.

    Uploads must fail loudly with HTTP 503 rather than pretend the bytes were
    saved in a fallback that disappears on the next Render restart.
    """


Embedder = Callable[[Sequence[str], str], list[list[float]]]


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _coerce_datetime(value: Any) -> datetime | None:
    """Normalise Supabase ISO strings/datetimes into aware UTC values."""
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str) and value.strip():
        cleaned = value.strip()
        if cleaned.endswith("Z"):
            cleaned = f"{cleaned[:-1]}+00:00"
        try:
            parsed = datetime.fromisoformat(cleaned)
        except ValueError:
            return None
    else:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def _usage_breakdown(
    rows: Sequence[dict[str, Any]],
    *,
    divisor: float = 1.0,
) -> dict[str, float]:
    """Sum active/passive seconds and words, optionally as a per-day average."""
    active_seconds = sum(
        max(int(row.get("seconds") or 0), 0)
        for row in rows
        if row.get("mode") == "active"
    )
    passive_seconds = sum(
        max(int(row.get("seconds") or 0), 0)
        for row in rows
        if row.get("mode") == "passive"
    )
    active_words = sum(
        max(int(row.get("words_processed") or 0), 0)
        for row in rows
        if row.get("mode") == "active"
    )
    passive_words = sum(
        max(int(row.get("words_processed") or 0), 0)
        for row in rows
        if row.get("mode") == "passive"
    )
    safe_divisor = divisor if divisor > 0 else 1.0
    active_seconds_value = round(active_seconds / safe_divisor, 2)
    passive_seconds_value = round(passive_seconds / safe_divisor, 2)
    active_words_value = round(active_words / safe_divisor, 2)
    passive_words_value = round(passive_words / safe_divisor, 2)
    total_seconds = round(active_seconds_value + passive_seconds_value, 2)
    active_percent = (
        round(active_seconds_value / total_seconds * 100, 1)
        if total_seconds > 0
        else 0.0
    )
    passive_percent = (
        round(100.0 - active_percent, 1) if total_seconds > 0 else 0.0
    )
    return {
        "active_seconds": active_seconds_value,
        "passive_seconds": passive_seconds_value,
        "total_seconds": total_seconds,
        "active_words": active_words_value,
        "passive_words": passive_words_value,
        "active_percent": active_percent,
        "passive_percent": passive_percent,
    }


def normalize_toc(value: Any) -> list[dict[str, Any]]:
    """Coerce a stored/parsed outline into ``{title, page, level}`` dicts.

    Rows can arrive as JSON strings from older Supabase projects or as already
    decoded lists from the in-memory store; both are accepted.
    """
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (TypeError, ValueError):
            return []
    if not isinstance(value, (list, tuple)):
        return []
    entries: list[dict[str, Any]] = []
    for row in value:
        if not isinstance(row, dict):
            continue
        title = str(row.get("title") or "").strip()
        if not title:
            continue
        try:
            page = max(int(row.get("page")), 1)
        except (TypeError, ValueError):
            page = 1
        try:
            level = max(int(row.get("level") or 1), 1)
        except (TypeError, ValueError):
            level = 1
        entries.append({"title": title, "page": page, "level": level})
    return entries


def chunk_text(
    text: str,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    chunk_overlap: int = DEFAULT_CHUNK_OVERLAP,
) -> list[str]:
    """Split text into overlapping chunks without breaking paragraphs mid-way.

    Paragraph breaks are preserved inside a chunk. Oversized paragraphs are
    split on sentence boundaries, falling back to a hard slice for pathological
    input.
    """
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    if chunk_overlap < 0 or chunk_overlap >= chunk_size:
        raise ValueError("chunk_overlap must be between 0 and chunk_size")

    paragraphs = [part.strip() for part in _PARAGRAPH_SPLIT.split(text or "") if part.strip()]
    chunks: list[str] = []
    current = ""

    for paragraph in paragraphs:
        for piece in _split_paragraph(paragraph, chunk_size):
            if not current:
                current = piece
                continue
            if len(current) + 2 + len(piece) <= chunk_size:
                current = f"{current}\n\n{piece}"
                continue

            chunks.append(current)
            overlap = current[-chunk_overlap:].lstrip() if chunk_overlap else ""
            candidate = f"{overlap}\n\n{piece}" if overlap else piece
            current = candidate if len(candidate) <= chunk_size else piece

    if current.strip():
        chunks.append(current.strip())
    return chunks


def _split_paragraph(paragraph: str, chunk_size: int) -> list[str]:
    if len(paragraph) <= chunk_size:
        return [paragraph]

    sentences = [part.strip() for part in _SENTENCE_SPLIT.split(paragraph) if part.strip()]
    pieces: list[str] = []
    current = ""
    for sentence in sentences:
        if len(sentence) > chunk_size:
            if current:
                pieces.append(current)
                current = ""
            pieces.extend(
                sentence[index : index + chunk_size]
                for index in range(0, len(sentence), chunk_size)
            )
            continue
        if not current:
            current = sentence
        elif len(current) + 1 + len(sentence) <= chunk_size:
            current = f"{current} {sentence}"
        else:
            pieces.append(current)
            current = sentence
    if current:
        pieces.append(current)
    return pieces


@lru_cache(maxsize=1)
def get_supabase_client() -> Client:
    """Return a cached Supabase client, or raise if it is not configured."""
    settings = get_settings()
    if not settings.supabase_url or not settings.supabase_key:
        raise MemoryError("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.")
    return create_client(settings.supabase_url, settings.supabase_key)


@lru_cache(maxsize=1)
def get_genai_client() -> genai.Client:
    """Return a cached Google Gen AI client, or raise if it is not configured."""
    settings = get_settings()
    if not settings.gemini_api_key:
        raise MemoryError("GEMINI_API_KEY must be configured to create embeddings.")
    return genai.Client(api_key=settings.gemini_api_key)


def embed_texts(
    texts: Sequence[str],
    task_type: str = "RETRIEVAL_DOCUMENT",
) -> list[list[float]]:
    """Embed ``texts`` with ``gemini-embedding-001`` at the configured size."""
    values = [text.strip() for text in texts]
    if not values or any(not value for value in values):
        raise MemoryError("Cannot embed empty text.")

    settings = get_settings()
    client = get_genai_client()
    vectors: list[list[float]] = []

    for start in range(0, len(values), EMBED_BATCH_SIZE):
        batch = values[start : start + EMBED_BATCH_SIZE]
        try:
            response = client.models.embed_content(
                model=settings.embedding_model,
                contents=batch,
                config=types.EmbedContentConfig(
                    task_type=task_type,
                    output_dimensionality=settings.embedding_dimensions,
                ),
            )
        except Exception as exc:
            raise MemoryError("Failed to create embeddings with Gemini.") from exc

        for embedding in response.embeddings or []:
            vector = list(embedding.values or [])
            if len(vector) != settings.embedding_dimensions:
                raise MemoryError(
                    f"Expected {settings.embedding_dimensions}-dimensional embeddings, "
                    f"got {len(vector)}."
                )
            vectors.append(vector)

    if len(vectors) != len(values):
        raise MemoryError("Gemini returned an unexpected number of embeddings.")
    return vectors


class MemoryService:
    """Persistence layer for documents, chunks, progress and chat history."""

    def __init__(
        self,
        client: Client | None = None,
        embedder: Embedder | None = None,
        chunk_size: int = DEFAULT_CHUNK_SIZE,
        chunk_overlap: int = DEFAULT_CHUNK_OVERLAP,
    ) -> None:
        self._client = client
        self._embedder = embedder or embed_texts
        self.chunk_size = chunk_size
        self.chunk_overlap = chunk_overlap
        # Fallback store for deployments without Supabase. Keeping it on the
        # service (not module globals) means tests can create isolated instances
        # while the cached FastAPI dependency still shares one across requests.
        self._local_documents: dict[str, dict[str, Any]] = {}
        self._local_pages: dict[str, list[dict[str, Any]]] = {}
        self._local_progress: dict[str, dict[str, Any]] = {}
        self._local_chats: dict[str, list[dict[str, Any]]] = {}
        self._local_highlights: dict[str, list[dict[str, Any]]] = {}
        self._local_bookmarks: dict[str, list[dict[str, Any]]] = {}
        self._local_usage: list[dict[str, Any]] = []
        # Original PDF bytes for the API proxy. Kept even when Supabase Storage
        # holds a copy so the reader works during a storage outage.
        self._local_pdfs: dict[str, bytes] = {}
        # WebP first-page covers mirrored from Storage for the same reason.
        self._local_covers: dict[str, bytes] = {}
        # Batch 18: original photo pages for ``image`` documents, keyed by
        # document id then 1-based page number (hot cache + memory-store
        # fallback; permanent storage is Supabase Storage).
        self._local_images: dict[str, dict[int, bytes]] = {}

    def _use_memory_store(self) -> bool:
        """True when no Supabase client is configured or injected.

        An injected client always wins so tests and callers that deliberately
        hand in a backend keep using it even when environment credentials are
        absent.
        """
        if self._client is not None:
            return False
        settings = get_settings()
        return not (settings.supabase_url and settings.supabase_key)

    def is_persistent(self) -> bool:
        """True when documents are written to Supabase (not the memory proxy).

        The upload endpoint uses this to decide whether background
        finalization (embeddings, archival uploads) has any real work to do.
        """
        return not self._use_memory_store()

    @staticmethod
    def _persistable_source_url(source_url: str | None) -> str | None:
        """Normalize a source URL, dropping browser-session-only handles."""
        safe = (source_url or "").strip() or None
        if safe and safe.lower().startswith(NON_PERSISTABLE_URL_PREFIXES):
            # Never store ``blob:``/``data:``/``javascript:`` handles: they only
            # exist in the browser session that created them and would make the
            # document unreadable after a refresh or on another device.
            logger.warning("Dropping non-persistable source_url: %s", safe)
            return None
        return safe

    @property
    def client(self) -> Client:
        if self._client is None:
            self._client = get_supabase_client()
        return self._client

    # -- embeddings ---------------------------------------------------------
    def _embed(self, texts: Sequence[str], task_type: str) -> list[list[float]]:
        if not texts:
            return []
        vectors: list[list[float]] = []
        # Batch here (not only inside the default provider) so injected
        # embedders and the hosted Gemini client both stay under the memory
        # ceiling on large PDFs.
        for start in range(0, len(texts), EMBED_BATCH_SIZE):
            batch = list(texts[start : start + EMBED_BATCH_SIZE])
            batch_vectors = self._embedder(batch, task_type)
            if len(batch_vectors) != len(batch):
                raise MemoryError("Embedding provider returned the wrong number of vectors.")
            expected = get_settings().embedding_dimensions
            if any(len(vector) != expected for vector in batch_vectors):
                raise MemoryError(
                    f"Embedding provider must return {expected}-dimensional vectors."
                )
            vectors.extend(batch_vectors)
        return vectors

    # -- writes -------------------------------------------------------------
    def _run(self, query: Any, action: str) -> Any:
        try:
            return query.execute()
        except MemoryError:
            raise
        except Exception as exc:
            raise MemoryError(f"Supabase {action} failed.") from exc

    def _insert(
        self,
        table: str,
        rows: Sequence[dict[str, Any]],
        batch_size: int = WRITE_BATCH_SIZE,
    ) -> list[dict[str, Any]]:
        inserted: list[dict[str, Any]] = []
        size = batch_size if batch_size > 0 else WRITE_BATCH_SIZE
        for start in range(0, len(rows), size):
            batch = list(rows[start : start + size])
            response = self._run(self.client.table(table).insert(batch), f"insert into {table}")
            inserted.extend(response.data or [])
        return inserted

    # -- ownership ----------------------------------------------------------
    @staticmethod
    def _owner_columns(identity: Identity | None) -> dict[str, Any]:
        """Columns written on creation so the row belongs to this caller."""
        if identity is None:
            return {}
        if identity.user_id:
            return {"user_id": identity.user_id, "guest_id": None}
        if identity.guest_id:
            return {"user_id": None, "guest_id": identity.guest_id}
        return {}

    @staticmethod
    def _owns(row: dict[str, Any], identity: Identity | None) -> bool:
        """Apply the same user/guest partition rules to local and remote rows.

        Rows with both ``user_id`` and ``guest_id`` unset predate accounts (or
        were written by a legacy single-tenant client). They stay visible to
        every caller so an old library never disappears after signing in.
        """
        if identity is None:
            return True
        row_user = row.get("user_id")
        row_guest = row.get("guest_id")
        if row_user is None and row_guest is None:
            return True
        return bool(
            (identity.user_id and row_user == identity.user_id)
            or (identity.guest_id and row_guest == identity.guest_id)
        )

    def _ingest_local(
        self,
        document: ParsedDocument,
        *,
        title: str,
        source_url: str | None,
        identity: Identity | None,
        document_id: str | None = None,
        toc: Sequence[dict[str, Any]] | None = None,
        pdf_bytes: bytes | None = None,
        cover_bytes: bytes | None = None,
        storage_path: str | None = None,
        cover_path: str | None = None,
    ) -> str:
        pages = [page for page in document.pages if page.text.strip()]
        if not pages:
            raise MemoryError("Document contains no text to ingest.")

        safe_source_url = self._persistable_source_url(source_url)

        document_id = document_id or str(uuid.uuid4())
        now = _now_iso()
        self._local_documents[document_id] = {
            "id": document_id,
            "title": (title or "").strip() or "Untitled document",
            "source_type": document.kind,
            "source_url": safe_source_url,
            "total_pages": len(document.pages),
            "word_count": sum(len(page.text.split()) for page in pages),
            "created_at": now,
            "updated_at": now,
            "last_opened_at": None,
            "toc": normalize_toc(toc),
            "pdf_path": storage_path,
            "storage_path": storage_path,
            "file_available": bool(storage_path),
            "cover_path": cover_path,
            **self._owner_columns(identity),
        }
        self._local_pages[document_id] = [
            self._page_row(document_id, page)
            for page in pages
        ]
        if cover_bytes:
            self._local_covers[document_id] = cover_bytes
        # Original PDF bytes are persisted in Supabase Storage (never a
        # process-memory fallback) so a Render restart cannot lose them.
        _ = pdf_bytes
        return document_id

    def _list_local(self, identity: Identity | None) -> list[dict[str, Any]]:
        rows = [
            dict(row)
            for row in self._local_documents.values()
            if self._owns(row, identity)
        ]
        rows.sort(key=lambda row: str(row.get("created_at") or ""), reverse=True)
        return rows

    def _get_local(
        self,
        document_id: str,
        identity: Identity | None,
        *,
        touch: bool = False,
    ) -> dict[str, Any] | None:
        row = self._local_documents.get(document_id)
        if row is None or not self._owns(row, identity):
            return None
        if touch:
            row["last_opened_at"] = _now_iso()
        progress = self._local_progress.get(document_id)
        return {
            "document": dict(row),
            "pages": [dict(page) for page in self._local_pages.get(document_id, [])],
            "progress": dict(progress) if progress else None,
        }

    def _touch_local(self, document_id: str) -> None:
        row = self._local_documents.get(document_id)
        if row is not None:
            row["last_opened_at"] = _now_iso()

    def _delete_local(self, document_id: str, identity: Identity | None) -> bool:
        """Remove a local document and all local children. Returns ``False``
        when the id is not present for this caller."""
        row = self._local_documents.get(document_id)
        if row is None or not self._owns(row, identity):
            return False
        # The mirrored row is the last thing that remembers the storage object.
        self._remove_pdf_paths(row)
        self._remove_cover(row.get("cover_path"))
        self._remove_page_images(row, identity)
        self._local_documents.pop(document_id, None)
        self._local_pages.pop(document_id, None)
        self._local_progress.pop(document_id, None)
        self._local_chats.pop(document_id, None)
        self._local_highlights.pop(document_id, None)
        self._local_bookmarks.pop(document_id, None)
        self._local_pdfs.pop(document_id, None)
        self._local_covers.pop(document_id, None)
        self._local_images.pop(document_id, None)
        for usage_row in self._local_usage:
            if usage_row.get("document_id") == document_id:
                # Mirror ``on delete set null`` so lifetime totals survive but
                # deleted books disappear from per-book and highlight listings.
                usage_row["document_id"] = None
        return True

    def _search_local(
        self,
        document_id: str,
        query: str,
        identity: Identity | None,
        match_count: int,
    ) -> list[dict[str, Any]]:
        """Rank local pages by naive keyword overlap.

        This keeps recap/chat usable when embeddings or Supabase are
        unavailable; the model still receives real page text and page numbers.
        """
        result = self._get_local(document_id, identity)
        if result is None:
            return []
        terms = {term for term in re.findall(r"\w+", query.lower()) if len(term) > 1}
        passages: list[dict[str, Any]] = []
        for page in result["pages"]:
            text = str(page.get("content") or page.get("text") or "")
            try:
                number = int(page.get("page_number") or 1)
            except (TypeError, ValueError):
                number = 1
            for chunk in chunk_text(text, self.chunk_size, self.chunk_overlap):
                lowered = chunk.lower()
                score = (
                    sum(1 for term in terms if term in lowered) / len(terms)
                    if terms
                    else 0.0
                )
                passages.append(
                    {
                        "document_id": document_id,
                        "page_number": number,
                        "chunk_text": chunk,
                        "similarity": score,
                    }
                )
        passages.sort(key=lambda row: row["similarity"], reverse=True)
        return passages[:match_count]

    def ingest_document(
        self,
        document: ParsedDocument,
        *,
        title: str,
        source_url: str | None = None,
        identity: Identity | None = None,
        toc: Sequence[dict[str, Any]] | None = None,
        pdf_bytes: bytes | None = None,
    ) -> str:
        """Store a parsed document, its pages, and embedded chunks.

        Returns the new document id. Chunking and embedding happen automatically.
        PDF uploads also persist the original bytes (in Supabase Storage and the
        in-memory proxy store) plus the embedded outline as ``toc``.
        """
        if document.kind not in DOCUMENT_SOURCE_TYPES:
            raise MemoryError(f"Unsupported source type: {document.kind!r}.")

        outline = normalize_toc(toc)
        raw_pdf = bytes(pdf_bytes) if pdf_bytes else None

        cover_bytes: bytes | None = None
        if raw_pdf and raw_pdf.lstrip().startswith(b"%PDF"):
            try:
                cover_bytes = render_pdf_cover(raw_pdf)
            except Exception as exc:  # noqa: BLE001 - a missing cover never blocks ingest
                logger.warning("Could not render a cover for %s: %s", title, exc)
                cover_bytes = None

        # Original PDF bytes go straight to permanent Supabase Storage before
        # any row is created. A missing bucket/config or failed upload raises
        # StorageUnavailableError (HTTP 503 at the router) instead of silently
        # keeping the file in process memory where a restart would lose it.
        document_id = str(uuid.uuid4())
        storage_path = (
            self._upload_pdf(document_id, raw_pdf, identity=identity)
            if raw_pdf
            else None
        )
        cover_path = self._upload_cover(document_id, cover_bytes) if cover_bytes else None

        # Mirror every create into the shared in-memory store. Reads and the
        # library must work even when Supabase is slow, misconfigured or
        # missing columns. The same id is reused for the Supabase row so both
        # stores describe one document instead of two split-brain copies.
        local_id = self._ingest_local(
            document,
            title=title,
            source_url=source_url,
            identity=identity,
            document_id=document_id,
            toc=outline,
            cover_bytes=cover_bytes,
            storage_path=storage_path,
            cover_path=cover_path,
        )
        if self._use_memory_store():
            return local_id

        pages = [page for page in document.pages if page.text.strip()]
        if not pages:
            raise MemoryError("Document contains no text to ingest.")

        safe_source_url = self._persistable_source_url(source_url)

        try:
            word_count = sum(len(page.text.split()) for page in pages)
            now = _now_iso()
            document_row = {
                "id": document_id,
                "title": (title or "").strip() or "Untitled document",
                "source_type": document.kind,
                "source_url": safe_source_url,
                "total_pages": len(document.pages),
                "word_count": word_count,
                "created_at": now,
                "updated_at": now,
                "toc": outline,
                "pdf_path": storage_path,
                "storage_path": storage_path,
                "file_available": bool(storage_path),
                "cover_path": cover_path,
                **self._owner_columns(identity),
            }
            self._insert_document_row(document_row)
        except MemoryError as exc:
            logger.warning(
                "Supabase document insert failed for %s: %s",
                document_id,
                exc,
            )
            if raw_pdf:
                self._discard_local_ingest(document_id)
                self._remove_pdf(storage_path)
                raise StorageUnavailableError(
                    "The original PDF could not be recorded in Supabase; "
                    "nothing was saved. Please try again."
                ) from exc
            return document_id

        try:
            self._insert_page_rows(
                [self._page_row(document_id, page) for page in pages]
            )
            self._embed_and_insert_chunks(document_id, document)
        except MemoryError as exc:
            logger.warning(
                "Supabase ingest failed; document %s is still available from the "
                "in-memory store: %s",
                document_id,
                exc,
            )

        return document_id

    def _discard_local_ingest(self, document_id: str) -> None:
        """Undo a local mirror created for an upload that failed to persist."""
        self._local_documents.pop(document_id, None)
        self._local_pages.pop(document_id, None)
        self._local_progress.pop(document_id, None)
        self._local_chats.pop(document_id, None)
        self._local_highlights.pop(document_id, None)
        self._local_bookmarks.pop(document_id, None)
        self._local_pdfs.pop(document_id, None)
        self._local_covers.pop(document_id, None)

    def ingest_document_fast(
        self,
        document: ParsedDocument,
        *,
        title: str,
        source_url: str | None = None,
        identity: Identity | None = None,
        toc: Sequence[dict[str, Any]] | None = None,
        pdf_bytes: bytes | None = None,
        cover_bytes: bytes | None = None,
    ) -> str:
        """Persist a fast-path upload: document row + batched page rows only.

        Chunk embeddings, archival storage uploads and rich structured-block
        replacement are deferred to :meth:`finalize_document_ingest` (run from
        FastAPI ``BackgroundTasks``) so ``POST /api/documents/upload`` returns
        ``201`` in seconds even on Render's 0.1-CPU free tier. Page rows go in
        as ONE batched insert — never a per-page loop.
        """
        if document.kind not in DOCUMENT_SOURCE_TYPES:
            raise MemoryError(f"Unsupported source type: {document.kind!r}.")

        outline = normalize_toc(toc)
        pages = [page for page in document.pages if page.text.strip()]
        if not pages:
            raise MemoryError("Document contains no text to ingest.")

        document_id = str(uuid.uuid4())
        raw_pdf = bytes(pdf_bytes) if pdf_bytes else None
        # The original bytes are uploaded synchronously — before the 201 is
        # returned — so a Render restart can never strand a text-only row whose
        # Document View later 404s. Storage problems surface as HTTP 503.
        storage_path = (
            self._upload_pdf(document_id, raw_pdf, identity=identity)
            if raw_pdf
            else None
        )
        cover_path = self._upload_cover(document_id, cover_bytes) if cover_bytes else None
        self._ingest_local(
            document,
            title=title,
            source_url=source_url,
            identity=identity,
            document_id=document_id,
            toc=outline,
            cover_bytes=cover_bytes,
            storage_path=storage_path,
            cover_path=cover_path,
        )
        if self._use_memory_store():
            return document_id

        safe_source_url = self._persistable_source_url(source_url)
        word_count = sum(len(page.text.split()) for page in pages)
        now = _now_iso()
        document_row = {
            "id": document_id,
            "title": (title or "").strip() or "Untitled document",
            "source_type": document.kind,
            "source_url": safe_source_url,
            "total_pages": len(document.pages),
            "word_count": word_count,
            "created_at": now,
            "updated_at": now,
            "toc": outline,
            "pdf_path": storage_path,
            "storage_path": storage_path,
            "file_available": bool(storage_path),
            "cover_path": cover_path,
            **self._owner_columns(identity),
        }
        try:
            self._insert_document_row(document_row)
        except MemoryError as exc:
            logger.warning("Supabase fast ingest failed for %s: %s", document_id, exc)
            if raw_pdf:
                self._discard_local_ingest(document_id)
                self._remove_pdf(storage_path)
                raise StorageUnavailableError(
                    "The original PDF could not be recorded in Supabase; "
                    "nothing was saved. Please try again."
                ) from exc
            return document_id

        try:
            self._insert_page_rows(
                [self._page_row(document_id, page) for page in pages]
            )
        except MemoryError as exc:
            logger.warning(
                "Supabase page insert failed; document %s is still available "
                "from the in-memory store: %s",
                document_id,
                exc,
            )

        return document_id

    def finalize_document_ingest(
        self,
        document_id: str,
        *,
        document: ParsedDocument,
        pdf_bytes: bytes | None = None,
        cover_bytes: bytes | None = None,
        replace_pages: bool = False,
    ) -> None:
        """Background completion for fast uploads. Never raises.

        Uploads the archival PDF/cover to Supabase Storage, replaces the page
        rows when ``replace_pages`` is set and the (re-parsed or AI-enhanced)
        ``document`` carries richer structured blocks than the fast insert
        wrote, and embeds chunks for recap/chat retrieval. Any failure leaves
        the text-only document fully readable, so background problems are
        logged, not surfaced.
        """
        if self._use_memory_store():
            return

        # The original PDF was already uploaded synchronously by
        # ``ingest_document_fast``. Only repair missing cover/PDF pointers here
        # (e.g. an upload path from an older caller) without ever overwriting a
        # path that already points at the permanent object.
        try:
            local_row = self._local_documents.get(document_id)
            path_updates: dict[str, Any] = {}
            existing_pdf = None
            existing_cover = None
            if local_row is not None:
                existing_pdf = local_row.get("storage_path") or local_row.get("pdf_path")
                existing_cover = local_row.get("cover_path")
            if pdf_bytes and not existing_pdf:
                pdf_path = self._upload_pdf(
                    document_id, pdf_bytes, identity=None, row=local_row
                )
                if pdf_path:
                    path_updates["pdf_path"] = pdf_path
                    path_updates["storage_path"] = pdf_path
                    path_updates["file_available"] = True
            if cover_bytes and not existing_cover:
                cover_path = self._upload_cover(document_id, cover_bytes)
                if cover_path:
                    path_updates["cover_path"] = cover_path
            if path_updates:
                if local_row is not None:
                    local_row.update(path_updates)
                self._run(
                    self.client.table("documents")
                    .update(path_updates)
                    .eq("id", document_id),
                    "update document asset paths",
                )
        except MemoryError as exc:
            logger.warning(
                "Archival upload failed for %s (document stays readable): %s",
                document_id,
                exc,
            )

        pages = [page for page in document.pages if page.text.strip()]
        has_rich_blocks = any(getattr(page, "blocks", ()) for page in pages)
        if replace_pages and pages and has_rich_blocks:
            try:
                self._replace_page_rows(document_id, pages)
            except MemoryError as exc:
                logger.warning(
                    "Rich page replacement failed for %s (keeping fast rows): %s",
                    document_id,
                    exc,
                )

        try:
            self._embed_and_insert_chunks(document_id, document)
        except MemoryError as exc:
            logger.warning(
                "Embedding failed for %s (recap/chat fall back to keywords): %s",
                document_id,
                exc,
            )

    def _replace_page_rows(self, document_id: str, pages: Sequence[Any]) -> None:
        """Swap a document's page rows via one delete + one batched insert.

        Used when background enhancement produces richer structured blocks
        than the fast upload wrote. Two round-trips regardless of page count —
        never a per-page loop on the wire.
        """
        rows = [self._page_row(document_id, page) for page in pages]
        self._run(
            self.client.table("document_pages").delete().eq("document_id", document_id),
            "delete document pages",
        )
        self._insert_page_rows(rows)
        self._local_pages[document_id] = [dict(row) for row in rows]

    def _embed_and_insert_chunks(
        self, document_id: str, document: ParsedDocument
    ) -> None:
        """Chunk a document, embed the chunks, and batch-insert them."""
        chunk_rows: list[dict[str, Any]] = []
        for page in document.pages:
            if not page.text.strip():
                continue
            for chunk in chunk_text(page.text, self.chunk_size, self.chunk_overlap):
                chunk_rows.append(
                    {
                        "document_id": document_id,
                        "page_number": page.number,
                        "chunk_text": chunk,
                    }
                )
        if not chunk_rows:
            return
        vectors = self._embed(
            [row["chunk_text"] for row in chunk_rows],
            "RETRIEVAL_DOCUMENT",
        )
        for row, vector in zip(chunk_rows, vectors, strict=True):
            row["embedding"] = vector
        self._insert("document_chunks", chunk_rows)

    @staticmethod
    def _page_row(document_id: str, page: Any) -> dict[str, Any]:
        """Build a ``document_pages`` row including structured extraction data."""
        row: dict[str, Any] = {
            "document_id": document_id,
            "page_number": page.number,
            "content": page.text,
        }
        blocks = getattr(page, "blocks", ()) or ()
        if blocks:
            row["blocks"] = [
                block.as_dict() if hasattr(block, "as_dict") else dict(block)
                for block in blocks
            ]
        clean_html = getattr(page, "clean_html", "") or ""
        if clean_html:
            row["clean_html"] = clean_html
        markdown = getattr(page, "markdown", "") or ""
        if markdown:
            row["markdown"] = markdown
        return row

    def _insert_page_rows(self, rows: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
        """Insert page rows, dropping structured columns missing in Supabase."""
        prepared = [dict(row) for row in rows]
        strip_order = [
            name for name in OPTIONAL_PAGE_COLUMNS if any(name in row for row in prepared)
        ]
        while True:
            try:
                return self._insert(
                    "document_pages",
                    prepared,
                    batch_size=PAGE_INSERT_BATCH_SIZE,
                )
            except MemoryError as exc:
                missing = _missing_column_name(exc)
                target = None
                if missing and missing in OPTIONAL_PAGE_COLUMNS and any(
                    missing in row for row in prepared
                ):
                    target = missing
                elif strip_order:
                    target = strip_order.pop(0)
                if not target:
                    raise
                for row in prepared:
                    row.pop(target, None)
                logger.warning(
                    "Supabase document_pages has no %r column; retrying the "
                    "insert without it",
                    target,
                )

    def _insert_document_row(self, row: dict[str, Any]) -> dict[str, Any]:
        """Insert a documents row, stripping optional columns Supabase rejects.

        Older projects can be missing ownership/metadata columns (``guest_id``,
        ``user_id``, ``word_count``, ``last_opened_at``). PostgREST then fails
        the whole insert; retrying without the offending column keeps the
        document persisted instead of failing silently.
        """
        candidate = dict(row)
        strip_order = [
            name for name in OPTIONAL_DOCUMENT_COLUMNS if name in candidate
        ]
        while True:
            try:
                created = self._insert("documents", [candidate])
            except MemoryError as exc:
                missing = _missing_column_name(exc)
                if missing and missing in candidate and missing != "id":
                    candidate.pop(missing, None)
                    logger.warning(
                        "Supabase documents table has no %r column; retrying "
                        "the insert without it",
                        missing,
                    )
                    continue
                if missing is None or not strip_order:
                    raise
                candidate.pop(strip_order.pop(0), None)
                logger.warning(
                    "Supabase rejected an optional documents column; retrying "
                    "the insert with fewer columns"
                )
                continue
            if not created:
                raise MemoryError("Supabase did not return the created document.")
            return created[0]

    # -- original PDF storage ----------------------------------------------
    def _storage_bucket(self) -> Any:
        """Return the Supabase Storage bucket handle for original PDFs."""
        return self.client.storage.from_(PDF_STORAGE_BUCKET)

    @staticmethod
    def _owner_segment(
        identity: Identity | None = None,
        row: dict[str, Any] | None = None,
    ) -> str:
        """Folder name under the private bucket for a document's owner."""
        candidate: Any = None
        if isinstance(row, dict):
            candidate = row.get("user_id") or row.get("guest_id")
        if not candidate and identity is not None:
            candidate = identity.user_id or identity.guest_id
        text = str(candidate or "").strip()
        return text or "anonymous"

    @classmethod
    def pdf_storage_path(
        cls,
        document_id: str,
        identity: Identity | None = None,
        row: dict[str, Any] | None = None,
    ) -> str:
        """Object key inside the ``documents`` bucket: ``{owner}/{id}.pdf``."""
        return f"{cls._owner_segment(identity, row)}/{document_id}.pdf"

    def _upload_pdf(
        self,
        document_id: str,
        data: bytes | None,
        *,
        identity: Identity | None = None,
        row: dict[str, Any] | None = None,
    ) -> str | None:
        """Upload original PDF bytes to permanent Supabase Storage.

        Returns the object path (``{owner_id}/{document_id}.pdf``) on success.
        Raises :class:`StorageUnavailableError` when Supabase Storage is not
        configured or the upload fails — never silently falls back to process
        memory or local disk.
        """
        if not data:
            return None
        if self._use_memory_store():
            raise StorageUnavailableError(
                "Supabase Storage is not configured: set SUPABASE_URL and "
                "SUPABASE_SERVICE_ROLE_KEY to store original PDFs permanently."
            )
        path = self.pdf_storage_path(document_id, identity, row)
        try:
            self._storage_bucket().upload(
                path,
                data,
                {"content-type": PDF_CONTENT_TYPE, "upsert": "true"},
            )
        except Exception as exc:
            logger.warning(
                "Could not upload the original PDF for %s to Supabase Storage: %s",
                document_id,
                exc,
            )
            raise StorageUnavailableError(
                "Could not upload the original PDF to Supabase Storage. "
                f"Please try again. ({exc})"
            ) from exc
        return path

    def _remove_pdf_paths(self, row: dict[str, Any] | None) -> None:
        """Best-effort delete of every stored PDF path recorded on a row."""
        if not isinstance(row, dict):
            return
        paths = {
            str(value)
            for value in (row.get("storage_path"), row.get("pdf_path"))
            if value
        }
        for path in paths:
            self._remove_pdf(path)

    def _remove_pdf(self, path: Any) -> None:
        """Best-effort delete of a stored PDF object.

        Deleting a document must not fail (or leave an orphaned object behind)
        because Storage is transiently unavailable, so errors are logged only.
        """
        if not path or self._use_memory_store():
            return
        try:
            self._storage_bucket().remove([str(path)])
        except Exception as exc:  # noqa: BLE001 - storage SDK raises many types
            logger.warning(
                "Could not delete the original PDF at %s from Supabase Storage: %s",
                path,
                exc,
            )

    def _upload_cover(self, document_id: str, data: bytes | None) -> str | None:
        """Upload a rendered WebP cover to Supabase Storage under ``covers/``."""
        if not data or self._use_memory_store():
            return None
        path = f"covers/{document_id}.webp"
        try:
            self._storage_bucket().upload(
                path,
                data,
                {"content-type": COVER_CONTENT_TYPE, "upsert": "true"},
            )
        except Exception as exc:  # noqa: BLE001 - cover upload is best effort
            logger.warning(
                "Could not upload the cover for %s to Supabase Storage: %s",
                document_id,
                exc,
            )
            return None
        return path

    def _remove_cover(self, path: Any) -> None:
        """Best-effort delete of a stored cover object."""
        if not path or self._use_memory_store():
            return
        try:
            self._storage_bucket().remove([str(path)])
        except Exception as exc:  # noqa: BLE001 - deletion must not fail
            logger.warning(
                "Could not delete the cover at %s from Supabase Storage: %s",
                path,
                exc,
            )

    def pdf_url(
        self,
        document_id: str,
        document: dict[str, Any] | None = None,
    ) -> str | None:
        """Return a URL the reader can fetch the original PDF from.

        Prefers a short-lived Supabase Storage signed URL. Falls back to the
        streaming API route (``/api/documents/{id}/file``) which downloads the
        object with the service-role key (or serves a cached copy).
        """
        row = document if document is not None else self._local_documents.get(document_id)
        path = (row or {}).get("storage_path") or (row or {}).get("pdf_path") if row else None
        if path and not self._use_memory_store():
            try:
                response = self._storage_bucket().create_signed_url(
                    str(path), PDF_SIGNED_URL_TTL
                )
            except Exception as exc:  # noqa: BLE001 - storage SDK raises many types
                logger.warning(
                    "Could not sign the PDF URL for %s; using the API route: %s",
                    document_id,
                    exc,
                )
            else:
                signed = None
                if isinstance(response, dict):
                    signed = response.get("signedURL") or response.get("signedUrl")
                if signed:
                    return str(signed)

        if document_id in self._local_pdfs or path:
            return f"/api/documents/{document_id}/file"
        return None

    def cover_url(
        self,
        document_id: str,
        document: dict[str, Any] | None = None,
    ) -> str | None:
        """Return a URL for a PDF's rendered WebP cover, if it has one.

        Mirrors :meth:`pdf_url`: a short-lived signed Storage URL is preferred
        and the API proxy (``/api/documents/{id}/cover``) is the fallback.
        """
        row = document if document is not None else self._local_documents.get(document_id)
        path = (row or {}).get("cover_path") if row else None
        if path and not self._use_memory_store():
            try:
                response = self._storage_bucket().create_signed_url(
                    str(path), COVER_SIGNED_URL_TTL
                )
            except Exception as exc:  # noqa: BLE001 - signing is best effort
                logger.warning(
                    "Could not sign the cover URL for %s; using the API proxy: %s",
                    document_id,
                    exc,
                )
            else:
                signed = None
                if isinstance(response, dict):
                    signed = response.get("signedURL") or response.get("signedUrl")
                if signed:
                    return str(signed)

        if document_id in self._local_covers or path:
            return f"/api/documents/{document_id}/cover"
        return None

    def get_cover(
        self,
        document_id: str,
        identity: Identity | None = None,
    ) -> bytes | None:
        """Return the stored WebP cover bytes for a document, if any."""
        local_row = self._local_documents.get(document_id)
        if local_row is not None and not self._owns(local_row, identity):
            return None
        cached = self._local_covers.get(document_id)
        if cached:
            return cached
        if self._use_memory_store():
            return None

        try:
            document = self._fetch_document(document_id, identity)
        except MemoryError as exc:
            logger.warning("Could not look up the cover for %s: %s", document_id, exc)
            return None
        if document is None:
            return None

        path = str(document.get("cover_path") or "")
        if not path:
            return None
        try:
            data = self._storage_bucket().download(path)
        except Exception as exc:  # noqa: BLE001 - storage SDK raises many types
            logger.warning(
                "Could not download the cover for %s from storage: %s",
                document_id,
                exc,
            )
            return None
        if isinstance(data, (bytes, bytearray)):
            return bytes(data)
        return None

    @staticmethod
    def _looks_like_missing_object(exc: BaseException) -> bool:
        message = str(exc).lower()
        return any(
            marker in message
            for marker in ("not found", "not exist", "404", "nosuchkey", "no such file")
        )

    def _mark_file_unavailable(self, document_id: str) -> None:
        """Record that the stored object is gone so the reader can show Restore."""
        local_row = self._local_documents.get(document_id)
        if local_row is not None:
            local_row["file_available"] = False
        if self._use_memory_store():
            return
        try:
            self._run(
                self.client.table("documents")
                .update({"file_available": False})
                .eq("id", document_id),
                "mark PDF unavailable",
            )
        except MemoryError as exc:
            logger.warning(
                "Could not mark the PDF for %s as unavailable: %s", document_id, exc
            )

    def get_pdf(
        self,
        document_id: str,
        identity: Identity | None = None,
    ) -> bytes | None:
        """Return the original PDF bytes for a document, if it has any."""
        local_row = self._local_documents.get(document_id)
        if local_row is not None and not self._owns(local_row, identity):
            return None
        cached = self._local_pdfs.get(document_id)
        if cached:
            return cached
        if self._use_memory_store():
            return None

        try:
            document = self._fetch_document(document_id, identity)
        except MemoryError as exc:
            logger.warning("Could not look up the PDF for %s: %s", document_id, exc)
            return None
        if document is None:
            return None

        path = str(document.get("storage_path") or document.get("pdf_path") or "")
        if not path:
            return None
        try:
            data = self._storage_bucket().download(path)
        except Exception as exc:  # noqa: BLE001 - storage SDK raises many types
            logger.warning(
                "Could not download the original PDF for %s from storage: %s",
                document_id,
                exc,
            )
            if self._looks_like_missing_object(exc):
                self._mark_file_unavailable(document_id)
            return None
        if isinstance(data, (bytes, bytearray)):
            return bytes(data)
        return None

    # -- Batch 18: image documents + on-device OCR commits -------------------
    @classmethod
    def page_image_storage_path(
        cls,
        document_id: str,
        page_number: int,
        identity: Identity | None = None,
        row: dict[str, Any] | None = None,
    ) -> str:
        """Object key for one photo page: ``{owner}/{id}/page-{n}.jpg``.

        The extension is a fixed label — the ORIGINAL bytes are stored
        untouched (no re-encoding), and the serving endpoint sniffs the real
        image format from magic numbers.
        """
        number = max(int(page_number or 1), 1)
        owner = cls._owner_segment(identity, row)
        return f"{owner}/{document_id}/page-{number}{IMAGE_PAGE_STORAGE_EXTENSION}"

    def _upload_page_image(
        self,
        document_id: str,
        page_number: int,
        data: bytes,
        *,
        content_type: str | None = None,
        identity: Identity | None = None,
        row: dict[str, Any] | None = None,
    ) -> str:
        """Upload one original photo page to permanent Supabase Storage.

        Raises :class:`StorageUnavailableError` when Supabase Storage is not
        configured or the upload fails — never silently falls back to process
        memory (same contract as the original PDF upload).
        """
        if self._use_memory_store():
            raise StorageUnavailableError(
                "Supabase Storage is not configured: set SUPABASE_URL and "
                "SUPABASE_SERVICE_ROLE_KEY to store photo pages permanently."
            )
        path = self.page_image_storage_path(document_id, page_number, identity, row)
        try:
            self._storage_bucket().upload(
                path,
                data,
                {"content-type": content_type or "image/jpeg", "upsert": "true"},
            )
        except Exception as exc:
            logger.warning(
                "Could not upload the page image for %s (page %d): %s",
                document_id,
                page_number,
                exc,
            )
            raise StorageUnavailableError(
                "Could not upload the photo page to Supabase Storage. "
                f"Please try again. ({exc})"
            ) from exc
        return path

    def _remove_page_images(
        self,
        row: dict[str, Any] | None,
        identity: Identity | None = None,
    ) -> None:
        """Best-effort delete of the stored photo pages of an image document.

        Paths are deterministic (``{owner}/{id}/page-{n}.jpg``), so deletion
        only needs the page count — taken from the documents row, with the
        local mirror as a fallback.
        """
        if not isinstance(row, dict):
            return
        if str(row.get("source_type") or "") != "image":
            return
        document_id = str(row.get("id") or "")
        if not document_id or self._use_memory_store():
            return
        try:
            count = int(row.get("total_pages") or 0)
        except (TypeError, ValueError):
            count = 0
        if count <= 0:
            count = len(self._local_pages.get(document_id, []))
        for number in range(1, max(count, 0) + 1):
            self._remove_pdf(
                self.page_image_storage_path(document_id, number, identity, row)
            )

    @staticmethod
    def _ocr_page_row(document_id: str, page: dict[str, Any]) -> dict[str, Any]:
        """Build a ``document_pages`` row carrying OCR text + metadata.

        The ``ocr_*`` columns arrive with migration 014; ``_insert_page_rows``
        strips whichever of them an older project lacks (text-only retry).
        """
        row: dict[str, Any] = {
            "document_id": document_id,
            "page_number": page["page_number"],
            "content": page["text"],
        }
        has_ocr = (
            page.get("ocr_language")
            or page.get("ocr_confidence") is not None
            or page.get("ocr_boxes")
        )
        if has_ocr:
            row["ocr_source"] = "tesseract"
            if page.get("ocr_language"):
                row["ocr_language"] = page["ocr_language"]
            if page.get("ocr_confidence") is not None:
                row["ocr_confidence"] = page["ocr_confidence"]
            if page.get("ocr_boxes"):
                row["ocr_boxes"] = page["ocr_boxes"]
        return row

    def create_image_document(
        self,
        *,
        title: str,
        pages: Sequence[dict[str, Any]],
        images: Sequence[bytes | None],
        content_types: Sequence[str | None] = (),
        identity: Identity | None = None,
    ) -> dict[str, Any]:
        """Persist a multi-page image document created by client-side OCR.

        ``pages`` carries one dict per photo (``page_number``, ``text`` — the
        cleaned OCR text, optional ``ocr_boxes``/``ocr_confidence``/
        ``ocr_language``); ``images`` holds the ORIGINAL photo bytes in the
        same order. The bytes go to permanent Supabase Storage (Batch 12
        pattern) and the OCR text/boxes to ``document_pages``.

        Returns ``{"document_id", "page_count", "persisted"}``.
        """
        if not pages:
            raise MemoryError("An image document needs at least one page.")
        if len(pages) > MAX_IMAGE_PAGES:
            raise MemoryError(f"An image document is limited to {MAX_IMAGE_PAGES} pages.")
        if len(images) != len(pages):
            raise MemoryError("Every page needs its original image bytes.")

        normalized: list[dict[str, Any]] = []
        for index, item in enumerate(pages, start=1):
            if not isinstance(item, dict):
                raise MemoryError("Each OCR page must be an object.")
            raw_number = item.get("page_number")
            try:
                number = int(raw_number) if raw_number not in (None, "") else index
            except (TypeError, ValueError):
                number = index
            text = str(item.get("text") or "")
            if len(text) > MAX_OCR_PAGE_TEXT_CHARS:
                text = text[:MAX_OCR_PAGE_TEXT_CHARS]
            boxes = item.get("ocr_boxes")
            if boxes is not None and not isinstance(boxes, (dict, list)):
                boxes = None
            confidence = item.get("ocr_confidence")
            try:
                confidence_value = float(confidence) if confidence is not None else None
            except (TypeError, ValueError):
                confidence_value = None
            language = str(item.get("ocr_language") or "").strip()[:16] or None
            normalized.append(
                {
                    "page_number": max(number, 1),
                    "text": text,
                    "ocr_boxes": boxes,
                    "ocr_confidence": confidence_value,
                    "ocr_language": language,
                }
            )

        document_id = str(uuid.uuid4())
        now = _now_iso()
        word_count = sum(len(page["text"].split()) for page in normalized)

        # Original bytes: permanent Supabase Storage when configured, the
        # in-memory store otherwise. A storage failure raises
        # StorageUnavailableError (HTTP 503) — the same contract as the
        # original PDF upload, so a 201 can never strand a photo-less row.
        limit_mb = MAX_IMAGE_PAGE_BYTES // (1024 * 1024)
        for index, (page, data) in enumerate(
            zip(normalized, images, strict=True), start=1
        ):
            raw = bytes(data) if data else b""
            if not raw:
                continue
            if len(raw) > MAX_IMAGE_PAGE_BYTES:
                raise MemoryError(
                    f"Page {index} exceeds the {limit_mb} MB image limit."
                )
            if not self._use_memory_store():
                content_type = None
                if index - 1 < len(content_types) and content_types[index - 1]:
                    content_type = str(content_types[index - 1])
                self._upload_page_image(
                    document_id,
                    page["page_number"],
                    raw,
                    content_type=content_type,
                    identity=identity,
                )
            else:
                self._local_images.setdefault(document_id, {})[
                    page["page_number"]
                ] = raw

        title_text = (title or "").strip() or "Untitled image document"
        document_row = {
            "id": document_id,
            "title": title_text,
            "source_type": "image",
            "source_url": None,
            "total_pages": len(normalized),
            "word_count": word_count,
            "created_at": now,
            "updated_at": now,
            "toc": [],
            "pdf_path": None,
            "storage_path": None,
            "file_available": False,
            "cover_path": None,
            **self._owner_columns(identity),
        }
        self._local_documents[document_id] = dict(document_row)
        self._local_pages[document_id] = [
            self._ocr_page_row(document_id, page) for page in normalized
        ]
        if self._use_memory_store():
            return {
                "document_id": document_id,
                "page_count": len(normalized),
                "persisted": False,
            }

        try:
            self._insert_document_row(dict(document_row))
        except MemoryError as exc:
            logger.warning(
                "Supabase image-document insert failed for %s: %s",
                document_id,
                exc,
            )
            # Roll the uploads back so no orphaned photo objects are stranded.
            for page in normalized:
                self._remove_pdf(
                    self.page_image_storage_path(
                        document_id, page["page_number"], identity
                    )
                )
            self._local_images.pop(document_id, None)
            self._local_documents.pop(document_id, None)
            self._local_pages.pop(document_id, None)
            raise StorageUnavailableError(
                "The image document could not be recorded in Supabase; nothing "
                "was saved. Apply the latest migrations (014) and try again."
            ) from exc

        try:
            self._insert_page_rows(
                [self._ocr_page_row(document_id, page) for page in normalized]
            )
        except MemoryError as exc:
            logger.warning(
                "Supabase image page insert failed; document %s is still "
                "available from the in-memory store: %s",
                document_id,
                exc,
            )

        return {
            "document_id": document_id,
            "page_count": len(normalized),
            "persisted": True,
        }

    def get_page_image(
        self,
        document_id: str,
        page_number: int,
        identity: Identity | None = None,
    ) -> bytes | None:
        """Return one photo page's original bytes for an ``image`` document."""
        local_row = self._local_documents.get(document_id)
        if local_row is not None and not self._owns(local_row, identity):
            return None
        number = max(int(page_number or 1), 1)
        cached = self._local_images.get(document_id, {}).get(number)
        if cached:
            return cached
        if self._use_memory_store():
            return None

        try:
            document = self._fetch_document(document_id, identity)
        except MemoryError as exc:
            logger.warning(
                "Could not look up the page image for %s: %s", document_id, exc
            )
            return None
        if document is None:
            return None

        path = self.page_image_storage_path(document_id, number, None, document)
        try:
            data = self._storage_bucket().download(path)
        except Exception as exc:  # noqa: BLE001 - storage SDK raises many types
            logger.warning(
                "Could not download the page image for %s (page %d) from "
                "storage: %s",
                document_id,
                number,
                exc,
            )
            return None
        if isinstance(data, (bytes, bytearray)):
            payload = bytes(data)
            # Hot cache: later pages of the same document skip the download.
            self._local_images.setdefault(document_id, {})[number] = payload
            return payload
        return None

    def _update_page_row(
        self,
        document_id: str,
        page_number: int,
        fields: dict[str, Any],
    ) -> list[str]:
        """Update one ``document_pages`` row, dropping columns 014 lacks.

        Returns the list of stripped columns (empty on a clean update). The
        base ``content`` column is never stripped — a text-only save always
        succeeds so OCR results are never lost silently.
        """
        candidate = dict(fields)
        stripped: list[str] = []
        while True:
            try:
                self._run(
                    self.client.table("document_pages")
                    .update(candidate)
                    .eq("document_id", document_id)
                    .eq("page_number", page_number),
                    "update page OCR",
                )
                return stripped
            except MemoryError as exc:
                missing = _missing_column_name(exc)
                if missing and missing in candidate and missing != "content":
                    candidate.pop(missing, None)
                    stripped.append(missing)
                    logger.warning(
                        "Supabase document_pages has no %r column; saving the "
                        "OCR text without it",
                        missing,
                    )
                    continue
                raise

    def _reembed_pages(
        self,
        document_id: str,
        normalized: Sequence[dict[str, Any]],
    ) -> None:
        """Rebuild retrieval chunks for pages whose OCR text just changed.

        Scanned pages carry no text at ingest time, so their OCR commit is
        the first moment they become searchable (Search, Recap and the AI
        Companion all retrieve through ``document_chunks``). Existing chunks
        for the affected pages are deleted first so a forced re-scan never
        duplicates retrieval rows. Never raises: an embedding failure leaves
        the committed text fully readable.
        """
        if self._use_memory_store():
            return
        with_text = [
            page for page in normalized if str(page.get("text") or "").strip()
        ]
        if not with_text:
            return
        numbers = [int(page["page_number"]) for page in with_text]
        try:
            self._run(
                self.client.table("document_chunks")
                .delete()
                .eq("document_id", document_id)
                .in_("page_number", numbers),
                "delete stale OCR chunks",
            )
        except MemoryError as exc:
            logger.warning(
                "Could not delete stale chunks for %s: %s", document_id, exc
            )
        try:
            document = ParsedDocument(
                kind="image",
                pages=tuple(
                    ParsedPage(number=page["page_number"], text=page["text"])
                    for page in with_text
                ),
            )
            self._embed_and_insert_chunks(document_id, document)
        except MemoryError as exc:
            logger.warning(
                "Could not re-embed OCR pages for %s: %s", document_id, exc
            )

    def _refresh_document_word_count(self, document_id: str) -> None:
        """Recompute ``word_count`` from the stored page texts (best effort)."""
        local_pages = self._local_pages.get(document_id)
        if local_pages is not None:
            total = sum(
                len(str(row.get("content") or "").split()) for row in local_pages
            )
            local_row = self._local_documents.get(document_id)
            if local_row is not None:
                local_row["word_count"] = total
                local_row["updated_at"] = _now_iso()
        if self._use_memory_store():
            return
        try:
            response = self._run(
                self.client.table("document_pages")
                .select("content")
                .eq("document_id", document_id),
                "fetch page texts for word count",
            )
            rows = [row for row in (response.data or []) if isinstance(row, dict)]
            total = sum(len(str(row.get("content") or "").split()) for row in rows)
            self._update_document_fields(
                document_id, {"word_count": total, "updated_at": _now_iso()}
            )
        except MemoryError as exc:
            logger.warning(
                "Could not refresh the word count for %s: %s", document_id, exc
            )

    def update_page_ocr(
        self,
        document_id: str,
        pages: Sequence[dict[str, Any]],
        *,
        identity: Identity | None = None,
    ) -> dict[str, Any]:
        """Commit client-side OCR results for a batch of pages.

        Each page's ``content`` becomes the cleaned OCR text and the 014 OCR
        columns record the engine/language/confidence/boxes. When the 014
        migration has not been applied yet, the text still saves (boxes
        dropped) and the result carries ``columns_missing`` so the client can
        keep the boxes in IndexedDB and warn instead of failing silently.

        Returns ``{"updated": int, "columns_missing": bool, "warning": str}``.
        """
        if not pages:
            raise MemoryError("No OCR pages to save.")
        if len(pages) > MAX_IMAGE_PAGES:
            raise MemoryError(
                f"At most {MAX_IMAGE_PAGES} pages can be committed at once."
            )

        document = self._fetch_document(document_id, identity)
        if document is None:
            raise DocumentNotFoundError(f"Document {document_id} was not found.")

        normalized: list[dict[str, Any]] = []
        for item in pages:
            if not isinstance(item, dict):
                raise MemoryError("Each OCR page must be an object.")
            raw_number = item.get("page_number")
            try:
                number = int(raw_number)
            except (TypeError, ValueError):
                raise MemoryError(
                    "Every OCR page needs a valid page_number."
                ) from None
            if number < 1:
                raise MemoryError("page_number must be 1 or greater.")
            text = str(item.get("text") or "")
            if len(text) > MAX_OCR_PAGE_TEXT_CHARS:
                text = text[:MAX_OCR_PAGE_TEXT_CHARS]
            boxes = item.get("ocr_boxes")
            if boxes is not None and not isinstance(boxes, (dict, list)):
                boxes = None
            confidence = item.get("ocr_confidence")
            try:
                confidence_value = float(confidence) if confidence is not None else None
            except (TypeError, ValueError):
                confidence_value = None
            language = str(item.get("ocr_language") or "").strip()[:16] or None
            normalized.append(
                {
                    "page_number": number,
                    "text": text,
                    "ocr_boxes": boxes,
                    "ocr_confidence": confidence_value,
                    "ocr_language": language,
                }
            )

        # Local mirror first: it is the source of truth when Supabase is not
        # configured, and a hot cache of the row otherwise.
        local_pages = self._local_pages.get(document_id)
        if local_pages is not None:
            by_number = {
                int(row.get("page_number") or 0): row
                for row in local_pages
                if isinstance(row, dict)
            }
            for page in normalized:
                row = by_number.get(page["page_number"])
                if row is None:
                    continue
                row["content"] = page["text"]
                row["ocr_source"] = "tesseract"
                if page["ocr_language"]:
                    row["ocr_language"] = page["ocr_language"]
                if page["ocr_confidence"] is not None:
                    row["ocr_confidence"] = page["ocr_confidence"]
                if page["ocr_boxes"]:
                    row["ocr_boxes"] = page["ocr_boxes"]

        if self._use_memory_store():
            self._refresh_document_word_count(document_id)
            return {
                "updated": len(normalized),
                "columns_missing": False,
                "warning": None,
            }

        columns_missing = False
        updated = 0
        for page in normalized:
            fields: dict[str, Any] = {
                "content": page["text"],
                "ocr_source": "tesseract",
            }
            if page["ocr_language"]:
                fields["ocr_language"] = page["ocr_language"]
            if page["ocr_confidence"] is not None:
                fields["ocr_confidence"] = page["ocr_confidence"]
            if page["ocr_boxes"]:
                fields["ocr_boxes"] = page["ocr_boxes"]
            stripped = self._update_page_row(
                document_id, page["page_number"], fields
            )
            if stripped:
                columns_missing = True
            updated += 1

        self._refresh_document_word_count(document_id)
        self._reembed_pages(document_id, normalized)
        warning = (
            "Migration 014 is not applied on this Supabase project yet: the "
            "OCR text was saved, but highlight boxes are kept on this device "
            "only until the migration runs."
            if columns_missing
            else None
        )
        return {
            "updated": updated,
            "columns_missing": columns_missing,
            "warning": warning,
        }

    def _update_document_fields(
        self, document_id: str, updates: dict[str, Any]
    ) -> None:
        """Update a documents row, retrying without columns older schemas lack."""
        fields = dict(updates)
        while True:
            try:
                self._run(
                    self.client.table("documents")
                    .update(fields)
                    .eq("id", document_id),
                    "update document file metadata",
                )
                return
            except MemoryError as exc:
                missing = _missing_column_name(exc)
                if missing and missing in fields and missing != "id":
                    logger.warning(
                        "Supabase documents has no %r column; retrying update "
                        "without it",
                        missing,
                    )
                    fields.pop(missing, None)
                    continue
                raise

    def restore_pdf(
        self,
        document_id: str,
        data: bytes,
        *,
        identity: Identity | None = None,
        cover_bytes: bytes | None = None,
    ) -> dict[str, Any]:
        """Re-attach a newly uploaded PDF to an existing document row.

        Only the file metadata (``storage_path``/``file_available``/cover) is
        updated: pages, reading progress, highlights, bookmarks and chats stay
        untouched so Clean Text View and annotations survive.
        """
        raw = bytes(data) if data else b""
        if not raw:
            raise MemoryError("The uploaded PDF is empty.")
        if len(raw) > MAX_PDF_UPLOAD_BYTES:
            raise StorageUnavailableError(
                "File exceeds the 50 MB Supabase Storage single-file limit."
            )
        if self._use_memory_store():
            raise StorageUnavailableError(
                "Supabase Storage is not configured: set SUPABASE_URL and "
                "SUPABASE_SERVICE_ROLE_KEY to restore original PDFs."
            )

        local_row = self._local_documents.get(document_id)
        if local_row is not None and not self._owns(local_row, identity):
            raise DocumentNotFoundError(f"Document {document_id} was not found.")
        try:
            document = self._fetch_document(document_id, identity)
        except MemoryError as exc:
            logger.warning(
                "Could not look up %s while restoring its PDF: %s", document_id, exc
            )
            document = None
        if document is None and local_row is None:
            raise DocumentNotFoundError(f"Document {document_id} was not found.")

        owner_row = document or local_row
        path = self._upload_pdf(
            document_id, raw, identity=identity, row=owner_row
        )
        if not path:
            raise StorageUnavailableError(
                "Could not upload the restored PDF to Supabase Storage."
            )

        updates: dict[str, Any] = {
            "storage_path": path,
            "pdf_path": path,
            "file_available": True,
            "updated_at": _now_iso(),
        }
        cover_path = self._upload_cover(document_id, cover_bytes) if cover_bytes else None
        if cover_path:
            updates["cover_path"] = cover_path

        try:
            if document is not None:
                self._update_document_fields(document_id, updates)
        except MemoryError as exc:
            self._remove_pdf(path)
            raise StorageUnavailableError(
                "Could not attach the restored PDF to the document. "
                "Please try again."
            ) from exc

        if local_row is not None:
            local_row.update(updates)
        if cover_bytes:
            self._local_covers[document_id] = cover_bytes

        row_for_url = dict(owner_row or {})
        row_for_url.update(updates)
        return {
            "document_id": document_id,
            "storage_path": path,
            "file_available": True,
            "pdf_url": self.pdf_url(document_id, row_for_url),
        }

    def update_progress(
        self,
        document_id: str,
        *,
        current_page: int,
        current_paragraph: int = 0,
        sentence_index: int = 0,
        identity: Identity | None = None,
    ) -> dict[str, Any]:
        """Create or update reading progress for a document."""
        sentence_index = max(int(sentence_index), 0)
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            row = {
                "document_id": document_id,
                "current_page": current_page,
                "current_paragraph": current_paragraph,
                "sentence_index": sentence_index,
                "updated_at": _now_iso(),
            }
            self._local_progress[document_id] = row
            return dict(row)

        row = {
            "document_id": document_id,
            "current_page": current_page,
            "current_paragraph": current_paragraph,
            "sentence_index": sentence_index,
            "updated_at": _now_iso(),
        }
        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            response = self._upsert_progress(row)
            data = response.data or []
            self._local_progress[document_id] = row
            return data[0] if data else row
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase progress update failed; using the in-memory store: %s", exc
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            self._local_progress[document_id] = row
            return dict(row)

    def _upsert_progress(self, row: dict[str, Any]) -> Any:
        """Upsert progress, dropping columns older deployments never received."""
        candidate = dict(row)
        while True:
            try:
                return self._run(
                    self.client.table("reading_progress").upsert(
                        candidate, on_conflict="document_id"
                    ),
                    "upsert reading progress",
                )
            except MemoryError as exc:
                missing = _missing_column_name(exc)
                if missing and missing in candidate and missing != "document_id":
                    candidate.pop(missing, None)
                    logger.warning(
                        "Supabase reading_progress has no %r column; retrying "
                        "the upsert without it",
                        missing,
                    )
                    continue
                raise

    # -- highlights & bookmarks --------------------------------------------
    def _local_highlights_for(
        self, document_id: str
    ) -> list[dict[str, Any]]:
        rows = [dict(row) for row in self._local_highlights.get(document_id, [])]
        rows.sort(key=lambda row: str(row.get("created_at") or ""))
        return rows

    def _local_bookmarks_for(
        self, document_id: str
    ) -> list[dict[str, Any]]:
        rows = [dict(row) for row in self._local_bookmarks.get(document_id, [])]
        rows.sort(
            key=lambda row: (
                int(row.get("page_number") or 0),
                str(row.get("created_at") or ""),
            )
        )
        return rows

    def list_highlights(
        self, document_id: str, identity: Identity | None = None
    ) -> list[dict[str, Any]]:
        """Return saved highlights for a document, oldest first."""
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            return self._local_highlights_for(document_id)

        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            response = self._run(
                self.client.table("document_highlights")
                .select("*")
                .eq("document_id", document_id)
                .order("created_at"),
                "list highlights",
            )
            return [dict(row) for row in (response.data or [])]
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase highlight read failed; using the in-memory store: %s", exc
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            return self._local_highlights_for(document_id)

    @staticmethod
    def _page_text_from_rows(
        rows: Sequence[dict[str, Any]], page_number: int
    ) -> str | None:
        """Return a page's stored text, accepting legacy column names."""
        for index, row in enumerate(rows, start=1):
            if not isinstance(row, dict):
                continue
            try:
                number = int(row.get("page_number") or index)
            except (TypeError, ValueError):
                number = index
            if number != page_number:
                continue
            text = row.get("content")
            if text is None:
                text = row.get("text")
            if text is None:
                text = row.get("body")
            return str(text or "")
        return None

    def _page_text_for(
        self,
        document_id: str,
        page_number: int,
        identity: Identity | None,
    ) -> str | None:
        """Fetch a page's text so highlight fragments stay in sync."""
        local = self._get_local(document_id, identity)
        if self._use_memory_store():
            if local is None:
                return None
            return self._page_text_from_rows(local["pages"], page_number)
        rows: list[dict[str, Any]] = []
        try:
            rows = self._fetch_pages(document_id)
        except MemoryError as exc:
            logger.warning(
                "Could not load page text for highlight on %s: %s",
                document_id,
                exc,
            )
        if not rows and local is not None:
            rows = local["pages"]
        return self._page_text_from_rows(rows, page_number)

    def _persist_highlight_resolution(
        self,
        document_id: str,
        existing: Sequence[dict[str, Any]],
        resolved: Sequence[dict[str, Any]],
    ) -> None:
        """Apply the diff between existing and resolved highlight rows."""
        existing_by_id = {
            str(row.get("id")): row for row in existing if row.get("id")
        }
        resolved_by_id = {
            str(row.get("id")): row for row in resolved if row.get("id")
        }
        for row_id in existing_by_id.keys() - resolved_by_id.keys():
            self._run(
                self.client.table("document_highlights")
                .delete()
                .eq("document_id", document_id)
                .eq("id", row_id),
                "delete highlight",
            )
        for row_id, row in resolved_by_id.items():
            previous = existing_by_id.get(row_id)
            if previous is None:
                continue
            changes = {
                field: row.get(field)
                for field in ("page_number", "text", "color", "offsets")
                if previous.get(field) != row.get(field)
            }
            if changes:
                self._run(
                    self.client.table("document_highlights")
                    .update(changes)
                    .eq("document_id", document_id)
                    .eq("id", row_id),
                    "update highlight",
                )
        inserts = [
            {**row, "document_id": document_id}
            for row_id, row in resolved_by_id.items()
            if row_id not in existing_by_id
        ]
        if inserts:
            self._insert("document_highlights", inserts)

    def add_highlight(
        self,
        document_id: str,
        *,
        page_number: int,
        text: str,
        color: str = "yellow",
        offsets: dict[str, Any] | None = None,
        identity: Identity | None = None,
    ) -> dict[str, Any]:
        """Save a colored highlight anchored to a page.

        Saving over an existing highlight replaces the color in place and
        splits any partially covered interval so no duplicate/overlapping
        rows survive.
        """
        clean_text = (text or "").strip()
        if not clean_text:
            raise MemoryError("Highlight text is required.")
        clean_color = (color or "").strip().lower()
        if clean_color not in HIGHLIGHT_COLORS:
            raise MemoryError(f"Unsupported highlight color: {color!r}.")
        clean_offsets = dict(offsets) if isinstance(offsets, dict) else {}
        row = {
            "id": str(uuid.uuid4()),
            "document_id": document_id,
            "page_number": max(int(page_number), 1),
            "text": clean_text,
            "color": clean_color,
            "offsets": clean_offsets,
            "created_at": _now_iso(),
        }
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            existing = self._local_highlights.get(document_id, [])
            page_text = self._page_text_from_rows(
                self._local_pages.get(document_id, []), row["page_number"]
            )
            resolution = resolve_highlight_state(
                existing, row, page_text=page_text
            )
            self._local_highlights[document_id] = [
                dict(item) for item in resolution.rows
            ]
            return dict(resolution.applied)

        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            existing = self.list_highlights(document_id, identity)
            page_text = self._page_text_for(
                document_id, row["page_number"], identity
            )
            resolution = resolve_highlight_state(
                existing, row, page_text=page_text
            )
            self._persist_highlight_resolution(
                document_id, existing, resolution.rows
            )
            self._local_highlights[document_id] = [
                dict(item) for item in resolution.rows
            ]
            return dict(resolution.applied)
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase highlight write failed; using the in-memory store: %s", exc
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            existing = self._local_highlights.get(document_id, [])
            page_text = self._page_text_from_rows(
                self._local_pages.get(document_id, []), row["page_number"]
            )
            resolution = resolve_highlight_state(
                existing, row, page_text=page_text
            )
            self._local_highlights[document_id] = [
                dict(item) for item in resolution.rows
            ]
            return dict(resolution.applied)

    def erase_highlight(
        self,
        document_id: str,
        *,
        page_number: int,
        start_offset: int,
        end_offset: int,
        identity: Identity | None = None,
    ) -> list[dict[str, Any]]:
        """Clear a page-relative range without inserting a new color."""
        clean_page = max(int(page_number), 1)
        clean_start = max(int(start_offset), 0)
        clean_end = max(int(end_offset), 0)
        if clean_end <= clean_start:
            raise MemoryError("Highlight erase range must not be empty.")

        def local_resolution(
            existing: Sequence[dict[str, Any]], page_text: str | None
        ) -> list[dict[str, Any]]:
            return erase_highlight_intervals(
                existing,
                page_number=clean_page,
                start=clean_start,
                end=clean_end,
                page_text=page_text,
            )

        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            existing = self._local_highlights.get(document_id, [])
            page_text = self._page_text_from_rows(
                self._local_pages.get(document_id, []), clean_page
            )
            resolved = local_resolution(existing, page_text)
            self._local_highlights[document_id] = [
                dict(item) for item in resolved
            ]
            return [dict(item) for item in resolved]

        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            existing = self.list_highlights(document_id, identity)
            page_text = self._page_text_for(document_id, clean_page, identity)
            resolved = local_resolution(existing, page_text)
            self._persist_highlight_resolution(
                document_id, existing, resolved
            )
            self._local_highlights[document_id] = [
                dict(item) for item in resolved
            ]
            return [dict(item) for item in resolved]
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase highlight erase failed; using the in-memory store: %s",
                exc,
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            existing = self._local_highlights.get(document_id, [])
            page_text = self._page_text_from_rows(
                self._local_pages.get(document_id, []), clean_page
            )
            resolved = local_resolution(existing, page_text)
            self._local_highlights[document_id] = [
                dict(item) for item in resolved
            ]
            return [dict(item) for item in resolved]

    def delete_highlight(
        self,
        document_id: str,
        highlight_id: str,
        identity: Identity | None = None,
    ) -> None:
        """Remove a highlight, scoped to its document."""
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            rows = self._local_highlights.get(document_id, [])
            remaining = [row for row in rows if row.get("id") != highlight_id]
            if len(remaining) == len(rows):
                raise AnnotationNotFoundError(
                    f"Highlight {highlight_id} was not found."
                )
            self._local_highlights[document_id] = remaining
            return

        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            rows = self._local_highlights.get(document_id, [])
            local_match = any(row.get("id") == highlight_id for row in rows)
            if not local_match:
                existing_response = self._run(
                    self.client.table("document_highlights")
                    .select("id")
                    .eq("document_id", document_id)
                    .eq("id", highlight_id)
                    .limit(1),
                    "find highlight",
                )
                if not (existing_response.data or []):
                    raise AnnotationNotFoundError(
                        f"Highlight {highlight_id} was not found."
                    )
            self._run(
                self.client.table("document_highlights")
                .delete()
                .eq("document_id", document_id)
                .eq("id", highlight_id),
                "delete highlight",
            )
            self._local_highlights[document_id] = [
                row for row in rows if row.get("id") != highlight_id
            ]
        except (DocumentNotFoundError, AnnotationNotFoundError):
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase highlight delete failed; using the in-memory store: %s", exc
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            rows = self._local_highlights.get(document_id, [])
            remaining = [row for row in rows if row.get("id") != highlight_id]
            if len(remaining) == len(rows):
                raise AnnotationNotFoundError(
                    f"Highlight {highlight_id} was not found."
                ) from exc
            self._local_highlights[document_id] = remaining

    def list_bookmarks(
        self, document_id: str, identity: Identity | None = None
    ) -> list[dict[str, Any]]:
        """Return bookmarked pages for a document in page order."""
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            return self._local_bookmarks_for(document_id)

        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            response = self._run(
                self.client.table("document_bookmarks")
                .select("*")
                .eq("document_id", document_id)
                .order("page_number"),
                "list bookmarks",
            )
            return [dict(row) for row in (response.data or [])]
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase bookmark read failed; using the in-memory store: %s", exc
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            return self._local_bookmarks_for(document_id)

    def add_bookmark(
        self,
        document_id: str,
        *,
        page_number: int,
        label: str = "",
        identity: Identity | None = None,
    ) -> dict[str, Any]:
        """Bookmark a page. Bookmarking the same page twice is idempotent."""
        clean_page = max(int(page_number), 1)
        clean_label = (label or "").strip() or f"Page {clean_page}"
        row = {
            "id": str(uuid.uuid4()),
            "document_id": document_id,
            "page_number": clean_page,
            "label": clean_label,
            "created_at": _now_iso(),
        }
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            rows = self._local_bookmarks.setdefault(document_id, [])
            existing = next(
                (item for item in rows if item.get("page_number") == clean_page),
                None,
            )
            if existing is not None:
                return dict(existing)
            rows.append(row)
            return dict(row)

        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            existing_response = self._run(
                self.client.table("document_bookmarks")
                .select("*")
                .eq("document_id", document_id)
                .eq("page_number", clean_page)
                .limit(1),
                "find bookmark",
            )
            existing_rows = existing_response.data or []
            if existing_rows:
                return dict(existing_rows[0])
            created = self._insert("document_bookmarks", [row])
            self._local_bookmarks.setdefault(document_id, []).append(dict(row))
            return created[0] if created else dict(row)
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase bookmark write failed; using the in-memory store: %s", exc
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            rows = self._local_bookmarks.setdefault(document_id, [])
            existing = next(
                (item for item in rows if item.get("page_number") == clean_page),
                None,
            )
            if existing is not None:
                return dict(existing)
            rows.append(row)
            return dict(row)

    def delete_bookmark(
        self,
        document_id: str,
        bookmark_id: str,
        identity: Identity | None = None,
    ) -> None:
        """Remove a page bookmark, scoped to its document."""
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            rows = self._local_bookmarks.get(document_id, [])
            remaining = [row for row in rows if row.get("id") != bookmark_id]
            if len(remaining) == len(rows):
                raise AnnotationNotFoundError(
                    f"Bookmark {bookmark_id} was not found."
                )
            self._local_bookmarks[document_id] = remaining
            return

        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            rows = self._local_bookmarks.get(document_id, [])
            local_match = any(row.get("id") == bookmark_id for row in rows)
            if not local_match:
                existing_response = self._run(
                    self.client.table("document_bookmarks")
                    .select("id")
                    .eq("document_id", document_id)
                    .eq("id", bookmark_id)
                    .limit(1),
                    "find bookmark by id",
                )
                if not (existing_response.data or []):
                    raise AnnotationNotFoundError(
                        f"Bookmark {bookmark_id} was not found."
                    )
            self._run(
                self.client.table("document_bookmarks")
                .delete()
                .eq("document_id", document_id)
                .eq("id", bookmark_id),
                "delete bookmark",
            )
            self._local_bookmarks[document_id] = [
                row for row in rows if row.get("id") != bookmark_id
            ]
        except (DocumentNotFoundError, AnnotationNotFoundError):
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase bookmark delete failed; using the in-memory store: %s", exc
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            rows = self._local_bookmarks.get(document_id, [])
            remaining = [row for row in rows if row.get("id") != bookmark_id]
            if len(remaining) == len(rows):
                raise AnnotationNotFoundError(
                    f"Bookmark {bookmark_id} was not found."
                ) from exc
            self._local_bookmarks[document_id] = remaining

    def add_chat_message(
        self,
        document_id: str,
        *,
        role: str,
        content: str,
        identity: Identity | None = None,
    ) -> dict[str, Any]:
        """Persist a single chat message for a document."""
        if role not in CHAT_ROLES:
            raise MemoryError(f"Unsupported chat role: {role!r}.")
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            row = {
                "id": str(uuid.uuid4()),
                "document_id": document_id,
                "role": role,
                "content": content,
                "created_at": _now_iso(),
            }
            self._local_chats.setdefault(document_id, []).append(row)
            return dict(row)

        row = {
            "id": str(uuid.uuid4()),
            "document_id": document_id,
            "role": role,
            "content": content,
            "created_at": _now_iso(),
        }
        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            created = self._insert("chat_messages", [row])
            self._local_chats.setdefault(document_id, []).append(dict(row))
            return created[0] if created else row
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase chat write failed; using the in-memory store: %s", exc
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            self._local_chats.setdefault(document_id, []).append(row)
            return dict(row)

    # -- reads --------------------------------------------------------------
    def _fetch_document(
        self, document_id: str, identity: Identity | None = None
    ) -> dict[str, Any] | None:
        if self._use_memory_store():
            row = self._local_documents.get(document_id)
            if row is None or not self._owns(row, identity):
                return None
            return dict(row)
        # Look the row up by id only: filtering by owner in SQL used to hide
        # legacy rows whose ``user_id`` and ``guest_id`` are both NULL. The
        # ownership check below still applies, including those legacy rows.
        query = self.client.table("documents").select("*").eq("id", document_id)
        response = self._run(query.limit(1), "fetch document")
        data = response.data or []
        row = data[0] if data else None
        if row is None or not self._owns(row, identity):
            return None
        return row

    def _document_scopes(
        self, identity: Identity | None
    ) -> list[tuple[str, str] | str | None]:
        """Filters that together describe everything the caller may see.

        A signed-in user can still see the documents their guest session
        created before they claimed them, plus legacy rows that have neither
        owner column set.
        """
        if identity is None or identity.is_anonymous:
            return [None]
        scopes: list[tuple[str, str] | str | None] = []
        if identity.user_id:
            scopes.append(("user_id", identity.user_id))
        if identity.guest_id:
            scopes.append(("guest_id", identity.guest_id))
        if not scopes:
            return [None]
        scopes.append("legacy")
        return scopes

    def _select_document_rows(
        self,
        columns: str,
        scope: tuple[str, str] | str | None,
    ) -> list[dict[str, Any]]:
        query = self.client.table("documents").select(columns)
        if isinstance(scope, tuple):
            query = query.eq(scope[0], scope[1])
        elif scope == "legacy":
            query = query.is_("user_id", "null").is_("guest_id", "null")
        response = self._run(
            query.order("created_at", desc=True), "list documents"
        )
        return [row for row in (response.data or []) if isinstance(row, dict)]

    def list_documents(self, identity: Identity | None = None) -> list[dict[str, Any]]:
        """Return lightweight metadata for the caller's documents, newest first.

        Results merge Supabase and the shared in-memory store: a document that
        is only in one of them is still listed, and a document present in both
        (same id) appears once.
        """
        local_rows = self._list_local(identity)
        if self._use_memory_store():
            return local_rows

        merged: dict[str, dict[str, Any]] = {}
        for row in local_rows:
            row_id = str(row.get("id") or "")
            if row_id:
                merged[row_id] = row

        for scope in self._document_scopes(identity):
            rows: list[dict[str, Any]] = []
            try:
                rows = self._select_document_rows(DOCUMENT_LIST_COLUMNS, scope)
            except MemoryError as exc:
                if _missing_column_name(exc) is None:
                    logger.warning(
                        "Supabase list failed; using the in-memory store: %s", exc
                    )
                    continue
                # Deployments that have not applied migrations 003/004 yet still
                # get a fast list; page text is never part of either projection.
                logger.warning(
                    "Lightweight document columns missing; using base metadata. "
                    "Apply supabase/migrations/003_library_metadata.sql and "
                    "004_auth_ownership_crud.sql."
                )
                try:
                    rows = self._select_document_rows(
                        DOCUMENT_LIST_FALLBACK_COLUMNS, scope
                    )
                except MemoryError as retry_exc:
                    logger.warning(
                        "Supabase list fallback failed; using the in-memory "
                        "store: %s",
                        retry_exc,
                    )
                    continue
            for row in rows:
                row_id = str(row.get("id") or "")
                if row_id:
                    existing = merged.get(row_id)
                    if existing:
                        row = dict(row)
                        for key in (
                            "toc",
                            "pdf_path",
                            "storage_path",
                            "file_available",
                            "cover_path",
                        ):
                            if row.get(key) in (None, "", []) and existing.get(key) not in (
                                None,
                                "",
                                [],
                            ):
                                row[key] = existing[key]
                    merged[row_id] = row

        return sorted(
            merged.values(),
            key=lambda row: str(row.get("created_at") or ""),
            reverse=True,
        )

    def storage_status(self) -> tuple[str, str | None]:
        """Report where documents are currently stored and why.

        ``supabase`` means a cheap ``select id limit 1`` succeeded. ``memory``
        means the service is using its in-memory fallback; ``storage_error``
        carries the exact reason.
        """
        if self._client is None:
            settings = get_settings()
            if not (settings.supabase_url and settings.supabase_key):
                return (
                    "memory",
                    "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.",
                )
        try:
            self._run(
                self.client.table("documents").select("id").limit(1),
                "storage health check",
            )
        except MemoryError as exc:
            cause = exc.__cause__
            return "memory", str(cause) if cause is not None else str(exc)
        return "supabase", None

    def ping(self) -> None:
        """Issue a cheap Supabase read so the free project never goes idle.

        ``GET /health`` is polled by an external monitor; touching one row keeps
        both Render and Supabase warm without loading page text.
        """
        if self._use_memory_store():
            return
        try:
            self._run(
                self.client.table("documents").select("id").limit(1),
                "ping documents",
            )
        except MemoryError as exc:
            logger.warning("Supabase ping failed; staying on the in-memory store: %s", exc)

    def get_document(
        self,
        document_id: str,
        identity: Identity | None = None,
        *,
        touch: bool = False,
    ) -> dict[str, Any] | None:
        """Return a document with its pages and reading progress.

        ``touch`` updates ``last_opened_at`` so the dashboard can show a
        Recently Accessed row. A failed touch never blocks reading.
        """
        if self._use_memory_store():
            return self._get_local(document_id, identity, touch=touch)

        local = self._get_local(document_id, identity)
        try:
            document = self._fetch_document(document_id, identity)
        except MemoryError as exc:
            # A broken/legacy ``documents`` row must not turn opening a document
            # into a 500; use the local copy when this deployment has one.
            logger.warning(
                "Supabase document read failed; using the in-memory store: %s", exc
            )
            if touch:
                self._touch_local(document_id)
            return local

        if document is None:
            # The Supabase row may be truly absent while the shared in-memory
            # store still has the document (split-brain create). Never 404 when
            # either store knows the id.
            return local

        # Pages, progress and the last-opened timestamp are all optional for
        # reading. Each is loaded defensively so a missing table/column (for
        # example ``last_opened_at`` from an unapplied migration) degrades to an
        # empty section instead of raising an unhandled error.
        pages: list[dict[str, Any]] = []
        try:
            pages = self._fetch_pages(document_id)
        except MemoryError as exc:
            logger.warning(
                "Could not load pages for %s; serving the document without "
                "pages: %s",
                document_id,
                exc,
            )
        if not pages and local is not None:
            pages = local["pages"]
        elif pages and local is not None:
            local_by_page = {
                int(row.get("page_number") or index): row
                for index, row in enumerate(local["pages"], start=1)
                if isinstance(row, dict)
            }
            merged_pages: list[dict[str, Any]] = []
            for row in pages:
                combined = dict(row)
                try:
                    number = int(combined.get("page_number"))
                except (TypeError, ValueError):
                    number = -1
                local_row = local_by_page.get(number)
                if local_row:
                    for key in OPTIONAL_PAGE_COLUMNS:
                        if not combined.get(key) and local_row.get(key):
                            combined[key] = local_row[key]
                merged_pages.append(combined)
            pages = merged_pages

        progress: dict[str, Any] | None = None
        try:
            progress_response = self._run(
                self.client.table("reading_progress")
                .select("*")
                .eq("document_id", document_id)
                .limit(1),
                "fetch reading progress",
            )
            progress_rows = progress_response.data or []
            progress = progress_rows[0] if progress_rows else None
        except MemoryError as exc:
            logger.warning(
                "Could not load reading progress for %s: %s", document_id, exc
            )
        if progress is None and local is not None:
            progress = local["progress"]

        if touch:
            # ``_touch_document`` swallows its own failures; a timestamp is
            # never worth failing a read.
            self._touch_document(document_id, identity)

        if local is not None:
            # Columns from newer migrations can be missing in Supabase while
            # the mirrored local row still knows the outline / PDF path.
            for key in (
                "toc",
                "pdf_path",
                "storage_path",
                "file_available",
                "cover_path",
            ):
                if not document.get(key) and local["document"].get(key):
                    document[key] = local["document"][key]

        return {"document": document, "pages": pages, "progress": progress}

    def _fetch_pages(self, document_id: str) -> list[dict[str, Any]]:
        """Load page rows, retrying with a plain ``select("*")``.

        Older Supabase projects may be missing ``page_number`` or the whole
        ``document_pages`` table. The retry keeps an otherwise readable document
        open (the API defaults page numbers/order when they are absent).
        """
        try:
            response = self._run(
                self.client.table("document_pages")
                .select("*")
                .eq("document_id", document_id)
                .order("page_number"),
                "fetch document pages",
            )
        except MemoryError as exc:
            logger.warning(
                "Ordered page query failed for %s; retrying without ordering: %s",
                document_id,
                exc,
            )
            response = self._run(
                self.client.table("document_pages")
                .select("*")
                .eq("document_id", document_id),
                "fetch document pages",
            )
        return [dict(row) for row in (response.data or []) if isinstance(row, dict)]

    def _touch_document(self, document_id: str, identity: Identity | None) -> None:
        try:
            # Ownership was already checked when the row was fetched; update by
            # id so legacy rows with NULL owners (or a guest row read by its
            # now-signed-in user) still record the open.
            query = self.client.table("documents").update(
                {"last_opened_at": _now_iso()}
            )
            self._run(query.eq("id", document_id), "touch document")
        except MemoryError:
            logger.warning("Could not update last_opened_at for %s", document_id)

    def rename_document(
        self,
        document_id: str,
        title: str,
        identity: Identity | None = None,
    ) -> dict[str, Any]:
        """Rename a document, scoped to the caller."""
        clean_title = (title or "").strip()
        if not clean_title:
            raise MemoryError("A document title is required.")
        if self._use_memory_store():
            row = self._local_documents.get(document_id)
            if row is None or not self._owns(row, identity):
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            row["title"] = clean_title
            row["updated_at"] = _now_iso()
            return dict(row)

        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")

            query = self.client.table("documents").update(
                {"title": clean_title, "updated_at": _now_iso()}
            )
            self._run(query.eq("id", document_id), "rename document")

            updated = self._fetch_document(document_id, identity)
            if updated is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            local_row = self._local_documents.get(document_id)
            if local_row is not None:
                local_row["title"] = clean_title
                local_row["updated_at"] = _now_iso()
            return updated
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase rename failed; using the in-memory store: %s", exc
            )
            row = self._local_documents.get(document_id)
            if row is None or not self._owns(row, identity):
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            row["title"] = clean_title
            row["updated_at"] = _now_iso()
            return dict(row)

    def delete_document(self, document_id: str, identity: Identity | None = None) -> None:
        """Delete a document from Supabase or the in-memory fallback.

        Supabase deployments remove children explicitly before the parent so
        older projects that never received ``ON DELETE CASCADE`` still end up
        clean. Each optional child table is best-effort: a missing table must
        never block deleting the main ``documents`` row.

        When Supabase is unconfigured or unreachable, deleting from the local
        store still succeeds and never surfaces as HTTP 503. The request only
        becomes a 404 when the id is present in neither store.
        """
        if self._use_memory_store():
            if not self._delete_local(document_id, identity):
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            return

        try:
            document = self._fetch_document(document_id, identity)
        except MemoryError as exc:
            logger.warning(
                "Supabase unavailable while looking up %s; using the in-memory store: %s",
                document_id,
                exc,
            )
            if self._delete_local(document_id, identity):
                return
            raise DocumentNotFoundError(
                f"Document {document_id} was not found."
            ) from exc

        if document is None:
            # A legacy document may live only in a previous process's local
            # store. The caller can treat the 404 as "prune the stale cache".
            if self._delete_local(document_id, identity):
                return
            raise DocumentNotFoundError(f"Document {document_id} was not found.")

        for table in (
            "document_chunks",
            "chat_messages",
            "reading_progress",
            "document_highlights",
            "document_bookmarks",
            "document_pages",
        ):
            try:
                self._run(
                    self.client.table(table).delete().eq("document_id", document_id),
                    f"delete {table}",
                )
            except MemoryError as exc:
                logger.warning(
                    "Could not delete %s rows for %s; continuing: %s",
                    table,
                    document_id,
                    exc,
                )

        try:
            query = self.client.table("documents").delete()
            self._run(query.eq("id", document_id), "delete document")
            # The row is gone for good, so the stored bytes should go too.
            self._remove_pdf_paths(document)
            self._remove_cover(document.get("cover_path"))
            self._remove_page_images(document, identity)
            self._delete_local(document_id, identity)
        except MemoryError as exc:
            logger.warning(
                "Could not delete document %s from Supabase: %s", document_id, exc
            )
            if not self._delete_local(document_id, identity):
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc

    def _claim_local_usage(self, *, guest_id: str, user_id: str) -> None:
        for row in self._local_usage:
            if row.get("guest_id") == guest_id and not row.get("user_id"):
                row["user_id"] = user_id
                row["guest_id"] = None

    def claim_guest_documents(self, *, guest_id: str, user_id: str) -> int:
        """Move a guest's documents and usage history onto a signed-in user.

        Runs after sign-in so a reader never loses the library (or analytics)
        they built before creating an account. Already-claimed rows no longer
        carry the guest id and are left untouched.
        """
        if self._use_memory_store():
            claimed = 0
            for row in self._local_documents.values():
                if row.get("guest_id") == guest_id:
                    row["user_id"] = user_id
                    row["guest_id"] = None
                    claimed += 1
            self._claim_local_usage(guest_id=guest_id, user_id=user_id)
            return claimed

        claimed = 0
        try:
            response = self._run(
                self.client.table("documents")
                .select("id")
                .eq("guest_id", guest_id),
                "find guest documents",
            )
            rows = response.data or []
            if rows:
                update = self.client.table("documents").update(
                    {"user_id": user_id, "guest_id": None}
                )
                self._run(update.eq("guest_id", guest_id), "claim guest documents")
                claimed = len(rows)
        except MemoryError as exc:
            logger.warning(
                "Supabase claim failed; claiming from the in-memory store: %s", exc
            )
            claimed = 0
            for row in self._local_documents.values():
                if row.get("guest_id") == guest_id:
                    row["user_id"] = user_id
                    row["guest_id"] = None
                    claimed += 1
            self._claim_local_usage(guest_id=guest_id, user_id=user_id)
            return claimed

        self._claim_local_usage(guest_id=guest_id, user_id=user_id)
        try:
            usage_update = self.client.table("usage_sessions").update(
                {"user_id": user_id, "guest_id": None}
            )
            self._run(usage_update.eq("guest_id", guest_id), "claim guest usage")
        except MemoryError as exc:
            logger.warning(
                "Could not migrate guest usage sessions (is migration 009 applied?): %s",
                exc,
            )
        return claimed

    # -- usage analytics ----------------------------------------------------
    def _document_accessible(
        self, document_id: str, identity: Identity | None
    ) -> bool:
        local_row = self._local_documents.get(document_id)
        if local_row is not None:
            return self._owns(local_row, identity)
        if self._use_memory_store():
            return False
        try:
            return self._fetch_document(document_id, identity) is not None
        except MemoryError as exc:
            logger.warning(
                "Could not verify document %s for usage: %s", document_id, exc
            )
            return False

    def _select_usage_rows(
        self, scope: tuple[str, str] | str | None
    ) -> list[dict[str, Any]]:
        query = self.client.table("usage_sessions").select(
            "id,document_id,user_id,guest_id,mode,seconds,words_processed,recorded_at"
        )
        if isinstance(scope, tuple):
            query = query.eq(scope[0], scope[1])
        elif scope == "legacy":
            query = query.is_("user_id", "null").is_("guest_id", "null")
        response = self._run(
            query.order("recorded_at", desc=True), "list usage sessions"
        )
        return [row for row in (response.data or []) if isinstance(row, dict)]

    def _list_usage_rows(
        self, identity: Identity | None = None
    ) -> list[dict[str, Any]]:
        """Return every usage interval visible to this identity.

        Supabase rows and the in-memory mirror are merged by id so a missing
        migration never hides local telemetry and a slow write is reconciled.
        """
        merged: dict[str, dict[str, Any]] = {}
        for row in self._local_usage:
            if self._owns(row, identity):
                row_id = str(row.get("id") or "")
                if row_id:
                    merged[row_id] = dict(row)
        if self._use_memory_store():
            return sorted(
                merged.values(),
                key=lambda row: str(row.get("recorded_at") or ""),
            )

        for scope in self._document_scopes(identity):
            try:
                rows = self._select_usage_rows(scope)
            except MemoryError as exc:
                logger.warning(
                    "Supabase usage read failed; using the in-memory store "
                    "(apply supabase/migrations/009_usage_analytics.sql): %s",
                    exc,
                )
                break
            for row in rows:
                if not self._owns(row, identity):
                    continue
                row_id = str(row.get("id") or "")
                if row_id:
                    merged[row_id] = dict(row)
        return sorted(
            merged.values(),
            key=lambda row: str(row.get("recorded_at") or ""),
        )

    def record_usage(
        self,
        *,
        mode: str,
        seconds: int,
        words_processed: int = 0,
        document_id: str | None = None,
        identity: Identity | None = None,
        recorded_at: datetime | str | None = None,
    ) -> dict[str, Any]:
        """Persist one active/passive heartbeat interval."""
        if mode not in {"active", "passive"}:
            raise MemoryError(f"Unsupported usage mode: {mode!r}.")
        if seconds <= 0:
            raise MemoryError("Usage interval seconds must be positive.")
        if words_processed < 0:
            raise MemoryError("words_processed must not be negative.")
        clean_document_id = (document_id or "").strip() or None
        if clean_document_id and not self._document_accessible(
            clean_document_id, identity
        ):
            raise DocumentNotFoundError(
                f"Document {clean_document_id} was not found."
            )
        recorded = _coerce_datetime(recorded_at) or datetime.now(UTC)
        row: dict[str, Any] = {
            "id": str(uuid.uuid4()),
            "document_id": clean_document_id,
            **self._owner_columns(identity),
            "mode": mode,
            "seconds": int(seconds),
            "words_processed": int(words_processed),
            "recorded_at": recorded.isoformat(),
        }
        if self._use_memory_store():
            self._local_usage.append(row)
            return dict(row)
        try:
            created = self._insert("usage_sessions", [row])
            result = created[0] if created else row
            self._local_usage.append(row)
            return dict(result)
        except MemoryError as exc:
            logger.warning(
                "Supabase usage write failed; using the in-memory store: %s", exc
            )
            self._local_usage.append(row)
            return dict(row)

    def _usage_input_stats(
        self, identity: Identity | None, *, start_today_utc: datetime
    ) -> dict[str, dict[str, int]]:
        today_documents = today_words = 0
        previous_documents = previous_words = 0
        for document in self.list_documents(identity):
            try:
                words = max(int(document.get("word_count") or 0), 0)
            except (TypeError, ValueError):
                words = 0
            created = _coerce_datetime(document.get("created_at"))
            if created is not None and created >= start_today_utc:
                today_documents += 1
                today_words += words
            else:
                previous_documents += 1
                previous_words += words
        return {
            "today": {"documents": today_documents, "words": today_words},
            "previous": {
                "documents": previous_documents,
                "words": previous_words,
            },
        }

    def usage_dashboard(
        self,
        identity: Identity | None = None,
        *,
        now: datetime | str | None = None,
        tz_offset_minutes: int = 0,
    ) -> dict[str, Any]:
        """Return dashboard input comparison and the weekly highlight book."""
        now_utc = _coerce_datetime(now) or datetime.now(UTC)
        offset = timedelta(minutes=tz_offset_minutes)
        local_now = now_utc + offset
        start_today_utc = (
            datetime.combine(local_now.date(), datetime.min.time(), tzinfo=UTC)
            - offset
        )
        today_input = self._usage_input_stats(
            identity, start_today_utc=start_today_utc
        )

        documents = {
            str(row.get("id")): row
            for row in self.list_documents(identity)
            if row.get("id")
        }
        week_start = now_utc - timedelta(days=7)
        totals: dict[str, dict[str, int]] = {}
        latest: dict[str, datetime] = {}
        for row in self._list_usage_rows(identity):
            document_id = str(row.get("document_id") or "")
            if not document_id or document_id not in documents:
                continue
            stamp = _coerce_datetime(row.get("recorded_at"))
            if stamp is None or stamp < week_start:
                continue
            seconds = max(int(row.get("seconds") or 0), 0)
            bucket = totals.setdefault(
                document_id,
                {"total_seconds": 0, "active_seconds": 0, "passive_seconds": 0},
            )
            bucket["total_seconds"] += seconds
            if row.get("mode") == "active":
                bucket["active_seconds"] += seconds
            else:
                bucket["passive_seconds"] += seconds
            if document_id not in latest or stamp > latest[document_id]:
                latest[document_id] = stamp

        highlight: dict[str, Any] | None = None
        if totals:
            best_id = min(
                totals,
                key=lambda document_id: (
                    -totals[document_id]["total_seconds"],
                    -latest[document_id].timestamp(),
                    str(documents[document_id].get("title") or ""),
                    document_id,
                ),
            )
            bucket = totals[best_id]
            highlight = {
                "document_id": best_id,
                "title": str(
                    documents[best_id].get("title") or "Untitled document"
                ),
                "total_seconds": bucket["total_seconds"],
                "active_seconds": bucket["active_seconds"],
                "passive_seconds": bucket["passive_seconds"],
            }

        return {
            "today_input": today_input,
            "highlight_of_week": highlight,
        }

    def _usage_books(
        self, rows: Sequence[dict[str, Any]], identity: Identity | None
    ) -> list[dict[str, Any]]:
        documents = {
            str(row.get("id")): row
            for row in self.list_documents(identity)
            if row.get("id")
        }
        grouped: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            document_id = str(row.get("document_id") or "")
            if document_id and document_id in documents:
                grouped.setdefault(document_id, []).append(row)
        books: list[dict[str, Any]] = []
        for document_id, book_rows in grouped.items():
            breakdown = _usage_breakdown(book_rows)
            books.append(
                {
                    "document_id": document_id,
                    "title": str(
                        documents[document_id].get("title")
                        or "Untitled document"
                    ),
                    "active_seconds": breakdown["active_seconds"],
                    "passive_seconds": breakdown["passive_seconds"],
                    "total_seconds": breakdown["total_seconds"],
                    "active_words": breakdown["active_words"],
                    "passive_words": breakdown["passive_words"],
                }
            )
        books.sort(
            key=lambda row: (
                -float(row["total_seconds"]),
                str(row["title"]),
                row["document_id"],
            )
        )
        return books

    def usage_statistics(
        self,
        identity: Identity | None = None,
        *,
        now: datetime | str | None = None,
        tz_offset_minutes: int = 0,
    ) -> dict[str, Any]:
        """Return active/passive breakdowns for every timeframe and per book."""
        now_utc = _coerce_datetime(now) or datetime.now(UTC)
        offset = timedelta(minutes=tz_offset_minutes)
        local_now = now_utc + offset
        start_today_utc = (
            datetime.combine(local_now.date(), datetime.min.time(), tzinfo=UTC)
            - offset
        )
        # A rolling seven-day window inclusive of today; weekly values are the
        # average per day across those seven days.
        week_start_utc = start_today_utc - timedelta(days=6)
        month_start_local = local_now.date().replace(day=1)
        start_month_utc = (
            datetime.combine(
                month_start_local, datetime.min.time(), tzinfo=UTC
            )
            - offset
        )
        year_start_local = local_now.date().replace(month=1, day=1)
        start_year_utc = (
            datetime.combine(year_start_local, datetime.min.time(), tzinfo=UTC)
            - offset
        )

        rows = self._list_usage_rows(identity)
        daily_rows: list[dict[str, Any]] = []
        weekly_rows: list[dict[str, Any]] = []
        monthly_rows: list[dict[str, Any]] = []
        yearly_rows: list[dict[str, Any]] = []
        for row in rows:
            stamp = _coerce_datetime(row.get("recorded_at"))
            if stamp is None:
                continue
            if stamp >= start_today_utc:
                daily_rows.append(row)
            if stamp >= week_start_utc:
                weekly_rows.append(row)
            if stamp >= start_month_utc:
                monthly_rows.append(row)
            if stamp >= start_year_utc:
                yearly_rows.append(row)

        return {
            "daily": _usage_breakdown(daily_rows),
            "weekly": _usage_breakdown(weekly_rows, divisor=7.0),
            "monthly": _usage_breakdown(monthly_rows),
            "yearly": _usage_breakdown(yearly_rows),
            "books": self._usage_books(rows, identity),
        }

    def book_usage_stats(
        self,
        document_id: str,
        identity: Identity | None = None,
    ) -> dict[str, Any]:
        """Return lifetime active/passive totals for one owned book."""
        local_row = self._local_documents.get(document_id)
        document: dict[str, Any] | None = None
        if local_row is not None and self._owns(local_row, identity):
            document = dict(local_row)
        if document is None and not self._use_memory_store():
            try:
                document = self._fetch_document(document_id, identity)
            except MemoryError as exc:
                logger.warning(
                    "Could not fetch document %s for usage stats: %s",
                    document_id,
                    exc,
                )
                document = None
        if document is None:
            raise DocumentNotFoundError(f"Document {document_id} was not found.")

        rows = [
            row
            for row in self._list_usage_rows(identity)
            if str(row.get("document_id") or "") == document_id
        ]
        breakdown = _usage_breakdown(rows)
        return {
            "document_id": document_id,
            "title": str(document.get("title") or "Untitled document"),
            "active_seconds": breakdown["active_seconds"],
            "passive_seconds": breakdown["passive_seconds"],
            "total_seconds": breakdown["total_seconds"],
            "active_words": breakdown["active_words"],
            "passive_words": breakdown["passive_words"],
        }

    def list_chat_messages(
        self, document_id: str, identity: Identity | None = None
    ) -> list[dict[str, Any]]:
        """Return the full chat history for a document, oldest first."""
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            rows = [dict(row) for row in self._local_chats.get(document_id, [])]
            rows.sort(key=lambda row: str(row.get("created_at") or ""))
            return rows

        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")

            response = self._run(
                self.client.table("chat_messages")
                .select("*")
                .eq("document_id", document_id)
                .order("created_at"),
                "list chat messages",
            )
            return list(response.data or [])
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase chat read failed; using the in-memory store: %s", exc
            )
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc
            rows = [dict(row) for row in self._local_chats.get(document_id, [])]
            rows.sort(key=lambda row: str(row.get("created_at") or ""))
            return rows

    def search_chunks(
        self,
        document_id: str,
        query: str,
        match_count: int = 8,
        identity: Identity | None = None,
    ) -> list[dict[str, Any]]:
        """Return the document chunks most similar to ``query`` (cosine)."""
        if not query.strip():
            raise MemoryError("A search query is required.")
        if self._use_memory_store():
            return self._search_local(document_id, query, identity, match_count)

        try:
            if (
                identity is not None
                and self._fetch_document(document_id, identity) is None
            ):
                raise DocumentNotFoundError(f"Document {document_id} was not found.")

            vectors = self._embed([query], "RETRIEVAL_QUERY")
            response = self._run(
                self.client.rpc(
                    "match_document_chunks",
                    {
                        "p_document_id": document_id,
                        "p_query_embedding": vectors[0],
                        "p_match_count": match_count,
                    },
                ),
                "search document chunks",
            )
            return list(response.data or [])
        except DocumentNotFoundError:
            raise
        except MemoryError as exc:
            logger.warning(
                "Supabase search failed; using local keyword search: %s", exc
            )
            return self._search_local(document_id, query, identity, match_count)


@lru_cache(maxsize=1)
def get_memory_service() -> MemoryService:
    """FastAPI dependency returning a cached memory service."""
    return MemoryService()
