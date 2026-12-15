"""Transactional, idempotent VehicleEvent ingestion and paginated query service."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.database.base import utc_now
from app.database.models.analysis_session import AnalysisSession
from app.database.models.vehicle_event import VehicleEvent
from app.schemas.event import VehicleEventBatchResponse, VehicleEventCreate


def _normalize_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


async def ingest_vehicle_event_batch(
    db: AsyncSession,
    session: AnalysisSession,
    events: list[VehicleEventCreate],
) -> VehicleEventBatchResponse:
    """Persists a validated batch of events idempotently inside a single transaction.

    Deduplicates both intra-batch duplicate `client_event_id` values and previously
    persisted `(session_id, client_event_id)` rows. Uses SAVEPOINTs so concurrent
    retries hitting the unique constraint cleanly count as duplicates without
    corrupting or rolling back valid events in the batch.
    """
    seen_in_batch: set[uuid.UUID] = set()
    unique_candidates: list[VehicleEventCreate] = []
    duplicate_count = 0

    for item in events:
        if item.client_event_id in seen_in_batch:
            duplicate_count += 1
            continue
        seen_in_batch.add(item.client_event_id)
        unique_candidates.append(item)

    if unique_candidates:
        candidate_ids = [item.client_event_id for item in unique_candidates]
        existing_stmt = select(VehicleEvent.client_event_id).where(
            VehicleEvent.session_id == session.id,
            VehicleEvent.client_event_id.in_(candidate_ids),
        )
        existing_ids = set((await db.execute(existing_stmt)).scalars().all())
    else:
        existing_ids = set()

    accepted_count = 0
    for item in unique_candidates:
        if item.client_event_id in existing_ids:
            duplicate_count += 1
            continue

        row = VehicleEvent(
            session_id=session.id,
            client_event_id=item.client_event_id,
            track_id=item.track_id,
            frame_index=item.frame_index,
            class_id=item.class_id,
            class_name=item.class_name,
            confidence=item.confidence,
            source=item.source,
            direction=item.direction,
            orientation=item.orientation,
            crossing_polarity=item.crossing_polarity,
            centroid_x=item.centroid_x,
            centroid_y=item.centroid_y,
            width=item.width,
            height=item.height,
            event_timestamp=_normalize_utc(item.event_timestamp),
        )
        try:
            async with db.begin_nested():
                db.add(row)
                await db.flush()
            accepted_count += 1
        except IntegrityError:
            # Concurrent duplicate delivery hit (session_id, client_event_id) constraint
            duplicate_count += 1

    if accepted_count > 0:
        session.updated_at = utc_now()

    await db.commit()
    return VehicleEventBatchResponse(
        accepted=accepted_count,
        duplicate=duplicate_count,
        rejected=0,
        session_id=session.id,
    )


async def list_session_events(
    db: AsyncSession,
    session_id: uuid.UUID,
    *,
    class_name: str | None = None,
    direction: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[VehicleEvent], int]:
    """Returns paginated events for a single authenticated session."""
    filters = [VehicleEvent.session_id == session_id]
    if class_name:
        filters.append(VehicleEvent.class_name == class_name)
    if direction:
        filters.append(VehicleEvent.direction == direction)

    count_stmt = select(func.count(VehicleEvent.id)).where(*filters)
    total = int((await db.execute(count_stmt)).scalar_one())

    items_stmt = (
        select(VehicleEvent)
        .where(*filters)
        .order_by(VehicleEvent.event_timestamp.desc(), VehicleEvent.created_at.desc())
        .limit(limit)
        .offset(offset)
    )
    items = list((await db.execute(items_stmt)).scalars().all())
    return items, total
