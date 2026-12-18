"""Document parsing services.

Entry points power ingestion:

* :func:`extract_pdf` turns a PDF byte stream into page-indexed, cleaned text
  plus structured semantic blocks (headings, paragraphs, tables, headers,
  footers, footnotes, formulas, and citations).
* :func:`extract_plain_text` handles ``.txt``/``.md`` sources.
* :func:`extract_docx` reads Word ``.docx`` documents.
* :func:`extract_article` turns a URL into a structured, boilerplate-free article.
"""

from __future__ import annotations

import gc
import html
import io
import ipaddress
import logging
import re
from collections import Counter
from dataclasses import dataclass
from urllib.parse import urlsplit

import fitz  # PyMuPDF
import trafilatura
from docx import Document as DocxDocument

logger = logging.getLogger(__name__)


class ParserError(ValueError):
    """Raised when an uploaded document or URL cannot be parsed."""


BLOCK_TYPES = (
    "heading",
    "paragraph",
    "unordered_list",
    "ordered_list",
    "blockquote",
    "table",
    "header",
    "footer",
    "footnote",
    "formula",
    "citation",
)


def _clean_inline(value: str) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


_INLINE_CODE = re.compile(r"`([^`]+)`")
_INLINE_BOLD = re.compile(r"\*\*(.+?)\*\*|__(.+?)__")
_INLINE_ITALIC = re.compile(
    r"(?<![*_])\*(?!\s)([^*]+?)(?<!\s)\*(?![*_])|"
    r"(?<![\w_])_(?!\s)([^_]+?)(?<!\s)_(?![\w_])"
)


def render_inline_markup(text: str) -> str:
    """Escape text and render inline Markdown bold/italic/code as clean HTML."""
    rendered = html.escape(str(text or ""))
    rendered = _INLINE_CODE.sub(r"<code>\1</code>", rendered)
    rendered = _INLINE_BOLD.sub(
        lambda match: f"<strong>{match.group(1) or match.group(2)}</strong>",
        rendered,
    )
    rendered = _INLINE_ITALIC.sub(
        lambda match: f"<em>{match.group(1) or match.group(2)}</em>",
        rendered,
    )
    return rendered


def parse_markdown_inline(text: str) -> list[dict[str, object]]:
    """Split inline Markdown into ``{text, bold, italic, code}`` runs."""
    source = str(text or "")
    tokens: list[dict[str, object]] = []
    pattern = re.compile(
        r"`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|"
        r"(?<![*_])\*(?!\s)([^*]+?)(?<!\s)\*(?![*_])|"
        r"(?<![\w_])_(?!\s)([^_]+?)(?<!\s)_(?![\w_])"
    )
    cursor = 0
    for match in pattern.finditer(source):
        if match.start() > cursor:
            tokens.append(
                {"text": source[cursor : match.start()], "bold": False, "italic": False, "code": False}
            )
        if match.group(1) is not None:
            tokens.append({"text": match.group(1), "bold": False, "italic": False, "code": True})
        elif match.group(2) is not None or match.group(3) is not None:
            inner = match.group(2) if match.group(2) is not None else match.group(3)
            tokens.append({"text": inner or "", "bold": True, "italic": False, "code": False})
        else:
            inner = match.group(4) if match.group(4) is not None else match.group(5)
            tokens.append({"text": inner or "", "bold": False, "italic": True, "code": False})
        cursor = match.end()
    if cursor < len(source):
        tokens.append({"text": source[cursor:], "bold": False, "italic": False, "code": False})
    return tokens


def strip_markdown_for_speech(text: str) -> str:
    """Remove Markdown syntax while keeping the spoken words intact."""
    plain = str(text or "")
    plain = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", plain)
    plain = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", plain)
    plain = re.sub(r"`{1,3}([^`]*)`{1,3}", r"\1", plain)
    plain = re.sub(r"\*\*(.+?)\*\*|__(.+?)__", lambda m: m.group(1) or m.group(2), plain)
    plain = re.sub(r"(?<!\*)\*(?!\s)([^*]+?)(?<!\s)\*(?!\*)", r"\1", plain)
    plain = re.sub(r"~~(.+?)~~", r"\1", plain)
    plain = re.sub(r"^\s{0,3}#{1,6}\s+", "", plain, flags=re.MULTILINE)
    plain = re.sub(r"^\s{0,3}>\s?", "", plain, flags=re.MULTILINE)
    plain = re.sub(r"^\s{0,3}(?:[-*+]|\d+[.)])\s+", "", plain, flags=re.MULTILINE)
    plain = re.sub(
        r"^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)+\|?[ \t]*$",
        " ",
        plain,
        flags=re.MULTILINE,
    )
    plain = re.sub(r"\|", " ", plain)
    plain = re.sub(r"\s+", " ", plain)
    return plain.strip()


def _table_html(rows: tuple[tuple[str, ...], ...]) -> str:
    if not rows:
        return ""
    width = max(len(row) for row in rows)
    normalized = [
        tuple(list(row) + [""] * (width - len(row))) for row in rows
    ]
    head = normalized[0]
    body = normalized[1:]
    header_cells = "".join(
        f"<th>{html.escape(cell)}</th>" for cell in head
    )
    body_rows = "".join(
        "<tr>"
        + "".join(f"<td>{html.escape(cell)}</td>" for cell in row)
        + "</tr>"
        for row in body
    )
    return (
        '<div class="semantic-table-wrap"><table class="semantic-table">'
        f"<thead><tr>{header_cells}</tr></thead>"
        f"<tbody>{body_rows}</tbody></table></div>"
    )


