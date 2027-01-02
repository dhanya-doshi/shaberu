"""Pydantic models shared by the API layer."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

HIGHLIGHT_COLORS = ("yellow", "blue", "green", "pink", "purple")


class SemanticBlockOut(BaseModel):
    """A structured semantic block with clean HTML and Markdown renderings."""

    block_type: str = "paragraph"
    text: str = ""
    level: int = 0
    rows: list[list[str]] = Field(default_factory=list)
    html: str = ""
    markdown: str = ""
    source: str = "deterministic"


class Page(BaseModel):
    """A single page of extracted text."""

    page: int = Field(..., ge=1, description="1-based page number")
    text: str
    blocks: list[SemanticBlockOut] | None = None
    clean_html: str | None = None
    markdown: str | None = None
    # Batch 18: on-device OCR metadata (migration 014). ``ocr_boxes`` uses the
    # compact normalized format ``{l: [[text,x,y,w,h]], w: [...]}`` (0..1).
    ocr_source: str | None = None
    ocr_language: str | None = None
    ocr_confidence: float | None = None
    ocr_boxes: dict[str, Any] | None = None


class DocumentUploadResponse(BaseModel):
    """Response returned after a PDF, Word, or text upload is parsed."""

    filename: str
    kind: str = Field(..., description="Detected document type: 'pdf', 'docx', or 'txt'")
    page_count: int
    pages: list[Page]
    text: str
    char_count: int
    document_id: str | None = Field(
        default=None,
        description="Stored document id when Supabase persistence is configured",
    )
    persisted: bool = False
    first_heading: str | None = Field(
        default=None,
        description=(
            "First heading block text (DOCX Heading 1 / Markdown '#'); "
            "clients fall back to the filename when null"
        ),
    )
    processing_status: Literal["ready", "enhancing"] = Field(
        default="ready",
        description=(
            "'enhancing' while background work (rich extraction, AI formatting, "
            "embeddings, archival uploads) is still running; page 1 is readable "
            "and playable immediately either way"
        ),
    )


class UrlRequest(BaseModel):
    """Payload for scraping a pasted article URL."""

    url: str = Field(..., min_length=1, max_length=2048, examples=["https://example.com/article"])
    format_mode: str = Field(
        default="classic",
        description="Structured extraction mode: 'classic' deterministic or 'ai' AI-enhanced.",
    )


class ArticleResponse(BaseModel):
    """Clean article extracted from a URL."""

    url: str
    title: str
    authors: list[str]
    text: str
    char_count: int
    document_id: str | None = Field(
        default=None,
        description="Stored document id when Supabase persistence is configured",
    )
    persisted: bool = False


class HealthResponse(BaseModel):
    """Service liveness probe payload."""

    status: str
    service: str
    version: str
    uptime_seconds: float
    uptime: str
    storage_mode: str = "memory"
    storage_error: str | None = None


class DocumentSummary(BaseModel):
    """A stored document without its page bodies."""

    id: str
    title: str
    source_type: str
    source_url: str | None = None
    total_pages: int = 0
    word_count: int = 0
    created_at: datetime | None = None
    updated_at: datetime | None = None
    last_opened_at: datetime | None = None
    cover_url: str | None = Field(
        default=None,
        description="URL for the rendered page-1 cover image when one is stored",
    )
    storage_path: str | None = Field(
        default=None,
        description="Object path of the original PDF inside the documents bucket",
    )
    file_available: bool = Field(
        default=False,
        description="Whether the original PDF file is expected to exist in Storage",
    )


class DocumentFileRestoreResponse(BaseModel):
    """Result of re-attaching an original PDF to an existing document."""

    document_id: str
    storage_path: str | None = None
    file_available: bool = True
    pdf_url: str | None = None


class PageOcrItem(BaseModel):
    """One page's client-side OCR result (batch commit)."""

    page_number: int = Field(..., ge=1)
    text: str = Field(..., max_length=200_000)
    boxes: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Compact normalized boxes: {l: [[text,x,y,w,h]], w: [...]} with "
            "0..1 ratios"
        ),
    )
    confidence: float | None = Field(default=None, ge=0, le=1)
    language: str | None = Field(default=None, max_length=16)


