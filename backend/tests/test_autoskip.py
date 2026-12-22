"""Tests for Classic/AI auto-skip rules and structured extraction."""

from __future__ import annotations

import fitz
import pytest

from app.services import parser
from app.services.autoskip import (
    AutoSkipSettings,
    filter_inline_text,
    filter_pages,
    narration_text,
)


def test_classic_filters_all_ten_categories() -> None:
    blocks = [
        {"block_type": "header", "text": "Running Header"},
        {"block_type": "paragraph", "text": "Real prose sentence."},
        {"block_type": "footer", "text": "Page 12"},
        {"block_type": "footnote", "text": "[^1]: A footnote explanation."},
        {
            "block_type": "table",
            "text": "",
            "rows": [["Name", "Score"], ["Ada", "10"]],
        },
        {"block_type": "formula", "text": "E = mc^2"},
        {"block_type": "citation", "text": "[1] Lovelace, A. Notes. 1843."},
        {
            "block_type": "paragraph",
            "text": "Body with https://example.com/x and (aside) and [bracket] and {brace}.",
        },
    ]
    settings = AutoSkipSettings(mode="classic")

    result = filter_pages([blocks], settings)[0]

    # Category blocks are skipped: header (1), footer (2), footnote (3),
    # table (4), formula (5), citation (6).
    assert result[0].skipped is True
    assert result[2].skipped is True
    assert result[3].skipped is True
    assert result[4].skipped is True
    assert result[5].skipped is True
    assert result[6].skipped is True
    assert result[4].tts_text == ""
    # Paragraph skips inline URL (7), parentheses (8), brackets (9), braces (10).
    paragraph = result[7]
    assert paragraph.skipped is False
    assert "https://" not in paragraph.tts_text
    assert "aside" not in paragraph.tts_text
    assert "bracket" not in paragraph.tts_text
    assert "brace" not in paragraph.tts_text
    assert "Body with" in paragraph.tts_text
    # Real prose stays untouched.
    assert result[1].skipped is False
    assert result[1].tts_text == "Real prose sentence."


def test_classic_detects_patterns_without_semantic_tags() -> None:
    blocks = [
        {"block_type": "paragraph", "text": "Running Header"},
        {"block_type": "paragraph", "text": "Regular body text."},
        {"block_type": "paragraph", "text": "Page 7"},
        {"block_type": "paragraph", "text": "See https://example.org and [note]."},
        {"block_type": "paragraph", "text": "x = y + 2"},
        {"block_type": "paragraph", "text": "[2] Smith, J. Reference."},
        {"block_type": "paragraph", "text": "Col A | Col B\n--- | ---\n1 | 2"},
        {"block_type": "paragraph", "text": "Running Header"},
        {"block_type": "paragraph", "text": "Closing body."},
    ]

    result = filter_pages([blocks, blocks], AutoSkipSettings(mode="classic"))

    first_page = result[0]
    assert first_page[0].skipped is True  # repeated header
    assert first_page[1].skipped is False
    assert first_page[2].skipped is True  # page number
    assert "https://" not in first_page[3].tts_text
    assert "note" not in first_page[3].tts_text
    assert first_page[4].skipped is True  # formula
    assert first_page[5].skipped is True  # citation
    assert first_page[6].skipped is True  # pipe table
    assert first_page[7].skipped is True  # repeated header
    text = narration_text([blocks, blocks], AutoSkipSettings(mode="classic"))
    assert "Running Header" not in text
    assert "Regular body text." in text


def test_ai_mode_trusts_structural_tags() -> None:
    blocks = [
        {"block_type": "header", "text": "Tagged Header", "source": "ai"},
        {"block_type": "paragraph", "text": "Tagged paragraph.", "source": "ai"},
        {"block_type": "table", "rows": [["A", "B"], ["1", "2"]], "source": "ai"},
        {"block_type": "citation", "text": "Doe, J. (2020).", "source": "ai"},
    ]

    result = filter_pages([blocks], AutoSkipSettings(mode="ai"))[0]

    assert [block.skipped for block in result] == [True, False, True, True]
    assert result[1].tts_text == "Tagged paragraph."
    assert result[1].block_type == "paragraph"