def _table_markdown(rows: tuple[tuple[str, ...], ...]) -> str:
    if not rows:
        return ""
    width = max(len(row) for row in rows)
    normalized = [
        [cell.replace("|", "\\|") for cell in row]
        + [""] * (width - len(row))
        for row in rows
    ]
    lines = [
        "| " + " | ".join(normalized[0]) + " |",
        "| " + " | ".join(["---"] * width) + " |",
    ]
    for row in normalized[1:]:
        lines.append("| " + " | ".join(row) + " |")
    return "\n".join(lines)


_LIST_MARKER = re.compile(r"^\s*(?:[-*+]\s+|\d+[.)]\s+)")
_QUOTE_PREFIX = re.compile(r"^\s*>\s?", re.MULTILINE)


def _list_items(text: str) -> list[str]:
    items: list[str] = []
    for line in str(text or "").split("\n"):
        item = _LIST_MARKER.sub("", line).strip()
        if item:
            items.append(item)
    return items


def _block_html(block_type: str, text: str, level: int = 0, rows: tuple[tuple[str, ...], ...] = ()) -> str:
    escaped = html.escape(text).replace("\n", "<br />")
    inline = render_inline_markup(text).replace("\n", "<br />")
    if block_type == "heading":
        tag = f"h{min(max(level or 1, 1), 3)}"
        return f'<{tag} class="semantic-heading semantic-heading-{min(max(level or 1, 1), 3)}">{inline}</{tag}>'
    if block_type == "table":
        return _table_html(rows)
    if block_type == "unordered_list":
        items = "".join(f"<li>{render_inline_markup(item)}</li>" for item in _list_items(text))
        return f'<ul class="semantic-list semantic-unordered-list">{items}</ul>'
    if block_type == "ordered_list":
        items = "".join(f"<li>{render_inline_markup(item)}</li>" for item in _list_items(text))
        return f'<ol class="semantic-list semantic-ordered-list">{items}</ol>'
    if block_type == "blockquote":
        quote = render_inline_markup(_QUOTE_PREFIX.sub("", text)).replace("\n", "<br />")
        return f'<blockquote class="semantic-blockquote">{quote}</blockquote>'
    if block_type == "header":
        return f'<header class="semantic-header">{inline}</header>'
    if block_type == "footer":
        return f'<footer class="semantic-footer">{inline}</footer>'
    if block_type == "footnote":
        return f'<aside class="semantic-footnote">{inline}</aside>'
    if block_type == "formula":
        return f'<div class="semantic-formula"><code>{escaped}</code></div>'
    if block_type == "citation":
        return f'<blockquote class="semantic-citation">{inline}</blockquote>'
    return f"<p>{inline}</p>"


def _block_markdown(block_type: str, text: str, level: int = 0, rows: tuple[tuple[str, ...], ...] = ()) -> str:
    if block_type == "heading":
        return f"{'#' * min(max(level or 1, 1), 3)} {text}"
    if block_type == "table":
        return _table_markdown(rows)
    if block_type == "unordered_list":
        return "\n".join(f"- {item}" for item in _list_items(text))
    if block_type == "ordered_list":
        return "\n".join(f"{index}. {item}" for index, item in enumerate(_list_items(text), start=1))
    if block_type == "blockquote":
        body = _QUOTE_PREFIX.sub("", text)
        return f"> {body}".replace("\n", "\n> ")
    if block_type in {"header", "footer", "footnote"}:
        return f"> {text}".replace("\n", "\n> ")
    if block_type == "formula":
        return f"$$\n{text}\n$$"
    if block_type == "citation":
        return f"> {text}".replace("\n", "\n> ")
    return text


@dataclass(frozen=True)
class SemanticBlock:
    """A structured unit of a page with clean HTML and Markdown."""

    block_type: str
    text: str
    level: int = 0
    rows: tuple[tuple[str, ...], ...] = ()
    html: str = ""
    markdown: str = ""
    source: str = "deterministic"

    def as_dict(self) -> dict[str, object]:
        data: dict[str, object] = {
            "block_type": self.block_type,
            "text": self.text,
            "html": self.html,
            "markdown": self.markdown,
            "source": self.source,
        }
        if self.block_type == "heading" and self.level:
            data["level"] = self.level
        if self.rows:
            data["rows"] = [list(row) for row in self.rows]
        return data


def make_block(
    block_type: str,
    text: str = "",
    *,
    level: int = 0,
    rows: list[list[str]] | tuple[tuple[str, ...], ...] | None = None,
    source: str = "deterministic",
) -> SemanticBlock:
    """Normalize a semantic block and pre-compute its HTML/Markdown."""
    normalized_type = block_type if block_type in BLOCK_TYPES else "paragraph"
    normalized_rows: tuple[tuple[str, ...], ...] = ()
    if normalized_type == "table" and rows:
        raw_rows = [tuple(_clean_inline(cell) for cell in row) for row in rows]
        raw_rows = [row for row in raw_rows if any(row)]
        if raw_rows:
            width = max(len(row) for row in raw_rows)
            normalized_rows = tuple(
                tuple(list(row) + [""] * (width - len(row))) for row in raw_rows
            )
    if normalized_type == "table" and normalized_rows:
        normalized_text = "\n".join(
            " | ".join(cell for cell in row) for row in normalized_rows
        )
    else:
        normalized_text = str(text or "").strip()
    normalized_level = max(int(level or 0), 0) if normalized_type == "heading" else 0
    if normalized_type == "heading" and normalized_level == 0:
        normalized_level = 1
    return SemanticBlock(
        block_type=normalized_type,
        text=normalized_text,
        level=normalized_level,
        rows=normalized_rows,
        html=_block_html(
            normalized_type,
            normalized_text,
            normalized_level,
            normalized_rows,
        ),
        markdown=_block_markdown(
            normalized_type,
            normalized_text,
            normalized_level,
            normalized_rows,
        ),
        source=source,
    )


