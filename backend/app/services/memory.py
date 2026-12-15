"""Supabase-backed memory for documents, embeddings, progress and chats.

The service is intentionally thin around three collaborators:

* the official ``supabase`` Python client (Postgres + pgvector),
* the Google Gen AI SDK (``gemini-embedding-001`` at 768 dimensions),
* :mod:`app.services.parser` output (page-indexed text).

Both collaborators can be injected, which keeps the module testable without
network access or credentials.
"""

from __future__ import annotations

import logging
import re
import uuid
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from functools import lru_cache
from typing import Any

from google import genai
from google.genai import types

from app.config import get_settings
from app.services.identity import Identity
from app.services.parser import ParsedDocument
from supabase import Client, create_client

logger = logging.getLogger(__name__)

DEFAULT_CHUNK_SIZE = 1200
DEFAULT_CHUNK_OVERLAP = 200
# Small batches keep peak memory well below Render's 512 MB limit: hosted
# embedding providers materialise every vector in a batch before returning.
EMBED_BATCH_SIZE = 10
WRITE_BATCH_SIZE = 200

# Browsers cannot hand these URLs to another process; persisting them turns a
# temporary client-side handle into a permanently broken document.
NON_PERSISTABLE_URL_PREFIXES = ("blob:", "data:", "javascript:")

DOCUMENT_SOURCE_TYPES = {"pdf", "txt", "url", "docx"}
CHAT_ROLES = {"system", "user", "assistant"}

# Columns needed by the library grid. Deliberately excludes page text and
# embeddings so listing a large shelf stays a small metadata round-trip.
DOCUMENT_LIST_COLUMNS = (
    "id,title,source_type,word_count,created_at,updated_at,last_opened_at"
)
# Used only when migration 003 has not reached a Supabase project yet. Still
# excludes page text and embeddings so the fallback stays lightweight.
DOCUMENT_LIST_FALLBACK_COLUMNS = "id,title,source_type,total_pages,created_at"

_PARAGRAPH_SPLIT = re.compile(r"\n\s*\n")
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?])\s+")


class MemoryError(RuntimeError):
    """Raised when a memory operation cannot be completed."""


class DocumentNotFoundError(MemoryError):
    """Raised when a document id does not exist."""


