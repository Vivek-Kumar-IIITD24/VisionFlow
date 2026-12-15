"""Comparison Lab operational run persistence routes."""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.security import (
    get_authorized_session,
    get_bearer_token,
    verify_session_ownership,
)
from app.database.models.analysis_session import AnalysisSession
from app.database.session import get_db_session
from app.schemas.comparison import (
    ComparisonRunCreateRequest,
    ComparisonRunListResponse,
    ComparisonRunResponse,
)
from app.services.comparison_service import (
    create_comparison_run,
    delete_comparison_run_for_token,
    list_session_comparison_runs,
)

router = APIRouter(tags=["Comparison Lab"])


@router.post(
    "/comparison-runs",
    response_model=ComparisonRunResponse,
    status_code=status.HTTP_201_CREATED,
)
async def persist_comparison_run(
    payload: ComparisonRunCreateRequest,
    response: Response,
    raw_token: str = Depends(get_bearer_token),
    db: AsyncSession = Depends(get_db_session),
    settings: Settings = Depends(get_settings),
) -> ComparisonRunResponse:
    """Persists an operational Comparison Lab run for the authenticated session."""
    session = await verify_session_ownership(payload.session_id, raw_token, db, settings)
    run, created = await create_comparison_run(db, session, payload)
    if not created:
        response.status_code = status.HTTP_200_OK
    return ComparisonRunResponse.model_validate(run)


@router.get(
    "/sessions/{session_id}/comparison-runs",
    response_model=ComparisonRunListResponse,
)
async def get_session_comparison_runs(
    session: AnalysisSession = Depends(get_authorized_session),
    db: AsyncSession = Depends(get_db_session),
) -> ComparisonRunListResponse:
    """Lists Comparison Lab runs owned by the authenticated session."""
    runs = await list_session_comparison_runs(db, session.id)
    return ComparisonRunListResponse(
        items=[ComparisonRunResponse.model_validate(run) for run in runs],
        total=len(runs),
    )


@router.delete("/comparison-runs/{run_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_comparison_run(
    run_id: uuid.UUID,
    raw_token: str = Depends(get_bearer_token),
    db: AsyncSession = Depends(get_db_session),
    settings: Settings = Depends(get_settings),
) -> Response:
    """Deletes a Comparison Lab run after verifying owning session authorization."""
    await delete_comparison_run_for_token(
        db,
        run_id,
        raw_token,
        pepper=settings.session_token_pepper,
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
