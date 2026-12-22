"""Tests for LLM fallback behaviour and the recap/chat endpoints."""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services import llm, memory
from app.services.llm import (
    LLMError,
    LLMResult,
    LLMService,
    generate_chat_answer,
    generate_recap,
    parse_recap,
)


# ---------------------------------------------------------------------------
# Fakes
# ---------------------------------------------------------------------------
class FakeRateLimitError(Exception):
    status_code = 429


class FakeGeminiModels:
    def __init__(self, outcomes: list[Any]) -> None:
        self.outcomes = list(outcomes)
        self.calls: list[dict[str, Any]] = []

    def generate_content(self, **kwargs: Any) -> SimpleNamespace:
        self.calls.append(kwargs)
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return SimpleNamespace(text=outcome)


class FakeGemini:
    def __init__(self, outcomes: list[Any]) -> None:
        self.models = FakeGeminiModels(outcomes)


class FakeGroqCompletions:
    def __init__(self, outcomes: list[Any]) -> None:
        self.outcomes = list(outcomes)
        self.calls: list[dict[str, Any]] = []

    def create(self, **kwargs: Any) -> SimpleNamespace:
        self.calls.append(kwargs)
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=outcome))])


class FakeGroq:
    def __init__(self, outcomes: list[Any]) -> None:
        self.completions = FakeGroqCompletions(outcomes)
        self.chat = SimpleNamespace(completions=self.completions)


def make_service(gemini_outcomes: list[Any], groq_outcomes: list[Any] | None = None) -> tuple[LLMService, FakeGemini, FakeGroq]:
    gemini = FakeGemini(gemini_outcomes)
    groq = FakeGroq(groq_outcomes or ["groq answer"])
    service = LLMService(
        gemini_client=gemini,  # type: ignore[arg-type]
        groq_client=groq,  # type: ignore[arg-type]
        primary_model="gemini-3.8-flash",
        secondary_model="gemini-3.5-flash-lite",
        groq_model="llama-3.3-70b-versatile",
        timeout=2,
    )
    return service, gemini, groq


class FakeLLM:
    def __init__(self, text: str, error: LLMError | None = None) -> None:
        self.text = text
        self.error = error
        self.prompts: list[str] = []

    def generate(self, prompt: str, system_instruction: str | None = None) -> LLMResult:
        self.prompts.append(prompt)
        if self.error is not None:
            raise self.error
        return LLMResult(text=self.text, provider="gemini", model="gemini-3.8-flash")


class FakeMemory:
    def __init__(
        self,
        *,
        title: str | None = "A Book",
        pages: list[tuple[int, str]] | None = None,
        current_page: int | None = None,
        passages: list[dict[str, Any]] | None = None,
        history: list[dict[str, Any]] | None = None,
        search_error: Exception | None = None,
    ) -> None:
        self.title = title
        self.pages = pages or [(1, "First page."), (2, "Second page."), (3, "Third page.")]
        self.current_page = current_page
        self.passages = passages or []
        self.history = history or []
        self.search_error = search_error
        self.saved: list[dict[str, Any]] = []
        self.search_calls: list[tuple[str, int]] = []

    def get_document(
        self, document_id: str, identity: Any = None, *, touch: bool = False
    ) -> dict[str, Any] | None:
        if self.title is None:
            return None
        progress = (
            {
                "document_id": document_id,
                "current_page": self.current_page,
                "current_paragraph": 0,
                "updated_at": None,
            }
            if self.current_page is not None
            else None
        )
        return {
            "document": {
                "id": document_id,
                "title": self.title,
                "source_type": "pdf",
                "source_url": None,
                "total_pages": len(self.pages),
                "created_at": None,
            },
            "pages": [
                {"page_number": number, "content": text} for number, text in self.pages
            ],
            "progress": progress,
        }

    def search_chunks(
        self,
        document_id: str,
        query: str,
        match_count: int = 8,
        identity: Any = None,
    ) -> list[dict[str, Any]]:
        self.search_calls.append((query, match_count))
        if self.search_error is not None:
            raise self.search_error
        return self.passages[:match_count]

    def list_chat_messages(
        self, document_id: str, identity: Any = None
    ) -> list[dict[str, Any]]:
        return list(self.history)

    def add_chat_message(
        self,
        document_id: str,
        *,
        role: str,
        content: str,
        identity: Any = None,
    ) -> dict[str, Any]:
        message = {"document_id": document_id, "role": role, "content": content}
        self.saved.append(message)
        return message


RECAP_JSON = json.dumps(
    {
        "markdown": "## Key Events / Arguments\n- The hero leaves home.\n\n## Core Lessons\n- Courage.\n\n## Where You Left Off\n- At the river.",
        "narration": "The hero leaves home. The core lesson is courage. You stopped at the river.",
    }
)


