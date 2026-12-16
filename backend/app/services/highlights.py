"""Resolve overlapping highlight intervals so a single passage has one color.

The reader lets readers color any selection. Saving a new highlight over an
existing one (or over a sub-range of one) must replace/split the older interval
instead of leaving duplicate rows in storage or in the "More -> Highlights"
list. This module is intentionally pure so both the Supabase-backed service and
unit tests can exercise the interval math without I/O.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any


def _clone_row(row: Mapping[str, Any]) -> dict[str, Any]:
    cloned = dict(row)
    offsets = cloned.get("offsets")
    if isinstance(offsets, Mapping):
        cloned["offsets"] = dict(offsets)
    return cloned


def _non_negative_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _interval(row: Mapping[str, Any]) -> tuple[int, int, int | None] | None:
    """Return ``(start, end, sentence)`` for an offset-anchored highlight."""
    offsets = row.get("offsets")
    if not isinstance(offsets, Mapping):
        return None
    start = _non_negative_int(offsets.get("start", offsets.get("start_offset")))
    end = _non_negative_int(offsets.get("end", offsets.get("end_offset")))
    if start is None or end is None or end <= start:
        return None
    sentence_raw = offsets.get(
        "sentence", offsets.get("sentence_index", offsets.get("sentenceIndex"))
    )
    sentence = _non_negative_int(sentence_raw)
    return start, end, sentence


def _normalized_text(value: Any) -> str:
    return " ".join(str(value or "").split()).strip()


def _same_page(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    try:
        return int(left.get("page_number") or 1) == int(right.get("page_number") or 1)
    except (TypeError, ValueError):
        return False


def _intervals_compatible(
    left: tuple[int, int, int | None], right: tuple[int, int, int | None]
) -> bool:
    # Clean Text View offsets are sentence-relative (and always carry a
    # sentence index), while PDF offsets are page-relative (no sentence).
    # Never compare intervals from different coordinate spaces.
    return left[2] == right[2]


def _fragment_offsets(
    offsets: Mapping[str, Any], start: int, end: int, sentence: int | None
) -> dict[str, Any]:
    updated = dict(offsets)
    if "start_offset" in updated or "end_offset" in updated:
        updated["start_offset"] = start
        updated["end_offset"] = end
    updated["start"] = start
    updated["end"] = end
    # Old bounding boxes describe the whole pre-split highlight; recompute
    # geometry for fragments from their exact offsets instead of reusing it.
    updated.pop("rects", None)
    if sentence is not None:
        updated["sentence"] = sentence
    return updated


def _fragment(
    base: Mapping[str, Any],
    *,
    row_id: str,
    start: int,
    end: int,
    text: str,
    sentence: int | None,
) -> dict[str, Any]:
    row = _clone_row(base)
    row["id"] = row_id
    row["text"] = text
    offsets = row.get("offsets")
    row["offsets"] = _fragment_offsets(
        offsets if isinstance(offsets, Mapping) else {}, start, end, sentence
    )
    return row


def _has_rects(row: Mapping[str, Any]) -> bool:
    offsets = row.get("offsets")
    if not isinstance(offsets, Mapping):
        return False
    rects = offsets.get("rects")
    return (
        isinstance(rects, Sequence)
        and not isinstance(rects, (str, bytes))
        and bool(rects)
    )


def _trimmed_fragment(
    source_text: str,
    *,
    base_start: int,
    base_end: int,
    start: int,
    end: int,
) -> tuple[str, int, int] | None:
    """Slice ``source_text`` for ``[start, end)`` and trim edge whitespace.

    Offsets are adjusted for the trimmed characters so the stored text and
    offsets stay aligned with the rendered sentence.
    """
    source = str(source_text or "")
    raw = source[max(0, start - base_start) : max(start - base_start, end - base_start)]
    if not raw:
        return None
    leading = len(raw) - len(raw.lstrip())
    trailing = len(raw) - len(raw.rstrip())
    trimmed = raw.strip()
    if not trimmed:
        return None
    adjusted_start = start + leading
    adjusted_end = end - trailing
    if adjusted_end <= adjusted_start:
        adjusted_end = min(base_end, adjusted_start + len(trimmed))
    return trimmed, adjusted_start, adjusted_end


@dataclass
class HighlightResolution:
    """Rows after resolving ``incoming`` plus the row representing it."""

    rows: list[dict[str, Any]]
    applied: dict[str, Any]


def resolve_highlight_state(
    existing: Sequence[Mapping[str, Any]],
    incoming: Mapping[str, Any],
) -> HighlightResolution:
    new_row = _clone_row(incoming)
    if not new_row.get("id"):
        new_row["id"] = str(uuid.uuid4())
    incoming_id = str(new_row.get("id"))
    new_interval = _interval(new_row)
    new_text = _normalized_text(new_row.get("text"))

    rows = [
        _clone_row(row)
        for row in existing
        if isinstance(row, Mapping) and str(row.get("id") or "") != incoming_id
    ]

    result: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    placed = False
    applied: dict[str, Any] | None = None

    def add_row(row: dict[str, Any]) -> None:
        candidate = row
        row_id = str(candidate.get("id") or "")
        if not row_id:
            candidate = {**row, "id": str(uuid.uuid4())}
            row_id = str(candidate["id"])
        if row_id in seen_ids:
            return
        seen_ids.add(row_id)
        result.append(candidate)

    def update_from_incoming(base: Mapping[str, Any]) -> dict[str, Any]:
        updated = _clone_row(new_row)
        updated["id"] = base.get("id") or new_row.get("id")
        updated["document_id"] = base.get("document_id") or updated.get(
            "document_id", ""
        )
        if base.get("created_at") is not None:
            updated["created_at"] = base.get("created_at")
        return updated

    for row in rows:
        if not _same_page(row, new_row):
            add_row(row)
            continue

        old_interval = _interval(row)
        old_text = _normalized_text(row.get("text"))
        emitted: list[dict[str, Any]] = []
        replaced = False

        if old_interval is not None and new_interval is not None:
            if _intervals_compatible(old_interval, new_interval):
                old_start, old_end, old_sentence = old_interval
                new_start, new_end, _ = new_interval
                overlap_start = max(old_start, new_start)
                overlap_end = min(old_end, new_end)
                if overlap_start < overlap_end:
                    if old_start == new_start and old_end == new_end:
                        if not placed:
                            updated = update_from_incoming(row)
                            placed = True
                            applied = updated
                            emitted.append(updated)
                        else:
                            # A duplicate legacy row already replaced.
                            replaced = True
                            continue
                    else:
                        left = _trimmed_fragment(
                            str(row.get("text") or ""),
                            base_start=old_start,
                            base_end=old_end,
                            start=old_start,
                            end=min(new_start, old_end),
                        )
                        right = _trimmed_fragment(
                            str(row.get("text") or ""),
                            base_start=old_start,
                            base_end=old_end,
                            start=max(new_end, old_start),
                            end=old_end,
                        )
                        fragments = [fragment for fragment in (left, right) if fragment]
                        for index, (frag_text, frag_start, frag_end) in enumerate(
                            fragments
                        ):
                            emitted.append(
                                _fragment(
                                    row,
                                    row_id=str(row.get("id"))
                                    if index == 0
                                    else str(uuid.uuid4()),
                                    start=frag_start,
                                    end=frag_end,
                                    text=frag_text,
                                    sentence=old_sentence,
                                )
                            )
                    replaced = True
        elif new_text and old_text:
            if old_text == new_text:
                if not placed:
                    updated = update_from_incoming(row)
                    placed = True
                    applied = updated
                    emitted.append(updated)
                replaced = True
            elif old_text in new_text and old_interval is None:
                # The incoming highlight fully covers the older text highlight.
                replaced = True
            elif new_text in old_text and new_interval is None:
                replaced = True
                if not _has_rects(row):
                    index = old_text.find(new_text)
                    fragments_text: list[tuple[str, bool]] = []
                    if index > 0:
                        prefix = old_text[:index].strip()
                        if prefix:
                            fragments_text.append((prefix, True))
                    tail = old_text[index + len(new_text) :].strip()
                    if tail:
                        fragments_text.append((tail, False))
                    for text_value, keep_id in fragments_text:
                        fragment = _clone_row(row)
                        if not keep_id:
                            fragment["id"] = str(uuid.uuid4())
                        fragment["text"] = text_value
                        emitted.append(fragment)

        if replaced:
            for fragment in emitted:
                add_row(fragment)
        else:
            add_row(row)

    if not placed:
        if not any(str(row.get("id")) == incoming_id for row in result):
            result.append(new_row)
        applied = next(
            (row for row in result if str(row.get("id")) == incoming_id),
            new_row,
        )

    if applied is None:
        applied = next(
            (row for row in result if str(row.get("id")) == incoming_id),
            new_row,
        )

    return HighlightResolution(rows=result, applied=dict(applied))


def resolve_highlight_intervals(
    existing: Sequence[Mapping[str, Any]],
    incoming: Mapping[str, Any],
) -> list[dict[str, Any]]:
    """Return highlight rows after applying ``incoming`` over ``existing``."""
    return resolve_highlight_state(existing, incoming).rows
