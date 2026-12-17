"""LLM service with multi-provider fallback and study helpers.

Provider order:

1. Google Gen AI — ``gemini-3.8-flash`` (primary)
2. Google Gen AI — ``gemini-3.5-flash-lite`` (secondary)
3. Groq — ``llama-3.3-70b-versatile`` (fallback)

Fallback happens automatically on HTTP 429 rate limits and on timeouts.
"""

from __future__ import annotations

import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from dataclasses import dataclass
from typing import Any

import httpx
from google import genai
from google.genai import types
from groq import Groq

from app.config import get_settings

logger = logging.getLogger(__name__)

MAX_HISTORY_MESSAGES = 20
MAX_RECAP_CHARS = 60_000
MAX_FORMAT_CHARS = 60_000

RATE_LIMIT_MARKERS = (
    "429",
    "rate limit",
    "rate_limit",
    "resource_exhausted",
    "too many requests",
    "quota exceeded",
)
TIMEOUT_MARKERS = ("timeout", "timed out", "deadline exceeded")

SYSTEM_INSTRUCTION = (
    "You are Shaberu, a grounded reading companion. Be accurate, concise, and "
    "never invent facts that are not supported by the supplied text."
)

_RECAP_PROMPT = """You are recapping a book for a reader who is partway through it.

Book: {title}
Pages covered: 1 to {to_page}

Produce a study recap with exactly these three sections:
1. Key Events / Arguments
2. Core Lessons
3. Where You Left Off (summarise the final page the reader reached)

Return ONLY valid JSON with two string keys:
{{
  "markdown": "Markdown recap using '## Key Events / Arguments', '## Core Lessons', and '## Where You Left Off'.",
  "narration": "A clean, natural spoken script of the recap. No markdown, no sound effects, no stage directions. 250-400 words."
}}

Source text:
{source_text}
"""

_STRUCTURED_FORMAT_PROMPT = """You repair and structure extracted document text for a reader.

Document title: {title}

Rules:
- Keep every word of the source text verbatim except for repairing broken PDF
  line wraps inside a sentence (join hyphenated or wrapped lines).
- Split the content into semantic blocks. Allowed block types:
  "heading", "paragraph", "table", "header", "footer", "footnote",
  "formula", "citation".
- Headings use level 1 (chapter/title), 2 (section) or 3 (subsection).
- Reconstruct multi-column tables into "rows" as an array of arrays of strings
  (first row is the header row). Use text for every non-table block.
- Tag running headers/footers, appendix markers, footnotes, citations, and
  displayed formulas with their block type instead of paragraph.

Return ONLY valid JSON with this shape:
{{
  "pages": [
    {{
      "page": 1,
      "blocks": [
        {{"block_type": "heading", "text": "...", "level": 1}},
        {{"block_type": "paragraph", "text": "..."}},
        {{"block_type": "table", "rows": [["Col A", "Col B"], ["1", "2"]]}}
      ]
    }}
  ]
}}

Source pages:
{source_text}
"""

_CHAT_PROMPT = """Answer the reader's question using ONLY the passages below.

Book: {title}
Cite every factual claim with the page it came from, for example (p. 12).
If the passages do not contain the answer, say so plainly.

Passages:
{passages}

Conversation so far (oldest first):
{history}

Reader's question: {question}

Answer:
"""


class LLMError(RuntimeError):
    """Raised when no language model provider can answer."""


@dataclass(frozen=True)
class LLMResult:
    """Text plus the provider that produced it."""

    text: str
    provider: str
    model: str


@dataclass(frozen=True)
class RecapResult:
    """Structured recap returned to clients."""

    markdown: str
    narration: str
    from_page: int
    to_page: int
    provider: str
    model: str


@dataclass(frozen=True)
class ChatAnswer:
    """Grounded chat answer with the pages used as citations."""

    answer: str
    citations: tuple[int, ...]
    provider: str
    model: str


@dataclass(frozen=True)
class StructuredFormatResult:
    """AI-formatted structured document plus the provider that produced it."""

    document: Any
    provider: str
    model: str


def _error_markers(exc: BaseException) -> str:
    return f"{type(exc).__name__}: {exc}".lower()


