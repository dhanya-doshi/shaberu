"""Resolve highlight intervals so every character has at most one color.

Highlights use page-relative character offsets into the page's normalized text
(whitespace collapsed to single spaces and trimmed). Saving a new highlight or
clearing a selected sub-range updates overlapping rows deterministically:
overlapped rows are deleted, trimmed, or split, surviving fragments keep their
text in sync with the page text, and adjacent rows with the same color merge.

Legacy sentence-scoped rows (offsets carrying a ``sentence`` index) are kept
in their own coordinate scope so old saved rows remain readable while all new
selections resolve against page-relative offsets.

The interval math is pure so both the Supabase-backed service and unit tests can
exercise every overlap case without I/O.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any


def normalize_page_text(value: Any) -> str:
    """Return the canonical page text highlight offsets refer to."""
    return " ".join(str(value or "").split()).strip()


def highlight_interval_from_offsets(
    offsets: Mapping[str, Any] | None,
) -> tuple[int, int] | None:
    """Return a validated ``(start, end)`` range from an offsets mapping."""
    if not isinstance(offsets, Mapping):
        return None
    raw_start = offsets.get("start_offset", offsets.get("start"))
    raw_end = offsets.get("end_offset", offsets.get("end"))
    start = _non_negative_int(raw_start)
    end = _non_negative_int(raw_end)
    if start is None or end is None or end <= start:
        return None
    return start, end


def _clone_row(row: Mapping[str, Any]) -> dict[str, Any]:
    cloned = dict(row)
    offsets = cloned.get("offsets")
    if isinstance(offsets, Mapping):
        cloned["offsets"] = dict(offsets)
    return cloned


def _non_negative_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, float):
        if value.is_integer() and value >= 0:
            return int(value)
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _interval(row: Mapping[str, Any]) -> tuple[int, int] | None:
    """Return ``(start, end)`` from a row's offsets."""
    return highlight_interval_from_offsets(row.get("offsets"))


def _sentence_scope(row: Mapping[str, Any]) -> int | None:
    offsets = row.get("offsets")
    if not isinstance(offsets, Mapping):
        return None
    return _non_negative_int(
        offsets.get(
            "sentence",
            offsets.get("sentence_index", offsets.get("sentenceIndex")),
        )
    )


def _scope(row: Mapping[str, Any]) -> tuple[str, int | None]:
    sentence = _sentence_scope(row)
    if sentence is not None:
        return ("sentence", sentence)
    return ("page", None)


def _page_key(row: Mapping[str, Any]) -> int:
    try:
        return max(int(row.get("page_number") or 1), 1)
    except (TypeError, ValueError):
        return 1


def _fragment_offsets(
    offsets: Mapping[str, Any], start: int, end: int, *, keep_rects: bool = False
) -> dict[str, Any]:
    updated = dict(offsets)
    if not keep_rects:
        updated.pop("rects", None)
    if "start_offset" in updated:
        updated["start_offset"] = start
    if "end_offset" in updated:
        updated["end_offset"] = end
    updated["start"] = start
    updated["end"] = end
    return updated


def _slice_page_text(
    page_text: str | None, start: int, end: int
) -> str | None:
    """Return the exact normalized-page slice for ``[start, end)``."""
    if page_text is None or start < 0 or end <= start or end > len(page_text):
        return None
    return page_text[start:end]


def _raw_fragment(
    fallback_text: str, old_start: int, old_end: int, start: int, end: int
) -> str:
    raw = str(fallback_text or "")
    span = max(old_end - old_start, 0)
    if span > 0 and len(raw) == span:
        return raw[max(0, start - old_start) : max(0, end - old_start)]
    return ""


def _fragment_text(
    page_text: str | None,
    *,
    start: int,
    end: int,
    fallback_text: str,
    old_start: int,
    old_end: int,
) -> str:
    exact = _slice_page_text(page_text, start, end)
    if exact is not None:
        return exact
    raw = str(fallback_text or "")
    span = max(old_end - old_start, 0)
    if span > 0 and len(raw) == span:
        return raw[max(0, start - old_start) : max(0, end - old_start)]
    return raw


