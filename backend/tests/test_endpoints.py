"""API tests for the ingestion endpoints."""

from __future__ import annotations

import io
from types import SimpleNamespace

import fitz
import pytest
from docx import Document as DocxDocument
from fastapi.testclient import TestClient

from app import config
from app.main import app
from app.services import parser
from app.services.memory import get_memory_service

client = TestClient(app)

SAMPLE_HTML = """
<html>
  <head>
    <title>Clean Article</title>
    <meta name="author" content="Ada Lovelace" />
  </head>
  <body>
    <nav>Home | About | Contact</nav>
    <article>
      <p>First paragraph of the article body with enough detail to be kept.</p>
      <p>Second paragraph explaining the topic further for the reader.</p>
    </article>
    <div class="ad">Sponsored content you should ignore.</div>
  </body>
</html>
"""


def build_pdf(text: str) -> bytes:
    document = fitz.open()
    try:
        page = document.new_page()
        page.insert_textbox(fitz.Rect(72, 72, 523, 770), text, fontsize=11)
        return document.tobytes()
    finally:
        document.close()


def build_docx(paragraphs: list[str]) -> bytes:
    document = DocxDocument()
    for paragraph in paragraphs:
        document.add_paragraph(paragraph)
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


class PingMemory:
    def __init__(self) -> None:
        self.checked = False

    def storage_status(self) -> tuple[str, str | None]:
        self.checked = True
        return "supabase", None


class FailingPingMemory:
    def storage_status(self) -> tuple[str, str | None]:
        return "memory", "Supabase is offline"


def test_health_reports_status_and_uptime() -> None:
    stub = PingMemory()
    app.dependency_overrides[get_memory_service] = lambda: stub
    try:
        response = client.get("/health")
    finally:
        app.dependency_overrides.pop(get_memory_service, None)

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["service"] == "shaberu-backend"
    assert body["uptime_seconds"] >= 0
    assert len(body["uptime"].split(":")) == 3
    assert body["storage_mode"] == "supabase"
    assert body["storage_error"] is None
    assert stub.checked


def test_health_reports_memory_mode_and_exact_error() -> None:
    app.dependency_overrides[get_memory_service] = FailingPingMemory
    try:
        response = client.get("/health")
    finally:
        app.dependency_overrides.pop(get_memory_service, None)

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["storage_mode"] == "memory"
    assert body["storage_error"] == "Supabase is offline"


class PdfStorageStub:
    """Minimal persistent memory stub for parser-focused upload tests."""

    def __init__(self) -> None:
        self.uploaded_pdf: bytes | None = None

    def is_persistent(self) -> bool:
        return True

    def ingest_document_fast(
        self,
        document,
        *,
        title,
        source_url=None,
        identity=None,
        toc=None,
        pdf_bytes=None,
        cover_bytes=None,
    ) -> str:
        self.uploaded_pdf = pdf_bytes
        return "doc-pdf-1"

    def finalize_document_ingest(self, document_id, **kwargs) -> None:
        return None


def test_upload_pdf_returns_pages() -> None:
    files = {"file": ("notes.pdf", build_pdf("Uploaded page content."), "application/pdf")}
    stub = PdfStorageStub()
    app.dependency_overrides[get_memory_service] = lambda: stub
    try:
        response = client.post("/api/documents/upload", files=files)
    finally:
        app.dependency_overrides.pop(get_memory_service, None)

    assert response.status_code == 201
    body = response.json()
    assert body["kind"] == "pdf"
    assert body["page_count"] == 1
    assert body["pages"][0]["page"] == 1
    assert "Uploaded page content" in body["text"]
    assert stub.uploaded_pdf is not None


def test_upload_pdf_fails_loudly_when_supabase_storage_is_unconfigured() -> None:
    """A PDF must never return 201 when it cannot be stored permanently."""
    files = {"file": ("notes.pdf", build_pdf("Must persist."), "application/pdf")}

    response = client.post("/api/documents/upload", files=files)

    assert response.status_code == 503
    detail = response.json()["detail"]
    assert "SUPABASE_URL" in detail
    assert "SUPABASE_SERVICE_ROLE_KEY" in detail
    listed = client.get("/api/documents")
    assert listed.status_code == 200
    assert "notes.pdf" not in [row["title"] for row in listed.json()]


def test_upload_txt_returns_clean_text() -> None:
    files = {"file": ("notes.txt", b"Line one.\r\n\r\nLine two.", "text/plain")}

    response = client.post("/api/documents/upload", files=files)

    assert response.status_code == 201
    body = response.json()
    assert body["kind"] == "txt"
    assert body["page_count"] == 1
    assert body["text"] == "Line one.\n\nLine two."
    assert body["char_count"] == len(body["text"])


