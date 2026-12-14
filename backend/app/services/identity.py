"""Request identity: a signed-in Supabase user and/or a persistent guest id."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from typing import Annotated

from fastapi import Header, HTTPException, status


@dataclass(frozen=True)
class Identity:
    """Who owns the documents touched by this request."""

    user_id: str | None = None
    guest_id: str | None = None

    @property
    def is_authenticated(self) -> bool:
        return self.user_id is not None

    @property
    def is_anonymous(self) -> bool:
        return self.user_id is None and self.guest_id is None

    def clauses(self) -> list[tuple[str, str]]:
        cases: list[tuple[str, str]] = []
        if self.user_id:
            cases.append(("user_id", self.user_id))
        if self.guest_id:
            cases.append(("guest_id", self.guest_id))
        return cases


def _parse_uuid(value: str | None, header: str) -> str | None:
    if value is None or not value.strip():
        return None
    try:
        return str(uuid.UUID(value.strip()))
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{header} must be a valid UUID.",
        ) from exc


def get_identity(
    x_user_id: Annotated[str | None, Header(alias="X-User-Id")] = None,
    x_guest_id: Annotated[str | None, Header(alias="X-Guest-Id")] = None,
) -> Identity:
    """Resolve the caller from explicit user/guest headers.

    Guests get a stable UUID from the browser, which lets the library work
    without an account. Signing in adds ``X-User-Id`` and the backend migrates
    the guest's documents on the next claim.

    Headers are optional: health checks, scripts and older clients keep working
    in a single-tenant legacy mode where nothing is filtered.
    """
    return Identity(
        user_id=_parse_uuid(x_user_id, "X-User-Id"),
        guest_id=_parse_uuid(x_guest_id, "X-Guest-Id"),
    )