def render_blocks_html(blocks: tuple[SemanticBlock, ...] | list[SemanticBlock]) -> str:
    return "\n".join(block.html for block in blocks if block.html)


def render_blocks_markdown(blocks: tuple[SemanticBlock, ...] | list[SemanticBlock]) -> str:
    return "\n\n".join(block.markdown for block in blocks if block.markdown)


def build_page(number: int, blocks: list[SemanticBlock] | tuple[SemanticBlock, ...]) -> Page:
    normalized = tuple(
        block for block in blocks if block.text.strip() or block.rows
    )
    text = "\n\n".join(block.text for block in normalized if block.text.strip())
    return Page(
        number=number,
        text=text,
        blocks=normalized,
        clean_html=render_blocks_html(normalized),
        markdown=render_blocks_markdown(normalized),
    )


@dataclass(frozen=True)
class Page:
    """Cleaned text and semantic blocks for a single document page."""

    number: int
    text: str
    blocks: tuple[SemanticBlock, ...] = ()
    clean_html: str = ""
    markdown: str = ""

    def as_dict(self) -> dict[str, object]:
        data: dict[str, object] = {
            "page": self.number,
            "text": self.text,
        }
        if self.blocks:
            data["blocks"] = [block.as_dict() for block in self.blocks]
        if self.clean_html:
            data["clean_html"] = self.clean_html
        if self.markdown:
            data["markdown"] = self.markdown
        return data


@dataclass(frozen=True)
class ParsedDocument:
    """A parsed document made of one or more pages."""

    kind: str
    pages: tuple[Page, ...]
    format_mode: str = "classic"

    @property
    def page_count(self) -> int:
        return len(self.pages)

    @property
    def text(self) -> str:
        return "\n\n".join(page.text for page in self.pages if page.text)

    @property
    def char_count(self) -> int:
        return sum(len(page.text) for page in self.pages)

    def with_pages(self, pages: tuple[Page, ...], *, format_mode: str | None = None) -> ParsedDocument:
        return ParsedDocument(
            kind=self.kind,
            pages=pages,
            format_mode=format_mode or self.format_mode,
        )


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

_PAGE_NUMBER_PATTERN = re.compile(
    r"^(?:(?:page|p\.?)\s*)?\d{1,4}(?:\s*(?:of|/)\s*\d{1,4})?\.?$",
    re.IGNORECASE,
)
_MARKDOWN_HEADING = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_SETEXT_UNDERLINE = re.compile(r"^\s*(=+|-+)\s*$")
_UNORDERED_LIST_LINE = re.compile(r"^\s{0,3}[-*+]\s+(.+)$")
_ORDERED_LIST_LINE = re.compile(r"^\s{0,3}\d{1,4}[.)]\s+(.+)$")
_BLOCKQUOTE_LINE = re.compile(r"^\s{0,3}>\s?(.*)$")
_PIPE_SEPARATOR = re.compile(
    r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$"
)
_FOOTNOTE_DEFINITION = re.compile(r"^\s*\[\^([^\]]+)\]\s*:\s*(.+)$")
_FOOTNOTE_SYMBOL = re.compile(r"^\s*([*†‡§])\s+(.+)$")
_BRACKET_NOTE = re.compile(
    r"^\s*[\[(]\s*(?:note|nb|see(?: also)?|editor'?s note)\b.*?[\])]\s*$",
    re.IGNORECASE,
)
_CITATION_BLOCK = re.compile(r"^\s*\[\d{1,3}\]\s+\S")
_CITATION_DOI = re.compile(r"^\s*(?:doi:|https?://(?:dx\.)?doi\.org/)\S+", re.IGNORECASE)
_FORMULA_LINE = re.compile(
    r"(?:\$[^$]+\$|\\\(.+\\\)|\\\[.+\\\]|"
    r"^[A-Za-z0-9_^()\s]+\s*=\s*[^=]+$|"
    r"^[A-Za-z]\w*\s*[+\-*/^]\s*\w+\s*=)"
)
_MATH_SYMBOLS = set("+=^∑∫√≤≥≠→∞∂∆πθαβγλμσφ")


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


def _is_bold_span(span: dict[str, object]) -> bool:
    try:
        flags = int(span.get("flags") or 0)
    except (TypeError, ValueError):
        flags = 0
    font = str(span.get("font") or "").lower()
    return bool(flags & 16) or any(
        token in font
        for token in ("bold", "black", "heavy", "semibold", "demi", "title")
    )


def _is_italic_span(span: dict[str, object]) -> bool:
    try:
        flags = int(span.get("flags") or 0)
    except (TypeError, ValueError):
        flags = 0
    font = str(span.get("font") or "").lower()
    return bool(flags & 2) or "italic" in font or "oblique" in font


def _mark_span_text(text: str, bold: bool, italic: bool) -> str:
    if not (bold or italic) or not text.strip():
        return text
    leading = text[: len(text) - len(text.lstrip())]
    trailing = text[len(text.rstrip()) :]
    core = text.strip()
    if bold:
        core = f"**{core}**"
    if italic:
        core = f"*{core}*"
    return f"{leading}{core}{trailing}"


def _strip_pdf_list_marker(text: str) -> str:
    return re.sub(
        r"^\s*(?:[•◦▪‣·●]\s*|[-*+]\s+|\d{1,4}[.)]\s+)",
        "",
        str(text or "").strip(),
    ).strip()


