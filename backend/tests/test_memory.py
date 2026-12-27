"""Tests for the Supabase-backed memory service and library endpoints."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import fitz
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.routers import documents as documents_router
from app.services import memory
from app.services.identity import Identity
from app.services.memory import (
    AnnotationNotFoundError,
    DocumentNotFoundError,
    MemoryError,
    MemoryService,
    StorageUnavailableError,
    chunk_text,
)
from app.services.parser import Page, ParsedDocument

EMBEDDING_DIMS = 768
GUEST_A = "11111111-1111-4111-8111-111111111111"
GUEST_B = "22222222-2222-4222-8222-222222222222"
USER_ONE = "33333333-3333-4333-8333-333333333333"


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
        self.null_filters: list[str] = []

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

    def update(self, row: dict[str, Any]) -> FakeTableQuery:
        self.operation = "update"
        self.rows = [row]
        return self

    def delete(self) -> FakeTableQuery:
        self.operation = "delete"
        return self

    def eq(self, column: str, value: Any) -> FakeTableQuery:
        self.filters.append((column, value))
        return self

    def is_(self, column: str, value: str) -> FakeTableQuery:
        # PostgREST's ``IS NULL`` filter; only null is used by the service.
        if value.lower() == "null":
            self.null_filters.append(column)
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

        if self.table in self.db.missing_tables:
            raise RuntimeError(f'relation "public.{self.table}" does not exist')

        if self.db.missing_columns:
            if self.operation in {"insert", "upsert", "update"} and self.rows:
                offending = self.db.missing_columns.intersection(self.rows[0])
                if offending:
                    column = min(offending)
                    raise RuntimeError(f"column {self.table}.{column} does not exist")
            elif self.operation == "select":
                joined = ",".join(self.columns)
                offending = sorted(
                    column
                    for column in self.db.missing_columns
                    if column in joined
                )
                if offending:
                    raise RuntimeError(
                        f"column {self.table}.{offending[0]} does not exist"
                    )

        if (
            self.operation == "update"
            and self.db.fail_touch_column
            and self.table == "documents"
            and "last_opened_at" in self.rows[0]
        ):
            raise RuntimeError("column documents.last_opened_at does not exist")

        if self.operation == "select" and self.db.fail_pages_table and self.table == "document_pages":
            raise RuntimeError('relation "public.document_pages" does not exist')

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

        if self.operation == "update":
            changes = dict(self.rows[0])
            updated: list[dict[str, Any]] = []
            for row in stored:
                if all(row.get(column) == value for column, value in self.filters):
                    row.update(changes)
                    updated.append(dict(row))
            return FakeResponse(updated)

        if self.operation == "delete":
            keep: list[dict[str, Any]] = []
            removed: list[dict[str, Any]] = []
            for row in stored:
                if all(row.get(column) == value for column, value in self.filters):
                    removed.append(dict(row))
                else:
                    keep.append(row)
            stored[:] = keep
            return FakeResponse(removed)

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
            and all(row.get(column) is None for column in self.null_filters)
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


class FakeBucket:
    """Minimal Supabase Storage bucket used by PDF upload/sign/download tests."""

    def __init__(
        self, objects: dict[str, bytes], bucket: str, storage: FakeStorage | None = None
    ) -> None:
        self.objects = objects
        self.bucket = bucket
        self.storage = storage

    def upload(
        self, path: str, data: bytes, options: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        if self.storage is not None and self.storage.fail_upload:
            raise RuntimeError("storage upload failed")
        self.objects[path] = bytes(data)
        return {"path": path}

    def create_signed_url(self, path: str, expires_in: int) -> dict[str, Any]:
        return {
            "signedURL": (
                f"https://storage.test/{self.bucket}/{path}?token=test"
                f"&expires={expires_in}"
            )
        }

    def download(self, path: str) -> bytes:
        if self.storage is not None and self.storage.fail_download:
            raise RuntimeError("storage download failed")
        if path not in self.objects:
            raise RuntimeError(f"object {path} does not exist")
        return self.objects[path]

    def remove(self, paths: list[str]) -> dict[str, Any]:
        for path in paths:
            self.objects.pop(path, None)
        return {"removed": list(paths)}


class FakeStorage:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.fail_upload = False
        self.fail_download = False

    def from_(self, bucket: str) -> FakeBucket:
        return FakeBucket(self.objects, bucket, self)


class FakeSupabase:
    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {}
        self.rpc_calls: list[tuple[str, dict[str, Any]]] = []
        self.rpc_result: list[dict[str, Any]] = []
        self.select_calls: list[tuple[str, list[str]]] = []
        self.fail_lightweight_columns = False
        self.fail_touch_column = False
        self.fail_pages_table = False
        # Columns an older deployment never received (simulates unapplied
        # migrations such as guest_id/word_count/last_opened_at).
        self.missing_columns: set[str] = set()
        # Tables an older deployment never created (e.g. annotations before
        # migration 007 was applied).
        self.missing_tables: set[str] = set()
        self.storage = FakeStorage()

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


def build_pdf_with_outline() -> bytes:
    """Create a two-page PDF with a nested outline for TOC tests."""
    document = fitz.open()
    try:
        for index in range(2):
            page = document.new_page()
            page.insert_textbox(
                fitz.Rect(72, 72, 523, 770),
                f"Chapter {index + 1} body text.",
                fontsize=11,
            )
        document.set_toc([[1, "Chapter One", 1], [2, "Details", 2]])
        return document.tobytes()
    finally:
        document.close()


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

    def test_stores_pdf_outline_bytes_and_signed_url(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(
            make_document("Chapter body."),
            title="With outline",
            identity=Identity(guest_id=GUEST_A),
            toc=[
                {"title": "Chapter One", "page": 1, "level": 1},
                {"title": "Section", "page": 1, "level": 2},
            ],
            pdf_bytes=b"%PDF-1.7 original",
        )

        row = db.tables["documents"][0]
        assert row["toc"] == [
            {"title": "Chapter One", "page": 1, "level": 1},
            {"title": "Section", "page": 1, "level": 2},
        ]
        expected_path = f"{GUEST_A}/{document_id}.pdf"
        assert row["storage_path"] == expected_path
        assert row["pdf_path"] == expected_path
        assert row["file_available"] is True
        assert db.storage.objects[row["storage_path"]] == b"%PDF-1.7 original"

        assert service.get_pdf(document_id) == b"%PDF-1.7 original"
        assert str(service.pdf_url(document_id, row)).startswith("https://storage.test/")

        result = service.get_document(document_id)
        assert result is not None
        assert result["document"]["toc"][0]["title"] == "Chapter One"

        service.delete_document(document_id)
        assert expected_path not in db.storage.objects
        assert service.get_pdf(document_id) is None

    def test_pdf_upload_raises_when_storage_is_not_configured(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        service = MemoryService()

        with pytest.raises(StorageUnavailableError, match="SUPABASE_URL"):
            service.ingest_document(
                make_document("Offline body."),
                title="Offline PDF",
                pdf_bytes=b"%PDF-1.7 offline",
            )
        assert service.list_documents() == []


    def test_pdf_cover_is_generated_stored_listed_and_streamed(
        self,
        client: TestClient,
        service: MemoryService,
        db: FakeSupabase,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
        headers = {"X-Guest-Id": GUEST_A}
        pdf = build_pdf_with_outline()

        created = client.post(
            "/api/documents/upload",
            files={"file": ("covered.pdf", pdf, "application/pdf")},
            headers=headers,
        )

        assert created.status_code == 201
        document_id = created.json()["document_id"]
        row = db.tables["documents"][0]
        assert row["cover_path"] == f"covers/{document_id}.webp"
        cover = db.storage.objects[row["cover_path"]]
        assert cover[:4] == b"RIFF"
        assert cover[8:12] == b"WEBP"
        assert len(cover) <= 60_000

        listed = client.get("/api/documents", headers=headers)
        assert listed.status_code == 200
        listed_row = next(item for item in listed.json() if item["id"] == document_id)
        assert str(listed_row["cover_url"]).startswith("https://storage.test/")

        detail = client.get(f"/api/documents/{document_id}", headers=headers)
        assert detail.status_code == 200
        assert detail.json()["cover_url"] == listed_row["cover_url"]

        streamed = client.get(f"/api/documents/{document_id}/cover", headers=headers)
        assert streamed.status_code == 200
        assert streamed.headers["content-type"] == "image/webp"
        assert streamed.content == cover

        service.delete_document(document_id)
        assert row["cover_path"] not in db.storage.objects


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
        for column in (
            "id",
            "title",
            "source_type",
            "word_count",
            "created_at",
            "updated_at",
            "last_opened_at",
        ):
            assert column in joined
        assert "total_pages" not in joined
        assert "content" not in joined

    def test_ping_uses_a_cheap_document_select(self, service: MemoryService, db: FakeSupabase) -> None:
        db.select_calls.clear()

        service.ping()

        assert db.select_calls[-1] == ("documents", ["id"])

    def test_storage_status_reports_supabase_when_select_succeeds(
        self, service: MemoryService
    ) -> None:
        assert service.storage_status() == ("supabase", None)

    def test_storage_status_reports_memory_when_unconfigured(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )

        mode, error = MemoryService().storage_status()

        assert mode == "memory"
        assert error == "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured."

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
# Ownership, rename, delete and guest migration
# ---------------------------------------------------------------------------
class TestOwnershipAndCrud:
    def test_ingest_records_guest_owner(self, service: MemoryService, db: FakeSupabase) -> None:
        service.ingest_document(
            make_document("Guest body."),
            title="Guest",
            identity=Identity(guest_id=GUEST_A),
        )

        row = db.tables["documents"][0]
        assert row["guest_id"] == GUEST_A
        assert row["user_id"] is None

    def test_ingest_records_signed_in_owner(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        service.ingest_document(
            make_document("User body."),
            title="Mine",
            identity=Identity(user_id=USER_ONE, guest_id=GUEST_A),
        )

        row = db.tables["documents"][0]
        assert row["user_id"] == USER_ONE
        assert row["guest_id"] is None

    def test_list_documents_filters_by_identity(
        self, service: MemoryService
    ) -> None:
        service.ingest_document(
            make_document("A."), title="A", identity=Identity(guest_id=GUEST_A)
        )
        service.ingest_document(
            make_document("B."), title="B", identity=Identity(guest_id=GUEST_B)
        )
        service.ingest_document(make_document("Legacy."), title="Legacy")

        mine = service.list_documents(Identity(guest_id=GUEST_A))
        theirs = service.list_documents(Identity(guest_id=GUEST_B))
        all_rows = service.list_documents()

        # Legacy rows with neither owner are shared so an old library never
        # disappears; each guest additionally sees only their own new rows.
        assert sorted(row["title"] for row in mine) == ["A", "Legacy"]
        assert sorted(row["title"] for row in theirs) == ["B", "Legacy"]
        assert len(all_rows) == 3

    def test_get_document_is_scoped(self, service: MemoryService) -> None:
        document_id = service.ingest_document(
            make_document("Private."),
            title="Private",
            identity=Identity(guest_id=GUEST_A),
        )

        assert service.get_document(document_id, Identity(guest_id=GUEST_A)) is not None
        assert service.get_document(document_id, Identity(guest_id=GUEST_B)) is None

    def test_get_document_touch_sets_last_opened(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(
            make_document("Opened."),
            title="Opened",
            identity=Identity(guest_id=GUEST_A),
        )

        service.get_document(document_id, Identity(guest_id=GUEST_A), touch=True)

        opened = db.tables["documents"][0]["last_opened_at"]
        assert isinstance(opened, str) and opened

    def test_rename_updates_title_and_updated_at(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(
            make_document("Rename me."),
            title="Old title",
            identity=Identity(guest_id=GUEST_A),
        )

        renamed = service.rename_document(
            document_id, "  New title  ", Identity(guest_id=GUEST_A)
        )

        assert renamed["title"] == "New title"
        assert db.tables["documents"][0]["title"] == "New title"
        assert db.tables["documents"][0]["updated_at"]

    def test_rename_is_scoped(self, service: MemoryService) -> None:
        document_id = service.ingest_document(
            make_document("Rename me."),
            title="Old title",
            identity=Identity(guest_id=GUEST_A),
        )

        with pytest.raises(DocumentNotFoundError):
            service.rename_document(document_id, "Hijacked", Identity(guest_id=GUEST_B))

    def test_delete_removes_document_and_is_scoped(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(
            make_document("Delete me."),
            title="Gone",
            identity=Identity(guest_id=GUEST_A),
        )

        with pytest.raises(DocumentNotFoundError):
            service.delete_document(document_id, Identity(guest_id=GUEST_B))

        service.delete_document(document_id, Identity(guest_id=GUEST_A))

        assert db.tables["documents"] == []
        assert service.get_document(document_id, Identity(guest_id=GUEST_A)) is None

    def test_claim_moves_only_guest_documents(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        guest_doc = service.ingest_document(
            make_document("Guest."),
            title="Guest",
            identity=Identity(guest_id=GUEST_A),
        )
        other_doc = service.ingest_document(
            make_document("Other."),
            title="Other",
            identity=Identity(guest_id=GUEST_B),
        )

        claimed = service.claim_guest_documents(guest_id=GUEST_A, user_id=USER_ONE)

        assert claimed == 1
        rows = {row["id"]: row for row in db.tables["documents"]}
        assert rows[guest_doc]["user_id"] == USER_ONE
        assert rows[guest_doc]["guest_id"] is None
        assert rows[other_doc]["user_id"] is None
        assert service.list_documents(Identity(user_id=USER_ONE))[0]["title"] == "Guest"



# ---------------------------------------------------------------------------
# Reading progress
# ---------------------------------------------------------------------------
class TestReadingProgress:
    def test_creates_and_updates_a_single_row(self, service: MemoryService, db: FakeSupabase) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Progress")

        service.update_progress(
            document_id, current_page=2, current_paragraph=3, sentence_index=7
        )
        rows = db.tables["reading_progress"]
        assert len(rows) == 1
        assert rows[0]["sentence_index"] == 7

        service.update_progress(document_id, current_page=5)

        rows = db.tables["reading_progress"]
        assert len(rows) == 1
        assert rows[0]["current_page"] == 5
        assert rows[0]["current_paragraph"] == 0
        assert rows[0]["sentence_index"] == 0

        result = service.get_document(document_id)
        assert result is not None
        assert result["progress"]["document_id"] == document_id
        assert result["progress"]["sentence_index"] == 0

    def test_progress_retries_without_missing_sentence_index_column(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        """Older deployments without migration 006 still save page progress."""
        document_id = service.ingest_document(make_document("Body."), title="Legacy")
        db.missing_columns = {"sentence_index"}

        row = service.update_progress(
            document_id, current_page=3, sentence_index=4
        )

        assert row["current_page"] == 3
        stored = db.tables["reading_progress"][0]
        assert "sentence_index" not in stored
        assert stored["current_page"] == 3

    def test_missing_document_raises(self, service: MemoryService) -> None:
        with pytest.raises(DocumentNotFoundError):
            service.update_progress(str(uuid.uuid4()), current_page=1)


# ---------------------------------------------------------------------------
# Highlights and bookmarks
# ---------------------------------------------------------------------------
class TestAnnotations:
    def test_highlight_round_trip(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(
            make_document("First page.", "Second page."), title="Highlights"
        )

        created = service.add_highlight(
            document_id,
            page_number=2,
            text="Second page.",
            color="purple",
            offsets={"start": 3, "end": 15},
        )

        assert created["color"] == "purple"
        assert created["offsets"] == {"start": 3, "end": 15}
        assert db.tables["document_highlights"][0]["page_number"] == 2

        rows = service.list_highlights(document_id)
        assert [row["text"] for row in rows] == ["Second page."]

        service.delete_highlight(document_id, created["id"])
        assert service.list_highlights(document_id) == []
        with pytest.raises(AnnotationNotFoundError):
            service.delete_highlight(document_id, created["id"])

    def test_highlight_rejects_unsupported_color(
        self, service: MemoryService
    ) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Bad color")

        with pytest.raises(MemoryError):
            service.add_highlight(
                document_id, page_number=1, text="Body.", color="orange"
            )

    def test_recoloring_same_interval_replaces_in_place_without_duplicates(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Recolor")
        first = service.add_highlight(
            document_id,
            page_number=1,
            text="because it is much easier",
            color="yellow",
            offsets={"start": 0, "end": 25, "sentence": 0},
        )

        second = service.add_highlight(
            document_id,
            page_number=1,
            text="because it is much easier",
            color="blue",
            offsets={"start": 0, "end": 25, "sentence": 0},
        )

        rows = service.list_highlights(document_id)
        assert second["id"] == first["id"]
        assert len(rows) == 1
        assert rows[0]["color"] == "blue"
        assert len(db.tables["document_highlights"]) == 1

    def test_subrange_recolor_splits_older_highlight_without_duplicates(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Split")
        original = service.add_highlight(
            document_id,
            page_number=1,
            text="because it is much easier",
            color="yellow",
            offsets={"start": 0, "end": 25, "sentence": 0},
        )

        created = service.add_highlight(
            document_id,
            page_number=1,
            text="is much",
            color="blue",
            offsets={"start": 11, "end": 18, "sentence": 0},
        )

        rows = service.list_highlights(document_id)
        signature = {
            (row["text"], row["color"], row["offsets"]["start"], row["offsets"]["end"])
            for row in rows
        }
        assert len(rows) == 3
        assert signature == {
            ("is much", "blue", 11, 18),
            ("because it", "yellow", 0, 10),
            ("easier", "yellow", 19, 25),
        }
        assert len({row["id"] for row in rows}) == 3
        assert created["id"] in {row["id"] for row in rows}
        assert original["id"] in {row["id"] for row in rows}
        assert all(
            row["offsets"]["sentence"] == 0 for row in rows
        )
        assert len(db.tables["document_highlights"]) == 3

    def test_covering_highlight_replaces_partial_overlap(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Cover")
        service.add_highlight(
            document_id,
            page_number=1,
            text="much easier",
            color="yellow",
            offsets={"start": 14, "end": 25, "sentence": 0},
        )

        created = service.add_highlight(
            document_id,
            page_number=1,
            text="because it is much easier",
            color="green",
            offsets={"start": 0, "end": 25, "sentence": 0},
        )

        rows = service.list_highlights(document_id)
        assert len(rows) == 1
        assert rows[0]["id"] == created["id"]
        assert rows[0]["color"] == "green"
        assert rows[0]["text"] == "because it is much easier"
        assert len(db.tables["document_highlights"]) == 1

    def test_in_memory_highlight_splitting_has_no_duplicates(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        service = MemoryService()
        document_id = service.ingest_document(
            make_document("Body."), title="Local split"
        )
        service.add_highlight(
            document_id,
            page_number=1,
            text="because it is much easier",
            color="yellow",
            offsets={"start": 0, "end": 25, "sentence": 0},
        )
        service.add_highlight(
            document_id,
            page_number=1,
            text="is much",
            color="pink",
            offsets={"start": 11, "end": 18, "sentence": 0},
        )

        rows = service.list_highlights(document_id)
        assert {
            (row["text"], row["color"]) for row in rows
        } == {
            ("is much", "pink"),
            ("because it", "yellow"),
            ("easier", "yellow"),
        }
        assert len(rows) == 3

    def test_pdf_page_offsets_do_not_overlap_sentence_offsets(
        self, service: MemoryService
    ) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Scopes")
        service.add_highlight(
            document_id,
            page_number=1,
            text="because it is",
            color="yellow",
            offsets={"start": 0, "end": 13, "sentence": 0},
        )
        service.add_highlight(
            document_id,
            page_number=1,
            text="because it is",
            color="blue",
            offsets={"start": 0, "end": 13, "start_offset": 0, "end_offset": 13},
        )

        rows = service.list_highlights(document_id)
        assert len(rows) == 2
        assert {row["color"] for row in rows} == {"yellow", "blue"}

    def test_highlight_ownership_is_scoped_to_document_owner(
        self, service: MemoryService
    ) -> None:
        document_id = service.ingest_document(
            make_document("Body."),
            title="Private",
            identity=Identity(guest_id=GUEST_A),
        )
        service.add_highlight(
            document_id,
            page_number=1,
            text="Body.",
            color="yellow",
            identity=Identity(guest_id=GUEST_A),
        )

        with pytest.raises(DocumentNotFoundError):
            service.list_highlights(document_id, Identity(guest_id=GUEST_B))

    def test_bookmark_is_idempotent_per_page(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(
            make_document("One.", "Two."), title="Bookmarks"
        )

        first = service.add_bookmark(document_id, page_number=2)
        second = service.add_bookmark(document_id, page_number=2, label="Again")

        assert first["id"] == second["id"]
        assert first["label"] == "Page 2"
        assert len(service.list_bookmarks(document_id)) == 1
        assert db.tables["document_bookmarks"][0]["page_number"] == 2

        service.delete_bookmark(document_id, first["id"])
        assert service.list_bookmarks(document_id) == []

    def test_deleting_document_removes_annotations(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Cleanup")
        service.add_highlight(document_id, page_number=1, text="Body.")
        service.add_bookmark(document_id, page_number=1)
        assert db.tables["document_highlights"]
        assert db.tables["document_bookmarks"]

        service.delete_document(document_id)

        assert db.tables["document_highlights"] == []
        assert db.tables["document_bookmarks"] == []

    def test_annotations_fall_back_to_memory_when_tables_missing(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(
            make_document("First page.", "Second page."), title="No tables"
        )
        db.missing_tables = {"document_highlights", "document_bookmarks"}

        created_highlight = service.add_highlight(
            document_id,
            page_number=2,
            text="Second page.",
            color="pink",
            offsets={"start": 0, "end": 12},
        )
        created_bookmark = service.add_bookmark(
            document_id, page_number=2, label="Second"
        )

        assert service.list_highlights(document_id) == [created_highlight]
        assert service.list_bookmarks(document_id) == [created_bookmark]

        service.delete_highlight(document_id, created_highlight["id"])
        service.delete_bookmark(document_id, created_bookmark["id"])

        assert service.list_highlights(document_id) == []
        assert service.list_bookmarks(document_id) == []
        assert db.tables["document_highlights"] == []
        assert db.tables["document_bookmarks"] == []

    def test_full_overwrite_slices_text_from_page_text(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        text = "because it is much easier"
        document_id = service.ingest_document(make_document(text), title="Overwrite")
        original = service.add_highlight(
            document_id,
            page_number=1,
            text=text,
            color="yellow",
            offsets={"start": 0, "end": 25, "start_offset": 0, "end_offset": 25},
        )

        replaced = service.add_highlight(
            document_id,
            page_number=1,
            text="stale client text",
            color="green",
            offsets={"start": 0, "end": 25, "start_offset": 0, "end_offset": 25},
        )

        rows = service.list_highlights(document_id)
        assert len(rows) == 1
        assert rows[0]["id"] == original["id"] == replaced["id"]
        assert rows[0]["color"] == "green"
        assert rows[0]["text"] == text
        assert len(db.tables["document_highlights"]) == 1

    def test_left_overlap_trims_older_highlight_start(
        self, service: MemoryService
    ) -> None:
        text = "because it is much easier"
        document_id = service.ingest_document(make_document(text), title="Left overlap")
        service.add_highlight(
            document_id,
            page_number=1,
            text=text,
            color="yellow",
            offsets={"start": 0, "end": 25, "start_offset": 0, "end_offset": 25},
        )

        service.add_highlight(
            document_id,
            page_number=1,
            text="because it",
            color="blue",
            offsets={"start": 0, "end": 10, "start_offset": 0, "end_offset": 10},
        )

        rows = service.list_highlights(document_id)
        signature = {
            (
                row["text"],
                row["color"],
                row["offsets"]["start"],
                row["offsets"]["end"],
            )
            for row in rows
        }
        assert signature == {
            ("because it", "blue", 0, 10),
            ("is much easier", "yellow", 11, 25),
        }

    def test_right_overlap_trims_older_highlight_end(
        self, service: MemoryService
    ) -> None:
        text = "because it is much easier"
        document_id = service.ingest_document(make_document(text), title="Right overlap")
        service.add_highlight(
            document_id,
            page_number=1,
            text=text,
            color="yellow",
            offsets={"start": 0, "end": 25, "start_offset": 0, "end_offset": 25},
        )

        service.add_highlight(
            document_id,
            page_number=1,
            text="easier",
            color="pink",
            offsets={"start": 19, "end": 25, "start_offset": 19, "end_offset": 25},
        )

        rows = service.list_highlights(document_id)
        signature = {
            (
                row["text"],
                row["color"],
                row["offsets"]["start"],
                row["offsets"]["end"],
            )
            for row in rows
        }
        assert signature == {
            ("easier", "pink", 19, 25),
            ("because it is much", "yellow", 0, 18),
        }

    def test_middle_overlap_splits_into_two_surviving_fragments(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        text = "because it is much easier"
        document_id = service.ingest_document(make_document(text), title="Split page")
        service.add_highlight(
            document_id,
            page_number=1,
            text=text,
            color="yellow",
            offsets={"start": 0, "end": 25, "start_offset": 0, "end_offset": 25},
        )

        service.add_highlight(
            document_id,
            page_number=1,
            text="is much",
            color="blue",
            offsets={"start": 11, "end": 18, "start_offset": 11, "end_offset": 18},
        )

        rows = service.list_highlights(document_id)
        signature = {
            (
                row["text"],
                row["color"],
                row["offsets"]["start"],
                row["offsets"]["end"],
            )
            for row in rows
        }
        assert signature == {
            ("because it", "yellow", 0, 10),
            ("is much", "blue", 11, 18),
            ("easier", "yellow", 19, 25),
        }
        assert len({row["id"] for row in rows}) == 3
        assert len(db.tables["document_highlights"]) == 3

    def test_adjacent_same_color_highlights_merge(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        text = "alpha beta gamma"
        document_id = service.ingest_document(make_document(text), title="Merge")
        first = service.add_highlight(
            document_id,
            page_number=1,
            text="alpha",
            color="yellow",
            offsets={"start": 0, "end": 6, "start_offset": 0, "end_offset": 6},
        )
        service.add_highlight(
            document_id,
            page_number=1,
            text="beta",
            color="yellow",
            offsets={"start": 6, "end": 10, "start_offset": 6, "end_offset": 10},
        )

        rows = service.list_highlights(document_id)
        assert len(rows) == 1
        assert rows[0]["id"] == first["id"]
        assert rows[0]["text"] == "alpha beta"
        assert rows[0]["offsets"]["start"] == 0
        assert rows[0]["offsets"]["end"] == 10
        assert len(db.tables["document_highlights"]) == 1

    def test_partial_highlight_erasure_subtracts_interval(
        self, service: MemoryService
    ) -> None:
        text = "because it is much easier"
        document_id = service.ingest_document(make_document(text), title="Erase")
        service.add_highlight(
            document_id,
            page_number=1,
            text=text,
            color="yellow",
            offsets={"start": 0, "end": 25, "start_offset": 0, "end_offset": 25},
        )

        remaining = service.erase_highlight(
            document_id, page_number=1, start_offset=11, end_offset=18
        )

        signature = {
            (
                row["text"],
                row["color"],
                row["offsets"]["start"],
                row["offsets"]["end"],
            )
            for row in remaining
        }
        assert signature == {
            ("because it", "yellow", 0, 10),
            ("easier", "yellow", 19, 25),
        }
        assert {
            (row["text"], row["offsets"]["start"], row["offsets"]["end"])
            for row in service.list_highlights(document_id)
        } == {
            ("because it", 0, 10),
            ("easier", 19, 25),
        }

        after_left_erase = service.erase_highlight(
            document_id, page_number=1, start_offset=0, end_offset=10
        )
        assert len(after_left_erase) == 1
        assert after_left_erase[0]["text"] == "easier"

    def test_supabase_annotation_sql_is_idempotent(self) -> None:
        root = Path(__file__).resolve().parents[2]
        scripts = [
            root / "supabase" / "schema.sql",
            root / "supabase" / "migrations" / "007_annotations.sql",
        ]

        for path in scripts:
            sql = path.read_text(encoding="utf-8").lower()
            assert (
                "create table if not exists public.document_highlights" in sql
            ), f"{path} must create document_highlights idempotently"
            assert (
                "create table if not exists public.document_bookmarks" in sql
            ), f"{path} must create document_bookmarks idempotently"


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

    def test_list_endpoint_filters_by_guest_header(
        self, client: TestClient, service: MemoryService
    ) -> None:
        service.ingest_document(
            make_document("Mine."), title="Mine", identity=Identity(guest_id=GUEST_A)
        )
        service.ingest_document(
            make_document("Theirs."), title="Theirs", identity=Identity(guest_id=GUEST_B)
        )

        response = client.get("/api/documents", headers={"X-Guest-Id": GUEST_A})

        assert response.status_code == 200
        assert [row["title"] for row in response.json()] == ["Mine"]

    def test_rename_and_delete_endpoints(
        self, client: TestClient, service: MemoryService
    ) -> None:
        document_id = service.ingest_document(
            make_document("Body."), title="Original", identity=Identity(guest_id=GUEST_A)
        )
        headers = {"X-Guest-Id": GUEST_A}

        renamed = client.patch(
            f"/api/documents/{document_id}",
            json={"title": "Renamed"},
            headers=headers,
        )
        assert renamed.status_code == 200
        assert renamed.json()["title"] == "Renamed"

        wrong_guest = client.delete(
            f"/api/documents/{document_id}", headers={"X-Guest-Id": GUEST_B}
        )
        assert wrong_guest.status_code == 404

        deleted = client.delete(f"/api/documents/{document_id}", headers=headers)
        assert deleted.status_code == 200
        assert deleted.json() == {"deleted": True, "id": document_id}

        assert client.get(f"/api/documents/{document_id}", headers=headers).status_code == 404

    def test_delete_trailing_slash_returns_200_not_405(
        self, client: TestClient, service: MemoryService
    ) -> None:
        """A trailing slash must hit DELETE directly instead of redirecting.

        Redirecting ``DELETE /api/documents/{id}/`` onto the no-slash path used
        to fall through to the ``GET`` route and surface an opaque ``405``.
        """
        document_id = service.ingest_document(
            make_document("Body."), title="Slash", identity=Identity(guest_id=GUEST_A)
        )

        response = client.delete(
            f"/api/documents/{document_id}/", headers={"X-Guest-Id": GUEST_A}
        )

        assert response.status_code == 200
        assert response.json()["id"] == document_id

    def test_delete_without_id_returns_400_not_405(self, client: TestClient) -> None:
        """An empty id must fail with a clear 400, never a method downgrade."""
        response = client.delete("/api/documents/", headers={"X-Guest-Id": GUEST_A})

        assert response.status_code == 400
        assert "document id" in response.json()["detail"].lower()

    def test_delete_works_with_no_child_rows(
        self, client: TestClient, service: MemoryService, db: FakeSupabase
    ) -> None:
        """Documents saved without pages, progress or chats still delete cleanly."""
        document_id = service.ingest_document(
            make_document("Body."), title="Only parent", identity=Identity(guest_id=GUEST_A)
        )
        # Simulate a legacy row whose children were never written.
        for table in ("document_pages", "document_chunks", "reading_progress", "chat_messages"):
            db.tables[table] = []

        response = client.delete(
            f"/api/documents/{document_id}", headers={"X-Guest-Id": GUEST_A}
        )

        assert response.status_code == 200
        assert db.tables["documents"] == []

    def test_delete_in_memory_fallback_returns_200_not_503(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Deleting without Supabase must use the local store, never a 503."""
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        service = MemoryService()
        app.dependency_overrides[memory.get_memory_service] = lambda: service
        try:
            document_id = service.ingest_document(
                make_document("Local body."),
                title="Local note",
                identity=Identity(guest_id=GUEST_A),
            )
            assert service.list_documents(Identity(guest_id=GUEST_A))[0]["id"] == document_id

            response = TestClient(app).delete(
                f"/api/documents/{document_id}", headers={"X-Guest-Id": GUEST_A}
            )

            assert response.status_code == 200
            assert response.json() == {"deleted": True, "id": document_id}
            assert service.list_documents(Identity(guest_id=GUEST_A)) == []
            assert service.get_document(document_id, Identity(guest_id=GUEST_A)) is None
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

    def test_delete_in_memory_fallback_missing_id_is_404(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """An id present in neither store is still a 404, not a 503."""
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        service = MemoryService()
        app.dependency_overrides[memory.get_memory_service] = lambda: service
        try:
            response = TestClient(app).delete(
                f"/api/documents/{uuid.uuid4()}", headers={"X-Guest-Id": GUEST_A}
            )

            assert response.status_code == 404
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

    def test_all_crud_endpoints_work_in_memory_fallback(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """POST, GET, PATCH and DELETE all succeed without Supabase.

        The unified storage layer must never answer 503 just because Supabase is
        unconfigured or unreachable; every CRUD path falls back to the shared
        in-memory store instead.
        """
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        memory.get_memory_service.cache_clear()
        service = memory.get_memory_service()
        app.dependency_overrides[memory.get_memory_service] = lambda: service
        headers = {"X-Guest-Id": GUEST_A}
        client = TestClient(app)
        try:
            created = client.post(
                "/api/documents/text",
                json={"title": "Fallback note", "text": "Hello.\n\nSecond paragraph."},
                headers=headers,
            )
            assert created.status_code == 201
            body = created.json()
            assert body["persisted"] is True
            document_id = body["document_id"]
            assert document_id

            listed = client.get("/api/documents", headers=headers)
            assert listed.status_code == 200
            assert [row["id"] for row in listed.json()] == [document_id]

            detail = client.get(f"/api/documents/{document_id}", headers=headers)
            assert detail.status_code == 200
            assert detail.json()["title"] == "Fallback note"
            assert detail.json()["pages"][0]["text"].startswith("Hello.")

            renamed = client.patch(
                f"/api/documents/{document_id}",
                json={"title": "Renamed offline"},
                headers=headers,
            )
            assert renamed.status_code == 200
            assert renamed.json()["title"] == "Renamed offline"

            slash_renamed = client.patch(
                f"/api/documents/{document_id}/",
                json={"title": "Renamed with slash"},
                headers=headers,
            )
            assert slash_renamed.status_code == 200
            assert slash_renamed.json()["title"] == "Renamed with slash"

            progress = client.put(
                f"/api/documents/{document_id}/progress",
                json={"current_page": 1},
                headers=headers,
            )
            assert progress.status_code == 200

            service.add_chat_message(
                document_id,
                role="user",
                content="What is this?",
                identity=Identity(guest_id=GUEST_A),
            )
            chats = client.get(f"/api/documents/{document_id}/chats", headers=headers)
            assert chats.status_code == 200
            assert chats.json()[0]["content"] == "What is this?"

            deleted = client.delete(
                f"/api/documents/{document_id}", headers=headers
            )
            assert deleted.status_code == 200
            assert deleted.json() == {"deleted": True, "id": document_id}

            assert (
                client.get(f"/api/documents/{document_id}", headers=headers).status_code
                == 404
            )
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)
            memory.get_memory_service.cache_clear()

    def test_rename_validates_title(
        self, client: TestClient, service: MemoryService
    ) -> None:
        document_id = service.ingest_document(
            make_document("Body."), title="Original", identity=Identity(guest_id=GUEST_A)
        )

        response = client.patch(
            f"/api/documents/{document_id}",
            json={"title": ""},
            headers={"X-Guest-Id": GUEST_A},
        )

        assert response.status_code == 422

    def test_claim_endpoint_migrates_guest_documents(
        self, client: TestClient, service: MemoryService
    ) -> None:
        service.ingest_document(
            make_document("Body."), title="Guest work", identity=Identity(guest_id=GUEST_A)
        )

        response = client.post(
            "/api/documents/claim",
            headers={"X-User-Id": USER_ONE, "X-Guest-Id": GUEST_A},
        )

        assert response.status_code == 200
        assert response.json() == {"claimed": 1}
        listed = client.get("/api/documents", headers={"X-User-Id": USER_ONE})
        assert listed.json()[0]["title"] == "Guest work"

    def test_text_endpoint_creates_document(
        self, client: TestClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        monkeypatch.setattr(
            documents_router, "get_memory_service", lambda: MemoryService()
        )
        response = client.post(
            "/api/documents/text",
            json={"title": "Pasted note", "text": "Hello world.\n\nSecond paragraph."},
        )

        assert response.status_code == 201
        body = response.json()
        assert body["title"] == "Pasted note"
        assert body["word_count"] == 4
        assert body["char_count"] > 0
        # Without a configured Supabase client the unified storage layer keeps
        # the document in its in-memory store, so creation still succeeds.
        assert body["document_id"]
        assert body["persisted"] is True

    def test_text_endpoint_rejects_blank_text(self, client: TestClient) -> None:
        response = client.post(
            "/api/documents/text",
            json={"title": "Blank", "text": "   "},
        )

        assert response.status_code == 422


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

    def test_detail_endpoint_normalizes_pages_in_memory_fallback(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Opening a locally stored document returns ordered page dicts, not 500."""
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        service = MemoryService()
        app.dependency_overrides[memory.get_memory_service] = lambda: service
        headers = {"X-Guest-Id": GUEST_A}
        try:
            document_id = service.ingest_document(
                make_document("First page.", "Second page."),
                title="Fallback detail",
                identity=Identity(guest_id=GUEST_A),
            )

            response = TestClient(app).get(
                f"/api/documents/{document_id}", headers=headers
            )

            assert response.status_code == 200
            body = response.json()
            assert body["pages"] == [
                {"page": 1, "text": "First page."},
                {"page": 2, "text": "Second page."},
            ]
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

    def test_detail_in_memory_fallback_unknown_id_is_404(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        service = MemoryService()
        app.dependency_overrides[memory.get_memory_service] = lambda: service
        try:
            response = TestClient(app).get(f"/api/documents/{uuid.uuid4()}")

            assert response.status_code == 404
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

    def test_detail_endpoint_survives_missing_last_opened_at_column(
        self, client: TestClient, service: MemoryService, db: FakeSupabase
    ) -> None:
        """A project without the ``last_opened_at`` migration still opens docs."""
        document_id = service.ingest_document(
            make_document("Page one.", "Page two."), title="Legacy schema"
        )
        db.fail_touch_column = True

        response = client.get(f"/api/documents/{document_id}")

        assert response.status_code == 200
        body = response.json()
        assert [page["text"] for page in body["pages"]] == ["Page one.", "Page two."]

    def test_detail_endpoint_normalizes_null_metadata(
        self, client: TestClient, service: MemoryService, db: FakeSupabase
    ) -> None:
        """NULL counts, a blank title and unsorted pages must not raise 500."""
        document_id = service.ingest_document(
            make_document("One.", "Two."), title="Legacy row"
        )
        db.tables["documents"][0].update(
            {"title": None, "word_count": None, "total_pages": None}
        )
        db.tables["document_pages"] = [
            {"document_id": document_id, "page_number": 2, "content": "Two."},
            {"document_id": document_id, "page_number": 1, "content": "One."},
        ]

        response = client.get(f"/api/documents/{document_id}")

        assert response.status_code == 200
        body = response.json()
        assert [page["page"] for page in body["pages"]] == [1, 2]
        assert [page["text"] for page in body["pages"]] == ["One.", "Two."]
        assert body["title"] == "Untitled document"
        assert body["word_count"] == 0
        assert body["total_pages"] == 0

    def test_detail_endpoint_falls_back_to_local_pages_when_table_is_missing(
        self, client: TestClient, service: MemoryService, db: FakeSupabase
    ) -> None:
        """A missing ``document_pages`` table still serves the mirrored pages."""
        document_id = service.ingest_document(make_document("Body."), title="No pages table")
        db.fail_pages_table = True

        response = client.get(f"/api/documents/{document_id}")

        assert response.status_code == 200
        assert [page["text"] for page in response.json()["pages"]] == ["Body."]

    def test_progress_endpoint_updates_document(self, client: TestClient, service: MemoryService) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Progress")

        response = client.put(
            f"/api/documents/{document_id}/progress",
            json={"current_page": 4, "current_paragraph": 2, "sentence_index": 9},
        )

        assert response.status_code == 200
        assert response.json()["current_page"] == 4
        assert response.json()["current_paragraph"] == 2
        assert response.json()["sentence_index"] == 9

        detail = client.get(f"/api/documents/{document_id}")
        assert detail.json()["progress"]["sentence_index"] == 9

    def test_patch_progress_preserves_sentence_index(
        self, client: TestClient, service: MemoryService
    ) -> None:
        """PATCH is the alias used by the reader when pausing mid-sentence."""
        document_id = service.ingest_document(make_document("Body."), title="Paused")

        response = client.patch(
            f"/api/documents/{document_id}/progress",
            json={"current_page": 2, "sentence_index": 5},
        )

        assert response.status_code == 200
        body = response.json()
        assert body["current_page"] == 2
        assert body["sentence_index"] == 5
        assert body["current_paragraph"] == 0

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

    def test_highlights_endpoints_round_trip(
        self, client: TestClient, service: MemoryService
    ) -> None:
        document_id = service.ingest_document(
            make_document("Page one.", "Page two."), title="Marked"
        )

        created = client.post(
            f"/api/documents/{document_id}/highlights",
            json={
                "page_number": 2,
                "text": "Second sentence.",
                "color": "green",
                "offsets": {"start": 4, "end": 20},
            },
        )
        assert created.status_code == 201
        body = created.json()
        assert body["color"] == "green"
        assert body["offsets"] == {"start": 4, "end": 20}

        listed = client.get(f"/api/documents/{document_id}/highlights")
        assert listed.status_code == 200
        assert [row["id"] for row in listed.json()] == [body["id"]]

        removed = client.delete(
            f"/api/documents/{document_id}/highlights/{body['id']}"
        )
        assert removed.status_code == 200
        assert removed.json() == {"deleted": True, "id": body["id"]}
        assert client.get(f"/api/documents/{document_id}/highlights").json() == []

    def test_highlight_erase_endpoint_subtracts_range_and_validates(
        self, client: TestClient, service: MemoryService
    ) -> None:
        text = "because it is much easier"
        document_id = service.ingest_document(make_document(text), title="Erase API")
        created = client.post(
            f"/api/documents/{document_id}/highlights",
            json={
                "page_number": 1,
                "text": text,
                "color": "yellow",
                "offsets": {
                    "start": 0,
                    "end": 25,
                    "start_offset": 0,
                    "end_offset": 25,
                },
            },
        )
        assert created.status_code == 201

        erased = client.post(
            f"/api/documents/{document_id}/highlights/erase",
            json={"page_number": 1, "start_offset": 11, "end_offset": 18},
        )
        assert erased.status_code == 200
        body = erased.json()
        assert {
            (row["text"], row["offsets"]["start"], row["offsets"]["end"])
            for row in body
        } == {("because it", 0, 10), ("easier", 19, 25)}

        invalid = client.post(
            f"/api/documents/{document_id}/highlights/erase",
            json={"page_number": 1, "start_offset": 6, "end_offset": 6},
        )
        assert invalid.status_code == 422

        missing = client.post(
            f"/api/documents/{uuid.uuid4()}/highlights/erase",
            json={"page_number": 1, "start_offset": 0, "end_offset": 5},
        )
        assert missing.status_code == 404

    def test_highlight_erase_endpoint_reports_missing_document_cleanly(
        self, client: TestClient
    ) -> None:
        missing = client.post(
            f"/api/documents/{uuid.uuid4()}/highlights/erase",
            json={"page_number": 1, "start_offset": 0, "end_offset": 5},
        )
        assert missing.status_code == 404

    def test_highlights_endpoint_validates_color_and_document(
        self, client: TestClient, service: MemoryService
    ) -> None:
        document_id = service.ingest_document(make_document("Body."), title="Marked")

        bad_color = client.post(
            f"/api/documents/{document_id}/highlights",
            json={"page_number": 1, "text": "Body.", "color": "orange"},
        )
        assert bad_color.status_code == 422

        missing = client.post(
            f"/api/documents/{uuid.uuid4()}/highlights",
            json={"page_number": 1, "text": "Body.", "color": "yellow"},
        )
        assert missing.status_code == 404

        unknown_delete = client.delete(
            f"/api/documents/{document_id}/highlights/{uuid.uuid4()}"
        )
        assert unknown_delete.status_code == 404

    def test_bookmark_endpoints_toggle_page(
        self, client: TestClient, service: MemoryService
    ) -> None:
        document_id = service.ingest_document(
            make_document("Page one.", "Page two."), title="Bookmarked"
        )

        created = client.post(
            f"/api/documents/{document_id}/bookmarks",
            json={"page_number": 2},
        )
        assert created.status_code == 201
        bookmark = created.json()
        assert bookmark["page_number"] == 2
        assert bookmark["label"] == "Page 2"

        again = client.post(
            f"/api/documents/{document_id}/bookmarks",
            json={"page_number": 2},
        )
        assert again.status_code == 201
        assert again.json()["id"] == bookmark["id"]

        listed = client.get(f"/api/documents/{document_id}/bookmarks")
        assert listed.status_code == 200
        assert len(listed.json()) == 1

        removed = client.delete(
            f"/api/documents/{document_id}/bookmarks/{bookmark['id']}"
        )
        assert removed.status_code == 200
        assert client.get(f"/api/documents/{document_id}/bookmarks").json() == []

        missing_document = client.get(
            f"/api/documents/{uuid.uuid4()}/bookmarks"
        )
        assert missing_document.status_code == 404

    def test_annotation_endpoints_fall_back_when_supabase_tables_missing(
        self, client: TestClient, service: MemoryService, db: FakeSupabase
    ) -> None:
        document_id = service.ingest_document(
            make_document("Page one.", "Page two."),
            title="Fallback annotations",
            identity=Identity(guest_id=GUEST_A),
        )
        headers = {"X-Guest-Id": GUEST_A}
        db.missing_tables = {"document_highlights", "document_bookmarks"}

        highlight = client.post(
            f"/api/documents/{document_id}/highlights",
            json={"page_number": 2, "text": "Page two.", "color": "blue"},
            headers=headers,
        )
        assert highlight.status_code == 201
        highlight_id = highlight.json()["id"]
        listed_highlights = client.get(
            f"/api/documents/{document_id}/highlights", headers=headers
        )
        assert listed_highlights.status_code == 200
        assert [row["id"] for row in listed_highlights.json()] == [highlight_id]

        bookmark = client.post(
            f"/api/documents/{document_id}/bookmarks",
            json={"page_number": 2, "label": "Page two"},
            headers=headers,
        )
        assert bookmark.status_code == 201
        bookmark_id = bookmark.json()["id"]
        listed_bookmarks = client.get(
            f"/api/documents/{document_id}/bookmarks", headers=headers
        )
        assert listed_bookmarks.status_code == 200
        assert [row["id"] for row in listed_bookmarks.json()] == [bookmark_id]

        other_guest = client.get(
            f"/api/documents/{document_id}/bookmarks",
            headers={"X-Guest-Id": GUEST_B},
        )
        assert other_guest.status_code == 404

        removed_highlight = client.delete(
            f"/api/documents/{document_id}/highlights/{highlight_id}",
            headers=headers,
        )
        assert removed_highlight.status_code == 200
        removed_bookmark = client.delete(
            f"/api/documents/{document_id}/bookmarks/{bookmark_id}",
            headers=headers,
        )
        assert removed_bookmark.status_code == 200
        assert (
            client.get(
                f"/api/documents/{document_id}/highlights", headers=headers
            ).json()
            == []
        )
        assert (
            client.get(
                f"/api/documents/{document_id}/bookmarks", headers=headers
            ).json()
            == []
        )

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
        # The upload endpoint resolves the memory service through FastAPI DI,
        # so override the dependency (not the module attribute) to inject the
        # FakeSupabase-backed service.
        app.dependency_overrides[memory.get_memory_service] = lambda: service
        try:
            response = TestClient(app).post(
                "/api/documents/upload",
                files={"file": ("notes.txt", b"Paragraph one.\n\nParagraph two.", "text/plain")},
                headers={"X-Guest-Id": GUEST_A},
            )
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

        assert response.status_code == 201
        body = response.json()
        assert body["persisted"] is True
        assert body["document_id"] == db.tables["documents"][0]["id"]
        assert db.tables["documents"][0]["guest_id"] == GUEST_A
        # Page rows land in the fast insert; embeddings now run in the
        # background finalize task, which TestClient executes after the
        # response, so the chunks are present by the time we assert.
        assert db.tables["document_pages"]
        assert body["processing_status"] == "enhancing"
        assert db.tables["document_chunks"]

    def test_create_list_open_end_to_end_in_memory_mode(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """POST -> list -> open must work with no Supabase configured."""
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        service = MemoryService()
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
        app.dependency_overrides[memory.get_memory_service] = lambda: service
        headers = {"X-Guest-Id": GUEST_A}
        client = TestClient(app)
        try:
            created = client.post(
                "/api/documents/text",
                json={"title": "Offline flow", "text": "Alpha.\n\nBeta."},
                headers=headers,
            )
            assert created.status_code == 201
            document_id = created.json()["document_id"]
            assert document_id

            listed = client.get("/api/documents", headers=headers)
            assert listed.status_code == 200
            assert document_id in [row["id"] for row in listed.json()]

            detail = client.get(f"/api/documents/{document_id}", headers=headers)
            assert detail.status_code == 200
            assert detail.json()["title"] == "Offline flow"
            assert detail.json()["pages"][0]["text"].startswith("Alpha.")
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

    def test_create_list_open_end_to_end_with_partial_supabase_columns(
        self,
        client: TestClient,
        service: MemoryService,
        db: FakeSupabase,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """A project missing optional columns persists, lists and opens a doc."""
        # Simulate an older database where 003/004 never ran.
        db.missing_columns = {"guest_id", "word_count", "last_opened_at"}
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
        headers = {"X-Guest-Id": GUEST_A}

        created = client.post(
            "/api/documents/text",
            json={"title": "Partial schema", "text": "First.\n\nSecond."},
            headers=headers,
        )

        assert created.status_code == 201
        document_id = created.json()["document_id"]
        assert document_id
        assert len(db.tables["documents"]) == 1
        stored = db.tables["documents"][0]
        assert "guest_id" not in stored
        assert "word_count" not in stored

        listed = client.get("/api/documents", headers=headers)
        assert listed.status_code == 200
        assert document_id in [row["id"] for row in listed.json()]

        detail = client.get(f"/api/documents/{document_id}", headers=headers)
        assert detail.status_code == 200
        assert detail.json()["title"] == "Partial schema"
        page_text = "\n".join(page["text"] for page in detail.json()["pages"])
        assert "First." in page_text
        assert "Second." in page_text


    def test_upload_pdf_stores_outline_and_streams_original(
        self,
        client: TestClient,
        service: MemoryService,
        db: FakeSupabase,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """A PDF upload persists its outline and is served back for rendering."""
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
        pdf = build_pdf_with_outline()

        created = client.post(
            "/api/documents/upload",
            files={"file": ("book.pdf", pdf, "application/pdf")},
            headers={"X-Guest-Id": GUEST_A},
        )

        assert created.status_code == 201
        document_id = created.json()["document_id"]
        assert document_id

        row = db.tables["documents"][0]
        assert row["toc"] == [
            {"title": "Chapter One", "page": 1, "level": 1},
            {"title": "Details", "page": 2, "level": 2},
        ]
        assert db.storage.objects[row["pdf_path"]] == pdf

        detail = client.get(f"/api/documents/{document_id}", headers={"X-Guest-Id": GUEST_A})
        assert detail.status_code == 200
        body = detail.json()
        assert body["toc"] == row["toc"]
        assert str(body["pdf_url"]).startswith("https://storage.test/")

        streamed = client.get(
            f"/api/documents/{document_id}/pdf", headers={"X-Guest-Id": GUEST_A}
        )
        assert streamed.status_code == 200
        assert streamed.headers["content-type"] == "application/pdf"
        assert streamed.content == pdf

    def test_pdf_outline_survives_missing_toc_and_pdf_path_columns(
        self,
        client: TestClient,
        service: MemoryService,
        db: FakeSupabase,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """A database without 005 still returns the TOC and a usable PDF URL."""
        db.missing_columns = {"toc", "pdf_path"}
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
        headers = {"X-Guest-Id": GUEST_A}
        pdf = build_pdf_with_outline()

        created = client.post(
            "/api/documents/upload",
            files={"file": ("legacy.pdf", pdf, "application/pdf")},
            headers=headers,
        )

        assert created.status_code == 201
        document_id = created.json()["document_id"]
        stored = db.tables["documents"][0]
        assert "toc" not in stored
        assert "pdf_path" not in stored

        detail = client.get(f"/api/documents/{document_id}", headers=headers)
        assert detail.status_code == 200
        assert detail.json()["toc"][0]["title"] == "Chapter One"
        assert str(detail.json()["pdf_url"]).startswith("https://storage.test/")

        streamed = client.get(f"/api/documents/{document_id}/pdf", headers=headers)
        assert streamed.status_code == 200
        assert streamed.content == pdf

    def test_pdf_upload_fails_loudly_without_storage(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Without Supabase Storage the API refuses the PDF instead of faking 201."""
        monkeypatch.setattr(
            memory,
            "get_settings",
            lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
        )
        service = MemoryService()
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
        app.dependency_overrides[memory.get_memory_service] = lambda: service
        client = TestClient(app)
        headers = {"X-Guest-Id": GUEST_A}
        pdf = build_pdf_with_outline()
        try:
            created = client.post(
                "/api/documents/upload",
                files={"file": ("offline.pdf", pdf, "application/pdf")},
                headers=headers,
            )
            assert created.status_code == 503
            detail = created.json()["detail"]
            assert "SUPABASE_URL" in detail
            assert "SUPABASE_SERVICE_ROLE_KEY" in detail

            listed = client.get("/api/documents", headers=headers)
            assert listed.status_code == 200
            assert listed.json() == []
        finally:
            app.dependency_overrides.pop(memory.get_memory_service, None)

    def test_pdf_upload_returns_503_when_storage_upload_fails(
        self,
        client: TestClient,
        service: MemoryService,
        db: FakeSupabase,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
        db.storage.fail_upload = True
        pdf = build_pdf_with_outline()

        created = client.post(
            "/api/documents/upload",
            files={"file": ("book.pdf", pdf, "application/pdf")},
            headers={"X-Guest-Id": GUEST_A},
        )

        assert created.status_code == 503
        assert "Supabase Storage" in created.json()["detail"]
        assert db.tables.get("documents", []) == []
        assert db.storage.objects == {}

    def test_pdf_file_serves_ranges_and_reports_missing_legacy_file(
        self,
        client: TestClient,
        service: MemoryService,
        db: FakeSupabase,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
        headers = {"X-Guest-Id": GUEST_A}
        pdf = build_pdf_with_outline()
        created = client.post(
            "/api/documents/upload",
            files={"file": ("ranges.pdf", pdf, "application/pdf")},
            headers=headers,
        )
        assert created.status_code == 201
        document_id = created.json()["document_id"]
        row = db.tables["documents"][0]
        assert row["storage_path"] == f"{GUEST_A}/{document_id}.pdf"
        assert row["file_available"] is True

        full = client.get(f"/api/documents/{document_id}/file", headers=headers)
        assert full.status_code == 200
        assert full.headers["content-type"] == "application/pdf"
        assert full.headers["accept-ranges"] == "bytes"
        assert "inline" in full.headers["content-disposition"]
        assert full.content == pdf

        partial = client.get(
            f"/api/documents/{document_id}/file",
            headers={**headers, "Range": "bytes=0-99"},
        )
        assert partial.status_code == 206
        assert partial.headers["content-range"] == f"bytes 0-99/{len(pdf)}"
        assert partial.content == pdf[:100]

        # Simulate a legacy document whose object vanished from Storage.
        db.storage.objects.pop(row["storage_path"])
        missing = client.get(f"/api/documents/{document_id}/file", headers=headers)
        assert missing.status_code == 404
        assert "missing from the server" in missing.json()["detail"]
        detail = client.get(f"/api/documents/{document_id}", headers=headers)
        assert detail.status_code == 200
        assert detail.json()["file_available"] is False

    def test_restore_pdf_keeps_pages_progress_highlights_and_bookmarks(
        self,
        client: TestClient,
        service: MemoryService,
        db: FakeSupabase,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(documents_router, "get_memory_service", lambda: service)
        headers = {"X-Guest-Id": GUEST_A}
        pdf = build_pdf_with_outline()
        created = client.post(
            "/api/documents/upload",
            files={"file": ("restore.pdf", pdf, "application/pdf")},
            headers=headers,
        )
        assert created.status_code == 201
        document_id = created.json()["document_id"]

        assert client.put(
            f"/api/documents/{document_id}/progress",
            json={"current_page": 2, "current_paragraph": 0, "sentence_index": 1},
            headers=headers,
        ).status_code == 200
        highlight = client.post(
            f"/api/documents/{document_id}/highlights",
            json={"page_number": 1, "text": "Chapter 1", "color": "yellow"},
            headers=headers,
        )
        assert highlight.status_code == 201
        bookmark = client.post(
            f"/api/documents/{document_id}/bookmarks",
            json={"page_number": 2, "label": "Second"},
            headers=headers,
        )
        assert bookmark.status_code == 201
        pages_before = client.get(
            f"/api/documents/{document_id}", headers=headers
        ).json()["pages"]

        # Simulate the legacy case: file gone from Storage and flagged missing.
        row = db.tables["documents"][0]
        db.storage.objects.pop(row["storage_path"])
        service._mark_file_unavailable(document_id)
        missing_detail = client.get(
            f"/api/documents/{document_id}", headers=headers
        ).json()
        assert missing_detail["file_available"] is False
        assert client.get(
            f"/api/documents/{document_id}/file", headers=headers
        ).status_code == 404

        replacement = build_pdf_with_outline()
        restored = client.post(
            f"/api/documents/{document_id}/file",
            files={"file": ("restore.pdf", replacement, "application/pdf")},
            headers=headers,
        )
        assert restored.status_code == 200
        assert restored.json()["file_available"] is True
        assert restored.json()["storage_path"] == f"{GUEST_A}/{document_id}.pdf"

        detail = client.get(f"/api/documents/{document_id}", headers=headers)
        assert detail.status_code == 200
        body = detail.json()
        assert body["file_available"] is True
        assert body["pages"] == pages_before
        assert body["progress"]["current_page"] == 2
        assert body["progress"]["sentence_index"] == 1
        assert len(client.get(
            f"/api/documents/{document_id}/highlights", headers=headers
        ).json()) == 1
        assert len(client.get(
            f"/api/documents/{document_id}/bookmarks", headers=headers
        ).json()) == 1
        streamed = client.get(f"/api/documents/{document_id}/file", headers=headers)
        assert streamed.status_code == 200
        assert streamed.content == replacement


class UnorderedMemory:
    """Stub that returns page rows out of order, with a legacy ``text`` key."""

    def __init__(self, source_url: str | None = None) -> None:
        self.source_url = source_url

    def get_document(
        self, document_id: str, identity: Any = None, *, touch: bool = False
    ) -> dict[str, Any]:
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
    def list_documents(self, identity: Any = None) -> list[dict[str, Any]]:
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


# ---------------------------------------------------------------------------
# Usage analytics
# ---------------------------------------------------------------------------
class TestUsageAnalytics:
    @staticmethod
    def _set_created_at(
        service: MemoryService,
        db: FakeSupabase,
        document_id: str,
        value: datetime,
    ) -> None:
        iso = value.astimezone(UTC).isoformat()
        service._local_documents[document_id]["created_at"] = iso
        for row in db.tables["documents"]:
            if row["id"] == document_id:
                row["created_at"] = iso

    def test_records_owned_usage_and_book_stats(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        guest = Identity(guest_id=GUEST_A)
        other = Identity(guest_id=GUEST_B)
        document_id = service.ingest_document(
            make_document("alpha beta gamma"), title="Tracked", identity=guest
        )
        other_document = service.ingest_document(
            make_document("other body"), title="Other", identity=other
        )
        stamp = datetime(2026, 12, 17, 10, 0, tzinfo=UTC)

        active = service.record_usage(
            document_id=document_id,
            mode="active",
            seconds=60,
            words_processed=200,
            identity=guest,
            recorded_at=stamp,
        )
        service.record_usage(
            document_id=document_id,
            mode="passive",
            seconds=30,
            words_processed=50,
            identity=guest,
            recorded_at=stamp + timedelta(minutes=1),
        )
        service.record_usage(
            mode="passive",
            seconds=15,
            words_processed=25,
            identity=guest,
            recorded_at=stamp + timedelta(minutes=2),
        )

        assert active["mode"] == "active"
        assert active["seconds"] == 60
        assert active["recorded_at"] == stamp.isoformat()
        stored = db.tables["usage_sessions"]
        assert len(stored) == 3
        assert stored[0]["guest_id"] == GUEST_A
        assert stored[0]["user_id"] is None
        assert stored[0]["document_id"] == document_id

        stats = service.book_usage_stats(document_id, guest)
        assert stats == {
            "document_id": document_id,
            "title": "Tracked",
            "active_seconds": 60.0,
            "passive_seconds": 30.0,
            "total_seconds": 90.0,
            "active_words": 200.0,
            "passive_words": 50.0,
        }

        with pytest.raises(DocumentNotFoundError):
            service.record_usage(
                document_id=document_id,
                mode="active",
                seconds=15,
                identity=other,
            )
        with pytest.raises(DocumentNotFoundError):
            service.book_usage_stats(other_document, guest)

        # Anonymous document-less intervals still count toward timeframes.
        statistics = service.usage_statistics(
            guest, now=stamp + timedelta(minutes=5)
        )
        assert statistics["daily"]["passive_seconds"] == 45.0
        assert [book["document_id"] for book in statistics["books"]] == [
            document_id
        ]

        with pytest.raises(MemoryError):
            service.record_usage(mode="sleep", seconds=15, identity=guest)
        with pytest.raises(MemoryError):
            service.record_usage(mode="active", seconds=0, identity=guest)

    def test_dashboard_compares_today_to_previous_days_and_picks_highlight(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        guest = Identity(guest_id=GUEST_A)
        now = datetime(2026, 12, 17, 15, 0, tzinfo=UTC)
        today_one = service.ingest_document(
            make_document("one two"), title="Today One", identity=guest
        )
        today_two = service.ingest_document(
            make_document("one two three four"), title="Today Two", identity=guest
        )
        previous_one = service.ingest_document(
            make_document("old words here"), title="Previous One", identity=guest
        )
        previous_two = service.ingest_document(
            make_document("really old"), title="Previous Two", identity=guest
        )
        self._set_created_at(service, db, today_one, now - timedelta(hours=1))
        self._set_created_at(service, db, today_two, now - timedelta(hours=2))
        self._set_created_at(
            service, db, previous_one, now - timedelta(days=2)
        )
        self._set_created_at(
            service, db, previous_two, now - timedelta(days=10)
        )

        service.record_usage(
            document_id=today_one,
            mode="active",
            seconds=60,
            words_processed=100,
            identity=guest,
            recorded_at=now - timedelta(hours=1),
        )
        service.record_usage(
            document_id=today_one,
            mode="passive",
            seconds=50,
            words_processed=20,
            identity=guest,
            recorded_at=now - timedelta(hours=1),
        )
        service.record_usage(
            document_id=today_two,
            mode="active",
            seconds=50,
            words_processed=30,
            identity=guest,
            recorded_at=now - timedelta(hours=2),
        )
        service.record_usage(
            document_id=previous_one,
            mode="active",
            seconds=40,
            words_processed=10,
            identity=guest,
            recorded_at=now - timedelta(days=2),
        )
        service.record_usage(
            document_id=previous_one,
            mode="passive",
            seconds=500,
            words_processed=10,
            identity=guest,
            recorded_at=now - timedelta(days=8),
        )

        dashboard = service.usage_dashboard(guest, now=now)

        assert dashboard["today_input"]["today"] == {
            "documents": 2,
            "words": 6,
        }
        assert dashboard["today_input"]["previous"] == {
            "documents": 2,
            "words": 5,
        }
        assert dashboard["highlight_of_week"] == {
            "document_id": today_one,
            "title": "Today One",
            "total_seconds": 110,
            "active_seconds": 60,
            "passive_seconds": 50,
        }

        # Another guest sees none of this visitor's input or highlight.
        other_dashboard = service.usage_dashboard(
            Identity(guest_id=GUEST_B), now=now
        )
        assert other_dashboard["today_input"]["today"] == {
            "documents": 0,
            "words": 0,
        }
        assert other_dashboard["highlight_of_week"] is None

    def test_dashboard_respects_client_timezone_for_today(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        guest = Identity(guest_id=GUEST_A)
        now = datetime(2026, 12, 18, 0, 30, tzinfo=UTC)
        document_id = service.ingest_document(
            make_document("late night words"), title="Late", identity=guest
        )
        created = datetime(2026, 12, 17, 23, 30, tzinfo=UTC)
        self._set_created_at(service, db, document_id, created)

        utc_dashboard = service.usage_dashboard(guest, now=now, tz_offset_minutes=0)
        shifted = service.usage_dashboard(
            guest, now=now, tz_offset_minutes=120
        )

        assert utc_dashboard["today_input"]["today"]["documents"] == 0
        assert utc_dashboard["today_input"]["previous"]["documents"] == 1
        assert shifted["today_input"]["today"]["documents"] == 1
        assert shifted["today_input"]["prev" "ious"]["documents"] == 0

    def test_statistics_breakdowns_weekly_average_and_per_book_totals(
        self, service: MemoryService
    ) -> None:
        guest = Identity(guest_id=GUEST_A)
        now = datetime(2026, 12, 17, 12, 0, tzinfo=UTC)
        document_id = service.ingest_document(
            make_document("ten words in this small stats book"),
            title="Stats Book",
            identity=guest,
        )
        sessions = [
            ("active", 60, 100, now - timedelta(hours=1)),
            ("passive", 30, 20, now - timedelta(hours=2)),
            ("active", 10, 5, datetime(2026, 12, 14, 8, 0, tzinfo=UTC)),
            ("passive", 40, 8, datetime(2026, 12, 2, 9, 0, tzinfo=UTC)),
            ("active", 20, 4, datetime(2026, 3, 15, 9, 0, tzinfo=UTC)),
            ("passive", 100, 10, datetime(2025, 12, 31, 9, 0, tzinfo=UTC)),
        ]
        for mode, seconds, words, stamp in sessions:
            service.record_usage(
                document_id=document_id,
                mode=mode,
                seconds=seconds,
                words_processed=words,
                identity=guest,
                recorded_at=stamp,
            )

        stats = service.usage_statistics(guest, now=now)

        assert stats["daily"]["active_seconds"] == 60.0
        assert stats["daily"]["passive_seconds"] == 30.0
        assert stats["daily"]["total_seconds"] == 90.0
        assert stats["daily"]["active_words"] == 100.0
        assert stats["daily"]["passive_words"] == 20.0
        assert stats["daily"]["active_percent"] == pytest.approx(66.7, abs=0.1)

        # Weekly is a seven-day total divided by seven (average per day).
        assert stats["weekly"]["active_seconds"] == 10.0
        assert stats["weekly"]["passive_seconds"] == pytest.approx(30 / 7, abs=0.01)
        assert stats["weekly"]["total_seconds"] == pytest.approx(100 / 7, abs=0.01)
        assert stats["weekly"]["active_words"] == 15.0
        assert stats["weekly"]["passive_words"] == pytest.approx(20 / 7, abs=0.01)

        assert stats["monthly"]["active_seconds"] == 70.0
        assert stats["monthly"]["passive_seconds"] == 70.0
        assert stats["monthly"]["total_seconds"] == 140.0
        assert stats["monthly"]["active_words"] == 105.0
        assert stats["monthly"]["passive_words"] == 28.0

        assert stats["yearly"]["active_seconds"] == 90.0
        assert stats["yearly"]["passive_seconds"] == 70.0
        assert stats["yearly"]["total_seconds"] == 160.0
        assert stats["yearly"]["active_words"] == 109.0
        assert stats["yearly"]["passive_words"] == 28.0

        assert stats["books"] == [
            {
                "document_id": document_id,
                "title": "Stats Book",
                "active_seconds": 90.0,
                "passive_seconds": 170.0,
                "total_seconds": 260.0,
                "active_words": 109.0,
                "passive_words": 38.0,
            }
        ]

        other_stats = service.usage_statistics(
            Identity(guest_id=GUEST_B), now=now
        )
        assert other_stats["daily"]["total_seconds"] == 0.0
        assert other_stats["weekly"]["total_seconds"] == 0.0
        assert other_stats["books"] == []

    def test_missing_usage_table_falls_back_to_local_mirror(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        guest = Identity(guest_id=GUEST_A)
        now = datetime(2026, 12, 17, 12, 0, tzinfo=UTC)
        document_id = service.ingest_document(
            make_document("fallback words"), title="Fallback", identity=guest
        )
        db.missing_tables = {"usage_sessions"}

        recorded = service.record_usage(
            document_id=document_id,
            mode="active",
            seconds=15,
            words_processed=25,
            identity=guest,
            recorded_at=now,
        )

        assert recorded["seconds"] == 15
        assert db.tables.get("usage_sessions") == []
        stats = service.usage_statistics(guest, now=now)
        assert stats["daily"]["active_seconds"] == 15.0
        assert stats["books"][0]["title"] == "Fallback"
        dashboard = service.usage_dashboard(guest, now=now)
        assert dashboard["highlight_of_week"]["title"] == "Fallback"

    def test_claim_migrates_guest_usage_to_user(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        guest = Identity(guest_id=GUEST_A)
        now = datetime(2026, 12, 17, 12, 0, tzinfo=UTC)
        document_id = service.ingest_document(
            make_document("claim me"), title="Claimed", identity=guest
        )
        service.record_usage(
            document_id=document_id,
            mode="active",
            seconds=30,
            words_processed=10,
            identity=guest,
            recorded_at=now,
        )

        claimed = service.claim_guest_documents(
            guest_id=GUEST_A, user_id=USER_ONE
        )

        assert claimed == 1
        row = db.tables["usage_sessions"][0]
        assert row["user_id"] == USER_ONE
        assert row["guest_id"] is None
        owner_stats = service.usage_statistics(
            Identity(user_id=USER_ONE), now=now
        )
        assert owner_stats["daily"]["active_seconds"] == 30.0
        assert service.book_usage_stats(
            document_id, Identity(user_id=USER_ONE)
        )["active_seconds"] == 30.0


class TestLargeDocumentNoPageCap:
    """Regression guard: large PDFs must round-trip completely.

    A "200" did appear in the page pipeline — as the ``document_pages`` insert
    batch size. There is no hard page-count cap (the parser, the
    ``GET /api/documents/{id}`` fetch, and the timeline all pass through every
    page), but page rows are now inserted in small batches so a 500+ page
    upload can never blow Render's 512 MB statement budget and silently drop
    the tail. These tests prove a 350+ page document survives ingest + fetch.
    """

    def test_every_page_beyond_200_round_trips(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        page_count = 350
        document = make_document(
            *[f"Page {index} body text." for index in range(1, page_count + 1)]
        )

        document_id = service.ingest_document(document, title="Epic 533")

        result = service.get_document(document_id)
        assert result is not None
        assert len(result["pages"]) == page_count
        stored = db.tables["document_pages"]
        assert len(stored) == page_count
        assert [page["page_number"] for page in stored] == list(
            range(1, page_count + 1)
        )

    def test_page_rows_use_small_insert_batches(self) -> None:
        # The old 200-row batches could exceed the free-tier statement budget
        # on a 500+ page PDF; page rows now go in batches of 50.
        assert memory.PAGE_INSERT_BATCH_SIZE == 50
        assert memory.PAGE_INSERT_BATCH_SIZE < 200
