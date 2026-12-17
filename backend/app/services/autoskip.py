"""Auto-skip engine for Classic deterministic rules and AI structural tags.

The reader applies the same rules client-side for playback while this module
provides a server-side reference implementation used by tests and ingestion
pipelines. Both modes operate on semantic blocks and inline spans:

* ``classic`` detects removable material with deterministic regex and layout
  heuristics, even when a page only has plain text.
* ``ai`` trusts the semantic tags attached during AI-Enhanced extraction.

Skipped content is never deleted from the document; it is filtered out of the
narration text while the reader keeps rendering it with muted opacity.
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, fields
from typing import Any

BLOCK_CATEGORIES = (
    "header",
    "footer",
    "footnote",
    "table",
    "formula",
    "citation",
)

# ---------------------------------------------------------------------------
# Patterns
# ---------------------------------------------------------------------------

_PAGE_NUMBER_PATTERN = re.compile(
    r"^(?:(?:page|p\.?)\s*)?\d{1,4}(?:\s*(?:of|/)\s*\d{1,4})?\.?$",
    re.IGNORECASE,
)
_URL_PATTERN = re.compile(r"(?:https?://|www\.)[^\s<>()\[\]{}]+", re.IGNORECASE)
_PAREN_PATTERN = re.compile(r"\([^()]*\)")
_BRACKET_PATTERN = re.compile(r"\[[^\[\]]*\]")
_BRACE_PATTERN = re.compile(r"\{[^{}]*\}")
_FOOTNOTE_LINE = re.compile(
    r"^\s*(?:\[\^[^\]]+\]\s*:|[*†‡§]\s+\S|\[\d{1,3}\]\s+\S?)",
)
_FOOTNOTE_DEFINITION = re.compile(r"^\s*\[\^?[^\]]+\]?\s*:")
_NOTE_LINE = re.compile(
    r"^\s*[\[(]\s*(?:note|nb|see(?: also)?|editor'?s note)\b.*?[\])]\s*$",
    re.IGNORECASE,
)
_CITATION_LINE = re.compile(
    r"^\s*(?:\[\d{1,3}\]\s+\S|(?:doi:|https?://(?:dx\.)?doi\.org/)\S+)",
    re.IGNORECASE,
)
_FORMULA_BLOCK = re.compile(r"(\$\$.+\$\$|\\\[.+\\\]|\\\(.+\\\)|^\$.+\$$)", re.DOTALL)
_FORMULA_LINE = re.compile(
    r"(?:^[A-Za-z]\w*\s*[=+\-*/^]\s*\S+.*[=+\-*/^]|"
    r"^[A-Za-z0-9_^()\s]+\s*=\s*.+$|"
    r"[∑∫√≤≥≠→∞∂∆πθαβγλμσφ])",
)
_TABLE_SEPARATOR = re.compile(
    r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$"
)
_MATH_SYMBOLS = set("+=^∑∫√≤≥≠→∞∂∆πθαβγλμσφ")


@dataclass(frozen=True)
class AutoSkipSettings:
    """Per-book or global auto-skip configuration."""

    mode: str = "classic"
    skip_headers: bool = True
    skip_footers: bool = True
    skip_footnotes: bool = True
    skip_tables: bool = True
    skip_formulas: bool = True
    skip_citations: bool = True
    skip_urls: bool = True
    skip_parentheses: bool = True
    skip_brackets: bool = True
    skip_braces: bool = True
    # Legacy reader overrides kept for persisted frontend compatibility.
    skip_page_numbers: bool = True
    skip_repeated_headers_footers: bool = True
    skip_front_matter: bool = False
    front_matter_pages: int = 1

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any] | None) -> AutoSkipSettings:
        """Build settings from camelCase or snake_case payloads."""
        source = value or {}
        aliases = {
            "mode": "mode",
            "skip_headers": "skip_headers",
            "skipHeaders": "skip_headers",
            "skip_footers": "skip_footers",
            "skipFooters": "skip_footers",
            "skip_footnotes": "skip_footnotes",
            "skipFootnotes": "skip_footnotes",
            "skip_tables": "skip_tables",
            "skipTables": "skip_tables",
            "skip_formulas": "skip_formulas",
            "skipFormulas": "skip_formulas",
            "skip_citations": "skip_citations",
            "skipCitations": "skip_citations",
            "skip_urls": "skip_urls",
            "skipUrls": "skip_urls",
            "skip_parentheses": "skip_parentheses",
            "skipParentheses": "skip_parentheses",
            "skip_brackets": "skip_brackets",
            "skipBrackets": "skip_brackets",
            "skip_braces": "skip_braces",
            "skipBraces": "skip_braces",
            "skip_page_numbers": "skip_page_numbers",
            "skipPageNumbers": "skip_page_numbers",
            "skip_repeated_headers_footers": "skip_repeated_headers_footers",
            "skipRepeatedHeadersFooters": "skip_repeated_headers_footers",
            "skip_front_matter": "skip_front_matter",
            "skipFrontMatter": "skip_front_matter",
            "front_matter_pages": "front_matter_pages",
            "frontMatterPages": "front_matter_pages",
        }
        known = {field.name for field in fields(cls)}
        kwargs: dict[str, Any] = {}
        for key, raw in source.items():
            target = aliases.get(key)
            if not target or target not in known:
                continue
            if target == "mode":
                kwargs[target] = (
                    "ai" if str(raw).strip().lower() in {"ai", "ai-enhanced", "ai_enhanced"} else "classic"
                )
            elif target == "front_matter_pages":
                try:
                    kwargs[target] = min(max(int(raw), 0), 50)
                except (TypeError, ValueError):
                    continue
            elif isinstance(raw, bool):
                kwargs[target] = raw
        return cls(**kwargs)

    def category_enabled(self, category: str) -> bool:
        return bool(
            {
                "header": self.skip_headers,
                "footer": self.skip_footers,
                "footnote": self.skip_footnotes,
                "table": self.skip_tables,
                "formula": self.skip_formulas,
                "citation": self.skip_citations,
            }.get(category, False)
        )


@dataclass(frozen=True)
class FilteredBlock:
    """A semantic block annotated with whether narration skips it."""

    block_type: str
    text: str
    tts_text: str
    skipped: bool
    level: int = 0
    rows: tuple[tuple[str, ...], ...] = ()
    source: str = "deterministic"

    def as_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "block_type": self.block_type,
            "text": self.text,
            "tts_text": self.tts_text,
            "skipped": self.skipped,
            "source": self.source,
        }
        if self.level:
            data["level"] = self.level
        if self.rows:
            data["rows"] = [list(row) for row in self.rows]
        return data


def _block_attr(block: Any, name: str, default: Any = None) -> Any:
    if isinstance(block, Mapping):
        return block.get(name, default)
    return getattr(block, name, default)


def _has_pipe_table(text: str) -> bool:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) >= 2 and any(_TABLE_SEPARATOR.match(line) for line in lines):
        return True
    pipe_rows = [line for line in lines if line.count("|") >= 2]
    return len(pipe_rows) >= 2


def _looks_like_formula(text: str) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    if _FORMULA_BLOCK.search(stripped):
        return True
    if len(stripped) > 160:
        return False
    if _FORMULA_LINE.search(stripped):
        return True
    letters = [char for char in stripped if char.isalpha()]
    symbols = [char for char in stripped if char in _MATH_SYMBOLS]
    return bool(symbols) and len(symbols) >= 2 and len(letters) <= len(symbols) * 2


def _strip_repeated(pattern: re.Pattern[str], text: str) -> str:
    current = text
    for _ in range(6):
        updated = pattern.sub(" ", current)
        if updated == current:
            break
        current = updated
    return current


def filter_inline_text(text: str, settings: AutoSkipSettings) -> str:
    """Remove inline categories (URLs, ``()``, ``[]``, ``{}``) from narration."""
    cleaned = str(text or "")
    if settings.skip_urls:
        cleaned = _URL_PATTERN.sub(" ", cleaned)
    if settings.skip_parentheses:
        cleaned = _strip_repeated(_PAREN_PATTERN, cleaned)
    if settings.skip_brackets:
        cleaned = _strip_repeated(_BRACKET_PATTERN, cleaned)
    if settings.skip_braces:
        cleaned = _strip_repeated(_BRACE_PATTERN, cleaned)
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)
    cleaned = re.sub(r"\s+([,.;:!?])", r"\1", cleaned)
    return "\n".join(line.strip() for line in cleaned.splitlines()).strip()


def _deterministic_category(
    block: Any,
    settings: AutoSkipSettings,
) -> str | None:
    block_type = str(_block_attr(block, "block_type", "paragraph") or "paragraph")
    text = str(_block_attr(block, "text", "") or "").strip()
    stripped = re.sub(r"\s+", " ", text).strip()

    if block_type in BLOCK_CATEGORIES:
        return block_type

    if not stripped:
        return None
    if _PAGE_NUMBER_PATTERN.match(stripped):
        return "footer"
    if _FOOTNOTE_DEFINITION.match(stripped) or _FOOTNOTE_LINE.match(stripped) or _NOTE_LINE.match(stripped):
        return "footnote"
    if _CITATION_LINE.match(stripped):
        return "citation"
    if _looks_like_formula(stripped):
        return "formula"
    if _has_pipe_table(text):
        return "table"
    return None


def _filter_one(
    block: Any,
    settings: AutoSkipSettings,
    *,
    category: str | None = None,
) -> FilteredBlock:
    block_type = str(_block_attr(block, "block_type", "paragraph") or "paragraph")
    text = str(_block_attr(block, "text", "") or "")
    level = int(_block_attr(block, "level", 0) or 0)
    rows_raw = _block_attr(block, "rows", ()) or ()
    rows = tuple(tuple(str(cell) for cell in row) for row in rows_raw)
    source = str(_block_attr(block, "source", "deterministic") or "deterministic")

    if block_type == "table" and rows:
        narration_source = "\n".join(" | ".join(row) for row in rows)
    else:
        narration_source = text

    skipped = False
    detected = category or block_type
    if detected and detected in BLOCK_CATEGORIES and settings.category_enabled(detected):
        skipped = True
    elif _PAGE_NUMBER_PATTERN.match(narration_source.strip()) and settings.skip_page_numbers:
        detected = "footer"
        skipped = True

    if skipped:
        return FilteredBlock(
            block_type=block_type,
            text=text,
            tts_text="",
            skipped=True,
            level=level,
            rows=rows,
            source=source,
        )

    tts_text = filter_inline_text(narration_source, settings)
    return FilteredBlock(
        block_type=block_type,
        text=text,
        tts_text=tts_text,
        skipped=False,
        level=level,
        rows=rows,
        source=source,
    )


def _repeated_margin_keys(
    pages: Sequence[Sequence[Any]],
) -> tuple[set[str], dict[str, str]]:
    """Find short first/last lines repeated across two or more pages."""
    counts: Counter[str] = Counter()
    positions: dict[str, str] = {}
    for blocks in pages:
        sequence = [block for block in blocks if str(_block_attr(block, "text", "")).strip()]
        if not sequence:
            continue
        seen: set[str] = set()
        candidates: list[tuple[int, Any]] = [(0, sequence[0]), (-1, sequence[-1])]
        if len(sequence) == 1:
            candidates = [(0, sequence[0])]
        for position_index, block in candidates:
            text = str(_block_attr(block, "text", "") or "")
            key = re.sub(r"\s+", " ", text).strip().lower()
            if not key or len(key) > 100 or key in seen:
                continue
            seen.add(key)
            counts[key] += 1
            positions.setdefault(key, "header" if position_index == 0 else "footer")
    repeated = {key for key, count in counts.items() if count >= 2}
    return repeated, positions


def filter_blocks(
    blocks: Sequence[Any],
    settings: AutoSkipSettings | Mapping[str, Any] | None = None,
    *,
    repeated: Mapping[str, str] | None = None,
) -> list[FilteredBlock]:
    """Filter a single page/block sequence according to ``settings``."""
    resolved = (
        settings
        if isinstance(settings, AutoSkipSettings)
        else AutoSkipSettings.from_mapping(settings)
    )
    offset = 0
    filtered: list[FilteredBlock] = []
    for block in blocks:
        text = str(_block_attr(block, "text", "") or "")
        if not text.strip():
            filtered.append(_filter_one(block, resolved))
            continue
        category: str | None = None
        key = re.sub(r"\s+", " ", text).strip().lower()
        if repeated and key in repeated:
            margin = repeated[key]
            if (
                margin == "header" and resolved.skip_headers
                or margin == "footer" and resolved.skip_footers
            ):
                category = margin
        if resolved.mode == "ai":
            block_type = str(_block_attr(block, "block_type", "paragraph") or "paragraph")
            if category is None and block_type in BLOCK_CATEGORIES:
                category = block_type
            if category is None and _PAGE_NUMBER_PATTERN.match(key) and resolved.skip_page_numbers:
                category = "footer"
        else:
            if category is None:
                category = _deterministic_category(block, resolved)
            # Repeated front/back margin lines are skipped in Classic mode even
            # when the deterministic classifier tagged them as paragraphs.
            if (
                category is None
                and repeated
                and key in repeated
                and resolved.skip_repeated_headers_footers
            ):
                margin = repeated[key]
                if margin == "header" and resolved.skip_headers or margin == "footer" and resolved.skip_footers:
                    category = margin
        filtered.append(_filter_one(block, resolved, category=category))
        offset += 1
    return filtered


def filter_pages(
    pages: Sequence[Sequence[Any]],
    settings: AutoSkipSettings | Mapping[str, Any] | None = None,
) -> list[list[FilteredBlock]]:
    """Filter every page, honoring front-matter and repeated-margin options."""
    resolved = (
        settings
        if isinstance(settings, AutoSkipSettings)
        else AutoSkipSettings.from_mapping(settings)
    )
    repeated, positions = (
        _repeated_margin_keys(pages)
        if resolved.skip_repeated_headers_footers or resolved.mode == "ai"
        else (set(), {})
    )
    result: list[list[FilteredBlock]] = []
    for page_index, blocks in enumerate(pages):
        if resolved.skip_front_matter and page_index < resolved.front_matter_pages:
            result.append(
                [
                    FilteredBlock(
                        block_type=str(_block_attr(block, "block_type", "paragraph") or "paragraph"),
                        text=str(_block_attr(block, "text", "") or ""),
                        tts_text="",
                        skipped=True,
                        level=int(_block_attr(block, "level", 0) or 0),
                        rows=tuple(
                            tuple(str(cell) for cell in row)
                            for row in (_block_attr(block, "rows", ()) or ())
                        ),
                        source=str(_block_attr(block, "source", "deterministic") or "deterministic"),
                    )
                    for block in blocks
                ]
            )
            continue
        page_repeated = {
            key: margin for key, margin in positions.items() if key in repeated
        }
        result.append(filter_blocks(blocks, resolved, repeated=page_repeated))
    return result


def narration_text(
    pages: Sequence[Sequence[Any]],
    settings: AutoSkipSettings | Mapping[str, Any] | None = None,
) -> str:
    """Return only the spoken portion of pages after auto-skip filtering."""
    filtered = filter_pages(pages, settings)
    return "\n\n".join(
        block.tts_text.strip()
        for page in filtered
        for block in page
        if block.tts_text.strip()
    )