def _strip_pdf_quote_prefix(text: str) -> str:
    return re.sub(r"^\s*(?:>\s?)+", "", str(text or "").strip()).strip()


def _join_pdf_lines(lines: list[str]) -> str:
    merged = ""
    for line in lines:
        clean = _clean_inline(line)
        if not clean:
            continue
        if not merged:
            merged = clean
        elif (
            merged.endswith("-")
            and len(merged) > 1
            and merged[-2].isalpha()
            and clean[:1].islower()
        ):
            merged = f"{merged[:-1]}{clean}"
        else:
            merged = f"{merged} {clean}"
    return re.sub(r"\s+", " ", merged).strip()


def _looks_like_formula(text: str) -> bool:
    stripped = str(text or "").strip()
    if not stripped or len(stripped) > 160:
        return False
    if stripped.startswith(("=", "$$")) or stripped.endswith("$$"):
        return False
    if _FORMULA_LINE.search(stripped):
        return True
    letters = [char for char in stripped if char.isalpha()]
    symbols = [char for char in stripped if char in _MATH_SYMBOLS]
    return bool(symbols) and len(symbols) >= 2 and len(letters) <= len(symbols) * 2


def _looks_like_heading(
    text: str,
    size: float,
    bold: bool,
    body_size: float,
) -> tuple[bool, int]:
    stripped = _clean_inline(text)
    if not stripped or len(stripped) > 180:
        return False, 0
    words = stripped.split()
    if len(words) > 24:
        return False, 0
    numbered = bool(
        re.match(
            r"^(?:chapter|section|part|appendix|book|unit)\b|^\d+(?:\.\d+)*\s+\S",
            stripped,
            re.IGNORECASE,
        )
    )
    all_caps = (
        len(stripped) >= 3
        and stripped.upper() == stripped
        and any(char.isalpha() for char in stripped)
        and len(words) <= 10
    )
    if size >= body_size * 1.18 and size >= 11.5:
        level = 1 if size >= body_size * 1.6 else 2
        if size >= body_size * 1.35 and numbered:
            level = 1
        return True, level
    if (
        bold
        and size >= body_size * 1.05
        and len(stripped) <= 120
        and (not stripped.endswith((".", ",", ";", ":")) or numbered)
    ):
        return True, 2
    if numbered and len(stripped) <= 100 and not stripped.endswith("."):
        return True, 2
    if all_caps and len(stripped) <= 80:
        return True, 2
    return False, 0


def _pdf_tables(page: fitz.Page) -> list[tuple[tuple[float, float, float, float], SemanticBlock]]:
    tables: list[tuple[tuple[float, float, float, float], SemanticBlock]] = []
    try:
        finder = page.find_tables()
        raw_tables = list(getattr(finder, "tables", []) or [])
    except Exception:  # noqa: BLE001
        return tables
    for table in raw_tables:
        try:
            extracted = table.extract() or []
        except Exception:  # noqa: BLE001, S112
            continue
        rows: list[list[str]] = []
        for row in extracted:
            cells = [_clean_inline(str(cell or "")) for cell in row]
            while cells and not cells[-1]:
                cells.pop()
            if any(cells):
                rows.append(cells)
        if not rows:
            continue
        width = max(len(row) for row in rows)
        if width < 2 and len(rows) < 2:
            continue
        bbox = tuple(float(value) for value in (getattr(table, "bbox", (0, 0, 0, 0)) or (0, 0, 0, 0)))
        if len(bbox) != 4:
            bbox = (0.0, 0.0, 0.0, 0.0)
        tables.append((bbox, make_block("table", rows=rows)))
    return tables


def _overlaps_table(
    bbox: tuple[float, float, float, float],
    tables: list[tuple[tuple[float, float, float, float], SemanticBlock]],
) -> bool:
    x0, y0, x1, y1 = bbox
    for (tx0, ty0, tx1, ty1), _ in tables:
        if tx1 <= tx0 or ty1 <= ty0:
            continue
        center_x = (x0 + x1) / 2
        center_y = (y0 + y1) / 2
        if tx0 <= center_x <= tx1 and ty0 <= center_y <= ty1:
            return True
        overlap_w = max(0.0, min(x1, tx1) - max(x0, tx0))
        overlap_h = max(0.0, min(y1, ty1) - max(y0, ty0))
        area = max((x1 - x0) * (y1 - y0), 1.0)
        if overlap_w * overlap_h / area >= 0.5:
            return True
    return False


def _classify_pdf_text(
    text: str,
    *,
    max_size: float,
    bold: bool,
    body_size: float,
    in_top_margin: bool,
    in_bottom_margin: bool,
) -> tuple[str, int]:
    stripped = _clean_inline(text)
    if not stripped:
        return "paragraph", 0
    if in_top_margin and len(stripped) <= 160:
        return "header", 0
    if (
        _FOOTNOTE_DEFINITION.match(stripped)
        or _FOOTNOTE_SYMBOL.match(stripped)
        or _BRACKET_NOTE.match(stripped)
        or (in_bottom_margin and max_size < body_size * 0.88 and len(stripped) <= 400)
    ):
        return "footnote", 0
    if in_bottom_margin or _PAGE_NUMBER_PATTERN.match(stripped):
        return "footer", 0
    if _looks_like_formula(stripped):
        return "formula", 0
    if _CITATION_BLOCK.match(stripped) or _CITATION_DOI.match(stripped):
        return "citation", 0
    if re.match(r"^\s*(?:>\s?)+", stripped):
        return "blockquote", 0
    is_heading, level = _looks_like_heading(stripped, max_size, bold, body_size)
    if is_heading:
        return "heading", level
    if re.match(r"^\s*[•◦▪‣·●]\s*\S|^\s*[-*+]\s+\S", stripped):
        return "unordered_list", 0
    if re.match(r"^\s*\d{1,4}[.)]\s+\S", stripped):
        return "ordered_list", 0
    return "paragraph", 0


