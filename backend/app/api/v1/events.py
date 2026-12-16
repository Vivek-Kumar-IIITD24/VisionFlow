"""Idempotent VehicleEvent batch ingestion and paginated retrieval routes."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query, status
from fastapi.exceptions import RequestValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.security import get_authorized_session
from app.database.models.analysis_session import AnalysisSession
from app.database.session import get_db_session
from app.schemas.event import (
    CrossingDirection,
    VehicleClassName,
    VehicleEventBatchRequest,
    VehicleEventBatchResponse,
    VehicleEventListResponse,
    VehicleEventResponse,
)
from app.services.event_service import ingest_vehicle_event_batch, list_session_events

router = APIRouter(prefix="/sessions/{session_id}/events", tags=["Vehicle Events"])


@router.post(
    "/batch",
    response_model=VehicleEventBatchResponse,
    status_code=status.HTTP_200_OK,
)
async def ingest_event_batch(
    payload: VehicleEventBatchRequest,
    session: AnalysisSession = Depends(get_authorized_session),
    db: AsyncSession = Depends(get_db_session),
    settings: Settings = Depends(get_settings),
) -> VehicleEventBatchResponse:
    """Ingests up to MAX_EVENT_BATCH_SIZE crossing events idempotently within a DB transaction."""
    if len(payload.events) > settings.max_event_batch_size:
        raise RequestValidationError(
            [
                {
                    "loc": ("body", "events"),
                    "msg": (
                        f"Batch size {len(payload.events)} exceeds configured "
                        f"MAX_EVENT_BATCH_SIZE ({settings.max_event_batch_size})."
                    ),
                    "type": "too_long",
                }
            ]
        )
    return await ingest_vehicle_event_batch(db, session, payload.events)


@router.get("", response_model=VehicleEventListResponse)
async def get_session_events(
    session: AnalysisSession = Depends(get_authorized_session),
    db: AsyncSession = Depends(get_db_session),
    class_name: VehicleClassName | None = Query(default=None),
    direction: CrossingDirection | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0, le=100_000),
) -> VehicleEventListResponse:
    """Returns paginated crossing events for the authenticated session."""
    items, total = await list_session_events(
        db,
        session.id,
        class_name=class_name,
        direction=direction,
        limit=limit,
        offset=offset,
    )
    return VehicleEventListResponse(
        items=[VehicleEventResponse.model_validate(row) for row in items],
        total=total,
        limit=limit,
        offset=offset,
    )
