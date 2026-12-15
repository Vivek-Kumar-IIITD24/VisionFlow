"""AnalysisSession ORM model."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import TYPE_CHECKING, Any

from sqlalchemy import CheckConstraint, DateTime, Float, Index, Integer, String, Uuid
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.types import JSON

from app.database.base import Base, utc_now

if TYPE_CHECKING:
    from app.database.models.comparison_run import ComparisonRun
    from app.database.models.vehicle_event import VehicleEvent


class AnalysisSession(Base):
    """Represents one continuous browser-side traffic analysis session."""

    __tablename__ = "analysis_sessions"
    __table_args__ = (
        CheckConstraint(
            "source_type IN ('upload', 'synthetic_sample', 'webcam')",
            name="valid_source_type",
        ),
        CheckConstraint(
            "detector_method IN ('classical', 'yolox')",
            name="valid_detector_method",
        ),
        CheckConstraint("video_width >= 0 AND video_height >= 0", name="non_negative_dimensions"),
        CheckConstraint(
            "total_processed_frames >= 0 AND total_detections >= 0 AND total_counted >= 0",
            name="non_negative_counts",
        ),
        CheckConstraint(
            "positive_direction_count >= 0 AND negative_direction_count >= 0",
            name="non_negative_directional_counts",
        ),
        CheckConstraint(
            "average_processing_fps >= 0 AND average_pipeline_latency_ms >= 0 "
            "AND p95_pipeline_latency_ms >= 0 AND estimated_dropped_frames >= 0",
            name="non_negative_perf_metrics",
        ),
        CheckConstraint(
            "average_road_occupancy_pct IS NULL OR "
            "(average_road_occupancy_pct >= 0 AND average_road_occupancy_pct <= 100)",
            name="valid_occupancy_pct",
        ),
        Index("ix_analysis_sessions_created_at", "created_at"),
        Index("ix_analysis_sessions_detector_method", "detector_method"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    session_token_hash: Mapped[str] = mapped_column(String(64), nullable=False, index=True)

    source_type: Mapped[str] = mapped_column(String(32), nullable=False)
    source_label: Mapped[str] = mapped_column(String(255), nullable=False)
    detector_method: Mapped[str] = mapped_column(String(32), nullable=False)
    model_name: Mapped[str | None] = mapped_column(String(128), nullable=True)
    model_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    execution_provider: Mapped[str | None] = mapped_column(String(64), nullable=True)

    video_width: Mapped[int] = mapped_column(Integer, nullable=False, default=1280)
    video_height: Mapped[int] = mapped_column(Integer, nullable=False, default=720)
    settings_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)

    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    total_processed_frames: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    total_detections: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    total_counted: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    positive_direction_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    negative_direction_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)

    average_processing_fps: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    average_pipeline_latency_ms: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    p95_pipeline_latency_ms: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    estimated_dropped_frames: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    average_road_occupancy_pct: Mapped[float | None] = mapped_column(Float, nullable=True)

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )

    events: Mapped[list[VehicleEvent]] = relationship(
        "VehicleEvent",
        back_populates="session",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    comparison_runs: Mapped[list[ComparisonRun]] = relationship(
        "ComparisonRun",
        back_populates="session",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