def _extract_pdf_page_blocks(page: fitz.Page) -> list[tuple[float, SemanticBlock]]:
    rect = page.rect
    page_height = float(rect.height or 1)
    top_zone = page_height * 0.075
    bottom_zone = page_height * 0.925
    tables = _pdf_tables(page)
    entries: list[tuple[float, SemanticBlock]] = [
        (bbox[1], block) for bbox, block in tables
    ]

    try:
        page_data = page.get_text("dict")
    except Exception:  # noqa: BLE001
        page_data = {"blocks": []}

    raw_blocks: list[tuple[tuple[float, float, float, float], list[dict[str, object]]]] = []
    sizes: list[tuple[float, int]] = []
    for block in page_data.get("blocks") or []:
        if block.get("type") != 0:
            continue
        lines = list(block.get("lines") or [])
        if not lines:
            continue
        bbox_raw = block.get("bbox") or (0, 0, 0, 0)
        bbox = (
            float(bbox_raw[0]),
            float(bbox_raw[1]),
            float(bbox_raw[2]),
            float(bbox_raw[3]),
        )
        if _overlaps_table(bbox, tables):
            continue
        raw_blocks.append((bbox, lines))
        for line in lines:
            for span in line.get("spans") or []:
                text = str(span.get("text") or "")
                if text.strip():
                    try:
                        size = float(span.get("size") or 0)
                    except (TypeError, ValueError):
                        size = 0.0
                    sizes.append((size, max(len(text.strip()), 1)))

    if sizes:
        weighted = sorted(sizes, key=lambda item: item[0])
        total = sum(weight for _, weight in weighted)
        running = 0
        body_size = weighted[0][0] or 11.0
        for size, weight in weighted:
            running += weight
            if running >= total / 2:
                body_size = size or 11.0
                break
    else:
        body_size = 11.0

    raw_blocks.sort(key=lambda item: (item[0][1], item[0][0]))
    for bbox, lines in raw_blocks:
        line_texts: list[str] = []
        marked_texts: list[str] = []
        max_size = 0.0
        bold = False
        for line in lines:
            span_texts: list[str] = []
            marked_spans: list[str] = []
            for span in line.get("spans") or []:
                text = str(span.get("text") or "")
                if not text:
                    continue
                span_texts.append(text)
                marked_spans.append(
                    _mark_span_text(
                        text,
                        _is_bold_span(span),
                        _is_italic_span(span),
                    )
                )
                try:
                    size = float(span.get("size") or 0)
                except (TypeError, ValueError):
                    size = 0.0
                if text.strip():
                    max_size = max(max_size, size)
                    if _is_bold_span(span):
                        bold = True
            joined = _clean_inline("".join(span_texts))
            if joined:
                line_texts.append(joined)
                marked_texts.append(_clean_inline("".join(marked_spans)))
        if not line_texts:
            continue
        merged = _join_pdf_lines(line_texts)
        if not merged:
            continue
        in_top = bbox[3] <= top_zone
        in_bottom = bbox[1] >= bottom_zone
        block_type, level = _classify_pdf_text(
            merged,
            max_size=max_size or body_size,
            bold=bold,
            body_size=body_size,
            in_top_margin=in_top,
            in_bottom_margin=in_bottom,
        )
        has_inline_markup = any(
            marked != plain
            for marked, plain in zip(marked_texts, line_texts)
        )
        block_text = (
            _join_pdf_lines(marked_texts) if has_inline_markup else merged
        )
        if block_type == "heading":
            block_text = re.sub(r"\s+", " ", block_text).strip()
        elif block_type in {"unordered_list", "ordered_list"}:
            block_text = _strip_pdf_list_marker(block_text)
        elif block_type == "blockquote":
            block_text = _strip_pdf_quote_prefix(block_text)
        block = make_block(block_type, block_text, level=level)
        entries.append((bbox[1], block))

    entries.sort(key=lambda item: item[0])
    return entries


def _mark_repeated_margins(pages_entries: list[list[tuple[float, SemanticBlock]]]) -> list[list[SemanticBlock]]:
    """Ensure repeated short running lines are tagged as headers/footers."""
    counts: Counter[str] = Counter()
    for entries in pages_entries:
        seen: set[str] = set()
        for _, block in entries:
            if block.block_type in {"header", "footer", "paragraph"} and len(block.text) <= 100:
                key = _clean_inline(block.text).lower()
                if key and key not in seen:
                    seen.add(key)
                    counts[key] += 1
    repeated = {key for key, count in counts.items() if count >= 2 and key}

    result: list[list[SemanticBlock]] = []
    for entries in pages_entries:
        blocks: list[SemanticBlock] = []
        for index, (_, block) in enumerate(entries):
            key = _clean_inline(block.text).lower()
            if (
                block.block_type == "paragraph"
                and key in repeated
                and len(block.text) <= 100
                and (index == 0 or index == len(entries) - 1)
            ):
                block = make_block("header" if index == 0 else "footer", block.text)
            blocks.append(block)
        result.append(blocks)
    return result