class PageOcrRequest(BaseModel):
    """Batch of OCR page commits for one document."""

    pages: list[PageOcrItem] = Field(..., min_length=1, max_length=60)


class PageOcrResponse(BaseModel):
    """Result of an OCR page commit batch."""

    updated: int
    columns_missing: bool = Field(
        default=False,
        description=(
            "True when migration 014 has not been applied: text saved, boxes "
            "dropped (the client keeps them in IndexedDB)"
        ),
    )
    warning: str | None = None


class ImageDocumentCreateResponse(BaseModel):
    """Result of creating a multi-page image (photo) document."""

    document_id: str | None = None
    page_count: int
    persisted: bool = False


class RenameRequest(BaseModel):
    """Payload for renaming a stored document."""

    title: str = Field(..., min_length=1, max_length=300)

    @field_validator("title")
    @classmethod
    def _title_must_not_be_blank(cls, value: str) -> str:
        clean = value.strip()
        if not clean:
            raise ValueError("title must not be blank")
        return clean


class TextRequest(BaseModel):
    """Payload for creating a document from pasted text."""

    title: str = Field(default="Untitled note", max_length=300)
    text: str = Field(..., min_length=1, max_length=2_000_000)
    format_mode: str = Field(
        default="classic",
        description="Structured extraction mode: 'classic' deterministic or 'ai' AI-enhanced.",
    )


class TextResponse(BaseModel):
    """A pasted-text document after it has been parsed and stored."""

    document_id: str | None = Field(
        default=None,
        description="Stored document id when Supabase persistence is configured",
    )
    persisted: bool = False
    title: str
    word_count: int
    char_count: int


class ClaimResponse(BaseModel):
    """How many guest documents were migrated to a signed-in account."""

    claimed: int


class DeleteResponse(BaseModel):
    """Confirmation returned after a document and its children are removed."""

    deleted: bool = True
    id: str


class ProgressOut(BaseModel):
    """Reading progress for a document."""

    document_id: str
    current_page: int
    current_paragraph: int
    sentence_index: int = Field(default=0, ge=0)
    updated_at: datetime | None = None


class ProgressUpdate(BaseModel):
    """Payload for updating reading progress."""

    current_page: int = Field(..., ge=1)
    current_paragraph: int = Field(default=0, ge=0)
    sentence_index: int = Field(default=0, ge=0)


class TocEntry(BaseModel):
    """One chapter/bookmark from a PDF outline."""

    title: str
    page: int = Field(..., ge=1)
    level: int = Field(default=1, ge=1)


class DocumentDetail(DocumentSummary):
    """A stored document with page text and reading progress."""

    pages: list[Page] = Field(default_factory=list)
    progress: ProgressOut | None = None
    pdf_url: str | None = Field(
        default=None,
        description="Retrieval URL for the original PDF (signed/public or API proxy)",
    )
    toc: list[TocEntry] = Field(
        default_factory=list,
        description="Embedded PDF outline entries with 1-based page numbers",
    )


class HighlightCreate(BaseModel):
    """Payload for saving a colored text highlight."""

    page_number: int = Field(..., ge=1)
    text: str = Field(..., min_length=1, max_length=10_000)
    color: str = Field(default="yellow")
    offsets: dict[str, Any] = Field(default_factory=dict)

    @field_validator("text")
    @classmethod
    def _text_must_not_be_blank(cls, value: str) -> str:
        clean = value.strip()
        if not clean:
            raise ValueError("highlight text must not be blank")
        return clean

    @field_validator("color")
    @classmethod
    def _color_must_be_supported(cls, value: str) -> str:
        clean = value.strip().lower()
        if clean not in HIGHLIGHT_COLORS:
            raise ValueError(
                f"color must be one of: {', '.join(HIGHLIGHT_COLORS)}"
            )
        return clean


class HighlightErase(BaseModel):
    """Payload for clearing a page-relative range of saved highlights."""

    page_number: int = Field(..., ge=1)
    start_offset: int = Field(..., ge=0)
    end_offset: int = Field(..., ge=0)

    @model_validator(mode="after")
    def _range_must_not_be_empty(self) -> HighlightErase:
        if self.end_offset <= self.start_offset:
            raise ValueError("end_offset must be greater than start_offset")
        return self