def _trimmed_bounds(
    page_text: str | None,
    *,
    start: int,
    end: int,
    fallback_text: str,
    old_start: int,
    old_end: int,
) -> tuple[int, int] | None:
    """Trim whitespace at a split fragment's edges and keep offsets aligned."""
    if end <= start:
        return None
    exact = _slice_page_text(page_text, start, end)
    raw = exact if exact is not None else _raw_fragment(
        fallback_text, old_start, old_end, start, end
    )
    if not raw:
        return None
    trimmed = raw.strip()
    if not trimmed:
        return None
    leading = len(raw) - len(raw.lstrip())
    trailing = len(raw) - len(raw.rstrip())
    adjusted_start = start + leading
    adjusted_end = end - trailing
    if adjusted_end <= adjusted_start:
        adjusted_end = min(old_end, adjusted_start + len(trimmed))
    if adjusted_end <= adjusted_start:
        return None
    return adjusted_start, adjusted_end


def _fragment(
    base: Mapping[str, Any],
    *,
    row_id: str,
    start: int,
    end: int,
    page_text: str | None,
    old_start: int | None = None,
    old_end: int | None = None,
) -> dict[str, Any]:
    row = _clone_row(base)
    row["id"] = row_id
    offsets = base.get("offsets")
    offset_map = offsets if isinstance(offsets, Mapping) else {}
    row["offsets"] = _fragment_offsets(offset_map, start, end)
    if old_start is None or old_end is None:
        old_interval = _interval(base)
        old_start, old_end = (
            old_interval if old_interval is not None else (start, end)
        )
    row["text"] = _fragment_text(
        page_text,
        start=start,
        end=end,
        fallback_text=str(base.get("text") or ""),
        old_start=old_start,
        old_end=old_end,
    )
    return row


def _merge_rows(
    previous: Mapping[str, Any],
    current: Mapping[str, Any],
    page_text: str | None,
) -> dict[str, Any]:
    prev_interval = _interval(previous)
    cur_interval = _interval(current)
    if prev_interval is None or cur_interval is None:
        return _clone_row(previous)
    start = prev_interval[0]
    end = max(prev_interval[1], cur_interval[1])
    merged = _clone_row(previous)
    previous_offsets = previous.get("offsets")
    merged["offsets"] = _fragment_offsets(
        previous_offsets if isinstance(previous_offsets, Mapping) else {},
        start,
        end,
    )
    exact = _slice_page_text(page_text, start, end)
    if exact is not None:
        merged["text"] = exact
    else:
        merged["text"] = (
            f"{previous.get('text') or ''}{current.get('text') or ''}"
        )
    return merged


@dataclass
class HighlightResolution:
    """Rows after resolving ``incoming`` plus the row representing it."""

    rows: list[dict[str, Any]]
    applied: dict[str, Any]


