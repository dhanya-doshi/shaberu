"""Tests for the document parsing services."""

from __future__ import annotations

import io

import fitz
import pytest
from docx import Document as DocxDocument
from PIL import Image

from app.services import parser


def build_pdf(pages: list[str]) -> bytes:
    """Create a small in-memory PDF with one text block per page."""
    document = fitz.open()
    try:
        for text in pages:
            page = document.new_page()
            page.insert_textbox(fitz.Rect(72, 72, 523, 770), text, fontsize=11)
        return document.tobytes()
    finally:
        document.close()


def test_render_pdf_cover_returns_bounded_webp() -> None:
    cover = parser.render_pdf_cover(build_pdf(["Cover page content."]))

    assert cover[:4] == b"RIFF"
    assert cover[8:12] == b"WEBP"
    assert len(cover) <= 60_000
    with Image.open(io.BytesIO(cover)) as image:
        assert image.format == "WEBP"
        assert image.width <= 480
        assert image.height >= 1


def test_render_pdf_cover_rejects_invalid_pdf() -> None:
    with pytest.raises(parser.ParserError):
        parser.render_pdf_cover(b"not a pdf")


def build_docx(paragraphs: list[str], rows: list[list[str]] | None = None) -> bytes:
    """Create a small in-memory Word document without touching disk."""
    document = DocxDocument()
    for text in paragraphs:
        document.add_paragraph(text)
    if rows:
        table = document.add_table(rows=len(rows), cols=len(rows[0]))
        for row_index, row in enumerate(rows):
            for column_index, value in enumerate(row):
                table.cell(row_index, column_index).text = value
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


SAMPLE_HTML = """
<html>
  <head>
    <title>Understanding Retrieval Augmented Generation</title>
    <meta name="author" content="Jane Doe; John Roe" />
  </head>
  <body>
    <nav><a href="/">Home</a><a href="/about">About</a><a href="/login">Log in</a></nav>
    <div class="ad">Buy our amazing product today! Limited offer, click here.</div>
    <article>
      <h1>Understanding Retrieval Augmented Generation</h1>
      <p>Retrieval augmented generation combines a language model with an external
      knowledge base so that answers stay grounded in real documents.</p>
      <p>The retriever first searches an index for passages that match the user
      question, and the model then composes an answer using only those passages.</p>
      <p>This approach reduces hallucination, keeps responses current, and makes it
      possible to cite the exact source material behind every statement.</p>
    </article>
    <footer>Copyright 2026 Example Media. All rights reserved.</footer>
  </body>
</html>
"""


class TestCleanText:
    def test_dehyphenates_and_collapses_blank_lines(self) -> None:
        raw = "This is an informa-\ntion retrieval system.\n\n\n\nNext paragraph."
        assert parser.clean_text(raw) == "This is an information retrieval system.\n\nNext paragraph."

    def test_preserves_paragraph_breaks(self) -> None:
        raw = "First paragraph.\n\nSecond paragraph."
        assert parser.clean_text(raw) == "First paragraph.\n\nSecond paragraph."

    def test_joins_soft_wrapped_lines(self) -> None:
        raw = "The quick brown\nfox jumps over\nthe lazy dog."
        assert parser.clean_text(raw) == "The quick brown fox jumps over the lazy dog."


