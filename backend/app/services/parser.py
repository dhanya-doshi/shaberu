"""Document parsing services.

Entry points power ingestion:

* :func:`extract_pdf` turns a PDF byte stream into page-indexed, cleaned text.
* :func:`extract_plain_text` handles ``.txt``/``.md`` sources.
* :func:`extract_docx` reads Word ``.docx`` documents.
* :func:`extract_article` turns a URL into a structured, boilerplate-free article.
"""

from __future__ import annotations

import gc
import io
import ipaddress
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

import fitz  # PyMuPDF
import trafilatura
from docx import Document as DocxDocument


class ParserError(ValueError):
    """Raised when an uploaded document or URL cannot be parsed."""


@dataclass(frozen=True)
class Page:
    """Cleaned text for a single document page."""

    number: int
    text: str

    def as_dict(self) -> dict[str, object]:
        return {"page": self.number, "text": self.text}


@dataclass(frozen=True)
class ParsedDocument:
    """A parsed document made of one or more pages."""

    kind: str
    pages: tuple[Page, ...]

    @property
    def page_count(self) -> int:
        return len(self.pages)

    @property
    def text(self) -> str:
        return "\n\n".join(page.text for page in self.pages if page.text)

    @property
    def char_count(self) -> int:
        return sum(len(page.text) for page in self.pages)


@dataclass(frozen=True)
class Article:
    """Clean article content scraped from the web."""

    url: str
    title: str
    authors: tuple[str, ...]
    text: str

    @property
    def char_count(self) -> int:
        return len(self.text)


_HYPHEN_BREAK = re.compile(r"(\w)-\n(\w)")
_TRAILING_WHITESPACE = re.compile(r"[ \t]+\n")
_MANY_BLANK_LINES = re.compile(r"\n{3,}")
_SENTENCE_END = re.compile(r"[.!?:;\"'”’)\]]$")
_AUTHOR_SPLIT = re.compile(r"\s*(?:;|,|\band\b|&)\s*")


def _normalise_whitespace(raw: str) -> str:
    text = raw.replace("\r\n", "\n").replace("\r", "\n")
    text = _HYPHEN_BREAK.sub(r"\1\2", text)
    text = _TRAILING_WHITESPACE.sub("\n", text)
    return text


def _merge_wrapped_lines(text: str) -> str:
    """Re-join soft-wrapped lines while preserving blank-line paragraph breaks."""
    merged: list[str] = []
    for line in text.split("\n"):
        stripped = line.strip()
        if not stripped:
            if merged and merged[-1] != "":
                merged.append("")
            continue
        if merged and merged[-1] and not _SENTENCE_END.search(merged[-1]) and stripped[:1].islower():
            merged[-1] = f"{merged[-1]} {stripped}"
        else:
            merged.append(stripped)
    return "\n".join(merged)


def clean_text(raw: str) -> str:
    """Return clean text with paragraph breaks preserved."""
    text = _normalise_whitespace(raw)
    text = _merge_wrapped_lines(text)
    text = _MANY_BLANK_LINES.sub("\n\n", text)
    return text.strip()


def _open_pdf(data: bytes) -> fitz.Document:
    if not data:
        raise ParserError("The uploaded PDF is empty.")
    try:
        document = fitz.open(stream=data, filetype="pdf")
    except Exception as exc:  # PyMuPDF raises a variety of exception types
        raise ParserError("The uploaded file is not a valid PDF.") from exc
    if document.needs_pass:
        document.close()
        raise ParserError("Password-protected PDFs are not supported.")
    if document.page_count == 0:
        document.close()
        raise ParserError("The PDF does not contain any pages.")
    return document


def extract_pdf(data: bytes) -> ParsedDocument:
    """Extract clean, page-indexed text from a PDF byte stream."""
    document = _open_pdf(data)
    try:
        pages = tuple(
            Page(number=index, text=clean_text(page.get_text("text") or ""))
            for index, page in enumerate(document, start=1)
        )
    finally:
        # Free the underlying MuPDF buffers before returning; large PDFs can
        # otherwise hold hundreds of MB alive until the next GC cycle.
        document.close()
        gc.collect()

    if not any(page.text for page in pages):
        raise ParserError("No extractable text found in the PDF (it may be scanned).")
    return ParsedDocument(kind="pdf", pages=pages)


