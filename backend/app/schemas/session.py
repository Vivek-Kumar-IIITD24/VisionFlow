"""Pydantic v2 schemas for AnalysisSession lifecycle and analytics summaries."""

from __future__ import annotations

import math
import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.core.security import sanitize_display_label

SourceType = Literal["upload", "synthetic_sample", "webcam"]
DetectorMethod = Literal["classical", "yolox"]


def _check_finite_non_negative(value: float | None) -> float | None:
    if value is None:
        return None
    if not math.isfinite(value) or value < 0:
        raise ValueError("Value must be a finite non-negative number.")
    return value


class SessionCreateRequest(BaseModel):
    """Payload to start a new browser-side analysis session."""

    model_config = ConfigDict(extra="forbid")

    source_type: SourceType
    source_label: str = Field(..., min_length=1, max_length=255)
    detector_method: DetectorMethod
    model_name: str | None = Field(default=None, max_length=128)
    model_version: str | None = Field(default=None, max_length=64)
    execution_provider: str | None = Field(default=None, max_length=64)
    video_width: int = Field(default=1280, ge=0, le=16384)
    video_height: int = Field(default=720, ge=0, le=16384)
    settings_json: dict[str, Any] = Field(default_factory=dict)
    started_at: datetime | None = None

    @field_validator("source_label")
    @classmethod
    def _sanitize_source_label(cls, value: str) -> str:
        return sanitize_display_label(value, max_length=255)

    @field_validator("model_name", "model_version", "execution_provider")
    @classmethod
    def _sanitize_optional_label(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned if cleaned else None


class SessionUpdateRequest(BaseModel):
    """Permitted summary fields updatable during an active analysis session."""

    model_config = ConfigDict(extra="forbid")

    execution_provider: str | None = Field(default=None, max_length=64)
    settings_json: dict[str, Any] | None = None
    total_processed_frames: int | None = Field(default=None, ge=0, le=100_000_000)
    total_detections: int | None = Field(default=None, ge=0, le=1_000_000_000)
    total_counted: int | None = Field(default=None, ge=0, le=100_000_000)
    positive_direction_count: int | None = Field(default=None, ge=0, le=100_000_000)
    negative_direction_count: int | None = Field(default=None, ge=0, le=100_000_000)
    average_processing_fps: float | None = Field(default=None, ge=0.0, le=1000.0)
    average_pipeline_latency_ms: float | None = Field(default=None, ge=0.0, le=600_000.0)
    p95_pipeline_latency_ms: float | None = Field(default=None, ge=0.0, le=600_000.0)
    estimated_dropped_frames: int | None = Field(default=None, ge=0, le=100_000_000)
    average_road_occupancy_pct: float | None = Field(default=None, ge=0.0, le=100.0)

    @field_validator(
        "average_processing_fps",
        "average_pipeline_latency_ms",
        "p95_pipeline_latency_ms",
        "average_road_occupancy_pct",
    )
    @classmethod
    def _validate_finite(cls, value: float | None) -> float | None:
        return _check_finite_non_negative(value)


class SessionCompleteRequest(SessionUpdateRequest):
    """Final statistics payload when completing an analysis session."""

    ended_at: datetime | None = None


class SessionResponse(BaseModel):
    """Public representation of an AnalysisSession (never includes token hash)."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    source_type: SourceType
    source_label: str
    detector_method: DetectorMethod
    model_name: str | None
    model_version: str | None
    execution_provider: str | None
    video_width: int
    video_height: int
    settings_json: dict[str, Any]
    started_at: datetime
    ended_at: datetime | None
    total_processed_frames: int
    total_detections: int
    total_counted: int
    positive_direction_count: int
    negative_direction_count: int
    average_processing_fps: float
    average_pipeline_latency_ms: float
    p95_pipeline_latency_ms: float
    estimated_dropped_frames: int
    average_road_occupancy_pct: float | None
    created_at: datetime
    updated_at: datetime


class SessionCreateResponse(BaseModel):
    """Returned exactly once on creation with the raw session access token."""

    session: SessionResponse
    access_token: str
    token_type: Literal["bearer"] = "bearer"  # noqa: S105


class SessionSummaryResponse(BaseModel):
    """Aggregated analytics summary for an authenticated analysis session."""

    session_id: uuid.UUID
    detector_method: DetectorMethod
    source_type: SourceType
    source_label: str
    model_name: str | None
    model_version: str | None
    execution_provider: str | None
    total_processed_frames: int
    total_detections: int
    total_counted: int
    persisted_event_count: int
    positive_direction_count: int
    negative_direction_count: int
    class_counts: dict[str, int]
    directional_class_counts: dict[str, dict[str, int]]
    average_processing_fps: float
    average_pipeline_latency_ms: float
    p95_pipeline_latency_ms: float
    estimated_dropped_frames: int
    average_road_occupancy_pct: float | None
    road_occupancy_supported: bool
    started_at: datetime
    ended_at: datetime | None
    duration_seconds: float | None

    @model_validator(mode="after")
    def _enforce_yolox_occupancy_semantics(self) -> SessionSummaryResponse:
        if self.detector_method == "yolox":
            self.average_road_occupancy_pct = None
            self.road_occupancy_supported = False
        return self