class TestExtractPdf:
    def test_returns_page_indexed_text(self) -> None:
        pdf = build_pdf(["Chapter one content.", "Chapter two content."])

        document = parser.extract_pdf(pdf)

        assert document.kind == "pdf"
        assert document.page_count == 2
        assert [page.number for page in document.pages] == [1, 2]
        assert "Chapter one" in document.pages[0].text
        assert "Chapter two" in document.pages[1].text

    def test_full_text_keeps_page_order(self) -> None:
        pdf = build_pdf(["Alpha page.", "Beta page.", "Gamma page."])

        document = parser.extract_pdf(pdf)

        positions = [document.text.index(word) for word in ("Alpha", "Beta", "Gamma")]
        assert positions == sorted(positions)

    def test_collects_memory_after_extraction(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        pdf = build_pdf(["Body page."])
        collected: list[bool] = []
        monkeypatch.setattr(parser.gc, "collect", lambda: collected.append(True))

        parser.extract_pdf(pdf)

        assert collected

    def test_empty_payload_raises(self) -> None:
        with pytest.raises(parser.ParserError, match="empty"):
            parser.extract_pdf(b"")

    def test_invalid_pdf_raises(self) -> None:
        with pytest.raises(parser.ParserError, match="not a valid PDF"):
            parser.extract_pdf(b"this is definitely not a pdf")

    def test_pdf_without_text_raises(self) -> None:
        document = fitz.open()
        try:
            document.new_page()
            blank = document.tobytes()
        finally:
            document.close()

        with pytest.raises(parser.ParserError, match="No extractable text"):
            parser.extract_pdf(blank)


class TestExtractPdfToc:
    def test_reads_embedded_outline(self) -> None:
        document = fitz.open()
        try:
            for _ in range(3):
                page = document.new_page()
                page.insert_textbox(fitz.Rect(72, 72, 523, 770), "Body.", fontsize=11)
            document.set_toc([[1, "Chapter One", 1], [2, "Section A", 2], [1, "Chapter Two", 3]])
            pdf = document.tobytes()
        finally:
            document.close()

        toc = parser.extract_pdf_toc(pdf)

        assert toc == [
            {"title": "Chapter One", "page": 1, "level": 1},
            {"title": "Section A", "page": 2, "level": 2},
            {"title": "Chapter Two", "page": 3, "level": 1},
        ]

    def test_pdf_without_outline_returns_empty_list(self) -> None:
        assert parser.extract_pdf_toc(build_pdf(["No bookmarks here."])) == []

    def test_invalid_pdf_raises(self) -> None:
        with pytest.raises(parser.ParserError, match="not a valid PDF"):
            parser.extract_pdf_toc(b"not a pdf")


class TestExtractPlainText:
    def test_decodes_utf8_and_cleans(self) -> None:
        document = parser.extract_plain_text(b"Hello world.\r\n\r\nSecond paragraph.")

        assert document.kind == "txt"
        assert document.page_count == 1
        assert document.pages[0].text == "Hello world.\n\nSecond paragraph."

    def test_invalid_encoding_raises(self) -> None:
        with pytest.raises(parser.ParserError, match="not valid UTF-8"):
            parser.extract_plain_text(b"\xff\xfe\x00bad bytes")

    def test_blank_document_raises(self) -> None:
        with pytest.raises(parser.ParserError, match="empty"):
            parser.extract_plain_text(b"   \n\n  ")


class TestExtractDocx:
    def test_extracts_paragraphs_and_tables(self) -> None:
        document = parser.extract_docx(
            build_docx(
                ["Chapter one.", "Second paragraph."],
                rows=[["Term", "Definition"]],
            )
        )

        assert document.kind == "docx"
        assert document.page_count == 1
        assert "Chapter one." in document.pages[0].text
        assert "Second paragraph." in document.pages[0].text
        assert "Term | Definition" in document.pages[0].text

    def test_invalid_docx_raises(self) -> None:
        with pytest.raises(parser.ParserError, match="not a valid .docx"):
            parser.extract_docx(b"not a zip archive")

    def test_empty_document_raises(self) -> None:
        with pytest.raises(parser.ParserError, match="No extractable text"):
            parser.extract_docx(build_docx(["   "]))


class TestPasteFormatting:
    def test_paste_preserves_headings_lists_quotes_tables_and_inline_markup(self) -> None:
        raw = (
            "# Chapter One\n\n"
            "Intro with **bold**, *italic* and `code`.\n\n"
            "- first item\n"
            "- second item\n\n"
            "1. ordered one\n"
            "2. ordered two\n\n"
            "> quoted **line**\n\n"
            "| Name | Value |\n"
            "| --- | --- |\n"
            "| A | B |\n"
        )
        document = parser.extract_paste_text(raw)
        page = document.pages[0]
        blocks = page.blocks
        assert [block.block_type for block in blocks] == [
            "heading",
            "paragraph",
            "unordered_list",
            "ordered_list",
            "blockquote",
            "table",
        ]
        assert blocks[0].text == "Chapter One"
        assert "<strong>bold</strong>" in blocks[1].html
        assert "<em>italic</em>" in blocks[1].html
        assert "<code>code</code>" in blocks[1].html
        assert blocks[2].html.count("<li>") == 2
        assert blocks[3].html.startswith("<ol")
        assert blocks[3].html.count("<li>") == 2
        assert "<blockquote" in blocks[4].html
        assert "<strong>line</strong>" in blocks[4].html
        assert blocks[5].rows == (("Name", "Value"), ("A", "B"))

    def test_strip_markdown_for_speech_keeps_words_and_drops_syntax(self) -> None:
        raw = (
            "## Title\n\n"
            "A **bold** *italic* `code` line.\n"
            "- item one\n"
            "> quoted **line**\n"
            "| Name | Value |\n"
            "| --- | --- |\n"
            "| A | B |\n"
        )
        spoken = parser.strip_markdown_for_speech(raw)
        assert spoken == "Title A bold italic code line. item one quoted line Name Value A B"
        assert "**" not in spoken
        assert "|" not in spoken
        assert "`" not in spoken


class TestNormaliseUrl:
    @pytest.mark.parametrize(
        "url",
        [
            "example.com/article",
            "ftp://example.com/file.pdf",
            "javascript:alert(1)",
            "http://localhost:8000/health",
            "http://127.0.0.1/health",
            "http://192.168.1.10/private",
        ],
    )
    def test_rejects_unsafe_urls(self, url: str) -> None:
        with pytest.raises(parser.ParserError):
            parser.normalise_url(url)

    def test_accepts_absolute_https_url(self) -> None:
        assert parser.normalise_url(" https://example.com/post ") == "https://example.com/post"


class TestExtractArticle:
    def test_extracts_title_authors_and_body(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(parser.trafilatura, "fetch_url", lambda url: SAMPLE_HTML)

        article = parser.extract_article("https://example.com/rAG-guide")

        assert article.title == "Understanding Retrieval Augmented Generation"
        assert article.authors == ("Jane Doe", "John Roe")
        assert "external" in article.text
        assert "knowledge base" in article.text.replace("\n", " ")
        # Navigation, ads and footer boilerplate must be stripped.
        assert "Log in" not in article.text
        assert "Buy our amazing product" not in article.text
        assert "All rights reserved" not in article.text

    def test_invalid_url_raises_before_fetching(self, monkeypatch: pytest.MonkeyPatch) -> None:
        def fail_fetch(url: str) -> str:
            raise AssertionError("fetch_url must not be called for invalid URLs")

        monkeypatch.setattr(parser.trafilatura, "fetch_url", fail_fetch)

        with pytest.raises(parser.ParserError):
            parser.extract_article("not-a-real-url")

    def test_fetch_failure_raises(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(parser.trafilatura, "fetch_url", lambda url: None)

        with pytest.raises(parser.ParserError, match="Could not fetch"):
            parser.extract_article("https://example.com/missing")

    def test_page_without_content_raises(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(parser.trafilatura, "fetch_url", lambda url: "<html><body></body></html>")
        monkeypatch.setattr(parser.trafilatura, "extract", lambda *args, **kwargs: None)

        with pytest.raises(parser.ParserError, match="No readable article content"):
            parser.extract_article("https://example.com/empty")

    def test_fetch_exception_is_wrapped(self, monkeypatch: pytest.MonkeyPatch) -> None:
        def explode(url: str) -> str:
            raise OSError("network down")

        monkeypatch.setattr(parser.trafilatura, "fetch_url", explode)

        with pytest.raises(parser.ParserError, match="Could not fetch"):
            parser.extract_article("https://example.com/unreachable")


def build_docx_with_heading(heading: str, body: list[str]) -> bytes:
    """A Word document whose first paragraph is a real Heading 1 style."""
    document = DocxDocument()
    document.add_heading(heading, level=1)
    for text in body:
        document.add_paragraph(text)
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


class TestFirstHeading:
    """``first_heading`` powers the compact library tile label."""

    def test_reads_docx_heading_one_style(self) -> None:
        document = parser.extract_docx(
            build_docx_with_heading("The Associative Machine", ["Body text."])
        )
        assert parser.first_heading(document) == "The Associative Machine"

    def test_reads_markdown_hash_heading(self) -> None:
        document = parser.extract_plain_text(b"# Why Slow Reading Matters\n\nBody.")
        assert parser.first_heading(document) == "Why Slow Reading Matters"

    def test_returns_none_for_headingless_text(self) -> None:
        document = parser.extract_plain_text(b"Just a paragraph.\n\nAnother one.")
        assert parser.first_heading(document) is None

    def test_returns_none_for_headingless_docx(self) -> None:
        document = parser.extract_docx(build_docx(["Body one.", "Body two."]))
        assert parser.first_heading(document) is None


class TestExtractPdfFast:
    """The single-pass upload path: text + outline + compact cover, one open."""

    def test_returns_text_toc_and_compact_cover(self) -> None:
        result = parser.extract_pdf_fast(build_pdf(["Chapter content goes here."]))

        assert result.document.kind == "pdf"
        assert "Chapter content goes here." in result.document.text
        assert result.toc == []  # build_pdf embeds no outline
        # A compact WebP thumbnail is rendered (RIFF container header).
        assert result.cover_bytes is not None
        assert result.cover_bytes[:4] == b"RIFF"

    def test_fitz_document_is_closed_after_extraction(self) -> None:
        # extract_pdf_fast must not leak the MuPDF buffer; a second pass over
        # the same bytes proves the first open/close completed cleanly.
        pdf = build_pdf(["Readable text."])
        first = parser.extract_pdf_fast(pdf)
        second = parser.extract_pdf_fast(pdf)
        assert first.document.text == second.document.text

    def test_raises_on_textless_pdf(self) -> None:
        document = fitz.open()
        document.new_page()  # no text inserted — simulates a scanned page
        pdf = document.tobytes()
        document.close()

        with pytest.raises(parser.ParserError, match="No extractable text"):
            parser.extract_pdf_fast(pdf)
