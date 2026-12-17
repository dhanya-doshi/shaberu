"""Support endpoints: direct issue reporting with rate limiting."""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, status

from app.schemas import SupportReportRequest, SupportReportResponse
from app.services.support import (
    IssueReporter,
    SupportRateLimitError,
    get_issue_reporter,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/support", tags=["support"])

ReporterDep = Annotated[IssueReporter, Depends(get_issue_reporter)]


def _client_key(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        first = forwarded.split(",")[0].strip()
        if first:
            return first
    return request.client.host if request.client else "unknown"


@router.post(
    "/report",
    response_model=SupportReportResponse,
    summary="Forward a bug, feature request or audio issue report",
)
def report_issue(
    payload: SupportReportRequest,
    request: Request,
    reporter: ReporterDep,
) -> SupportReportResponse:
    try:
        delivery = reporter.submit(payload, client_key=_client_key(request))
    except SupportRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many reports submitted. Please wait a few minutes and try again.",
            headers={"Retry-After": str(max(int(exc.retry_after), 1))},
        ) from exc

    return SupportReportResponse(
        delivered=delivery.delivered,
        delivery=delivery.delivery,
        message=delivery.message,
        mailto_url=delivery.mailto_url,
    )
