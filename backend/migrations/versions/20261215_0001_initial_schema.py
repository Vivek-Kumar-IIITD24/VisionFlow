"""Initial VisionFlow Phase 3 schema: analysis_sessions, vehicle_events, comparison_runs.

Revision ID: 20261215_0001
Revises: None
Create Date: 2026-12-15 00:01:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20261215_0001"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "analysis_sessions",
        sa.Column("id", sa.Uuid(as_uuid=True), nullable=False),
        sa.Column("session_token_hash", sa.String(length=64), nullable=False),
        sa.Column("source_type", sa.String(length=32), nullable=False),
        sa.Column("source_label", sa.String(length=255), nullable=False),
        sa.Column("detector_method", sa.String(length=32), nullable=False),
        sa.Column("model_name", sa.String(length=128), nullable=True),
        sa.Column("model_version", sa.String(length=64), nullable=True),
        sa.Column("execution_provider", sa.String(length=64), nullable=True),
        sa.Column("video_width", sa.Integer(), nullable=False),
        sa.Column("video_height", sa.Integer(), nullable=False),
        sa.Column("settings_json", sa.JSON(), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("total_processed_frames", sa.Integer(), nullable=False),
        sa.Column("total_detections", sa.Integer(), nullable=False),
        sa.Column("total_counted", sa.Integer(), nullable=False),
        sa.Column("positive_direction_count", sa.Integer(), nullable=False),
        sa.Column("negative_direction_count", sa.Integer(), nullable=False),
        sa.Column("average_processing_fps", sa.Float(), nullable=False),
        sa.Column("average_pipeline_latency_ms", sa.Float(), nullable=False),
        sa.Column("p95_pipeline_latency_ms", sa.Float(), nullable=False),
        sa.Column("estimated_dropped_frames", sa.Integer(), nullable=False),
        sa.Column("average_road_occupancy_pct", sa.Float(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "source_type IN ('upload', 'synthetic_sample', 'webcam')",
            name=op.f("ck_analysis_sessions_valid_source_type"),
        ),
        sa.CheckConstraint(
            "detector_method IN ('classical', 'yolox')",
            name=op.f("ck_analysis_sessions_valid_detector_method"),
        ),
        sa.CheckConstraint(
            "video_width >= 0 AND video_height >= 0",
            name=op.f("ck_analysis_sessions_non_negative_dimensions"),
        ),
        sa.CheckConstraint(
            "total_processed_frames >= 0 AND total_detections >= 0 AND total_counted >= 0",
            name=op.f("ck_analysis_sessions_non_negative_counts"),
        ),
        sa.CheckConstraint(
            "positive_direction_count >= 0 AND negative_direction_count >= 0",
            name=op.f("ck_analysis_sessions_non_negative_directional_counts"),
        ),
        sa.CheckConstraint(
            "average_processing_fps >= 0 AND average_pipeline_latency_ms >= 0 "
            "AND p95_pipeline_latency_ms >= 0 AND estimated_dropped_frames >= 0",
            name=op.f("ck_analysis_sessions_non_negative_perf_metrics"),
        ),
        sa.CheckConstraint(
            "average_road_occupancy_pct IS NULL OR "
            "(average_road_occupancy_pct >= 0 AND average_road_occupancy_pct <= 100)",
            name=op.f("ck_analysis_sessions_valid_occupancy_pct"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_analysis_sessions")),
    )
    op.create_index(
        "ix_analysis_sessions_created_at",
        "analysis_sessions",
        ["created_at"],
        unique=False,
    )
    op.create_index(
        "ix_analysis_sessions_detector_method",
        "analysis_sessions",
        ["detector_method"],
        unique=False,
    )
    op.create_index(
        op.f("ix_analysis_sessions_session_token_hash"),
        "analysis_sessions",
        ["session_token_hash"],
        unique=False,
    )

    op.create_table(
        "vehicle_events",
        sa.Column("id", sa.Uuid(as_uuid=True), nullable=False),
        sa.Column("session_id", sa.Uuid(as_uuid=True), nullable=False),
        sa.Column("client_event_id", sa.Uuid(as_uuid=True), nullable=False),
        sa.Column("track_id", sa.Integer(), nullable=False),
        sa.Column("frame_index", sa.Integer(), nullable=False),
        sa.Column("class_id", sa.Integer(), nullable=True),
        sa.Column("class_name", sa.String(length=32), nullable=False),
        sa.Column("confidence", sa.Float(), nullable=True),
        sa.Column("source", sa.String(length=32), nullable=False),
        sa.Column("direction", sa.String(length=16), nullable=False),
        sa.Column("orientation", sa.String(length=16), nullable=False),
        sa.Column("crossing_polarity", sa.String(length=32), nullable=False),
        sa.Column("centroid_x", sa.Float(), nullable=False),
        sa.Column("centroid_y", sa.Float(), nullable=False),
        sa.Column("width", sa.Float(), nullable=False),
        sa.Column("height", sa.Float(), nullable=False),
        sa.Column("event_timestamp", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "track_id >= 0 AND frame_index >= 0",
            name=op.f("ck_vehicle_events_non_negative_track_frame"),
        ),
        sa.CheckConstraint(
            "confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0)",
            name=op.f("ck_vehicle_events_valid_confidence_range"),
        ),
        sa.CheckConstraint(
            "source IN ('classical', 'yolox')",
            name=op.f("ck_vehicle_events_valid_event_source"),
        ),
        sa.CheckConstraint(
            "direction IN ('down', 'up', 'right', 'left')",
            name=op.f("ck_vehicle_events_valid_event_direction"),
        ),
        sa.CheckConstraint(
            "orientation IN ('horizontal', 'vertical')",
            name=op.f("ck_vehicle_events_valid_event_orientation"),
        ),
        sa.CheckConstraint(
            "crossing_polarity IN ('negative_to_positive', 'positive_to_negative')",
            name=op.f("ck_vehicle_events_valid_crossing_polarity"),
        ),
        sa.CheckConstraint(
            "width >= 0 AND height >= 0",
            name=op.f("ck_vehicle_events_non_negative_box_size"),
        ),
        sa.ForeignKeyConstraint(
            ["session_id"],
            ["analysis_sessions.id"],
            name=op.f("fk_vehicle_events_session_id_analysis_sessions"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_vehicle_events")),
        sa.UniqueConstraint(
            "session_id",
            "client_event_id",
            name="uq_vehicle_events_session_client_event",
        ),
    )
    op.create_index(
        op.f("ix_vehicle_events_session_id"),
        "vehicle_events",
        ["session_id"],
        unique=False,
    )
    op.create_index(
        "ix_vehicle_events_session_class",
        "vehicle_events",
        ["session_id", "class_name"],
        unique=False,
    )
    op.create_index(
        "ix_vehicle_events_session_direction",
        "vehicle_events",
        ["session_id", "direction"],
        unique=False,
    )
    op.create_index(
        "ix_vehicle_events_session_timestamp",
        "vehicle_events",
        ["session_id", "event_timestamp"],
        unique=False,
    )

    op.create_table(
        "comparison_runs",
        sa.Column("id", sa.Uuid(as_uuid=True), nullable=False),
        sa.Column("session_id", sa.Uuid(as_uuid=True), nullable=False),
        sa.Column("client_run_id", sa.String(length=128), nullable=False),
        sa.Column("method", sa.String(length=32), nullable=False),
        sa.Column("model_name", sa.String(length=128), nullable=False),
        sa.Column("execution_provider", sa.String(length=64), nullable=False),
        sa.Column("source_label", sa.String(length=255), nullable=False),
        sa.Column("video_resolution", sa.String(length=32), nullable=False),
        sa.Column("roi_config", sa.String(length=64), nullable=False),
        sa.Column("counting_line_config", sa.String(length=64), nullable=False),
        sa.Column("frames_processed", sa.Integer(), nullable=False),
        sa.Column("processing_fps", sa.Float(), nullable=False),
        sa.Column("average_pipeline_latency_ms", sa.Float(), nullable=False),
        sa.Column("p95_pipeline_latency_ms", sa.Float(), nullable=False),
        sa.Column("average_inference_ms", sa.Float(), nullable=True),
        sa.Column("model_initialization_ms", sa.Float(), nullable=True),
        sa.Column("estimated_dropped_frames", sa.Integer(), nullable=False),
        sa.Column("total_detections", sa.Integer(), nullable=False),
        sa.Column("total_counted", sa.Integer(), nullable=False),
        sa.Column("directional_counts_json", sa.JSON(), nullable=False),
        sa.Column("class_counts_json", sa.JSON(), nullable=False),
        sa.Column("average_road_occupancy_pct", sa.Float(), nullable=True),
        sa.Column("recorded_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "method IN ('classical', 'yolox')",
            name=op.f("ck_comparison_runs_valid_comparison_method"),
        ),
        sa.CheckConstraint(
            "frames_processed >= 0 AND total_detections >= 0 AND total_counted >= 0 "
            "AND estimated_dropped_frames >= 0",
            name=op.f("ck_comparison_runs_non_negative_comparison_counts"),
        ),
        sa.CheckConstraint(
            "processing_fps >= 0 AND average_pipeline_latency_ms >= 0 "
            "AND p95_pipeline_latency_ms >= 0",
            name=op.f("ck_comparison_runs_non_negative_comparison_perf"),
        ),
        sa.CheckConstraint(
            "average_road_occupancy_pct IS NULL OR "
            "(average_road_occupancy_pct >= 0 AND average_road_occupancy_pct <= 100)",
            name=op.f("ck_comparison_runs_valid_comparison_occupancy"),
        ),
        sa.ForeignKeyConstraint(
            ["session_id"],
            ["analysis_sessions.id"],
            name=op.f("fk_comparison_runs_session_id_analysis_sessions"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_comparison_runs")),
        sa.UniqueConstraint(
            "session_id",
            "client_run_id",
            name="uq_comparison_runs_session_client_run",
        ),
    )
    op.create_index(
        op.f("ix_comparison_runs_session_id"),
        "comparison_runs",
        ["session_id"],
        unique=False,
    )
    op.create_index(
        "ix_comparison_runs_session_recorded_at",
        "comparison_runs",
        ["session_id", "recorded_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_comparison_runs_session_recorded_at", table_name="comparison_runs")
    op.drop_index(op.f("ix_comparison_runs_session_id"), table_name="comparison_runs")
    op.drop_table("comparison_runs")

    op.drop_index("ix_vehicle_events_session_timestamp", table_name="vehicle_events")
    op.drop_index("ix_vehicle_events_session_direction", table_name="vehicle_events")
    op.drop_index("ix_vehicle_events_session_class", table_name="vehicle_events")
    op.drop_index(op.f("ix_vehicle_events_session_id"), table_name="vehicle_events")
    op.drop_table("vehicle_events")

    op.drop_index(op.f("ix_analysis_sessions_session_token_hash"), table_name="analysis_sessions")
    op.drop_index("ix_analysis_sessions_detector_method", table_name="analysis_sessions")
    op.drop_index("ix_analysis_sessions_created_at", table_name="analysis_sessions")
    op.drop_table("analysis_sessions")
