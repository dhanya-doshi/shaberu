"""AI endpoints: study recaps and grounded document chat."""

from __future__ import annotations

import logging
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, status

from app.schemas import ChatRequest, ChatResponse, RecapResponse
from app.services import llm
from app.services.identity import Identity, get_identity
from app.services.llm import LLMError, LLMService, get_llm_service
from app.services.memory import (
    DocumentNotFoundError,
    MemoryError,
    MemoryService,
    get_memory_service,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/documents", tags=["ai"])

MemoryDep = Annotated[MemoryService, Depends(get_memory_service)]
LLMDep = Annotated[LLMService, Depends(get_llm_service)]
IdentityDep = Annotated[Identity, Depends(get_identity)]


def _llm_unavailable(exc: LLMError) -> HTTPException:
    logger.warning("Language model unavailable: %s", exc)
    return HTTPException(
        status_code=status.HTTP_502_BAD_GATEWAY,
        detail="The language model service is temporarily unavailable.",
    )


@router.post(
    "/{document_id}/recap",
    response_model=RecapResponse,
    summary="Recap pages 1..current_page with markdown and narration",
)
def recap_document(
    document_id: str,
    memory_service: MemoryDep,
    llm_service: LLMDep,
    identity: IdentityDep,
) -> RecapResponse:
    result = memory_service.get_document(document_id, identity)

    if result is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Document {document_id} was not found.",
        )

    document = result["document"]
    pages = [
        (int(row["page_number"]), row["content"]) for row in result.get("pages", [])
    ]
    progress = result.get("progress") or {}
    current_page = progress.get("current_page") if progress else None

    try:
        recap = llm.generate_recap(
            llm_service,
            title=document.get("title", ""),
            pages=pages,
            up_to_page=current_page,
        )
    except LLMError as exc:
        raise _llm_unavailable(exc) from exc

    return RecapResponse(
        document_id=document_id,
        from_page=recap.from_page,
        to_page=recap.to_page,
        markdown=recap.markdown,
        narration=recap.narration,
        provider=recap.provider,
        model=recap.model,
    )


@router.post(
    "/{document_id}/chat",
    response_model=ChatResponse,
    summary="Ask a grounded question about a document",
)
def chat_with_document(
    document_id: str,
    payload: ChatRequest,
    memory_service: MemoryDep,
    llm_service: LLMDep,
    identity: IdentityDep,
) -> ChatResponse:
    document = memory_service.get_document(document_id, identity)

    if document is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Document {document_id} was not found.",
        )

    try:
        passages = memory_service.search_chunks(
            document_id, payload.message, match_count=5, identity=identity
        )
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        # Vector search is an optimisation, not a requirement: answer from the
        # model's own context instead of failing the whole request.
        logger.warning("Document search unavailable; answering without passages: %s", exc)
        passages = []

    history: list[dict[str, Any]] = []
    try:
        history = memory_service.list_chat_messages(document_id, identity)[
            -llm.MAX_HISTORY_MESSAGES :
        ]
    except MemoryError as exc:
        logger.warning("Chat history unavailable; continuing without it: %s", exc)

    try:
        answer = llm.generate_chat_answer(
            llm_service,
            title=document["document"].get("title", ""),
            question=payload.message,
            passages=passages,
            history=history,
        )
    except LLMError as exc:
        raise _llm_unavailable(exc) from exc

    for role, content in (("user", payload.message), ("assistant", answer.answer)):
        try:
            memory_service.add_chat_message(
                document_id, role=role, content=content, identity=identity
            )
        except MemoryError as exc:
            # Persisting history is best effort; the answer is still useful.
            logger.warning("Could not persist %s chat message: %s", role, exc)

    return ChatResponse(
        document_id=document_id,
        answer=answer.answer,
        citations=list(answer.citations),
        provider=answer.provider,
        model=answer.model,
    )