def extract_pdf(data: bytes) -> ParsedDocument:
    """Extract clean, page-indexed text and semantic blocks from a PDF."""
    document = _open_pdf(data)
    try:
        pages_entries: list[list[tuple[float, SemanticBlock]]] = []
        for page in document:
            pages_entries.append(_extract_pdf_page_blocks(page))
        blocks_per_page = _mark_repeated_margins(pages_entries)
        pages = tuple(
            build_page(index, blocks)
            for index, blocks in enumerate(blocks_per_page, start=1)
        )
    finally:
        # Free the underlying MuPDF buffers before returning; large PDFs can
        # otherwise hold hundreds of MB alive until the next GC cycle.
        document.close()
        gc.collect()

    if not any(page.text for page in pages):
        # Fallback for PDFs whose dict extraction is empty but plain text works.
        document = _open_pdf(data)
        try:
            fallback_pages: list[Page] = []
            for index, page in enumerate(document, start=1):
                raw = clean_text(page.get_text("text") or "")
                if not raw:
                    continue
                blocks = [
                    make_block("paragraph", part)
                    for part in re.split(r"\n\s*\n", raw)
                    if part.strip()
                ]
                fallback_pages.append(build_page(index, blocks))
            pages = tuple(fallback_pages)
        finally:
            document.close()
            gc.collect()

    if not any(page.text for page in pages):
        raise ParserError("No extractable text found in the PDF (it may be scanned).")
    return ParsedDocument(kind="pdf", pages=pages)


def _render_page_cover(
    page: fitz.Page,
    *,
    max_width: int,
    max_bytes: int,
    quality: int,
) -> bytes:
    """Render one already-open PDF page as a compact WebP cover.

    The image is scaled to at most ``max_width`` pixels wide and re-encoded at
    ``quality`` (then progressively lower WebP qualities) until it fits inside
    ``max_bytes``.
    """
    from PIL import Image

    width = max(float(page.rect.width or 1.0), 1.0)
    zoom = min(max_width / width, 2.0)
    pixmap = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
    image = Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples)

    if image.width > max_width:
        ratio = max_width / image.width
        image = image.resize(
            (max_width, max(1, round(image.height * ratio))),
            Image.Resampling.LANCZOS,
        )

    encoded = b""
    for step in dict.fromkeys((quality, 60, 48, 36, 24)):
        buffer = io.BytesIO()
        try:
            image.save(buffer, format="WEBP", quality=step, method=6)
        except Exception as exc:
            raise ParserError("Could not encode the PDF cover image.") from exc
        encoded = buffer.getvalue()
        if len(encoded) <= max_bytes:
            break
    return encoded


def render_pdf_cover(
    data: bytes,
    *,
    max_width: int = 480,
    max_bytes: int = 60_000,
    quality: int = 72,
) -> bytes:
    """Render the first PDF page as a compressed WebP cover thumbnail.

    Raises :class:`ParserError` when the uploaded bytes are not a readable PDF.
    """
    document = _open_pdf(data)
    try:
        page = document.load_page(0)
        try:
            return _render_page_cover(
                page,
                max_width=max_width,
                max_bytes=max_bytes,
                quality=quality,
            )
        except ParserError:
            raise
        except Exception as exc:
            raise ParserError("Could not render the PDF cover page.") from exc
    finally:
        document.close()
        gc.collect()


def _toc_entries(document: fitz.Document) -> list[dict[str, object]]:
    """Normalize an open document's raw outline into ``{title, page, level}``."""
    raw_toc = document.get_toc(simple=True) or []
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


def extract_pdf_toc(data: bytes) -> list[dict[str, object]]:
    """Return the embedded outline/bookmarks as ``{title, page, level}`` rows.

    PDFs without an outline (or with a malformed one) simply return an empty
    list: the reader then falls back to its page navigation controls.
    """
    document = _open_pdf(data)
    try:
        try:
            return _toc_entries(document)
        except Exception as exc:  # PyMuPDF has raised ValueError for corrupt outlines
            raise ParserError("Could not read the PDF table of contents.") from exc
    finally:
        document.close()
        gc.collect()


@dataclass(frozen=True)
class PdfFastExtraction:
    """Single-pass PDF ingestion result for the upload endpoint."""

    document: ParsedDocument
    toc: list[dict[str, object]]
    cover_bytes: bytes | None


def extract_pdf_fast(
    data: bytes,
    *,
    cover_max_width: int = 320,
    cover_quality: int = 68,
    cover_max_bytes: int = 40_000,
) -> PdfFastExtraction:
    """Fast single-pass PDF extraction for the upload endpoint.

    One PyMuPDF open produces everything the reader needs *now*: raw page
    text (no per-span font analysis and no table detection — the rich semantic
    pass runs later in a background task), the embedded outline, and a compact
    page-1 WebP cover (320px / quality 68 by default). Keeping this quick is
    what makes uploads feel instant on Render's 0.1-CPU free tier.

    The fitz document is closed — and its buffers freed — before returning so
    peak memory stays well under the 512 MB ceiling.
    """
    document = _open_pdf(data)
    try:
        pages: list[Page] = []
        for index, page in enumerate(document, start=1):
            raw = clean_text(page.get_text("text") or "")
            blocks = (
                [
                    make_block("paragraph", part)
                    for part in re.split(r"\n\s*\n", raw)
                    if part.strip()
                ]
                if raw
                else []
            )
            pages.append(build_page(index, blocks))

        try:
            toc = _toc_entries(document)
        except Exception as exc:  # noqa: BLE001 - a corrupt outline never blocks text
            logger.warning("Could not read the outline during fast extraction: %s", exc)
            toc = []

        cover_bytes: bytes | None = None
        try:
            cover_bytes = _render_page_cover(
                document.load_page(0),
                max_width=cover_max_width,
                max_bytes=cover_max_bytes,
                quality=cover_quality,
            )
        except Exception as exc:  # noqa: BLE001 - a missing cover never blocks ingest
            logger.warning("Could not render the fast cover: %s", exc)
            cover_bytes = None
    finally:
        document.close()
        gc.collect()

    if not any(page.text for page in pages):
        raise ParserError("No extractable text found in the PDF (it may be scanned).")
    return PdfFastExtraction(
        document=ParsedDocument(kind="pdf", pages=tuple(pages)),
        toc=toc,
        cover_bytes=cover_bytes,
    )