def test_toggles_reenable_each_category() -> None:
    settings = AutoSkipSettings(
        skip_headers=False,
        skip_footers=False,
        skip_footnotes=False,
        skip_tables=False,
        skip_formulas=False,
        skip_citations=False,
        skip_urls=False,
        skip_parentheses=False,
        skip_brackets=False,
        skip_braces=False,
        skip_page_numbers=False,
        skip_repeated_headers_footers=False,
    )
    blocks = [
        {"block_type": "header", "text": "Header"},
        {"block_type": "footer", "text": "Footer"},
        {"block_type": "footnote", "text": "Footnote"},
        {"block_type": "table", "text": "", "rows": [["A", "B"]]},
        {"block_type": "formula", "text": "a=b"},
        {"block_type": "citation", "text": "[1] Cite"},
        {
            "block_type": "paragraph",
            "text": "Keep https://x.test (paren) [bracket] {brace}",
        },
    ]

    result = filter_pages([blocks], settings)[0]

    assert all(not block.skipped for block in result)
    paragraph = result[-1].tts_text
    assert "https://x.test" in paragraph
    assert "(paren)" in paragraph
    assert "[bracket]" in paragraph
    assert "{brace}" in paragraph


def test_front_matter_and_repeated_footers_can_be_skipped() -> None:
    pages = [
        [{"block_type": "paragraph", "text": "Title page"}],
        [{"block_type": "paragraph", "text": "Body page"}],
    ]
    settings = AutoSkipSettings(skip_front_matter=True, front_matter_pages=1)

    result = filter_pages(pages, settings)
    assert result[0][0].skipped is True
    assert result[1][0].skipped is False


def test_filter_inline_text_preserves_plain_sentences() -> None:
    settings = AutoSkipSettings()
    assert filter_inline_text("Plain narration stays.", settings) == "Plain narration stays."
    assert (
        filter_inline_text("One (two) [three] {four} https://a.b/c five.", settings)
        == "One five."
    )


def test_structured_paste_text_headings_tables_and_notes() -> None:
    raw = """# Main Title

Intro paragraph with **bold** text.

Section Two
-----------

| Name | Score |
| --- | --- |
| Ada | 10 |
| Grace | 12 |

## Details

Footnote text.

[^1]: The note.

[1] Lovelace, A. (1843).
"""
    document = parser.extract_paste_text(raw)
    blocks = document.pages[0].blocks

    assert [block.block_type for block in blocks[:2]] == ["heading", "paragraph"]
    assert blocks[0].level == 1
    assert "<h1" in document.pages[0].clean_html
    assert "# Main Title" in document.pages[0].markdown

    table = next(block for block in blocks if block.block_type == "table")
    assert table.rows[0] == ("Name", "Score")
    assert "<table" in table.html and "<th>Name</th>" in table.html
    assert "| Name | Score |" in table.markdown
    assert any(block.block_type == "footnote" for block in blocks)
    assert any(block.block_type == "citation" for block in blocks)


def test_pdf_extracts_structured_heading_and_table() -> None:
    document = fitz.open()
    try:
        page = document.new_page()
        page.insert_text((72, 80), "Chapter 1 Overview", fontsize=20, fontname="helv")
        page.insert_text((72, 120), "Body text under the heading.", fontsize=11, fontname="helv")
        # Draw a simple 2x2 ruled table.
        x0, y0, x1, y1 = 72, 160, 372, 220
        page.draw_line((x0, y0), (x1, y0))
        page.draw_line((x0, y0 + 30), (x1, y0 + 30))
        page.draw_line((x0, y0 + 60), (x1, y0 + 60))
        page.draw_line((x0, y0), (x0, y1))
        page.draw_line((x0 + 150, y0), (x0 + 150, y1))
        page.draw_line((x1, y0), (x1, y1))
        page.insert_text((80, 180), "Metric", fontsize=11)
        page.insert_text((232, 180), "Value", fontsize=11)
        page.insert_text((80, 210), "Accuracy", fontsize=11)
        page.insert_text((232, 210), "98%", fontsize=11)
        data = document.tobytes()
    finally:
        document.close()

    parsed = parser.extract_pdf(data)
    blocks = parsed.pages[0].blocks
    assert any(block.block_type == "heading" for block in blocks)
    table = next(block for block in blocks if block.block_type == "table")
    flattened = " ".join(cell for row in table.rows for cell in row)
    assert "Metric" in flattened and "Value" in flattened
    assert "<table" in parsed.pages[0].clean_html
    assert "| Metric" in parsed.pages[0].markdown


@pytest.mark.parametrize(
    ("mapping", "expected_mode"),
    [
        ({}, "classic"),
        ({"mode": "ai"}, "ai"),
        ({"mode": "AI_EnHaNcEd"}, "ai"),
        ({"mode": "classic"}, "classic"),
    ],
)
def test_settings_mapping_normalizes_mode(mapping: dict[str, str], expected_mode: str) -> None:
    assert AutoSkipSettings.from_mapping(mapping).mode == expected_mode
