"""Batch 18 tests: image documents + on-device OCR page commits.

Covers the three new endpoints (``POST /api/documents/images``,
``GET /api/documents/{id}/pages/{n}/image``, ``POST /api/documents/{id}/pages/ocr``)
and the underlying memory-service operations, including the graceful
degradation path for projects where migration 014 has not been applied yet.
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services import memory
from app.services.identity import Identity
from app.services.memory import (
    DocumentNotFoundError,
    MemoryError,
    MemoryService,
    StorageUnavailableError,
)

GUEST_A = "11111111-1111-4111-8111-111111111111"
GUEST_B = "22222222-2222-4222-8222-222222222222"

# A minimal but structurally valid PNG payload (magic bytes + filler).
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + bytes(range(64))
JPEG_BYTES = b"\xff\xd8\xff\xe0" + bytes(range(32))


# ---------------------------------------------------------------------------
# A tiny in-memory stand-in for the Supabase client (compact, Batch 18 scope).
# ---------------------------------------------------------------------------
class FakeQuery:
    def __init__(self, db: FakeSupabase, table: str) -> None:
        self.db = db
        self.table_name = table
        self.filters: list[tuple[str, Any]] = []
        self.in_filters: list[tuple[str, list[Any]]] = []
        self.operation = "select"
        self.rows: list[dict[str, Any]] = []
        self.columns: list[str] = []
        self.order_by: tuple[str, bool] | None = None
        self.limit_n: int | None = None

    def insert(self, rows: Any) -> FakeQuery:
        self.operation = "insert"
        self.rows = rows if isinstance(rows, list) else [rows]
        return self

    def update(self, row: dict[str, Any]) -> FakeQuery:
        self.operation = "update"
        self.rows = [row]
        return self

    def select(self, *_columns: str) -> FakeQuery:
        self.operation = "select"
        self.columns = list(_columns)
        return self

    def delete(self) -> FakeQuery:
        self.operation = "delete"
        return self

    def eq(self, column: str, value: Any) -> FakeQuery:
        self.filters.append((column, value))
        return self

    def in_(self, column: str, values: list[Any]) -> FakeQuery:
        self.in_filters.append((column, list(values)))
        return self

    def order(self, column: str, desc: bool = False) -> FakeQuery:
        self.order_by = (column, desc)
        return self

    def limit(self, count: int) -> FakeQuery:
        self.limit_n = count
        return self

    def _matches(self, row: dict[str, Any]) -> bool:
        if not all(row.get(column) == value for column, value in self.filters):
            return False
        for column, values in self.in_filters:
            if row.get(column) not in values:
                return False
        return True

    def execute(self) -> SimpleNamespace:
        stored = self.db.tables.setdefault(self.table_name, [])
        if self.table_name in self.db.missing_tables:
            raise RuntimeError(f'relation "public.{self.table_name}" does not exist')
        if (
            self.db.missing_columns
            and self.operation in {"insert", "update"}
            and self.rows
        ):
            offending = self.db.missing_columns.intersection(self.rows[0])
            if offending:
                column = min(offending)
                raise RuntimeError(
                    f"column {self.table_name}.{column} does not exist"
                )
        if self.operation == "insert":
            stored.extend(dict(row) for row in self.rows)
            return SimpleNamespace(data=[dict(row) for row in self.rows])
        if self.operation == "update":
            changes = dict(self.rows[0])
            updated: list[dict[str, Any]] = []
            for row in stored:
                if self._matches(row):
                    row.update(changes)
                    updated.append(dict(row))
            return SimpleNamespace(data=updated)
        if self.operation == "delete":
            keep = [row for row in stored if not self._matches(row)]
            stored[:] = keep
            return SimpleNamespace(data=[])
        matches = [dict(row) for row in stored if self._matches(row)]
        if self.order_by is not None:
            column, desc = self.order_by
            matches.sort(key=lambda row: str(row.get(column) or ""), reverse=desc)
        if self.limit_n is not None:
            matches = matches[: self.limit_n]
        return SimpleNamespace(data=matches)


class FakeBucket:
    def __init__(self, objects: dict[str, bytes], fail_upload: bool) -> None:
        self.objects = objects
        self.fail_upload = fail_upload

    def upload(
        self, path: str, data: bytes, options: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        if self.fail_upload:
            raise RuntimeError("storage upload failed")
        self.objects[path] = bytes(data)
        return {"path": path}

    def download(self, path: str) -> bytes:
        if path not in self.objects:
            raise RuntimeError("Object Not Found")
        return self.objects[path]

    def remove(self, paths: list[str]) -> list[dict[str, Any]]:
        removed: list[dict[str, Any]] = []
        for path in paths:
            if path in self.objects:
                del self.objects[path]
                removed.append({"path": path})
        return removed


class FakeSupabase:
    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {}
        self.missing_columns: set[str] = set()
        self.missing_tables: set[str] = set()
        self.fail_upload = False
        self.objects: dict[str, bytes] = {}

    def table(self, name: str) -> FakeQuery:
        return FakeQuery(self, name)

    @property
    def storage(self) -> Any:
        """``MemoryService._storage_bucket`` calls ``client.storage.from_()``."""
        outer = self

        class Facade:
            def from_(self, bucket: str) -> FakeBucket:
                return FakeBucket(outer.objects, outer.fail_upload)

        return Facade()


class FakeEmbedder:
    def __init__(self, dimensions: int = 768) -> None:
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
    return MemoryService(client=db, embedder=embedder)


@pytest.fixture
def local_service(
    monkeypatch: pytest.MonkeyPatch,
) -> MemoryService:
    """A service with no Supabase client: the pure memory-store path."""
    monkeypatch.setattr(
        memory,
        "get_settings",
        lambda: SimpleNamespace(supabase_url=None, supabase_key=None),
    )
    return MemoryService()


@pytest.fixture
def api_client(service: MemoryService) -> TestClient:
    app.dependency_overrides[memory.get_memory_service] = lambda: service
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.pop(memory.get_memory_service, None)


def guest_headers(guest_id: str = GUEST_A) -> dict[str, str]:
    return {"X-Guest-Id": guest_id}


def image_pages(*texts: str) -> list[dict[str, Any]]:
    """Service-level page payloads (``ocr_*`` keys, as ``create_image_document``
    consumes them; the HTTP router maps the wire format onto these)."""
    return [
        {
            "page_number": index,
            "text": text,
            "ocr_boxes": {
                "l": [["line one", 0.0, 0.0, 1.0, 0.05]],
                "w": [["word", 0.0, 0.0, 0.2, 0.05]],
            },
            "ocr_confidence": 0.87,
            "ocr_language": "eng",
        }
        for index, text in enumerate(texts, start=1)
    ]


# ---------------------------------------------------------------------------
# Memory service — memory-store fallback (no Supabase configured)
# ---------------------------------------------------------------------------
class TestImageDocumentMemoryStore:
    def test_create_persists_pages_and_images(
        self, local_service: MemoryService
    ) -> None:
        result = local_service.create_image_document(
            title="My Photos",
            pages=image_pages("Scanned page one.", "Scanned page two."),
            images=[PNG_BYTES, JPEG_BYTES],
            content_types=["image/png", "image/jpeg"],
            identity=Identity(guest_id=GUEST_A),
        )

        assert result["persisted"] is False
        document_id = result["document_id"]
        assert result["page_count"] == 2

        document = local_service.get_document(document_id, Identity(guest_id=GUEST_A))
        assert document is not None
        assert document["document"]["source_type"] == "image"
        assert document["document"]["total_pages"] == 2
        # Word count derives from the OCR text.
        assert document["document"]["word_count"] == 6
        assert [page["content"] for page in document["pages"]] == [
            "Scanned page one.",
            "Scanned page two.",
        ]

    def test_get_page_image_round_trip_and_ownership(
        self, local_service: MemoryService
    ) -> None:
        result = local_service.create_image_document(
            title="Photos",
            pages=image_pages("Text."),
            images=[PNG_BYTES],
            identity=Identity(guest_id=GUEST_A),
        )
        document_id = result["document_id"]

        assert (
            local_service.get_page_image(document_id, 1, Identity(guest_id=GUEST_A))
            == PNG_BYTES
        )
        # A different caller cannot see (or fetch) the document's images.
        assert (
            local_service.get_document(document_id, Identity(guest_id=GUEST_B)) is None
        )
        assert (
            local_service.get_page_image(document_id, 1, Identity(guest_id=GUEST_B))
            is None
        )

    def test_validation_errors(self, local_service: MemoryService) -> None:
        with pytest.raises(MemoryError):
            local_service.create_image_document(
                title="Empty", pages=[], images=[], identity=None
            )
        with pytest.raises(MemoryError):
            local_service.create_image_document(
                title="Mismatch",
                pages=image_pages("One."),
                images=[],
                identity=None,
            )
        oversized = b"\x89PNG\r\n\x1a\n" + b"x" * (25 * 1024 * 1024 + 1)
        with pytest.raises(MemoryError):
            local_service.create_image_document(
                title="Oversized",
                pages=image_pages("One."),
                images=[oversized],
                identity=None,
            )

    def test_update_page_ocr_updates_text_and_word_count(
        self, local_service: MemoryService
    ) -> None:
        result = local_service.create_image_document(
            title="Scan",
            pages=[{"page_number": 1, "text": ""}],
            images=[PNG_BYTES],
            identity=Identity(guest_id=GUEST_A),
        )
        document_id = result["document_id"]

        outcome = local_service.update_page_ocr(
            document_id,
            [
                {
                    "page_number": 1,
                    "text": "OCR now fills this page with words.",
                    "ocr_boxes": {"l": [], "w": []},
                    "ocr_confidence": 0.91,
                    "ocr_language": "eng",
                }
            ],
            identity=Identity(guest_id=GUEST_A),
        )

        assert outcome == {
            "updated": 1,
            "columns_missing": False,
            "warning": None,
        }
        document = local_service.get_document(document_id, Identity(guest_id=GUEST_A))
        assert document is not None
        assert document["pages"][0]["content"] == "OCR now fills this page with words."
        assert document["document"]["word_count"] == 7

    def test_update_page_ocr_unknown_document(self, local_service: MemoryService) -> None:
        with pytest.raises(DocumentNotFoundError):
            local_service.update_page_ocr("missing-id", [{"page_number": 1, "text": "x"}])

    def test_delete_document_clears_local_images(
        self, local_service: MemoryService
    ) -> None:
        result = local_service.create_image_document(
            title="Photos",
            pages=image_pages("Text."),
            images=[PNG_BYTES],
            identity=Identity(guest_id=GUEST_A),
        )
        document_id = result["document_id"]

        local_service.delete_document(document_id, Identity(guest_id=GUEST_A))

        assert local_service._local_images.get(document_id) is None


# ---------------------------------------------------------------------------
# Memory service — Supabase-backed (fake client)
# ---------------------------------------------------------------------------
class TestImageDocumentSupabase:
    def test_create_uploads_images_and_inserts_ocr_rows(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        result = service.create_image_document(
            title="Receipts",
            pages=image_pages("Receipt total 42."),
            images=[PNG_BYTES],
            content_types=["image/png"],
            identity=Identity(guest_id=GUEST_A),
        )
        document_id = result["document_id"]
        assert result["persisted"] is True

        # Deterministic storage path (Batch 12 convention).
        expected_path = f"{GUEST_A}/{document_id}/page-1.jpg"
        assert db.objects[expected_path] == PNG_BYTES

        documents = db.tables.get("documents", [])
        assert len(documents) == 1
        assert documents[0]["source_type"] == "image"
        assert documents[0]["word_count"] == 3

        pages = db.tables.get("document_pages", [])
        assert len(pages) == 1
        assert pages[0]["content"] == "Receipt total 42."
        assert pages[0]["ocr_source"] == "tesseract"
        assert pages[0]["ocr_language"] == "eng"
        assert pages[0]["ocr_confidence"] == 0.87
        assert pages[0]["ocr_boxes"]["w"][0][0] == "word"

    def test_get_page_image_downloads_from_storage(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        result = service.create_image_document(
            title="Photos",
            pages=image_pages("One."),
            images=[JPEG_BYTES],
            identity=Identity(guest_id=GUEST_A),
        )
        document_id = result["document_id"]
        # Drop the hot cache to force the storage download path.
        service._local_images.clear()

        assert (
            service.get_page_image(document_id, 1, Identity(guest_id=GUEST_A))
            == JPEG_BYTES
        )

    def test_create_rolls_back_when_documents_insert_fails(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        db.missing_tables.add("documents")

        with pytest.raises(StorageUnavailableError):
            service.create_image_document(
                title="Photos",
                pages=image_pages("One."),
                images=[PNG_BYTES],
                identity=Identity(guest_id=GUEST_A),
            )

        # No orphaned photo objects and no half-written local mirror.
        assert db.objects == {}
        assert not any(
            str(row.get("source_type")) == "image"
            for row in db.tables.get("documents", [])
        )

    def test_update_page_ocr_updates_rows_and_reembeds(
        self, service: MemoryService, db: FakeSupabase, embedder: FakeEmbedder
    ) -> None:
        result = service.create_image_document(
            title="Scan",
            pages=[{"page_number": 1, "text": ""}],
            images=[PNG_BYTES],
            identity=Identity(guest_id=GUEST_A),
        )
        document_id = result["document_id"]

        outcome = service.update_page_ocr(
            document_id,
            [
                {
                    "page_number": 1,
                    "text": "Freshly OCR'd words here.",
                    "ocr_boxes": {"l": [], "w": []},
                    "ocr_confidence": 0.8,
                    "ocr_language": "eng",
                }
            ],
            identity=Identity(guest_id=GUEST_A),
        )

        assert outcome["updated"] == 1
        assert outcome["columns_missing"] is False
        pages = db.tables.get("document_pages", [])
        assert pages[0]["content"] == "Freshly OCR'd words here."
        assert pages[0]["ocr_source"] == "tesseract"
        # The OCR text became searchable: chunks were embedded.
        assert db.tables.get("document_chunks")
        assert any("Freshly OCR'd" in text for call in embedder.calls for text in call[0])

    def test_update_page_ocr_degrades_when_014_missing(
        self, service: MemoryService, db: FakeSupabase
    ) -> None:
        # Simulate a project where migration 014 was never applied.
        db.missing_columns = {
            "ocr_source",
            "ocr_language",
            "ocr_confidence",
            "ocr_boxes",
        }
        result = service.create_image_document(
            title="Scan",
            pages=[
                {
                    "page_number": 1,
                    "text": "",
                    "ocr_boxes": {"l": [], "w": []},
                    "ocr_confidence": 0.5,
                    "ocr_language": "eng",
                }
            ],
            images=[PNG_BYTES],
            identity=Identity(guest_id=GUEST_A),
        )
        document_id = result["document_id"]
        # The initial insert also degraded to text-only rows (OCR columns
        # stripped on retry instead of failing the whole insert).
        pages = db.tables.get("document_pages", [])
        assert "ocr_source" not in pages[0]
        assert pages[0]["content"] == ""

        outcome = service.update_page_ocr(
            document_id,
            [
                {
                    "page_number": 1,
                    "text": "Text saved even without the OCR columns.",
                    "ocr_boxes": {"l": [["x", 0.0, 0.0, 0.5, 0.1]], "w": []},
                    "ocr_confidence": 0.5,
                    "ocr_language": "eng",
                }
            ],
            identity=Identity(guest_id=GUEST_A),
        )

        assert outcome["updated"] == 1
        assert outcome["columns_missing"] is True
        assert outcome["warning"]
        pages = db.tables.get("document_pages", [])
        assert pages[0]["content"] == "Text saved even without the OCR columns."
        assert "ocr_boxes" not in pages[0]


# ---------------------------------------------------------------------------
# HTTP endpoints
# ---------------------------------------------------------------------------
class TestImageDocumentEndpoint:
    def test_create_images_document_end_to_end(
        self, api_client: TestClient
    ) -> None:
        pages = [
            {"page_number": 1, "text": "Scanned page one.", "language": "eng"},
            {"page_number": 2, "text": "Scanned page two.", "language": "eng"},
        ]
        response = api_client.post(
            "/api/documents/images",
            data={
                "title": "My Scan",
                "pages": json.dumps(pages),
            },
            files=[
                ("files", ("page-1.png", PNG_BYTES, "image/png")),
                ("files", ("page-2.jpg", JPEG_BYTES, "image/jpeg")),
            ],
            headers=guest_headers(),
        )

        assert response.status_code == 201, response.text
        body = response.json()
        assert body["persisted"] is True
        assert body["page_count"] == 2
        document_id = body["document_id"]

        detail = api_client.get(f"/api/documents/{document_id}", headers=guest_headers())
        assert detail.status_code == 200
        payload = detail.json()
        assert payload["source_type"] == "image"
        assert payload["pages"][0]["text"] == "Scanned page one."
        assert payload["pages"][0]["ocr_language"] == "eng"

        image = api_client.get(
            f"/api/documents/{document_id}/pages/1/image", headers=guest_headers()
        )
        assert image.status_code == 200
        assert image.content == PNG_BYTES
        assert image.headers["content-type"] == "image/png"

        jpeg_image = api_client.get(
            f"/api/documents/{document_id}/pages/2/image", headers=guest_headers()
        )
        assert jpeg_image.status_code == 200
        assert jpeg_image.headers["content-type"] == "image/jpeg"

        missing = api_client.get(
            f"/api/documents/{document_id}/pages/9/image", headers=guest_headers()
        )
        assert missing.status_code == 404

    def test_images_endpoint_validation(self, api_client: TestClient) -> None:
        # Unsupported file type.
        bad_type = api_client.post(
            "/api/documents/images",
            data={"title": "Bad", "pages": json.dumps([{"page_number": 1, "text": "x"}])},
            files=[("files", ("page-1.gif", b"GIF89a", "image/gif"))],
            headers=guest_headers(),
        )
        assert bad_type.status_code == 415

        # File/page count mismatch.
        mismatch = api_client.post(
            "/api/documents/images",
            data={
                "title": "Bad",
                "pages": json.dumps(
                    [{"page_number": 1, "text": "a"}, {"page_number": 2, "text": "b"}]
                ),
            },
            files=[("files", ("page-1.png", PNG_BYTES, "image/png"))],
            headers=guest_headers(),
        )
        assert mismatch.status_code == 422

        # Malformed pages JSON.
        bad_json = api_client.post(
            "/api/documents/images",
            data={"title": "Bad", "pages": "{not json"},
            files=[("files", ("page-1.png", PNG_BYTES, "image/png"))],
            headers=guest_headers(),
        )
        assert bad_json.status_code == 422

        # Malformed box payload.
        bad_boxes = api_client.post(
            "/api/documents/images",
            data={
                "title": "Bad",
                "pages": json.dumps(
                    [{"page_number": 1, "text": "x", "boxes": {"l": ["nope"]}}]
                ),
            },
            files=[("files", ("page-1.png", PNG_BYTES, "image/png"))],
            headers=guest_headers(),
        )
        assert bad_boxes.status_code == 422

    def test_page_image_requires_ownership(self, api_client: TestClient) -> None:
        created = api_client.post(
            "/api/documents/images",
            data={
                "title": "Private",
                "pages": json.dumps([{"page_number": 1, "text": "x"}]),
            },
            files=[("files", ("page-1.png", PNG_BYTES, "image/png"))],
            headers=guest_headers(GUEST_A),
        )
        document_id = created.json()["document_id"]

        stranger = api_client.get(
            f"/api/documents/{document_id}/pages/1/image",
            headers=guest_headers(GUEST_B),
        )
        assert stranger.status_code == 404


class TestPageOcrEndpoint:
    def _create_document(self, api_client: TestClient) -> str:
        response = api_client.post(
            "/api/documents/images",
            data={
                "title": "Scan",
                "pages": json.dumps(
                    [
                        {"page_number": 1, "text": ""},
                        {"page_number": 2, "text": ""},
                    ]
                ),
            },
            files=[
                ("files", ("page-1.png", PNG_BYTES, "image/png")),
                ("files", ("page-2.png", PNG_BYTES, "image/png")),
            ],
            headers=guest_headers(),
        )
        assert response.status_code == 201, response.text
        return response.json()["document_id"]

    def test_commit_ocr_updates_page_text(self, api_client: TestClient) -> None:
        document_id = self._create_document(api_client)

        response = api_client.post(
            f"/api/documents/{document_id}/pages/ocr",
            json={
                "pages": [
                    {
                        "page_number": 1,
                        "text": "Committed OCR text.",
                        "boxes": {"l": [["Committed OCR text.", 0.0, 0.0, 1.0, 0.05]], "w": []},
                        "confidence": 0.9,
                        "language": "eng",
                    }
                ]
            },
            headers=guest_headers(),
        )

        assert response.status_code == 200, response.text
        assert response.json() == {"updated": 1, "columns_missing": False, "warning": None}

        detail = api_client.get(f"/api/documents/{document_id}", headers=guest_headers())
        page = detail.json()["pages"][0]
        assert page["text"] == "Committed OCR text."
        assert page["ocr_source"] == "tesseract"
        assert page["ocr_boxes"]["l"][0][0] == "Committed OCR text."

    def test_commit_ocr_validation(self, api_client: TestClient) -> None:
        document_id = self._create_document(api_client)

        # Unknown document.
        missing = api_client.post(
            "/api/documents/does-not-exist/pages/ocr",
            json={"pages": [{"page_number": 1, "text": "x"}]},
            headers=guest_headers(),
        )
        assert missing.status_code == 404

        # Empty batch.
        empty = api_client.post(
            f"/api/documents/{document_id}/pages/ocr",
            json={"pages": []},
            headers=guest_headers(),
        )
        assert empty.status_code == 422

        # Malformed boxes.
        bad = api_client.post(
            f"/api/documents/{document_id}/pages/ocr",
            json={"pages": [{"page_number": 1, "text": "x", "boxes": {"w": [[1, 2, 3]]}}]},
            headers=guest_headers(),
        )
        assert bad.status_code == 422

    def test_commit_ocr_reports_missing_columns(
        self, api_client: TestClient, db: FakeSupabase
    ) -> None:
        db.missing_columns = {
            "ocr_source",
            "ocr_language",
            "ocr_confidence",
            "ocr_boxes",
        }
        document_id = self._create_document(api_client)

        response = api_client.post(
            f"/api/documents/{document_id}/pages/ocr",
            json={
                "pages": [
                    {
                        "page_number": 2,
                        "text": "Text survives without migration 014.",
                        "boxes": {"l": [], "w": []},
                        "confidence": 0.7,
                        "language": "eng",
                    }
                ]
            },
            headers=guest_headers(),
        )

        assert response.status_code == 200, response.text
        body = response.json()
        assert body["updated"] == 1
        assert body["columns_missing"] is True
        assert "014" in (body["warning"] or "")