def first_heading(document: ParsedDocument) -> str | None:
    """Return the first heading block's cleaned text, if any.

    DOCX ``Heading 1`` styles and Markdown ``#`` headings both surface as
    ``heading`` blocks. Callers fall back to the filename/title when this is
    ``None`` (plain text, PDF fast extractions, heading-less documents).
    """
    for page in document.pages:
        for block in page.blocks:
            if block.block_type == "heading":
                text = _clean_inline(block.text)
                if text:
                    return text
    return None


def _parse_pipe_row(line: str) -> list[str]:
    stripped = line.strip()
    stripped = stripped.removeprefix("|")
    stripped = stripped.removesuffix("|")
    return [cell.strip() for cell in stripped.split("|")]


def _is_pipe_table_start(lines: list[str], index: int) -> bool:
    line = lines[index]
    if line.count("|") < 1 or not line.strip():
        return False
    if index + 1 < len(lines):
        next_line = lines[index + 1]
        if _PIPE_SEPARATOR.match(next_line):
            return True
        if next_line.count("|") >= 1 and not next_line.strip().startswith(("#", "-", "*")):
            return len(_parse_pipe_row(line)) >= 2 and len(_parse_pipe_row(next_line)) >= 2
    return False


def _is_tab_table_start(lines: list[str], index: int) -> bool:
    line = lines[index]
    if "\t" not in line:
        return False
    if index + 1 >= len(lines) or "\t" not in lines[index + 1]:
        return False
    return len([cell for cell in line.split("\t") if cell.strip()]) >= 2


def _consume_table(lines: list[str], index: int) -> tuple[list[list[str]], int] | None:
    if _is_pipe_table_start(lines, index):
        rows: list[list[str]] = []
        cursor = index
        while cursor < len(lines):
            line = lines[cursor]
            if not line.strip():
                break
            if _PIPE_SEPARATOR.match(line):
                cursor += 1
                continue
            if line.count("|") < 1:
                break
            cells = _parse_pipe_row(line)
            if len(cells) < 2:
                break
            rows.append(cells)
            cursor += 1
        if rows:
            return rows, cursor
    if _is_tab_table_start(lines, index):
        rows = []
        cursor = index
        while cursor < len(lines) and "\t" in lines[cursor]:
            cells = [cell.strip() for cell in lines[cursor].split("\t")]
            while cells and not cells[-1]:
                cells.pop()
            if len([cell for cell in cells if cell]) >= 2:
                rows.append(cells)
            cursor += 1
        if rows:
            return rows, cursor
    return None


def _consume_formula(lines: list[str], index: int) -> tuple[str, int] | None:
    stripped = lines[index].strip()
    if stripped.startswith("$$"):
        if len(stripped) > 2 and stripped.endswith("$$"):
            inner = stripped[2:-2].strip()
            return inner or stripped, index + 1
        parts = [stripped[2:]]
        cursor = index + 1
        while cursor < len(lines):
            line = lines[cursor].strip()
            if line.endswith("$$"):
                closing = line[:-2].strip()
                if closing:
                    parts.append(closing)
                cursor += 1
                break
            parts.append(lines[cursor])
            cursor += 1
        return "\n".join(part for part in parts if part.strip()).strip(), cursor
    if stripped.startswith("\\[") and (stripped.endswith("\\]") or len(stripped) > 2):
        if stripped.endswith("\\]"):
            return stripped[2:-2].strip(), index + 1
        parts = [stripped[2:]]
        cursor = index + 1
        while cursor < len(lines):
            line = lines[cursor].strip()
            if line.endswith("\\]"):
                closing = line[:-2].strip()
                if closing:
                    parts.append(closing)
                cursor += 1
                break
            parts.append(lines[cursor])
            cursor += 1
        return "\n".join(part for part in parts if part.strip()).strip(), cursor
    if (
        (stripped.startswith("$") and stripped.endswith("$") and len(stripped) > 2)
        or (stripped.startswith("\\(") and stripped.endswith("\\)"))
        or _looks_like_formula(stripped)
    ):
        inner = stripped
        if stripped.startswith("$") and stripped.endswith("$"):
            inner = stripped[1:-1].strip()
        elif stripped.startswith("\\(") and stripped.endswith("\\)"):
            inner = stripped[2:-2].strip()
        return inner, index + 1
    return None


