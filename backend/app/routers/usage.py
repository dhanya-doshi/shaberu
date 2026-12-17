"""Usage analytics endpoints: heartbeats, dashboard cards and timeframes."""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.schemas import (
    BookUsageStatsOut,
    UsageDashboardResponse,
    UsageSessionCreate,
    UsageSessionOut,
    UsageStatisticsResponse,
)
from app.services.identity import Identity, get_identity
from app.services.memory import (
    DocumentNotFoundError,
    MemoryError,
    MemoryService,
    get_memory_service,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/usage", tags=["usage"])

MemoryDep = Annotated[MemoryService, Depends(get_memory_service)]
IdentityDep = Annotated[Identity, Depends(get_identity)]


@router.post(
    "/sessions",
    response_model=UsageSessionOut,
    status_code=status.HTTP_201_CREATED,
    summary="Record one active/passive playback or reading heartbeat",
)
def record_usage_session(
    payload: UsageSessionCreate,
    service: MemoryDep,
    identity: IdentityDep,
) -> UsageSessionOut:
    try:
        row = service.record_usage(
            document_id=payload.document_id,
            mode=payload.mode,
            seconds=payload.seconds,
            words_processed=payload.words_processed,
            identity=identity,
            recorded_at=payload.recorded_at,
        )
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc
    return UsageSessionOut.model_validate(row)


@router.get(
    "/dashboard",
    response_model=UsageDashboardResponse,
    summary="Get today's input comparison and highlight of the week",
)
def get_usage_dashboard(
    service: MemoryDep,
    identity: IdentityDep,
    tz_offset_minutes: Annotated[int, Query(ge=-720, le=840)] = 0,
) -> UsageDashboardResponse:
    return UsageDashboardResponse.model_validate(
        service.usage_dashboard(
            identity, tz_offset_minutes=tz_offset_minutes
        )
    )


@router.get(
    "/statistics",
    response_model=UsageStatisticsResponse,
    summary="Get active/passive breakdowns for daily, weekly, monthly and yearly timeframes",
)
def get_usage_statistics(
    service: MemoryDep,
    identity: IdentityDep,
    tz_offset_minutes: Annotated[int, Query(ge=-720, le=840)] = 0,
) -> UsageStatisticsResponse:
    return UsageStatisticsResponse.model_validate(
        service.usage_statistics(
            identity, tz_offset_minutes=tz_offset_minutes
        )
    )


@router.get(
    "/books/{document_id}",
    response_model=BookUsageStatsOut,
    summary="Get active and passive time for one book",
)
def get_book_usage_stats(
    document_id: str,
    service: MemoryDep,
    identity: IdentityDep,
) -> BookUsageStatsOut:
    try:
        row = service.book_usage_stats(document_id, identity)
    except DocumentNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    return BookUsageStatsOut.model_validate(row)