@pytest.fixture
def client_factory():
    def build(memory_service: FakeMemory, llm_service: FakeLLM) -> TestClient:
        app.dependency_overrides[memory.get_memory_service] = lambda: memory_service
        app.dependency_overrides[llm.get_llm_service] = lambda: llm_service
        return TestClient(app)

    try:
        yield build
    finally:
        app.dependency_overrides.pop(memory.get_memory_service, None)
        app.dependency_overrides.pop(llm.get_llm_service, None)


# ---------------------------------------------------------------------------
# Provider fallback
# ---------------------------------------------------------------------------
class TestFallback:
    def test_rate_limit_on_primary_uses_secondary(self) -> None:
        service, gemini, groq = make_service([FakeRateLimitError("429"), "secondary answer"])

        result = service.generate("prompt")

        assert result.text == "secondary answer"
        assert result.model == "gemini-3.5-flash-lite"
        assert [call["model"] for call in gemini.models.calls] == [
            "gemini-3.8-flash",
            "gemini-3.5-flash-lite",
        ]
        assert groq.completions.calls == []

    def test_both_gemini_models_rate_limited_falls_back_to_groq(self) -> None:
        service, _, groq = make_service(
            [FakeRateLimitError("RESOURCE_EXHAUSTED"), FakeRateLimitError("429")],
            ["groq answer"],
        )

        result = service.generate("prompt")

        assert result.text == "groq answer"
        assert result.provider == "groq"
        assert result.model == "llama-3.3-70b-versatile"
        assert groq.completions.calls[0]["model"] == "llama-3.3-70b-versatile"

    def test_timeout_on_primary_uses_secondary(self) -> None:
        service, gemini, _ = make_service([TimeoutError("read timed out"), "secondary answer"])

        result = service.generate("prompt")

        assert result.model == "gemini-3.5-flash-lite"
        assert len(gemini.models.calls) == 2

    def test_string_rate_limit_message_triggers_fallback(self) -> None:
        service, _, _ = make_service([RuntimeError("429 Too Many Requests"), "secondary answer"])

        assert service.generate("prompt").text == "secondary answer"

    def test_non_retryable_error_does_not_fall_back(self) -> None:
        service, gemini, groq = make_service([ValueError("bad request")])

        with pytest.raises(LLMError):
            service.generate("prompt")

        assert len(gemini.models.calls) == 1
        assert groq.completions.calls == []

    def test_all_providers_rate_limited_raises(self) -> None:
        service, _, groq = make_service(
            [FakeRateLimitError("429"), FakeRateLimitError("429")],
            [FakeRateLimitError("429")],
        )

        with pytest.raises(LLMError, match="All language model providers failed"):
            service.generate("prompt")

        assert len(groq.completions.calls) == 1

    def test_system_instruction_is_forwarded(self) -> None:
        service, gemini, _ = make_service(["answer"])

        service.generate("prompt", system_instruction="Be brief.")

        assert gemini.models.calls[0]["config"].system_instruction == "Be brief."


# ---------------------------------------------------------------------------
# Recap generation
# ---------------------------------------------------------------------------
class TestRecap:
    def test_parse_recap_handles_json_fences(self) -> None:
        markdown, narration = parse_recap(f"```json\n{RECAP_JSON}\n```")

        assert markdown.startswith("## Key Events")
        assert narration.startswith("The hero leaves home")

    def test_parse_recap_falls_back_to_plain_markdown(self) -> None:
        markdown, narration = parse_recap("# Title\n\nSome **bold** text.")

        assert "**bold**" in markdown
        assert narration == "Title\n\nSome bold text."

    def test_recap_stops_at_current_page(self) -> None:
        service, gemini, _ = make_service([RECAP_JSON])

        result = generate_recap(
            service,
            title="A Book",
            pages=[(1, "First page."), (2, "Second page."), (3, "Third page.")],
            up_to_page=2,
        )

        prompt = gemini.models.calls[0]["contents"]
        assert "[Page 2]" in prompt
        assert "[Page 3]" not in prompt
        assert result.to_page == 2
        assert result.markdown.startswith("## Key Events")

    def test_recap_without_progress_covers_all_pages(self) -> None:
        service, gemini, _ = make_service([RECAP_JSON])

        result = generate_recap(
            service,
            title="A Book",
            pages=[(1, "One."), (2, "Two.")],
            up_to_page=None,
        )

        assert result.to_page == 2
        assert "[Page 2]" in gemini.models.calls[0]["contents"]

    def test_recap_requires_pages(self) -> None:
        service, _, _ = make_service(["unused"])

        with pytest.raises(LLMError):
            generate_recap(service, title="Empty", pages=[], up_to_page=1)


