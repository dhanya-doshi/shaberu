"""Tests for the Supabase-backed memory service and library endpoints."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest
from app.main import app
from app.routers import documents as documents_router
from app.services import memory
from app.services.memory import (
    DocumentNotFoundError,
    MemoryError,
    MemoryService,
    chunk_text,
)
from app.services.parser import Page, ParsedDocument
from fastapi.testclient import TestClient

EMBEDDING_DIMS = 768


# ---------------------------------------------------------------------------
# A tiny in-memory stand-in for the Supabase client.
# ---------------------------------------------------------------------------
class FakeResponse:
    def __init__(self, data: list[dict[str, Any]]) -> None:
        self.data = data


class FakeTableQuery:
    def __init__(self, db: FakeSupabase, table: str) -> None:
        self.db = db
        self.table = table
        self.filters: list[tuple[str, Any]] = []
        self.orders: list[tuple[str, bool]] = []
        self.limit_n: int | None = None
        self.operation = "select"
        self.rows: list[dict[str, Any]] = []
        self.on_conflict: str | None = None
        self.columns: list[str] = []

    def _assign(self, operation: str, rows: Any) -> FakeTableQuery:
        self.operation = operation
        self.rows = rows if isinstance(rows, list) else [rows]
        return self

    def insert(self, rows: Any) -> FakeTableQuery:
        return self._assign("insert", rows)

    def upsert(self, rows: Any, on_conflict: str | None = None) -> FakeTableQuery:
        self.on_conflict = on_conflict
        return self._assign("upsert", rows)

    def select(self, *_columns: str) -> FakeTableQuery:
        self.columns = list(_columns)
        self.db.select_calls.append((self.table, list(_columns)))
        return self

    def eq(self, column: str, value: Any) -> FakeTableQuery:
        self.filters.append((column, value))
        return self

    def order(self, column: str, desc: bool = False) -> FakeTableQuery:
        self.orders.append((column, desc))
        return self

    def limit(self, count: int) -> FakeTableQuery:
        self.limit_n = count
        return self

    def _prepare(self, row: dict[str, Any]) -> dict[str, Any]:
        prepared = dict(row)
        prepared.setdefault("id", str(uuid.uuid4()))
        prepared.setdefault("created_at", datetime.now(UTC).isoformat())
        return prepared

    def execute(self) -> FakeResponse:
        stored = self.db.tables.setdefault(self.table, [])

        if self.operation == "insert":
            prepared = [self._prepare(row) for row in self.rows]
            stored.extend(prepared)
            return FakeResponse([dict(row) for row in prepared])

        if self.operation == "upsert":
            keys = [key for key in (self.on_conflict or "").split(",") if key]
            for row in self.rows:
                prepared = self._prepare(row)
                existing = next(
                    (
                        candidate
                        for candidate in stored
                        if keys and all(candidate.get(key) == prepared.get(key) for key in keys)
                    ),
                    None,
                )
                if existing is not None:
                    existing.update(prepared)
                else:
                    stored.append(prepared)
            return FakeResponse([dict(row) for row in self.rows])

        if (
            self.operation == "select"
            and self.db.fail_lightweight_columns
            and self.table == "documents"
            and any("word_count" in column for column in self.columns)
        ):
            raise RuntimeError("column documents.word_count does not exist")

        matches = [
            row
            for row in stored
            if all(row.get(column) == value for column, value in self.filters)
        ]
        for column, desc in reversed(self.orders):
            matches.sort(key=lambda row: row.get(column), reverse=desc)
        if self.limit_n is not None:
            matches = matches[: self.limit_n]
        return FakeResponse([dict(row) for row in matches])


class FakeRpcQuery:
    def __init__(self, data: list[dict[str, Any]]) -> None:
        self.data = data

    def execute(self) -> FakeResponse:
        return FakeResponse(self.data)


class FakeSupabase:
    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {}
        self.rpc_calls: list[tuple[str, dict[str, Any]]] = []
        self.rpc_result: list[dict[str, Any]] = []
        self.select_calls: list[tuple[str, list[str]]] = []
        self.fail_lightweight_columns = False

    def table(self, name: str) -> FakeTableQuery:
        return FakeTableQuery(self, name)

    def rpc(self, name: str, params: dict[str, Any]) -> FakeRpcQuery:
        self.rpc_calls.append((name, params))
        return FakeRpcQuery(self.rpc_result)


class FakeEmbedder:
    def __init__(self, dimensions: int = EMBEDDING_DIMS) -> None:
        self.dimensions = dimensions
        self.calls: list[tuple[list[str], str]] = []

    def __call__(self, texts: list[str], task_type: str) -> list[list[float]]:
        self.calls.append((list(texts), task_type))
        return [[0.01] * self.dimensions for _ in texts]


@pytest.fixture
def db() -> FakeSupabase:
    return FakeSupabase()


@pytest.fixture
def embedder() -> FakeEmbedder:
    return FakeEmbedder()


@pytest.fixture
def service(db: FakeSupabase, embedder: FakeEmbedder) -> MemoryService:
    return MemoryService(client=db, embedder=embedder, chunk_size=240, chunk_overlap=40)


@pytest.fixture
def client(service: MemoryService) -> TestClient:
    app.dependency_overrides[memory.get_memory_service] = lambda: service
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.pop(memory.get_memory_service, None)


def make_document(*pages: str, kind: str = "pdf") -> ParsedDocument:
    return ParsedDocument(
        kind=kind,
        pages=tuple(Page(number=index, text=text) for index, text in enumerate(pages, start=1)),
    )


# ---------------------------------------------------------------------------
# Chunking
# ---------------------------------------------------------------------------
class TestChunkText:
    def test_keeps_short_paragraphs_together(self) -> None:
        chunks = chunk_text("First paragraph.\n\nSecond paragraph.", 200, 20)

        assert chunks == ["First paragraph.\n\nSecond paragraph."]

    def test_splits_long_text_into_bounded_chunks(self) -> None:
        text = "\n\n".join(f"Paragraph {index}. " + "word " * 40 for index in range(6))

        chunks = chunk_text(text, 240, 40)

        assert len(chunks) > 1
        assert all(0 < len(chunk) <= 240 for chunk in chunks)

    def test_hard_splits_unbreakable_text(self) -> None:
        chunks = chunk_text("x" * 500, 100, 10)

        assert chunks == ["x" * 100] * 5

    @pytest.mark.parametrize(("size", "overlap"), [(0, 0), (100, 100), (100, -1)])
    def test_rejects_invalid_windows(self, size: int, overlap: int) -> None:
        with pytest.raises(ValueError):
            chunk_text("some text", size, overlap)


# ---------------------------------------------------------------------------
# Ingestion
# ---------------------------------------------------------------------------
class TestIngestDocument:
    def test_stores_pages_and_embedded_chunks(self, service: MemoryService, db: FakeSupabase, embedder: FakeEmbedder) -> None:
        document = make_document("Page one text about retrieval.", "Page two text about generation.")

        document_id = service.ingest_document(document, title="A Book")

        documents = db.tables["documents"]
        assert len(documents) == 1
        assert documents[0]["id"] == document_id
        assert documents[0]["title"] == "A Book"
        assert documents[0]["source_type"] == "pdf"
        assert documents[0]["total_pages"] == 2
        assert documents[0]["word_count"] > 0
        assert documents[0]["updated_at"]

        assert [page["page_number"] for page in db.tables["document_pages"]] == [1, 2]
        assert all(page["document_id"] == document_id for page in db.tables["document_pages"])

        chunks = db.tables["document_chunks"]
        assert chunks
        assert all(chunk["document_id"] == document_id for chunk in chunks)
        assert all(len(chunk["embedding"]) == EMBEDDING_DIMS for chunk in chunks)

        embedded_texts = [text for texts, _ in embedder.calls for text in texts]
        assert embedded_texts == [chunk["chunk_text"] for chunk in chunks]
        assert all(task_type == "RETRIEVAL_DOCUMENT" for _, task_type in embedder.calls)
        assert all(len(texts) <= 10 for texts, _ in embedder.calls)

    def test_batches_embeddings_in_groups_of_ten(
        self, service: MemoryService, embedder: FakeEmbedder
    ) -> None:
        pages = [
            f"Sentence number {index}. " + ("filler " * 60)
            for index in range(12)
        ]

        service.ingest_document(make_document(*pages), title="Large Book")

        assert len(embedder.calls) > 1
        assert all(len(texts) <= 10 for texts, _ in embedder.calls)
        assert sum(len(texts) for texts, _ in embedder.calls) > 10

    def test_never_stores_browser_blob_urls(self, service: MemoryService, db: FakeSupabase) -> None:
        service.ingest_document(
            make_document("Body.", kind="url"),
            title="Blobbed",
            source_url="blob:http://localhost:3000/2f4a",
        )

        assert db.tables["documents"][0]["source_url"] is None

    def test_article_ingestion_records_source_url(self, service: MemoryService, db: FakeSupabase) -> None:
        document = make_document("Article body.", kind="url")

        service.ingest_document(
            document,
            title="An Article",
            source_url="https://example.com/article",
        )

        assert db.tables["documents"][0]["source_url"] == "https://example.com/article"

    def test_rejects_document_without_text(self, service: MemoryService) -> None:
        with pytest.raises(MemoryError):
            service.ingest_document(make_document("   "), title="Blank")

    def test_rejects_unknown_source_type(self, service: MemoryService) -> None:
        with pytest.raises(MemoryError):
            service.ingest_document(make_document("Body", kind="audio"), title="Audio")


# ---------------------------------------------------------------------------
# Reads
# ---------------------------------------------------------------------------
class TestReadDocuments:
    def test_list_documents_returns_newest_first(self, service: MemoryService) -> None:
        service.ingest_document(make_document("First body."), title="First")
        service.ingest_document(make_document("Second body."), title="Second")

        documents = service.list_documents()

        assert [document["title"] for document in documents] == ["Second", "First"]

    def test_get_document_includes_ordered_pages(self, service: MemoryService) -> None:
        document_id = service.ingest_document(
            make_document("Alpha.", "Beta.", "Gamma."),
            title="Ordered",
        )

        result = service.get_document(document_id)

        assert result is not None
        assert [page["page_number"] for page in result["pages"]] == [1, 2, 3]
        assert result["progress"] is None

    def test_get_missing_document_returns_none(self, service: MemoryService) -> None:
        assert service.get_document(str(uuid.uuid4())) is None

    def test_list_documents_selects_only_lightweight_columns(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        service.ingest_document(make_document("Body."), title="Metadata")
        db.select_calls.clear()

        service.list_documents()

        table, columns = db.select_calls[-1]
        assert table == "documents"
        joined = ",".join(columns)
        for column in ("id", "title", "source_type", "word_count", "created_at", "updated_at"):
            assert column in joined
        assert "total_pages" not in joined
        assert "content" not in joined

    def test_ping_uses_a_cheap_document_select(self, service: MemoryService, db: FakeSupabase) -> None:
        db.select_calls.clear()

        service.ping()

        assert db.select_calls[-1] == ("documents", ["id"])

    def test_list_documents_falls_back_when_new_columns_are_missing(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        service.ingest_document(make_document("Body."), title="Legacy schema")
        db.fail_lightweight_columns = True
        db.select_calls.clear()

        documents = service.list_documents()

        assert documents[0]["title"] == "Legacy schema"
        assert db.select_calls[-1][1] == ["id,title,source_type,total_pages,created_at"]


# ---------------------------------------------------------------------------
# Reading progress
# ---------------------------------------------------------------------------
class TestReadingProgress:
    def test_creates_and_updates_a_single_row(self, service: MemoryService, db: FakeSupabase) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Progress")

        service.update_progress(document_id, current_page=2, current_paragraph=3)
        service.update_progress(document_id, current_page=5)

        rows = db.tables["reading_progress"]
        assert len(rows) == 1
        assert rows[0]["current_page"] == 5
        assert rows[0]["current_paragraph"] == 0

        result = service.get_document(document_id)
        assert result is not None
        assert result["progress"]["document_id"] == document_id

    def test_missing_document_raises(self, service: MemoryService) -> None:
        with pytest.raises(DocumentNotFoundError):
            service.update_progress(str(uuid.uuid4()), current_page=1)


# ---------------------------------------------------------------------------
# Chat history
# ---------------------------------------------------------------------------
class TestChatHistory:
    def test_persists_full_history_in_order(self, service: MemoryService) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Chatty")

        service.add_chat_message(document_id, role="user", content="What is this about?")
        service.add_chat_message(document_id, role="assistant", content="It is about testing.")
        service.add_chat_message(document_id, role="user", content="Summarise page one.")

        messages = service.list_chat_messages(document_id)

        assert [message["role"] for message in messages] == ["user", "assistant", "user"]
        assert [message["content"] for message in messages] == [
            "What is this about?",
            "It is about testing.",
            "Summarise page one.",
        ]

    def test_rejects_unknown_role(self, service: MemoryService) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Chatty")

        with pytest.raises(MemoryError):
            service.add_chat_message(document_id, role="narrator", content="Hello")

    def test_missing_document_raises(self, service: MemoryService) -> None:
        with pytest.raises(DocumentNotFoundError):
            service.list_chat_messages(str(uuid.uuid4()))


# ---------------------------------------------------------------------------
# Vector search
# ---------------------------------------------------------------------------
class TestSearchChunks:
    def test_calls_match_rpc_with_query_embedding(self, service: MemoryService, db: FakeSupabase) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Searchable")
        db.rpc_result = [{"id": "chunk-1", "page_number": 1, "chunk_text": "Body.", "similarity": 0.9}]

        results = service.search_chunks(document_id, "What does the body say?")

        assert results[0]["similarity"] == 0.9
        name, params = db.rpc_calls[0]
        assert name == "match_document_chunks"
        assert params["p_document_id"] == document_id
        assert len(params["p_query_embedding"]) == EMBEDDING_DIMS
        assert params["p_match_count"] == 8

    def test_rejects_empty_query(self, service: MemoryService) -> None:
        with pytest.raises(MemoryError):
            service.search_chunks(str(uuid.uuid4()), "   ")


# ---------------------------------------------------------------------------
# Gemini embeddings
# ---------------------------------------------------------------------------
class TestEmbedTexts:
    def test_uses_gemini_embedding_001_at_768_dimensions(self, monkeypatch: pytest.MonkeyPatch) -> None:
        captured: dict[str, Any] = {}

        class FakeModels:
            def embed_content(self, **kwargs: Any) -> SimpleNamespace:
                captured.update(kwargs)
                return SimpleNamespace(
                    embeddings=[SimpleNamespace(values=[0.5] * EMBEDDING_DIMS) for _ in kwargs["contents"]]
                )

        fake_client = SimpleNamespace(models=FakeModels())
        monkeypatch.setattr(memory, "get_genai_client", lambda: fake_client)

        vectors = memory.embed_texts(["hello"], "RETRIEVAL_QUERY")

        assert len(vectors) == 1 and len(vectors[0]) == EMBEDDING_DIMS
        assert captured["model"] == "gemini-embedding-001"
        assert captured["config"].output_dimensionality == EMBEDDING_DIMS
        assert captured["config"].task_type == "RETRIEVAL_QUERY"

    def test_missing_credentials_raise(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        memory.get_supabase_client.cache_clear()
        try:
            with pytest.raises(MemoryError):
                memory.get_supabase_client()
        finally:
            memory.get_supabase_client.cache_clear()


# ---------------------------------------------------------------------------
# HTTP endpoints
# ---------------------------------------------------------------------------
class TestDocumentEndpoints:
    def test_list_endpoint(self, client: TestClient, service: MemoryService) -> None:
        service.ingest_document(make_document("Body."), title="Listed")

        response = client.get("/api/documents")

        assert response.status_code == 200
        assert response.json()[0]["title"] == "Listed"

    def test_detail_endpoint(self, client: TestClient, service: MemoryService) -> None:
        document_id = service.ingest_document(make_document("Page one.", "Page two."), title="Detail")
        service.update_progress(document_id, current_page=2)

        response = client.get(f"/api/documents/{document_id}")

        assert response.status_code == 200
        body = response.json()
        assert body["title"] == "Detail"
        assert body["pages"][1]["text"] == "Page two."
        assert body["progress"]["current_page"] == 2

    def test_detail_endpoint_returns_404(self, client: TestClient) -> None:
        response = client.get(f"/api/documents/{uuid.uuid4()}")

        assert response.status_code == 404

    def test_progress_endpoint_updates_document(self, client: TestClient, service: MemoryService) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Progress")

        response = client.put(
            f"/api/documents/{document_id}/progress",
            json={"current_page": 4, "current_paragraph": 2},
        )

        assert response.status_code == 200
        assert response.json()["current_page"] == 4
        assert response.json()["current_paragraph"] == 2

    def test_progress_endpoint_returns_404(self, client: TestClient) -> None:
        response = client.put(
            f"/api/documents/{uuid.uuid4()}/progress",
            json={"current_page": 1},
        )

        assert response.status_code == 404

    def test_progress_endpoint_validates_payload(self, client: TestClient, service: MemoryService) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Progress")

        response = client.put(
            f"/api/documents/{document_id}/progress",
            json={"current_page": 0},
        )

        assert response.status_code == 422

    def test_chats_endpoint_returns_history(self, client: TestClient, service: MemoryService) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Chatty")
        service.add_chat_message(document_id, role="user", content="Hello")
        service.add_chat_message(document_id, role="assistant", content="Hi there")

        response = client.get(f"/api/documents/{document_id}/chats")

        assert response.status_code == 200
        assert [message["content"] for message in response.json()] == ["Hello", "Hi there"]

    def test_chats_endpoint_returns_404(self, client: TestClient) -> None:
        response = client.get(f"/api/documents/{uuid.uuid4()}/chats")

        assert response.status_code == 404

    def test_upload_persists_when_memory_is_configured(
        self,
        monkeypatch: pytest.MonkeyPatch,
        service: MemoryService,
        db: FakeSupabase,
    ) -> None:
        settings = SimpleNamespace(
            supabase_url="https://example.supabase.co",
            supabase_key="service-key",
            max_upload_bytes=1024 * 1024,
        )
        monkeypatch.setattr(documents_router, "get_settings", lambda: settings)
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)

        response = TestClient(app).post(
            "/api/documents/upload",
            files={"file": ("notes.txt", b"Paragraph one.\n\nParagraph two.", "text/plain")},
        )

        assert response.status_code == 201
        body = response.json()
        assert body["persisted"] is True
        assert body["document_id"] == db.tables["documents"][0]["id"]
        assert db.tables["document_chunks"]


class UnorderedMemory:
    """Stub that returns page rows out of order, with a legacy ``text`` key."""

    def __init__(self, source_url: str | None = None) -> None:
        self.source_url = source_url

    def get_document(self, document_id: str) -> dict[str, Any]:
        return {
            "document": {
                "id": document_id,
                "title": "Reopened",
                "source_type": "pdf",
                "source_url": self.source_url,
                "total_pages": 3,
                "created_at": None,
            },
            "pages": [
                {"page_number": 3, "content": "Third page."},
                {"page_number": 1, "content": "First page."},
                {"page_number": 2, "text": "Second page."},
            ],
            "progress": None,
        }


class TestDocumentReopen:
    def test_detail_endpoint_orders_and_fills_pages(self) -> None:
        stub = UnorderedMemory()
        app.dependency_overrides[memory.get_memory_service] = lambda: stub
        try:
            response = TestClient(app).get("/api/documents/doc-1")
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

        assert response.status_code == 200
        body = response.json()
        assert body["title"] == "Reopened"
        assert body["total_pages"] == 3
        assert body["pages"] == [
            {"page": 1, "text": "First page."},
            {"page": 2, "text": "Second page."},
            {"page": 3, "text": "Third page."},
        ]

    def test_detail_endpoint_scrubs_legacy_blob_source_url(self) -> None:
        stub = UnorderedMemory(source_url="blob:http://localhost:3000/dead")
        app.dependency_overrides[memory.get_memory_service] = lambda: stub
        try:
            response = TestClient(app).get("/api/documents/doc-1")
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

        assert response.status_code == 200
        assert response.json()["source_url"] is None


class ExplodingMemory:
    def list_documents(self) -> list[dict[str, Any]]:
        raise RuntimeError("boom")


class TestGlobalExceptionHandler:
    def test_unhandled_errors_return_json_with_cors(self) -> None:
        app.dependency_overrides[memory.get_memory_service] = ExplodingMemory
        try:
            response = TestClient(app, raise_server_exceptions=False).get(
                "/api/documents",
                headers={"Origin": "http://localhost:3000"},
            )
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

        assert response.status_code == 500
        assert response.headers["content-type"].startswith("application/json")
        assert response.json() == {"detail": "Internal server error."}
        assert response.headers["access-control-allow-origin"] == "http://localhost:3000"
        assert "origin" in response.headers.get("vary", "").lower()
