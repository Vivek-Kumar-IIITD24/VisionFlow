"""Pydantic v2 schemas for Comparison Lab operational run persistence."""

from __future__ import annotations

import math
import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.core.security import sanitize_display_label

DetectorMethod = Literal["classical", "yolox"]

ALLOWED_CLASS_KEYS = {"Car", "Truck", "Bus", "Motorcycle", "Bicycle", "Moving Object"}
ALLOWED_DIRECTION_KEYS = {"positive", "negative", "down", "up", "right", "left"}


class ComparisonRunCreateRequest(BaseModel):
    """Payload for persisting a browser-measured Comparison Lab run."""

    model_config = ConfigDict(extra="forbid")

    session_id: uuid.UUID
    client_run_id: str = Field(..., min_length=1, max_length=128)
    method: DetectorMethod
    model_name: str = Field(..., min_length=1, max_length=128)
    execution_provider: str = Field(..., min_length=1, max_length=64)
    source_label: str = Field(..., min_length=1, max_length=255)
    video_resolution: str = Field(..., min_length=1, max_length=32)
    roi_config: str = Field(..., min_length=1, max_length=64)
    counting_line_config: str = Field(..., min_length=1, max_length=64)
    frames_processed: int = Field(..., ge=0, le=100_000_000)
    processing_fps: float = Field(..., ge=0.0, le=1000.0)
    average_pipeline_latency_ms: float = Field(..., ge=0.0, le=600_000.0)
    p95_pipeline_latency_ms: float = Field(..., ge=0.0, le=600_000.0)
    average_inference_ms: float | None = Field(default=None, ge=0.0, le=600_000.0)
    model_initialization_ms: float | None = Field(default=None, ge=0.0, le=600_000.0)
    estimated_dropped_frames: int = Field(default=0, ge=0, le=100_000_000)
    total_detections: int = Field(default=0, ge=0, le=1_000_000_000)
    total_counted: int = Field(default=0, ge=0, le=100_000_000)
    directional_counts_json: dict[str, int] = Field(default_factory=dict)
    class_counts_json: dict[str, int] = Field(default_factory=dict)
    average_road_occupancy_pct: float | None = Field(default=None, ge=0.0, le=100.0)
    recorded_at: datetime

    @field_validator("source_label")
    @classmethod
    def _sanitize_source_label(cls, value: str) -> str:
        return sanitize_display_label(value, max_length=255)

    @field_validator(
        "processing_fps",
        "average_pipeline_latency_ms",
        "p95_pipeline_latency_ms",
        "average_inference_ms",
        "model_initialization_ms",
        "average_road_occupancy_pct",
    )
    @classmethod
    def _validate_finite(cls, value: float | None) -> float | None:
        if value is not None and (not math.isfinite(value) or value < 0):
            raise ValueError("Metric value must be finite and non-negative.")
        return value

    @field_validator("directional_counts_json")
    @classmethod
    def _validate_directional_counts(cls, value: dict[str, int]) -> dict[str, int]:
        for key, count in value.items():
            if key not in ALLOWED_DIRECTION_KEYS:
                raise ValueError(f"Unsupported directional count key: {key}")
            if count < 0:
                raise ValueError("Directional count must be non-negative.")
        return value

    @field_validator("class_counts_json")
    @classmethod
    def _validate_class_counts(cls, value: dict[str, int]) -> dict[str, int]:
        for key, count in value.items():
            if key not in ALLOWED_CLASS_KEYS:
                raise ValueError(f"Unsupported vehicle class key: {key}")
            if count < 0:
                raise ValueError("Class count must be non-negative.")
        return value

    @model_validator(mode="after")
    def _enforce_detector_semantics(self) -> ComparisonRunCreateRequest:
        if self.method == "yolox":
            self.average_road_occupancy_pct = None
        else:
            self.average_inference_ms = None
        return self


class ComparisonRunResponse(BaseModel):
    """Persisted Comparison Lab operational run."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    session_id: uuid.UUID
    client_run_id: str
    method: DetectorMethod
    model_name: str
    execution_provider: str
    source_label: str
    video_resolution: str
    roi_config: str
    counting_line_config: str
    frames_processed: int
    processing_fps: float
    average_pipeline_latency_ms: float
    p95_pipeline_latency_ms: float
    average_inference_ms: float | None
    model_initialization_ms: float | None
    estimated_dropped_frames: int
    total_detections: int
    total_counted: int
    directional_counts_json: dict[str, int]
    class_counts_json: dict[str, int]
    average_road_occupancy_pct: float | None
    recorded_at: datetime
    created_at: datetime


class ComparisonRunListResponse(BaseModel):
    items: list[ComparisonRunResponse]
    total: int