def test_upload_docx_returns_clean_text() -> None:
    payload = build_docx(["First Word paragraph.", "Second Word paragraph."])
    files = {
        "file": (
            "notes.docx",
            payload,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )
    }

    response = client.post("/api/documents/upload", files=files)

    assert response.status_code == 201
    body = response.json()
    assert body["kind"] == "docx"
    assert "First Word paragraph." in body["text"]
    assert "Second Word paragraph." in body["text"]


def test_upload_rejects_unsupported_extension() -> None:
    files = {"file": ("malware.exe", b"binary", "application/octet-stream")}

    response = client.post("/api/documents/upload", files=files)

    assert response.status_code == 415


def test_upload_rejects_invalid_pdf() -> None:
    files = {"file": ("broken.pdf", b"not a pdf", "application/pdf")}

    response = client.post("/api/documents/upload", files=files)

    assert response.status_code == 422
    assert "valid PDF" in response.json()["detail"]


class RecordingMemory:
    """Records the fast-insert and background-finalize calls of an upload."""

    def __init__(self) -> None:
        self.fast_calls: list[dict] = []
        self.finalize_calls: list[dict] = []

    def is_persistent(self) -> bool:
        return True

    def ingest_document_fast(
        self,
        document,
        *,
        title,
        source_url=None,
        identity=None,
        toc=None,
        pdf_bytes=None,
        cover_bytes=None,
    ) -> str:
        self.fast_calls.append(
            {
                "title": title,
                "page_count": document.page_count,
                "toc": toc,
                "has_pdf": pdf_bytes is not None,
                "has_cover": cover_bytes is not None,
            }
        )
        return "doc-fast-1"

    def finalize_document_ingest(
        self,
        document_id,
        *,
        document,
        pdf_bytes=None,
        cover_bytes=None,
        replace_pages=False,
    ) -> None:
        self.finalize_calls.append(
            {
                "document_id": document_id,
                "replace_pages": replace_pages,
                "has_pdf": pdf_bytes is not None,
            }
        )


def test_upload_fast_path_batches_pages_and_queues_background_finalize() -> None:
    """The 201 returns before embeddings/uploads; pages go in as one batch."""
    memory = RecordingMemory()
    app.dependency_overrides[get_memory_service] = lambda: memory
    try:
        files = {
            "file": (
                "book.pdf",
                build_pdf("Page one text.\n\nPage two text."),
                "application/pdf",
            )
        }
        response = client.post("/api/documents/upload", files=files)
    finally:
        app.dependency_overrides.pop(get_memory_service, None)

    assert response.status_code == 201
    body = response.json()
    assert body["document_id"] == "doc-fast-1"
    assert body["persisted"] is True
    # Slow work is deferred, so the upload reports itself as still enhancing.
    assert body["processing_status"] == "enhancing"

    # The fast insert carried EVERY page in a single call (never per-page).
    assert len(memory.fast_calls) == 1
    assert memory.fast_calls[0]["page_count"] == body["page_count"]
    assert memory.fast_calls[0]["has_pdf"] is True
    assert memory.fast_calls[0]["has_cover"] is True

    # The background finalize task ran after the response was generated.
    assert len(memory.finalize_calls) == 1
    assert memory.finalize_calls[0]["document_id"] == "doc-fast-1"
    assert memory.finalize_calls[0]["replace_pages"] is True


def test_upload_reports_ready_when_storage_is_memory_only() -> None:
    """Without Supabase there is no background work, so status is 'ready'."""

    class MemoryOnlyMemory(RecordingMemory):
        def is_persistent(self) -> bool:
            return False

    memory = MemoryOnlyMemory()
    app.dependency_overrides[get_memory_service] = lambda: memory
    try:
        files = {"file": ("notes.txt", b"Plain text.", "text/plain")}
        response = client.post("/api/documents/upload", files=files)
    finally:
        app.dependency_overrides.pop(get_memory_service, None)

    assert response.status_code == 201
    assert response.json()["processing_status"] == "ready"
    assert memory.finalize_calls == []