def extract_pdf_toc(data: bytes) -> list[dict[str, object]]:
    """Return the embedded outline/bookmarks as ``{title, page, level}`` rows.

    PDFs without an outline (or with a malformed one) simply return an empty
    list: the reader then falls back to its page navigation controls.
    """
    document = _open_pdf(data)
    try:
        raw_toc = document.get_toc(simple=True) or []
    except Exception as exc:  # PyMuPDF has raised ValueError for corrupt outlines
        raise ParserError("Could not read the PDF table of contents.") from exc
    finally:
        document.close()
        gc.collect()

    entries: list[dict[str, object]] = []
    for row in raw_toc:
        if len(row) < 3:
            continue
        level, title, page = row[0], row[1], row[2]
        try:
            page_number = max(int(page), 1)
        except (TypeError, ValueError):
            page_number = 1
        try:
            outline_level = max(int(level), 1)
        except (TypeError, ValueError):
            outline_level = 1
        clean_title = str(title or "").strip() or f"Page {page_number}"
        entries.append(
            {"title": clean_title, "page": page_number, "level": outline_level}
        )
    return entries


def extract_plain_text(data: bytes) -> ParsedDocument:
    """Extract clean text from an uploaded UTF-8 text file."""
    try:
        decoded = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ParserError("The uploaded text file is not valid UTF-8.") from exc

    text = clean_text(decoded)
    if not text:
        raise ParserError("The uploaded text file is empty.")
    return ParsedDocument(kind="txt", pages=(Page(number=1, text=text),))


def extract_docx(data: bytes) -> ParsedDocument:
    """Extract clean text from a Word ``.docx`` document.

    Paragraphs and table cells are flattened into one page of readable text.
    Legacy binary ``.doc`` files are not ZIP archives and are rejected here.
    """
    if not data:
        raise ParserError("The uploaded document is empty.")
    try:
        document = DocxDocument(io.BytesIO(data))
    except Exception as exc:  # python-docx raises several zip/XML errors
        raise ParserError("The uploaded file is not a valid .docx document.") from exc

    blocks = [paragraph.text for paragraph in document.paragraphs if paragraph.text.strip()]
    for table in document.tables:
        for row in table.rows:
            cells = [cell.text.strip() for cell in row.cells if cell.text.strip()]
            if cells:
                blocks.append(" | ".join(cells))

    text = clean_text("\n\n".join(blocks))
    if not text:
        raise ParserError("No extractable text found in the document.")
    return ParsedDocument(kind="docx", pages=(Page(number=1, text=text),))


def normalise_url(url: str) -> str:
    """Validate an absolute HTTP(S) URL and reject local network targets."""
    candidate = (url or "").strip()
    if not candidate:
        raise ParserError("A URL is required.")
    if len(candidate) > 2048:
        raise ParserError("The URL is too long.")

    parsed = urlsplit(candidate)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ParserError("The URL must be an absolute http:// or https:// address.")

    hostname = (parsed.hostname or "").lower()
    if not hostname:
        raise ParserError("The URL must include a hostname.")
    if hostname == "localhost" or hostname.endswith((".localhost", ".local")):
        raise ParserError("Local network URLs are not allowed.")

    try:
        address = ipaddress.ip_address(hostname)
    except ValueError:
        pass
    else:
        if address.is_private or address.is_loopback or address.is_reserved or address.is_link_local:
            raise ParserError("Local network URLs are not allowed.")

    return candidate


def _split_authors(author: str | None) -> tuple[str, ...]:
    if not author:
        return ()
    authors = (part.strip() for part in _AUTHOR_SPLIT.split(author))
    seen: dict[str, str] = {}
    for name in authors:
        key = name.lower()
        if name and key not in seen:
            seen[key] = name
    return tuple(seen.values())


def extract_article(url: str) -> Article:
    """Fetch a URL and return its clean title, authors and body text."""
    safe_url = normalise_url(url)

    try:
        downloaded = trafilatura.fetch_url(safe_url)
    except Exception as exc:
        raise ParserError("Could not fetch the provided URL.") from exc
    if not downloaded:
        raise ParserError("Could not fetch the provided URL.")

    metadata = trafilatura.extract_metadata(downloaded)
    body = trafilatura.extract(
        downloaded,
        include_comments=False,
        include_tables=False,
        favor_precision=True,
        output_format="txt",
    )
    if not body or not body.strip():
        raise ParserError("No readable article content was found at the provided URL.")

    return Article(
        url=safe_url,
        title=(metadata.title or "").strip() if metadata else "",
        authors=_split_authors(metadata.author if metadata else None),
        text=clean_text(body),
    )