def is_rate_limit_error(exc: BaseException) -> bool:
    """Detect HTTP 429 / quota exhaustion across SDK error shapes."""
    for attribute in ("status_code", "code"):
        value = getattr(exc, attribute, None)
        if value in (429, "429", "RESOURCE_EXHAUSTED", "resource_exhausted"):
            return True

    response = getattr(exc, "response", None)
    if getattr(response, "status_code", None) == 429:
        return True

    return any(marker in _error_markers(exc) for marker in RATE_LIMIT_MARKERS)


def is_timeout_error(exc: BaseException) -> bool:
    """Detect provider timeouts."""
    if isinstance(exc, (TimeoutError, FutureTimeoutError, httpx.TimeoutException)):
        return True
    return any(marker in _error_markers(exc) for marker in TIMEOUT_MARKERS)


def should_fallback(exc: BaseException) -> bool:
    """Only rate limits and timeouts move the chain to the next provider."""
    return is_rate_limit_error(exc) or is_timeout_error(exc)


def _call_with_timeout(call: Any, timeout: float) -> str:
    executor = ThreadPoolExecutor(max_workers=1)
    try:
        future = executor.submit(call)
        return future.result(timeout=timeout)
    finally:
        executor.shutdown(wait=False, cancel_futures=True)


class LLMService:
    """Generate text across Gemini and Groq with automatic fallback."""

    def __init__(
        self,
        gemini_client: genai.Client | None = None,
        groq_client: Groq | None = None,
        *,
        primary_model: str | None = None,
        secondary_model: str | None = None,
        groq_model: str | None = None,
        timeout: float | None = None,
    ) -> None:
        settings = get_settings()
        self._gemini = gemini_client
        self._groq = groq_client
        self.primary_model = primary_model or settings.gemini_model_primary
        self.secondary_model = secondary_model or settings.gemini_model_secondary
        self.groq_model = groq_model or settings.groq_model
        self.timeout = settings.llm_timeout_seconds if timeout is None else timeout

    def _gemini_client(self) -> genai.Client:
        if self._gemini is None:
            settings = get_settings()
            if not settings.gemini_api_key:
                raise LLMError("GEMINI_API_KEY is not configured.")
            self._gemini = genai.Client(api_key=settings.gemini_api_key)
        return self._gemini

    def _groq_client(self) -> Groq:
        if self._groq is None:
            settings = get_settings()
            if not settings.groq_api_key:
                raise LLMError("GROQ_API_KEY is not configured.")
            self._groq = Groq(api_key=settings.groq_api_key)
        return self._groq

    def _generate_gemini(self, model: str, prompt: str, system_instruction: str | None) -> str:
        config = (
            types.GenerateContentConfig(system_instruction=system_instruction)
            if system_instruction
            else None
        )
        response = self._gemini_client().models.generate_content(
            model=model,
            contents=prompt,
            config=config,
        )
        return response.text or ""

    def _generate_groq(self, model: str, prompt: str, system_instruction: str | None) -> str:
        messages: list[dict[str, str]] = []
        if system_instruction:
            messages.append({"role": "system", "content": system_instruction})
        messages.append({"role": "user", "content": prompt})
        response = self._groq_client().chat.completions.create(
            model=model,
            messages=messages,
            temperature=0.3,
        )
        return response.choices[0].message.content or ""

    def generate(self, prompt: str, system_instruction: str | None = SYSTEM_INSTRUCTION) -> LLMResult:
        """Generate text, falling back on rate limits and timeouts."""
        attempts: list[tuple[str, str, Any]] = [
            (
                "gemini",
                self.primary_model,
                lambda: self._generate_gemini(self.primary_model, prompt, system_instruction),
            ),
            (
                "gemini",
                self.secondary_model,
                lambda: self._generate_gemini(self.secondary_model, prompt, system_instruction),
            ),
            (
                "groq",
                self.groq_model,
                lambda: self._generate_groq(self.groq_model, prompt, system_instruction),
            ),
        ]

        last_error: BaseException | None = None
        for provider, model, call in attempts:
            try:
                text = _call_with_timeout(call, self.timeout)
            except Exception as exc:
                if not should_fallback(exc):
                    raise LLMError(f"{provider} model {model} failed: {exc}") from exc
                logger.warning(
                    "%s model %s unavailable (%s); trying next provider",
                    provider,
                    model,
                    type(exc).__name__,
                )
                last_error = exc
                continue

            cleaned = (text or "").strip()
            if cleaned:
                return LLMResult(text=cleaned, provider=provider, model=model)
            last_error = LLMError(f"{provider} model {model} returned an empty response.")

        raise LLMError("All language model providers failed.") from last_error