class HighlightOut(BaseModel):
    """A saved text highlight belonging to a document."""

    id: str
    document_id: str
    page_number: int = Field(..., ge=1)
    text: str
    color: str
    offsets: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime | None = None


class BookmarkCreate(BaseModel):
    """Payload for bookmarking a page."""

    page_number: int = Field(..., ge=1)
    label: str = Field(default="", max_length=300)


class BookmarkOut(BaseModel):
    """A saved page bookmark belonging to a document."""

    id: str
    document_id: str
    page_number: int = Field(..., ge=1)
    label: str = ""
    created_at: datetime | None = None


class ChatMessage(BaseModel):
    """A persisted chat message belonging to a document."""

    id: str
    document_id: str
    role: str
    content: str
    created_at: datetime | None = None


class VoicePresetOut(BaseModel):
    """A curated, copyright-clean Shaberu voice preset.

    ``voice_id`` is the underlying engine voice: a Kokoro-82M voice id
    (Apache-2.0) for ``engine="kokoro"`` presets, or a BCP-47 locale for
    on-device Web Speech presets.
    """

    id: str
    name: str
    language: str
    gender: str
    voice_id: str
    description: str
    engine: str
    category: str
    style: str = ""
    license: str = "Apache-2.0"
    kokoro_support: str = "full"
    web_speech_locales: list[str] = Field(default_factory=list)


class CloudTtsStatus(BaseModel):
    """Honest report of the optional Cloud Neural TTS proxy.

    ``configured`` is true only when ``TTS_API_URL`` is set; ``reachable`` is
    true only when the bounded probe to that endpoint succeeded. Phones read
    this before choosing an engine so an unset/sleeping cloud endpoint falls
    back to instant browser TTS instead of hanging.
    """

    configured: bool
    reachable: bool
    provider: Literal["cloud_kokoro", "none"]
    voices: list[str] = Field(default_factory=list)


class CloudTtsRequest(BaseModel):
    """Payload for one cloud-narrated sentence or short passage."""

    text: str = Field(..., min_length=1, max_length=5000)
    voice_id: str = Field(default="us-ava", max_length=120)
    speed: float = Field(default=1.0)


class CloudPrepStatus(BaseModel):
    """Honest report of the optional server-side chapter-prep worker.

    ``configured`` is true only when ``CLOUD_PREP_WORKER_URL`` is set (the
    Azure Container Apps Kokoro worker from the Batch 15 plan). Until then
    the frontend runs its resumable local IndexedDB pre-renderer and says so.
    """

    configured: bool
    provider: Literal["azure_kokoro", "none"]
    message: str


class CloudPrepRequest(BaseModel):
    """Queue one chapter/page-range preparation on the cloud worker."""

    document_id: str = Field(..., min_length=1, max_length=120)
    from_page: int = Field(default=1, ge=1)
    to_page: int = Field(default=1, ge=1)


class VoiceCloneResponse(BaseModel):
    """A registered zero-shot character voice."""

    id: str
    name: str
    engine: str
    voice_id: str
    language: str
    sample_url: str
    preview_url: str


class VoiceCloneStatus(BaseModel):
    """Honest report of whether the cloning Space is configured on the backend.

    ``configured`` is true only when ``HF_VOICE_SPACE`` is set. ``message``
    names the exact env vars so the UI never shows a fake "ready" state.
    """

    configured: bool
    space: str | None = None
    api_name: str = "/generate"
    storage_bucket: str = "voice-samples"
    message: str


class ClonedVoiceOut(BaseModel):
    """A stored clone profile returned by the list endpoint."""

    id: str
    name: str
    engine: str
    voice_id: str
    language: str
    sample_url: str | None = None


class VoiceCloneDeleteResponse(BaseModel):
    """Result of deleting a cloned voice."""

    deleted: bool
    id: str