def extract_paste_text(raw: str) -> ParsedDocument:
    """Parse pasted/plain text into structured semantic blocks and formatting."""
    text = raw.replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")
    blocks: list[SemanticBlock] = []
    paragraph_lines: list[str] = []

    def flush_paragraph() -> None:
        if not paragraph_lines:
            return
        cleaned = clean_text("\n".join(paragraph_lines))
        paragraph_lines.clear()
        if cleaned:
            blocks.append(make_block("paragraph", cleaned))

    index = 0
    total = len(lines)
    while index < total:
        line = lines[index]
        stripped = line.strip()
        if not stripped:
            flush_paragraph()
            index += 1
            continue

        md_heading = _MARKDOWN_HEADING.match(stripped)
        if md_heading:
            flush_paragraph()
            level = min(len(md_heading.group(1)), 3)
            blocks.append(
                make_block("heading", md_heading.group(2).strip(), level=level)
            )
            index += 1
            continue

        if index + 1 < total and _SETEXT_UNDERLINE.match(lines[index + 1]) and stripped:
            underline = lines[index + 1].strip()
            if not _MARKDOWN_HEADING.match(stripped) and not stripped.startswith(("|", "[", ">", "- ", "* ", "+ ")):
                flush_paragraph()
                blocks.append(
                    make_block(
                        "heading",
                        stripped,
                        level=1 if underline.startswith("=") else 2,
                    )
                )
                index += 2
                continue

        if _BLOCKQUOTE_LINE.match(stripped):
            flush_paragraph()
            quote_lines: list[str] = []
            while index < total:
                match = _BLOCKQUOTE_LINE.match(lines[index].strip())
                if not match:
                    break
                value = match.group(1).strip()
                if value:
                    quote_lines.append(value)
                index += 1
            if quote_lines:
                blocks.append(make_block("blockquote", "\n".join(quote_lines)))
            continue

        if _UNORDERED_LIST_LINE.match(stripped):
            flush_paragraph()
            items: list[str] = []
            while index < total:
                match = _UNORDERED_LIST_LINE.match(lines[index].strip())
                if not match:
                    break
                item = match.group(1).strip()
                if item:
                    items.append(item)
                index += 1
            if items:
                blocks.append(make_block("unordered_list", "\n\n".join(items)))
            continue

        if _ORDERED_LIST_LINE.match(stripped):
            flush_paragraph()
            items = []
            while index < total:
                match = _ORDERED_LIST_LINE.match(lines[index].strip())
                if not match:
                    break
                item = match.group(1).strip()
                if item:
                    items.append(item)
                index += 1
            if items:
                blocks.append(make_block("ordered_list", "\n\n".join(items)))
            continue

        table = _consume_table(lines, index)
        if table is not None:
            flush_paragraph()
            rows, next_index = table
            blocks.append(make_block("table", rows=rows))
            index = next_index
            continue

        formula = _consume_formula(lines, index)
        if formula is not None:
            flush_paragraph()
            formula_text, next_index = formula
            blocks.append(make_block("formula", formula_text))
            index = next_index
            continue

        footnote_def = _FOOTNOTE_DEFINITION.match(stripped)
        if footnote_def:
            flush_paragraph()
            blocks.append(make_block("footnote", stripped))
            index += 1
            continue

        footnote_symbol = _FOOTNOTE_SYMBOL.match(stripped)
        if footnote_symbol:
            flush_paragraph()
            blocks.append(make_block("footnote", stripped))
            index += 1
            continue

        if _BRACKET_NOTE.match(stripped):
            flush_paragraph()
            blocks.append(make_block("footnote", stripped))
            index += 1
            continue

        if _CITATION_BLOCK.match(stripped) or _CITATION_DOI.match(stripped):
            flush_paragraph()
            blocks.append(make_block("citation", stripped))
            index += 1
            continue

        if _PAGE_NUMBER_PATTERN.match(stripped):
            flush_paragraph()
            blocks.append(make_block("footer", stripped))
            index += 1
            continue

        paragraph_lines.append(line)
        index += 1

    flush_paragraph()
    page = build_page(1, blocks)
    if not page.text:
        raise ParserError("The uploaded text file is empty.")
    return ParsedDocument(kind="txt", pages=(page,))


def extract_plain_text(data: bytes) -> ParsedDocument:
    """Extract clean structured text from an uploaded UTF-8 text/markdown file."""
    try:
        decoded = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ParserError("The uploaded text file is not valid UTF-8.") from exc

    if not decoded.strip():
        raise ParserError("The uploaded text file is empty.")
    document = extract_paste_text(decoded)
    return ParsedDocument(kind="txt", pages=document.pages)


def extract_docx(data: bytes) -> ParsedDocument:
    """Extract clean text and semantic blocks from a Word ``.docx`` document.

    Paragraphs, heading styles and table cells are flattened into one page of
    readable structured text. Legacy binary ``.doc`` files are not ZIP archives
    and are rejected here.
    """
    if not data:
        raise ParserError("The uploaded document is empty.")
    try:
        document = DocxDocument(io.BytesIO(data))
    except Exception as exc:  # python-docx raises several zip/XML errors
        raise ParserError("The uploaded file is not a valid .docx document.") from exc

    blocks: list[SemanticBlock] = []
    for paragraph in document.paragraphs:
        text = paragraph.text.strip()
        if not text:
            continue
        style = str(getattr(getattr(paragraph, "style", None), "name", "") or "").lower()
        if "heading" in style or style == "title":
            match = re.search(r"(\d+)", style)
            level = min(max(int(match.group(1)) if match else 1, 1), 3)
            blocks.append(make_block("heading", text, level=level))
        else:
            blocks.append(make_block("paragraph", clean_text(text)))
    for table in document.tables:
        rows: list[list[str]] = []
        for row in table.rows:
            cells = [_clean_inline(cell.text) for cell in row.cells]
            while cells and not cells[-1]:
                cells.pop()
            if any(cells):
                rows.append(cells)
        if rows:
            blocks.append(make_block("table", rows=rows))

    page = build_page(1, blocks)
    if not page.text:
        raise ParserError("No extractable text found in the document.")
    return ParsedDocument(kind="docx", pages=(page,))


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