def _truncate(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    cutoff = text.rfind("\n", 0, limit)
    cutoff = cutoff if cutoff > 0 else limit
    return text[:cutoff] + "\n\n[... truncated ...]"


def _render_pages(pages: list[tuple[int, str]]) -> str:
    return "\n\n".join(f"[Page {number}]\n{text}" for number, text in pages)


def strip_code_fences(text: str) -> str:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```[a-zA-Z]*\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    return cleaned.strip()


def markdown_to_narration(markdown: str) -> str:
    """Turn markdown into a clean spoken script."""
    text = re.sub(r"```.*?```", " ", markdown, flags=re.DOTALL)
    text = re.sub(r"!\[[^\]]*]\([^)]*\)", " ", text)
    text = re.sub(r"\[([^\]]+)]\([^)]*\)", r"\1", text)
    text = re.sub(r"^#{1,6}\s*", "", text, flags=re.MULTILINE)
    text = re.sub(r"[*_`>#]", "", text)
    paragraphs = [re.sub(r"\s+", " ", block).strip() for block in text.split("\n\n")]
    return "\n\n".join(block for block in paragraphs if block)


def parse_recap(raw: str) -> tuple[str, str]:
    """Extract markdown and narration from a model response."""
    payload: dict[str, Any] | None = None
    cleaned = strip_code_fences(raw)
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            candidate = json.loads(cleaned[start : end + 1])
            if isinstance(candidate, dict):
                payload = candidate
        except json.JSONDecodeError:
            payload = None

    if payload is None:
        markdown = cleaned
        return markdown, markdown_to_narration(markdown)

    markdown = str(payload.get("markdown") or "").strip() or cleaned
    narration = str(payload.get("narration") or "").strip() or markdown_to_narration(markdown)
    return markdown, narration


def generate_recap(
    llm: LLMService,
    *,
    title: str,
    pages: list[tuple[int, str]],
    up_to_page: int | None,
) -> RecapResult:
    """Recap pages 1..up_to_page of a document."""
    if not pages:
        raise LLMError("The document has no text to recap.")

    available_last = max(number for number, _ in pages)
    last_page = up_to_page if up_to_page and up_to_page >= 1 else available_last
    last_page = min(last_page, available_last)
    selected = [(number, text) for number, text in pages if number <= last_page]
    if not selected:
        raise LLMError("No pages are available for the requested recap.")

    source_text = _truncate(_render_pages(selected), MAX_RECAP_CHARS)
    prompt = _RECAP_PROMPT.format(
        title=title or "Untitled document",
        to_page=last_page,
        source_text=source_text,
    )
    result = llm.generate(prompt)
    markdown, narration = parse_recap(result.text)
    return RecapResult(
        markdown=markdown,
        narration=narration,
        from_page=1,
        to_page=last_page,
        provider=result.provider,
        model=result.model,
    )


def _format_history(history: list[dict[str, Any]]) -> str:
    recent = history[-MAX_HISTORY_MESSAGES:]
    if not recent:
        return "(no previous conversation)"
    labels = {"user": "Reader", "assistant": "Shaberu", "system": "System"}
    return "\n".join(
        f"{labels.get(str(message.get('role')), 'Reader')}: {message.get('content', '')}"
        for message in recent
    )


def _format_passages(passages: list[dict[str, Any]]) -> str:
    if not passages:
        return "(no relevant passages were found)"
    return "\n\n".join(
        f"[Page {passage.get('page_number')}] {passage.get('chunk_text', '')}"
        for passage in passages
    )


def generate_chat_answer(
    llm: LLMService,
    *,
    title: str,
    question: str,
    passages: list[dict[str, Any]],
    history: list[dict[str, Any]],
) -> ChatAnswer:
    """Answer a question using retrieved passages and recent chat history."""
    prompt = _CHAT_PROMPT.format(
        title=title or "Untitled document",
        passages=_format_passages(passages),
        history=_format_history(history),
        question=question,
    )
    result = llm.generate(prompt)
    citations = sorted(
        {
            int(passage["page_number"])
            for passage in passages
            if passage.get("page_number") is not None
        }
    )
    return ChatAnswer(
        answer=result.text,
        citations=tuple(citations),
        provider=result.provider,
        model=result.model,
    )


def parse_structured_pages(raw: str) -> dict[int, list[dict[str, Any]]]:
    """Extract ``{page_number: [block dicts]}`` from a model JSON response."""
    cleaned = strip_code_fences(raw)
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start == -1 or end <= start:
        return {}
    try:
        payload = json.loads(cleaned[start : end + 1])
    except json.JSONDecodeError:
        return {}
    if not isinstance(payload, dict):
        return {}
    pages = payload.get("pages")
    if not isinstance(pages, list):
        return {}
    parsed: dict[int, list[dict[str, Any]]] = {}
    for page in pages:
        if not isinstance(page, dict):
            continue
        try:
            number = max(int(page.get("page")), 1)
        except (TypeError, ValueError):
            continue
        blocks = page.get("blocks")
        if not isinstance(blocks, list):
            continue
        valid: list[dict[str, Any]] = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            block_type = str(block.get("block_type") or "paragraph").strip().lower()
            text = str(block.get("text") or "").strip()
            rows_raw = block.get("rows")
            rows: list[list[str]] = []
            if isinstance(rows_raw, list):
                for row in rows_raw:
                    if isinstance(row, (list, tuple)):
                        rows.append([str(cell or "").strip() for cell in row])
            if block_type == "table":
                if not rows and not text:
                    continue
            elif not text:
                continue
            try:
                level = int(block.get("level") or 0)
            except (TypeError, ValueError):
                level = 0
            valid.append(
                {
                    "block_type": block_type,
                    "text": text,
                    "level": level,
                    "rows": rows,
                }
            )
        if valid:
            parsed[number] = valid
    return parsed


def format_document(
    llm: LLMService,
    *,
    title: str,
    document: Any,
) -> StructuredFormatResult:
    """Run the AI-Enhanced extraction formatting pass over parsed pages.

    The deterministic pages are sent to the model and repaired into semantic
    blocks with clean HTML/Markdown. Pages the model omits or returns invalidly
    are kept with their deterministic extraction.
    """
    from app.services import parser as parser_service

    source_pages: list[tuple[int, str]] = [
        (page.number, page.text) for page in document.pages
    ]
    if not source_pages:
        return StructuredFormatResult(
            document=document,
            provider="deterministic",
            model="none",
        )
    prompt = _STRUCTURED_FORMAT_PROMPT.format(
        title=title or "Untitled document",
        source_text=_truncate(_render_pages(source_pages), MAX_FORMAT_CHARS),
    )
    result = llm.generate(prompt)
    parsed_pages = parse_structured_pages(result.text)

    rebuilt: list[Any] = []
    for original in document.pages:
        ai_blocks = parsed_pages.get(original.number)
        if not ai_blocks:
            rebuilt.append(original)
            continue
        blocks = []
        for raw_block in ai_blocks:
            block_type = str(raw_block.get("block_type") or "paragraph")
            blocks.append(
                parser_service.make_block(
                    block_type,
                    str(raw_block.get("text") or ""),
                    level=int(raw_block.get("level") or 0),
                    rows=raw_block.get("rows") or None,
                    source="ai",
                )
            )
        page = parser_service.build_page(original.number, blocks)
        rebuilt.append(page if page.text else original)

    rebuilt_pages = tuple(rebuilt)
    return StructuredFormatResult(
        document=parser_service.ParsedDocument(
            kind=document.kind,
            pages=rebuilt_pages,
            format_mode="ai",
        ),
        provider=result.provider,
        model=result.model,
    )


def get_llm_service() -> LLMService:
    """FastAPI dependency returning an LLM service."""
    return LLMService()
