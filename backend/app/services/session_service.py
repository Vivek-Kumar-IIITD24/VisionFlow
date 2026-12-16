"""Business logic for AnalysisSession lifecycle and analytics aggregation."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import UTC, datetime

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.exceptions import ConflictError, ForbiddenError, GoneError
from app.core.security import (
    generate_session_token,
    hash_session_token,
    verify_session_token,
)
from app.database.base import utc_now
from app.database.models.analysis_session import AnalysisSession
from app.database.models.session_creation_key import SessionCreationKey
from app.database.models.vehicle_event import VehicleEvent
from app.schemas.session import (
    SessionCompleteRequest,
    SessionCreateRequest,
    SessionSummaryResponse,
    SessionUpdateRequest,
)

ALL_VEHICLE_CLASSES = ("Car", "Truck", "Bus", "Motorcycle", "Bicycle", "Moving Object")
ALL_DIRECTIONS = ("down", "up", "right", "left")


def _normalize_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _is_postgresql(db: AsyncSession) -> bool:
    bind = db.get_bind()
    return bind is not None and bind.dialect.name == "postgresql"


def compute_session_create_fingerprint(payload: SessionCreateRequest) -> str:
    """Computes a canonical SHA-256 fingerprint of a validated SessionCreateRequest."""
    started_at_utc = _normalize_utc(payload.started_at)
    canonical = {
        "source_type": payload.source_type,
        "source_label": payload.source_label,
        "detector_method": payload.detector_method,
        "model_name": payload.model_name,
        "model_version": payload.model_version,
        "execution_provider": payload.execution_provider,
        "video_width": payload.video_width,
        "video_height": payload.video_height,
        "settings_json": payload.settings_json,
        "started_at": started_at_utc.isoformat() if started_at_utc is not None else None,
    }
    serialized = json.dumps(
        canonical,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


async def _fetch_idempotency_key(
    db: AsyncSession,
    idempotency_key: uuid.UUID,
    *,
    for_share: bool = False,
) -> SessionCreationKey | None:
    stmt = select(SessionCreationKey).where(SessionCreationKey.idempotency_key == idempotency_key)
    if for_share and _is_postgresql(db):
        stmt = stmt.with_for_update(read=True)
    result = await db.execute(stmt)
    return result.scalar_one_or_none()


async def _resolve_existing_idempotency_key(
    db: AsyncSession,
    key_row: SessionCreationKey,
    raw_token: str,
    request_fingerprint: str,
    settings: Settings,
) -> AnalysisSession:
    """Validates credentials, tombstone status, and payload fingerprint for an existing key.

    Security ordering: verify Bearer token hash in constant time FIRST so unauthenticated
    callers cannot probe whether a key's payload matches or whether a session was deleted.
    """
    if not verify_session_token(
        raw_token,
        key_row.token_hash,
        pepper=settings.session_token_pepper,
    ):
        raise ForbiddenError(
            "Idempotency key is not authorized for the supplied session credentials."
        )

    if key_row.status == "deleted" or key_row.session_id is None:
        raise GoneError(
            "This session creation key belongs to a deleted session and cannot be reused.",
            code="SESSION_DELETED",
        )

    if key_row.request_fingerprint != request_fingerprint:
        raise ConflictError(
            "Idempotency key was already used with a different session creation payload.",
            code="IDEMPOTENCY_CONFLICT",
        )

    session = (
        await db.execute(select(AnalysisSession).where(AnalysisSession.id == key_row.session_id))
    ).scalar_one_or_none()
    if session is None:
        raise GoneError(
            "This session creation key belongs to a deleted session and cannot be reused.",
            code="SESSION_DELETED",
        )

    return session


def _build_session_model(
    payload: SessionCreateRequest,
    token_hash: str,
    session_id: uuid.UUID,
) -> AnalysisSession:
    started_at = _normalize_utc(payload.started_at) or utc_now()
    return AnalysisSession(
        id=session_id,
        session_token_hash=token_hash,
        source_type=payload.source_type,
        source_label=payload.source_label,
        detector_method=payload.detector_method,
        model_name=payload.model_name,
        model_version=payload.model_version,
        execution_provider=payload.execution_provider,
        video_width=payload.video_width,
        video_height=payload.video_height,
        settings_json=payload.settings_json,
        started_at=started_at,
        average_road_occupancy_pct=None if payload.detector_method == "yolox" else 0.0,
    )


async def create_analysis_session(
    db: AsyncSession,
    payload: SessionCreateRequest,
    settings: Settings,
    *,
    idempotency_key: uuid.UUID | None = None,
    client_token: str | None = None,
) -> tuple[AnalysisSession, str, bool]:
    """Creates or idempotently replays an AnalysisSession.

    Returns `(session, raw_access_token, is_replay)`.
    When `idempotency_key` and `client_token` are provided, the session and its durable
    `session_creation_keys` record are committed atomically in one database transaction.
    """
    if idempotency_key is None:
        raw_token = generate_session_token()
        token_hash = hash_session_token(raw_token, pepper=settings.session_token_pepper)
        session = _build_session_model(payload, token_hash, uuid.uuid4())
        db.add(session)
        await db.commit()
        await db.refresh(session)
        return session, raw_token, False

    if client_token is None:
        raise ValueError("client_token is required when idempotency_key is provided.")

    token_hash = hash_session_token(client_token, pepper=settings.session_token_pepper)
    fingerprint = compute_session_create_fingerprint(payload)

    existing_key = await _fetch_idempotency_key(db, idempotency_key, for_share=True)
    if existing_key is not None:
        existing_session = await _resolve_existing_idempotency_key(
            db, existing_key, client_token, fingerprint, settings
        )
        return existing_session, client_token, True

    session_id = uuid.uuid4()
    session = _build_session_model(payload, token_hash, session_id)
    key_row = SessionCreationKey(
        idempotency_key=idempotency_key,
        request_fingerprint=fingerprint,
        token_hash=token_hash,
        session_id=session_id,
        status="active",
    )
    db.add(session)
    db.add(key_row)

    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raced_key = await _fetch_idempotency_key(db, idempotency_key, for_share=True)
        if raced_key is None:
            raise
        existing_session = await _resolve_existing_idempotency_key(
            db, raced_key, client_token, fingerprint, settings
        )
        return existing_session, client_token, True

    await db.refresh(session)
    return session, client_token, False


def _apply_session_updates(session: AnalysisSession, payload: SessionUpdateRequest) -> None:
    update_data = payload.model_dump(exclude_unset=True)
    for field, value in update_data.items():
        if field == "average_road_occupancy_pct" and session.detector_method == "yolox":
            setattr(session, field, None)
        else:
            setattr(session, field, value)
    session.updated_at = utc_now()


async def update_analysis_session(
    db: AsyncSession,
    session: AnalysisSession,
    payload: SessionUpdateRequest,
) -> AnalysisSession:
    """Applies partial summary updates to an authenticated session."""
    _apply_session_updates(session, payload)
    await db.commit()
    await db.refresh(session)
    return session


async def complete_analysis_session(
    db: AsyncSession,
    session: AnalysisSession,
    payload: SessionCompleteRequest,
) -> AnalysisSession:
    """Marks a session completed and saves its final statistics."""
    _apply_session_updates(session, payload)
    session.ended_at = _normalize_utc(payload.ended_at) or utc_now()
    session.updated_at = utc_now()
    await db.commit()
    await db.refresh(session)
    return session


async def delete_analysis_session(db: AsyncSession, session: AnalysisSession) -> None:
    """Atomically tombstones any idempotency key and deletes the session & cascaded children."""
    stmt = select(SessionCreationKey).where(SessionCreationKey.session_id == session.id)
    if _is_postgresql(db):
        stmt = stmt.with_for_update()
    key_row = (await db.execute(stmt)).scalar_one_or_none()
    if key_row is not None:
        key_row.status = "deleted"
        key_row.session_id = None
        key_row.updated_at = utc_now()
        await db.flush()

    await db.delete(session)
    await db.commit()


async def build_session_summary(
    db: AsyncSession,
    session: AnalysisSession,
) -> SessionSummaryResponse:
    """Computes class-wise and direction-wise analytics summary from persisted events."""
    class_counts: dict[str, int] = {name: 0 for name in ALL_VEHICLE_CLASSES}
    directional_class_counts: dict[str, dict[str, int]] = {
        direction: {name: 0 for name in ALL_VEHICLE_CLASSES} for direction in ALL_DIRECTIONS
    }

    stmt = (
        select(
            VehicleEvent.direction,
            VehicleEvent.class_name,
            func.count(VehicleEvent.id),
        )
        .where(VehicleEvent.session_id == session.id)
        .group_by(VehicleEvent.direction, VehicleEvent.class_name)
    )
    rows = (await db.execute(stmt)).all()

    persisted_event_count = 0
    event_positive = 0
    event_negative = 0

    for direction, class_name, count in rows:
        cnt = int(count)
        persisted_event_count += cnt
        if class_name in class_counts:
            class_counts[class_name] += cnt
        if (
            direction in directional_class_counts
            and class_name in directional_class_counts[direction]
        ):
            directional_class_counts[direction][class_name] += cnt
        if direction in ("down", "right"):
            event_positive += cnt
        elif direction in ("up", "left"):
            event_negative += cnt

    total_counted = max(session.total_counted, persisted_event_count)
    positive_count = max(session.positive_direction_count, event_positive)
    negative_count = max(session.negative_direction_count, event_negative)

    started_utc = _normalize_utc(session.started_at)
    ended_utc = _normalize_utc(session.ended_at)
    duration_seconds: float | None = None
    if started_utc is not None and ended_utc is not None:
        duration_seconds = max(0.0, round((ended_utc - started_utc).total_seconds(), 2))

    road_occupancy_supported = session.detector_method == "classical"
    occupancy = session.average_road_occupancy_pct if road_occupancy_supported else None

    return SessionSummaryResponse(
        session_id=session.id,
        detector_method=session.detector_method,  # type: ignore[arg-type]
        source_type=session.source_type,  # type: ignore[arg-type]
        source_label=session.source_label,
        model_name=session.model_name,
        model_version=session.model_version,
        execution_provider=session.execution_provider,
        total_processed_frames=session.total_processed_frames,
        total_detections=session.total_detections,
        total_counted=total_counted,
        persisted_event_count=persisted_event_count,
        positive_direction_count=positive_count,
        negative_direction_count=negative_count,
        class_counts=class_counts,
        directional_class_counts=directional_class_counts,
        average_processing_fps=session.average_processing_fps,
        average_pipeline_latency_ms=session.average_pipeline_latency_ms,
        p95_pipeline_latency_ms=session.p95_pipeline_latency_ms,
        estimated_dropped_frames=session.estimated_dropped_frames,
        average_road_occupancy_pct=occupancy,
        road_occupancy_supported=road_occupancy_supported,
        started_at=started_utc or utc_now(),
        ended_at=ended_utc,
        duration_seconds=duration_seconds,
    )
