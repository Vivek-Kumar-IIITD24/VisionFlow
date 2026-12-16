"""Analysis session lifecycle and summary REST endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Header, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.exceptions import BadRequestError
from app.core.security import (
    get_authorized_session,
    parse_idempotency_key,
    validate_client_session_token,
)
from app.database.models.analysis_session import AnalysisSession
from app.database.session import get_db_session
from app.schemas.session import (
    SessionCompleteRequest,
    SessionCreateRequest,
    SessionCreateResponse,
    SessionResponse,
    SessionSummaryResponse,
    SessionUpdateRequest,
)
from app.services.session_service import (
    build_session_summary,
    complete_analysis_session,
    create_analysis_session,
    delete_analysis_session,
    update_analysis_session,
)

router = APIRouter(prefix="/sessions", tags=["Sessions"])


@router.post(
    "",
    response_model=SessionCreateResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_session(
    payload: SessionCreateRequest,
    response: Response,
    idempotency_key_header: str | None = Header(default=None, alias="Idempotency-Key"),
    authorization: str | None = Header(default=None, alias="Authorization"),
    db: AsyncSession = Depends(get_db_session),
    settings: Settings = Depends(get_settings),
) -> SessionCreateResponse:
    """Creates a new analysis session idempotently using client-generated credentials."""
    idempotency_key = parse_idempotency_key(idempotency_key_header)
    client_token: str | None = None

    if idempotency_key is not None:
        client_token = validate_client_session_token(authorization, idempotency_key)
    elif authorization is not None:
        raise BadRequestError(
            "Idempotency-Key header is required when supplying a client session token.",
            code="MISSING_IDEMPOTENCY_KEY",
        )

    session, raw_token, is_replay = await create_analysis_session(
        db,
        payload,
        settings,
        idempotency_key=idempotency_key,
        client_token=client_token,
    )
    response.status_code = status.HTTP_200_OK if is_replay else status.HTTP_201_CREATED
    return SessionCreateResponse(
        session=SessionResponse.model_validate(session),
        access_token=raw_token,
    )


@router.get("/{session_id}", response_model=SessionResponse)
async def get_session(
    session: AnalysisSession = Depends(get_authorized_session),
) -> SessionResponse:
    """Returns metadata and metrics for the authenticated session."""
    return SessionResponse.model_validate(session)


@router.patch("/{session_id}", response_model=SessionResponse)
async def patch_session(
    payload: SessionUpdateRequest,
    session: AnalysisSession = Depends(get_authorized_session),
    db: AsyncSession = Depends(get_db_session),
) -> SessionResponse:
    """Updates permitted summary fields on the authenticated session."""
    updated = await update_analysis_session(db, session, payload)
    return SessionResponse.model_validate(updated)


@router.post("/{session_id}/complete", response_model=SessionResponse)
async def complete_session(
    payload: SessionCompleteRequest,
    session: AnalysisSession = Depends(get_authorized_session),
    db: AsyncSession = Depends(get_db_session),
) -> SessionResponse:
    """Marks the authenticated session completed and stores final statistics."""
    completed = await complete_analysis_session(db, session, payload)
    return SessionResponse.model_validate(completed)


@router.delete("/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_session(
    session: AnalysisSession = Depends(get_authorized_session),
    db: AsyncSession = Depends(get_db_session),
) -> Response:
    """Deletes the authenticated session and all cascaded events and comparison runs."""
    await delete_analysis_session(db, session)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{session_id}/summary", response_model=SessionSummaryResponse)
async def get_session_summary(
    session: AnalysisSession = Depends(get_authorized_session),
    db: AsyncSession = Depends(get_db_session),
) -> SessionSummaryResponse:
    """Returns aggregated directional, class-wise, and performance analytics for a session."""
    return await build_session_summary(db, session)