class RecapResponse(BaseModel):
    """Structured recap with markdown and a TTS-ready narration script."""

    document_id: str
    from_page: int
    to_page: int
    markdown: str
    narration: str
    provider: str
    model: str


class ChatRequest(BaseModel):
    """A reader's question about a document."""

    message: str = Field(..., min_length=1, max_length=2000)


class ChatResponse(BaseModel):
    """Grounded answer with page citations."""

    document_id: str
    answer: str
    citations: list[int]
    provider: str
    model: str


UsageMode = Literal["active", "passive"]


class UsageSessionCreate(BaseModel):
    """One active/passive playback or reading heartbeat interval."""

    document_id: str | None = Field(default=None, max_length=120)
    mode: UsageMode
    seconds: int = Field(..., ge=1, le=3600)
    words_processed: int = Field(default=0, ge=0, le=1_000_000)
    recorded_at: datetime | None = None


class UsageSessionOut(BaseModel):
    """A persisted usage interval."""

    id: str
    document_id: str | None = None
    mode: UsageMode
    seconds: int
    words_processed: int
    recorded_at: datetime


class InputStatsOut(BaseModel):
    """Documents and words added in one period."""

    documents: int = 0
    words: int = 0


class InputComparisonOut(BaseModel):
    """Today's library input compared with all prior days."""

    today: InputStatsOut
    previous: InputStatsOut


class HighlightBookOut(BaseModel):
    """The book with the highest tracked time over the last seven days."""

    document_id: str
    title: str
    total_seconds: int
    active_seconds: int
    passive_seconds: int


class UsageDashboardResponse(BaseModel):
    """Dashboard cards for library input and weekly highlight book."""

    today_input: InputComparisonOut
    highlight_of_week: HighlightBookOut | None = None


class UsageBreakdownOut(BaseModel):
    """Active vs. passive totals for one timeframe."""

    active_seconds: float
    passive_seconds: float
    total_seconds: float
    active_words: float
    passive_words: float
    active_percent: float
    passive_percent: float


class BookUsageStatsOut(BaseModel):
    """Lifetime active vs. passive time for one book."""

    document_id: str
    title: str
    active_seconds: float
    passive_seconds: float
    total_seconds: float
    active_words: float
    passive_words: float


class UsageStatisticsResponse(BaseModel):
    """Daily, weekly, monthly and yearly usage breakdowns plus per-book rows."""

    daily: UsageBreakdownOut
    weekly: UsageBreakdownOut
    monthly: UsageBreakdownOut
    yearly: UsageBreakdownOut
    books: list[BookUsageStatsOut] = Field(default_factory=list)


SupportReportCategory = Literal["bug", "feature", "audio"]


class SupportReportRequest(BaseModel):
    """User-submitted bug, feature request or audio issue report."""

    category: SupportReportCategory
    description: str = Field(..., min_length=5, max_length=4000)
    email: str | None = Field(default=None, max_length=254)
    metadata: dict[str, str] = Field(default_factory=dict)

    @field_validator("description")
    @classmethod
    def _clean_description(cls, value: str) -> str:
        cleaned = value.strip()
        if len(cleaned) < 5:
            raise ValueError("Description must be at least 5 characters.")
        return cleaned

    @field_validator("email")
    @classmethod
    def _clean_email(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        local, separator, domain = cleaned.partition("@")
        if (
            not separator
            or not local
            or "." not in domain
            or domain.startswith(".")
            or domain.endswith(".")
            or " " in cleaned
        ):
            raise ValueError("Enter a valid email address or leave it blank.")
        return cleaned

    @field_validator("metadata")
    @classmethod
    def _clean_metadata(cls, value: dict[str, str]) -> dict[str, str]:
        cleaned: dict[str, str] = {}
        for index, (key, item) in enumerate(value.items()):
            if index >= 25:
                break
            clean_key = str(key).strip()[:64]
            if not clean_key:
                continue
            cleaned[clean_key] = str(item).strip()[:500]
        return cleaned


class SupportReportResponse(BaseModel):
    """Delivery result for a submitted issue report."""

    delivered: bool
    delivery: Literal["resend", "smtp", "mailto"]
    message: str
    mailto_url: str | None = None
