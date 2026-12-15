"""Service layer for persisting and managing Comparison Lab runs."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import ForbiddenError, NotFoundError
from app.database.models.analysis_session import AnalysisSession
from app.database.models.comparison_run import ComparisonRun
from app.schemas.comparison import ComparisonRunCreateRequest


def _normalize_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


async def create_comparison_run(
    db: AsyncSession,
    session: AnalysisSession,
    payload: ComparisonRunCreateRequest,
) -> tuple[ComparisonRun, bool]:
    """Creates a ComparisonRun idempotently on `(session_id, client_run_id)`.

    Returns `(run, created_flag)`. If a retry submits the same `client_run_id`
    within the same session, returns the existing row without duplicating it.
    """
    existing_stmt = select(ComparisonRun).where(
        ComparisonRun.session_id == session.id,
        ComparisonRun.client_run_id == payload.client_run_id,
    )
    existing = (await db.execute(existing_stmt)).scalar_one_or_none()
    if existing is not None:
        return existing, False

    run = ComparisonRun(
        session_id=session.id,
        client_run_id=payload.client_run_id,
        method=payload.method,
        model_name=payload.model_name,
        execution_provider=payload.execution_provider,
        source_label=payload.source_label,
        video_resolution=payload.video_resolution,
        roi_config=payload.roi_config,
        counting_line_config=payload.counting_line_config,
        frames_processed=payload.frames_processed,
        processing_fps=payload.processing_fps,
        average_pipeline_latency_ms=payload.average_pipeline_latency_ms,
        p95_pipeline_latency_ms=payload.p95_pipeline_latency_ms,
        average_inference_ms=payload.average_inference_ms,
        model_initialization_ms=payload.model_initialization_ms,
        estimated_dropped_frames=payload.estimated_dropped_frames,
        total_detections=payload.total_detections,
        total_counted=payload.total_counted,
        directional_counts_json=payload.directional_counts_json,
        class_counts_json=payload.class_counts_json,
        average_road_occupancy_pct=payload.average_road_occupancy_pct,
        recorded_at=_normalize_utc(payload.recorded_at),
    )

    try:
        db.add(run)
        await db.commit()
        await db.refresh(run)
        return run, True
    except IntegrityError:
        await db.rollback()
        dedup = (await db.execute(existing_stmt)).scalar_one()
        return dedup, False


async def list_session_comparison_runs(
    db: AsyncSession,
    session_id: uuid.UUID,
) -> list[ComparisonRun]:
    """Lists all comparison runs belonging to an authenticated session."""
    stmt = (
        select(ComparisonRun)
        .where(ComparisonRun.session_id == session_id)
        .order_by(ComparisonRun.recorded_at.desc(), ComparisonRun.created_at.desc())
    )
    return list((await db.execute(stmt)).scalars().all())


async def delete_comparison_run_for_token(
    db: AsyncSession,
    run_id: uuid.UUID,
    raw_token: str,
    pepper: str,
) -> None:
    """Deletes a ComparisonRun only after verifying the owning session's token."""
    from app.core.security import verify_session_token

    stmt = (
        select(ComparisonRun, AnalysisSession)
        .join(AnalysisSession, ComparisonRun.session_id == AnalysisSession.id)
        .where(ComparisonRun.id == run_id)
    )
    row = (await db.execute(stmt)).one_or_none()
    if row is None:
        raise NotFoundError("Comparison run not found.")

    run, owning_session = row
    if not verify_session_token(raw_token, owning_session.session_token_hash, pepper=pepper):
        raise ForbiddenError(
            "Session access token is not authorized to delete this comparison run."
        )

    await db.delete(run)
    await db.commit()
