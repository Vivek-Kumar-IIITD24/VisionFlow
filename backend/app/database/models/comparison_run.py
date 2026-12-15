"""ComparisonRun ORM model for operational Comparison Lab snapshots."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    Uuid,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.types import JSON

from app.database.base import Base, utc_now

if TYPE_CHECKING:
    from app.database.models.analysis_session import AnalysisSession


class ComparisonRun(Base):
    """Represents a recorded Classical CV vs YOLOX operational comparison run."""

    __tablename__ = "comparison_runs"
    __table_args__ = (
        UniqueConstraint(
            "session_id",
            "client_run_id",
            name="uq_comparison_runs_session_client_run",
        ),
        CheckConstraint("method IN ('classical', 'yolox')", name="valid_comparison_method"),
        CheckConstraint(
            "frames_processed >= 0 AND total_detections >= 0 AND total_counted >= 0 "
            "AND estimated_dropped_frames >= 0",
            name="non_negative_comparison_counts",
        ),
        CheckConstraint(
            "processing_fps >= 0 AND average_pipeline_latency_ms >= 0 "
            "AND p95_pipeline_latency_ms >= 0",
            name="non_negative_comparison_perf",
        ),
        CheckConstraint(
            "average_road_occupancy_pct IS NULL OR "
            "(average_road_occupancy_pct >= 0 AND average_road_occupancy_pct <= 100)",
            name="valid_comparison_occupancy",
        ),
        Index("ix_comparison_runs_session_recorded_at", "session_id", "recorded_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("analysis_sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    client_run_id: Mapped[str] = mapped_column(String(128), nullable=False)

    method: Mapped[str] = mapped_column(String(32), nullable=False)
    model_name: Mapped[str] = mapped_column(String(128), nullable=False)
    execution_provider: Mapped[str] = mapped_column(String(64), nullable=False)
    source_label: Mapped[str] = mapped_column(String(255), nullable=False)
    video_resolution: Mapped[str] = mapped_column(String(32), nullable=False)
    roi_config: Mapped[str] = mapped_column(String(64), nullable=False)
    counting_line_config: Mapped[str] = mapped_column(String(64), nullable=False)

    frames_processed: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    processing_fps: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    average_pipeline_latency_ms: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    p95_pipeline_latency_ms: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    average_inference_ms: Mapped[float | None] = mapped_column(Float, nullable=True)
    model_initialization_ms: Mapped[float | None] = mapped_column(Float, nullable=True)
    estimated_dropped_frames: Mapped[int] = mapped_column(Integer, nullable=False, default=0)

    total_detections: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    total_counted: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    directional_counts_json: Mapped[dict[str, int]] = mapped_column(
        JSON, nullable=False, default=dict
    )
    class_counts_json: Mapped[dict[str, int]] = mapped_column(JSON, nullable=False, default=dict)
    average_road_occupancy_pct: Mapped[float | None] = mapped_column(Float, nullable=True)

    recorded_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )

    session: Mapped[AnalysisSession] = relationship(
        "AnalysisSession", back_populates="comparison_runs"
    )