# ---------------------------------------------------------------------------
# Chat generation
# ---------------------------------------------------------------------------
class TestChatGeneration:
    def test_answer_includes_deduplicated_citations(self) -> None:
        service, gemini, _ = make_service(["Grounded answer (p. 4)."])
        passages = [
            {"page_number": 4, "chunk_text": "alpha"},
            {"page_number": 4, "chunk_text": "beta"},
            {"page_number": 9, "chunk_text": "gamma"},
        ]

        answer = generate_chat_answer(
            service,
            title="A Book",
            question="What happened?",
            passages=passages,
            history=[],
        )

        assert answer.answer == "Grounded answer (p. 4)."
        assert answer.citations == (4, 9)
        prompt = gemini.models.calls[0]["contents"]
        assert "[Page 4] alpha" in prompt
        assert "What happened?" in prompt

    def test_uses_only_last_twenty_messages(self) -> None:
        service, gemini, _ = make_service(["answer"])
        history = [
            {"role": "user" if index % 2 else "assistant", "content": f"msg-{index}"}
            for index in range(1, 26)
        ]

        generate_chat_answer(
            service,
            title="A Book",
            question="Question",
            passages=[],
            history=history,
        )

        prompt = gemini.models.calls[0]["contents"]
        assert "msg-6" in prompt
        assert "msg-25" in prompt
        assert "msg-5" not in prompt


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------
class TestRecapEndpoint:
    def test_recap_endpoint_returns_markdown_and_narration(self, client_factory) -> None:
        memory_service = FakeMemory(current_page=2)
        llm_service = FakeLLM(RECAP_JSON)
        client = client_factory(memory_service, llm_service)

        response = client.post("/api/documents/doc-1/recap")

        assert response.status_code == 200
        body = response.json()
        assert body["document_id"] == "doc-1"
        assert body["from_page"] == 1
        assert body["to_page"] == 2
        assert body["markdown"].startswith("## Key Events")
        assert body["narration"]
        assert body["provider"] == "gemini"
        assert "[Page 3]" not in llm_service.prompts[0]

    def test_recap_endpoint_404_for_missing_document(self, client_factory) -> None:
        client = client_factory(FakeMemory(title=None), FakeLLM(RECAP_JSON))

        response = client.post("/api/documents/missing/recap")

        assert response.status_code == 404

    def test_recap_endpoint_502_when_llm_fails(self, client_factory) -> None:
        client = client_factory(
            FakeMemory(current_page=2),
            FakeLLM("", error=LLMError("down")),
        )

        response = client.post("/api/documents/doc-1/recap")

        assert response.status_code == 502


class TestChatEndpoint:
    def test_chat_endpoint_retrieves_and_persists(self, client_factory) -> None:
        memory_service = FakeMemory(
            passages=[
                {"page_number": 7, "chunk_text": "Relevant passage.", "similarity": 0.9},
            ],
            history=[{"role": "user", "content": "Earlier question."}],
        )
        llm_service = FakeLLM("Answer with a citation (p. 7).")
        client = client_factory(memory_service, llm_service)

        response = client.post(
            "/api/documents/doc-1/chat",
            json={"message": "What does page seven say?"},
        )

        assert response.status_code == 200
        body = response.json()
        assert body["answer"] == "Answer with a citation (p. 7)."
        assert body["citations"] == [7]
        assert memory_service.search_calls == [("What does page seven say?", 5)]
        assert [message["role"] for message in memory_service.saved] == ["user", "assistant"]
        assert memory_service.saved[0]["content"] == "What does page seven say?"
        assert "Relevant passage." in llm_service.prompts[0]

    def test_chat_endpoint_404_for_missing_document(self, client_factory) -> None:
        client = client_factory(FakeMemory(title=None), FakeLLM("answer"))

        response = client.post("/api/documents/missing/chat", json={"message": "Hello?"})

        assert response.status_code == 404

    def test_chat_endpoint_still_answers_when_search_fails(
        self, client_factory
    ) -> None:
        """Vector search is optional: a memory hiccup must not return 503."""
        client = client_factory(
            FakeMemory(search_error=memory.MemoryError("supabase down")),
            FakeLLM("answer"),
        )

        response = client.post("/api/documents/doc-1/chat", json={"message": "Hello?"})

        assert response.status_code == 200
        assert response.json()["answer"] == "answer"

    def test_chat_endpoint_502_when_llm_fails(self, client_factory) -> None:
        client = client_factory(
            FakeMemory(passages=[]),
            FakeLLM("", error=LLMError("down")),
        )

        response = client.post("/api/documents/doc-1/chat", json={"message": "Hello?"})

        assert response.status_code == 502