def _coalesce_rows(
    rows: list[dict[str, Any]],
    page_text: str | None,
    applied: dict[str, Any] | None,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """Keep sorted intervals non-overlapping and merge adjacent equal colors."""
    loose: list[dict[str, Any]] = []
    groups: dict[tuple[int, str, int | None], list[dict[str, Any]]] = {}
    for row in rows:
        if _interval(row) is None:
            loose.append(row)
            continue
        groups.setdefault(
            (_page_key(row), *_scope(row)), []
        ).append(row)

    applied_id = str(applied.get("id")) if applied is not None else None
    final: list[dict[str, Any]] = []
    for key in sorted(
        groups,
        key=lambda item: (item[0], item[1], item[2] if item[2] is not None else -1),
    ):
        group = sorted(
            groups[key],
            key=lambda row: (
                _interval(row)[0] if _interval(row) else 0,
                _interval(row)[1] if _interval(row) else 0,
                str(row.get("created_at") or ""),
                str(row.get("id") or ""),
            ),
        )
        kept: list[dict[str, Any]] = []
        for row in group:
            current = _clone_row(row)
            interval = _interval(current)
            if interval is None:
                continue
            start, end = interval
            if kept:
                previous = kept[-1]
                prev_interval = _interval(previous)
                if prev_interval is not None:
                    _, prev_end = prev_interval
                    if start < prev_end:
                        if end <= prev_end:
                            if (
                                applied_id
                                and str(current.get("id")) == applied_id
                            ):
                                applied = previous
                                applied_id = str(previous.get("id"))
                            continue
                        start = prev_end
                        current = _fragment(
                            current,
                            row_id=str(current.get("id") or uuid.uuid4()),
                            start=start,
                            end=end,
                            page_text=page_text,
                            old_start=interval[0],
                            old_end=interval[1],
                        )
                        if (
                            applied_id
                            and str(current.get("id")) == applied_id
                        ):
                            applied = current
                    elif (
                        start == prev_end
                        and str(previous.get("color") or "")
                        == str(current.get("color") or "")
                    ):
                        merged = _merge_rows(previous, current, page_text)
                        kept[-1] = merged
                        if applied_id and applied_id in {
                            str(previous.get("id") or ""),
                            str(current.get("id") or ""),
                        }:
                            applied = merged
                            applied_id = str(merged.get("id") or "")
                        continue
            kept.append(current)
            if (
                applied_id
                and str(current.get("id") or "") == applied_id
            ):
                applied = current
        final.extend(kept)

    final.extend(loose)
    if applied is not None:
        applied_id = str(applied.get("id") or "")
        if applied_id:
            match = next(
                (
                    row
                    for row in final
                    if str(row.get("id") or "") == applied_id
                ),
                None,
            )
            if match is not None:
                applied = match
    return final, applied


def _apply_interval(
    existing: Sequence[Mapping[str, Any]],
    *,
    page_number: int,
    start: int,
    end: int,
    incoming: Mapping[str, Any] | None,
    page_text: str | None,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    normalized_page = (
        normalize_page_text(page_text) if page_text is not None else None
    )
    new_row = _clone_row(incoming) if incoming is not None else None
    incoming_scope = _scope(new_row) if new_row is not None else ("page", None)
    if new_row is not None:
        if not new_row.get("id"):
            new_row["id"] = str(uuid.uuid4())
        new_row["page_number"] = max(int(page_number), 1)
        offsets = new_row.get("offsets")
        offset_map = offsets if isinstance(offsets, Mapping) else {}
        # Canonicalize the interval keys while keeping any extra metadata such
        # as legacy sentence scoping or brand-new PDF rectangle geometry.
        new_row["offsets"] = _fragment_offsets(
            offset_map,
            start,
            end,
            keep_rects=bool(offset_map.get("rects")),
        )
        exact_text = _slice_page_text(normalized_page, start, end)
        if exact_text is not None:
            new_row["text"] = exact_text

    incoming_id = str(new_row.get("id") or "") if new_row is not None else ""
    rows: list[dict[str, Any]] = [
        _clone_row(row)
        for row in existing
        if isinstance(row, Mapping)
        and not (new_row is not None and str(row.get("id") or "") == incoming_id)
    ]

    result: list[dict[str, Any]] = []
    exact_base: dict[str, Any] | None = None
    for row in rows:
        same_page = _page_key(row) == max(int(page_number), 1)
        old_interval = _interval(row)
        if not same_page or old_interval is None or _scope(row) != incoming_scope:
            result.append(row)
            continue

        old_start, old_end = old_interval
        pieces: list[tuple[int, int]] = []
        if old_start < start:
            pieces.append((old_start, min(old_end, start)))
        if old_end > end:
            pieces.append((max(old_start, end), old_end))
        pieces = [
            (piece_start, piece_end)
            for piece_start, piece_end in pieces
            if piece_end > piece_start
        ]

        if len(pieces) == 1 and pieces[0] == old_interval:
            # No overlap: leave the untouched row exactly as it was.
            result.append(row)
            continue

        if (
            new_row is not None
            and old_start == start
            and old_end == end
            and exact_base is None
        ):
            exact_base = row

        # The overlapped row is removed; surviving left/right fragments replace
        # it, trimmed so split boundaries never swallow adjacent whitespace.
        for index, (piece_start, piece_end) in enumerate(pieces):
            bounds = _trimmed_bounds(
                normalized_page,
                start=piece_start,
                end=piece_end,
                fallback_text=str(row.get("text") or ""),
                old_start=old_start,
                old_end=old_end,
            )
            if bounds is None:
                continue
            trimmed_start, trimmed_end = bounds
            if (trimmed_start, trimmed_end) == old_interval:
                result.append(row)
                continue
            fragment_id = (
                str(row.get("id") or uuid.uuid4())
                if index == 0
                else str(uuid.uuid4())
            )
            result.append(
                _fragment(
                    row,
                    row_id=fragment_id,
                    start=trimmed_start,
                    end=trimmed_end,
                    page_text=normalized_page,
                    old_start=old_start,
                    old_end=old_end,
                )
            )

    applied: dict[str, Any] | None = None
    if new_row is not None:
        if exact_base is not None:
            applied = _clone_row(new_row)
            applied["id"] = exact_base.get("id") or new_row.get("id")
            applied["document_id"] = exact_base.get(
                "document_id"
            ) or new_row.get("document_id", "")
            if exact_base.get("created_at") is not None:
                applied["created_at"] = exact_base.get("created_at")
        else:
            applied = new_row
        result.append(applied)

    result, applied = _coalesce_rows(result, normalized_page, applied)
    return result, applied


def resolve_highlight_state(
    existing: Sequence[Mapping[str, Any]],
    incoming: Mapping[str, Any],
    page_text: str | None = None,
) -> HighlightResolution:
    """Apply ``incoming`` over ``existing`` and return all resolved rows.

    When ``page_text`` is supplied, every affected fragment's ``text`` is the
    exact slice of the normalized page text at its offsets.
    """
    incoming_row = _clone_row(incoming)
    if not incoming_row.get("id"):
        incoming_row["id"] = str(uuid.uuid4())
    interval = _interval(incoming_row)
    if interval is None:
        # Legacy rows without an interval are still accepted; the new row is
        # appended without guessing an interval.
        rows = [
            _clone_row(row)
            for row in existing
            if isinstance(row, Mapping)
            and str(row.get("id") or "") != str(incoming_row.get("id") or "")
        ]
        rows.append(incoming_row)
        return HighlightResolution(rows=rows, applied=dict(incoming_row))

    start, end = interval
    try:
        page_number = max(int(incoming_row.get("page_number") or 1), 1)
    except (TypeError, ValueError):
        page_number = 1
    rows, applied = _apply_interval(
        existing,
        page_number=page_number,
        start=start,
        end=end,
        incoming=incoming_row,
        page_text=page_text,
    )
    return HighlightResolution(
        rows=rows,
        applied=dict(applied) if applied is not None else dict(incoming_row),
    )


def resolve_highlight_intervals(
    existing: Sequence[Mapping[str, Any]],
    incoming: Mapping[str, Any],
    page_text: str | None = None,
) -> list[dict[str, Any]]:
    """Return highlight rows after applying ``incoming`` over ``existing``."""
    return resolve_highlight_state(existing, incoming, page_text).rows


def erase_highlight_intervals(
    existing: Sequence[Mapping[str, Any]],
    *,
    page_number: int,
    start: int,
    end: int,
    page_text: str | None = None,
) -> list[dict[str, Any]]:
    """Subtract ``[start, end)`` from a page's highlights without adding color."""
    rows, _ = _apply_interval(
        existing,
        page_number=max(int(page_number), 1),
        start=max(int(start), 0),
        end=max(int(end), 0),
        incoming=None,
        page_text=page_text,
    )
    return rows