Embedder = Callable[[Sequence[str], str], list[list[float]]]


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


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

    def _insert(self, table: str, rows: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
        inserted: list[dict[str, Any]] = []
        for start in range(0, len(rows), WRITE_BATCH_SIZE):
            batch = list(rows[start : start + WRITE_BATCH_SIZE])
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
    def _scope(query: Any, identity: Identity | None) -> Any:
        """Restrict a query to the caller's user or guest partition.

        No identity means legacy single-tenant mode (scripts, health checks and
        pre-auth clients), so the query is returned untouched.
        """
        if identity is None:
            return query
        if identity.user_id:
            return query.eq("user_id", identity.user_id)
        if identity.guest_id:
            return query.eq("guest_id", identity.guest_id)
        return query

    # -- in-memory fallback -------------------------------------------------
    @staticmethod
    def _owns(row: dict[str, Any], identity: Identity | None) -> bool:
        """Apply the same user/guest partition rules to local rows."""
        if identity is None:
            return True
        if identity.user_id:
            return row.get("user_id") == identity.user_id
        if identity.guest_id:
            return row.get("guest_id") == identity.guest_id
        return True

    def _ingest_local(
        self,
        document: ParsedDocument,
        *,
        title: str,
        source_url: str | None,
        identity: Identity | None,
    ) -> str:
        pages = [page for page in document.pages if page.text.strip()]
        if not pages:
            raise MemoryError("Document contains no text to ingest.")

        safe_source_url = (source_url or "").strip() or None
        if safe_source_url and safe_source_url.lower().startswith(
            NON_PERSISTABLE_URL_PREFIXES
        ):
            logger.warning("Dropping non-persistable source_url: %s", safe_source_url)
            safe_source_url = None

        document_id = str(uuid.uuid4())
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
            **self._owner_columns(identity),
        }
        self._local_pages[document_id] = [
            {
                "document_id": document_id,
                "page_number": page.number,
                "content": page.text,
            }
            for page in pages
        ]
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

    def _delete_local(self, document_id: str, identity: Identity | None) -> bool:
        """Remove a local document and all local children. Returns ``False``
        when the id is not present for this caller."""
        row = self._local_documents.get(document_id)
        if row is None or not self._owns(row, identity):
            return False
        self._local_documents.pop(document_id, None)
        self._local_pages.pop(document_id, None)
        self._local_progress.pop(document_id, None)
        self._local_chats.pop(document_id, None)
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
    ) -> str:
        """Store a parsed document, its pages, and embedded chunks.

        Returns the new document id. Chunking and embedding happen automatically.
        """
        if document.kind not in DOCUMENT_SOURCE_TYPES:
            raise MemoryError(f"Unsupported source type: {document.kind!r}.")

        if self._use_memory_store():
            return self._ingest_local(
                document,
                title=title,
                source_url=source_url,
                identity=identity,
            )

        pages = [page for page in document.pages if page.text.strip()]
        if not pages:
            raise MemoryError("Document contains no text to ingest.")

        safe_source_url = (source_url or "").strip() or None
        if safe_source_url and safe_source_url.lower().startswith(
            NON_PERSISTABLE_URL_PREFIXES
        ):
            # Never store ``blob:``/``data:``/``javascript:`` handles: they only
            # exist in the browser session that created them and would make the
            # document unreadable after a refresh or on another device.
            logger.warning("Dropping non-persistable source_url: %s", safe_source_url)
            safe_source_url = None

        try:
            word_count = sum(len(page.text.split()) for page in pages)
            now = _now_iso()
            document_row = {
                "title": (title or "").strip() or "Untitled document",
                "source_type": document.kind,
                "source_url": safe_source_url,
                "total_pages": len(document.pages),
                "word_count": word_count,
                "created_at": now,
                "updated_at": now,
                **self._owner_columns(identity),
            }
            created = self._insert("documents", [document_row])
            if not created:
                raise MemoryError("Supabase did not return the created document.")
            document_id = str(created[0]["id"])

            self._insert(
                "document_pages",
                [
                    {
                        "document_id": document_id,
                        "page_number": page.number,
                        "content": page.text,
                    }
                    for page in pages
                ],
            )

            chunk_rows: list[dict[str, Any]] = []
            for page in pages:
                for chunk in chunk_text(page.text, self.chunk_size, self.chunk_overlap):
                    chunk_rows.append(
                        {
                            "document_id": document_id,
                            "page_number": page.number,
                            "chunk_text": chunk,
                        }
                    )

            if chunk_rows:
                vectors = self._embed(
                    [row["chunk_text"] for row in chunk_rows],
                    "RETRIEVAL_DOCUMENT",
                )
                for row, vector in zip(chunk_rows, vectors, strict=True):
                    row["embedding"] = vector
                self._insert("document_chunks", chunk_rows)

            return document_id
        except MemoryError as exc:
            logger.warning(
                "Supabase ingest failed; keeping the document in the in-memory "
                "store instead: %s",
                exc,
            )
            return self._ingest_local(
                document,
                title=title,
                source_url=source_url,
                identity=identity,
            )

    def update_progress(
        self,
        document_id: str,
        *,
        current_page: int,
        current_paragraph: int = 0,
        identity: Identity | None = None,
    ) -> dict[str, Any]:
        """Create or update reading progress for a document."""
        if self._use_memory_store():
            if self._get_local(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            row = {
                "document_id": document_id,
                "current_page": current_page,
                "current_paragraph": current_paragraph,
                "updated_at": _now_iso(),
            }
            self._local_progress[document_id] = row
            return dict(row)

        row = {
            "document_id": document_id,
            "current_page": current_page,
            "current_paragraph": current_paragraph,
            "updated_at": _now_iso(),
        }
        try:
            if self._fetch_document(document_id, identity) is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
            response = self._run(
                self.client.table("reading_progress").upsert(
                    row, on_conflict="document_id"
                ),
                "upsert reading progress",
            )
            data = response.data or []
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
        query = self._scope(
            self.client.table("documents").select("*").eq("id", document_id),
            identity,
        )
        response = self._run(query.limit(1), "fetch document")
        data = response.data or []
        return data[0] if data else None

    def list_documents(self, identity: Identity | None = None) -> list[dict[str, Any]]:
        """Return lightweight metadata for the caller's documents, newest first."""
        if self._use_memory_store():
            return self._list_local(identity)
        try:
            try:
                response = self._run(
                    self._scope(self.client.table("documents"), identity)
                    .select(DOCUMENT_LIST_COLUMNS)
                    .order("created_at", desc=True),
                    "list documents",
                )
            except MemoryError as exc:
                cause = exc.__cause__
                if cause is None or "column" not in str(cause).lower():
                    raise
                # Deployments that have not applied migrations 003/004 yet still
                # get a fast list; page text is never part of either projection.
                logger.warning(
                    "Lightweight document columns missing; using base metadata. "
                    "Apply supabase/migrations/003_library_metadata.sql and "
                    "004_auth_ownership_crud.sql."
                )
                response = self._run(
                    self._scope(self.client.table("documents"), identity)
                    .select(DOCUMENT_LIST_FALLBACK_COLUMNS)
                    .order("created_at", desc=True),
                    "list documents",
                )
            return list(response.data or [])
        except MemoryError as exc:
            logger.warning(
                "Supabase list failed; using the in-memory store: %s", exc
            )
            return self._list_local(identity)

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

        try:
            document = self._fetch_document(document_id, identity)
        except MemoryError as exc:
            # A broken/legacy ``documents`` row must not turn opening a document
            # into a 500; use the local copy when this deployment has one.
            logger.warning(
                "Supabase document read failed; using the in-memory store: %s", exc
            )
            return self._get_local(document_id, identity, touch=touch)

        if document is None:
            return None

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

        if touch:
            # ``_touch_document`` swallows its own failures; a timestamp is
            # never worth failing a read.
            self._touch_document(document_id, identity)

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
            query = self._scope(
                self.client.table("documents").update({"last_opened_at": _now_iso()}),
                identity,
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

            query = self._scope(
                self.client.table("documents").update(
                    {"title": clean_title, "updated_at": _now_iso()}
                ),
                identity,
            )
            self._run(query.eq("id", document_id), "rename document")

            updated = self._fetch_document(document_id, identity)
            if updated is None:
                raise DocumentNotFoundError(f"Document {document_id} was not found.")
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
            query = self._scope(self.client.table("documents").delete(), identity)
            self._run(query.eq("id", document_id), "delete document")
        except MemoryError as exc:
            logger.warning(
                "Could not delete document %s from Supabase: %s", document_id, exc
            )
            if not self._delete_local(document_id, identity):
                raise DocumentNotFoundError(
                    f"Document {document_id} was not found."
                ) from exc

    def claim_guest_documents(self, *, guest_id: str, user_id: str) -> int:
        """Move a guest's documents onto a signed-in Supabase user.

        Runs after sign-in so a reader never loses the library they built
        before creating an account. Already-claimed rows no longer carry the
        guest id and are left untouched.
        """
        if self._use_memory_store():
            claimed = 0
            for row in self._local_documents.values():
                if row.get("guest_id") == guest_id:
                    row["user_id"] = user_id
                    row["guest_id"] = None
                    claimed += 1
            return claimed

        try:
            response = self._run(
                self.client.table("documents")
                .select("id")
                .eq("guest_id", guest_id),
                "find guest documents",
            )
            rows = response.data or []
            if not rows:
                return 0

            update = self.client.table("documents").update(
                {"user_id": user_id, "guest_id": None}
            )
            self._run(update.eq("guest_id", guest_id), "claim guest documents")
            return len(rows)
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
            return claimed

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