def test_url_endpoint_returns_article(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(parser.trafilatura, "fetch_url", lambda url: SAMPLE_HTML)

    response = client.post("/api/documents/url", json={"url": "https://example.com/article"})

    assert response.status_code == 200
    body = response.json()
    assert body["title"] == "Clean Article"
    assert body["authors"] == ["Ada Lovelace"]
    assert "First paragraph" in body["text"]
    assert "Sponsored content" not in body["text"]
    assert "Home | About" not in body["text"]


def test_url_endpoint_rejects_invalid_url(monkeypatch: pytest.MonkeyPatch) -> None:
    def fail_fetch(url: str) -> str:
        raise AssertionError("fetch_url must not be called for invalid URLs")

    monkeypatch.setattr(parser.trafilatura, "fetch_url", fail_fetch)

    response = client.post("/api/documents/url", json={"url": "not-a-url"})

    assert response.status_code == 422
    assert "http" in response.json()["detail"]


def test_url_endpoint_handles_fetch_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(parser.trafilatura, "fetch_url", lambda url: None)

    response = client.post("/api/documents/url", json={"url": "https://example.com/down"})

    assert response.status_code == 422
    assert "Could not fetch" in response.json()["detail"]


def test_url_endpoint_uses_mocked_metadata(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(parser.trafilatura, "fetch_url", lambda url: "<html></html>")
    monkeypatch.setattr(
        parser.trafilatura,
        "extract_metadata",
        lambda html: SimpleNamespace(title="Mocked Title", author="Grace Hopper"),
    )
    monkeypatch.setattr(parser.trafilatura, "extract", lambda *args, **kwargs: "Mocked body text.")

    response = client.post("/api/documents/url", json={"url": "https://example.com/mocked"})

    assert response.status_code == 200
    assert response.json()["title"] == "Mocked Title"
    assert response.json()["authors"] == ["Grace Hopper"]


def test_document_endpoint_status_contract() -> None:
    """Every route used by the reader must return its documented 2xx status."""
    created = client.post(
        "/api/documents/text",
        json={"title": "Status contract", "text": "Hello world.\n\nSecond page."},
    )
    assert created.status_code == 201
    document_id = created.json()["document_id"]
    assert document_id

    try:
        assert client.get("/api/documents").status_code == 200
        assert client.get(f"/api/documents/{document_id}").status_code == 200

        progress = client.put(
            f"/api/documents/{document_id}/progress",
            json={"current_page": 1, "current_paragraph": 0, "sentence_index": 0},
        )
        assert progress.status_code == 200

        assert client.get(f"/api/documents/{document_id}/chats").status_code == 200

        highlight = client.post(
            f"/api/documents/{document_id}/highlights",
            json={"page_number": 1, "text": "Hello world.", "color": "yellow"},
        )
        assert highlight.status_code == 201
        assert client.get(f"/api/documents/{document_id}/highlights").status_code == 200
        assert (
            client.delete(
                f"/api/documents/{document_id}/highlights/{highlight.json()['id']}"
            ).status_code
            == 200
        )

        bookmark = client.post(
            f"/api/documents/{document_id}/bookmarks",
            json={"page_number": 1, "label": "Page one"},
        )
        assert bookmark.status_code == 201
        assert client.get(f"/api/documents/{document_id}/bookmarks").status_code == 200
        assert (
            client.delete(
                f"/api/documents/{document_id}/bookmarks/{bookmark.json()['id']}"
            ).status_code
            == 200
        )

        renamed = client.patch(
            f"/api/documents/{document_id}",
            json={"title": "Renamed contract"},
        )
        assert renamed.status_code == 200
    finally:
        deleted = client.delete(f"/api/documents/{document_id}")
        assert deleted.status_code == 200


def test_allowed_origins_are_normalised() -> None:
    assert config._split_csv("https://example.com/, https://app.test/ ,") == (
        "https://example.com",
        "https://app.test",
    )


def test_upload_preflight_allows_vercel_preview_origin() -> None:
    origin = "https://shaberu-preview.vercel.app"

    response = client.options(
        "/api/documents/upload",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == origin
    assert "POST" in response.headers["access-control-allow-methods"]
    assert "content-type" in response.headers["access-control-allow-headers"].lower()


def test_upload_preflight_rejects_unknown_origin() -> None:
    response = client.options(
        "/api/documents/upload",
        headers={
            "Origin": "https://evil.example.com",
            "Access-Control-Request-Method": "POST",
        },
    )

    assert response.status_code == 400
    assert "access-control-allow-origin" not in response.headers


@pytest.mark.parametrize(
    "origin",
    [
        "http://localhost:3000",
        "http://localhost",
        "http://127.0.0.1:5173",
        "http://[::1]:3000",
    ],
)
def test_upload_preflight_allows_local_dev_origins(origin: str) -> None:
    """`npm run dev` against the deployed API must not hit a CORS wall."""
    response = client.options(
        "/api/documents/upload",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "x-guest-id,content-type",
        },
    )

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == origin
    assert "x-guest-id" in response.headers["access-control-allow-headers"].lower()


def test_upload_preflight_rejects_vercel_lookalike_origin() -> None:
    """The regex is anchored: suffix lookalikes must not slip through."""
    response = client.options(
        "/api/documents/upload",
        headers={
            "Origin": "https://shaberu.vercel.app.evil.com",
            "Access-Control-Request-Method": "POST",
        },
    )

    assert response.status_code == 400
    assert "access-control-allow-origin" not in response.headers
