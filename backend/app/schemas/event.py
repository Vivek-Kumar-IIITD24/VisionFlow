"""Pydantic v2 schemas for idempotent VehicleEvent batch ingestion and retrieval."""

from __future__ import annotations

import math
import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

VehicleClassName = Literal["Car", "Truck", "Bus", "Motorcycle", "Bicycle", "Moving Object"]
EventSource = Literal["classical", "yolox"]
CrossingDirection = Literal["down", "up", "right", "left"]
LineOrientation = Literal["horizontal", "vertical"]
CrossingPolarity = Literal["negative_to_positive", "positive_to_negative"]

ALLOWED_VEHICLE_COCO_IDS = {1, 2, 3, 5, 7}


class VehicleEventCreate(BaseModel):
    """Single directional vehicle line-crossing event sent from the browser."""

    model_config = ConfigDict(extra="forbid")

    client_event_id: uuid.UUID
    track_id: int = Field(..., ge=0, le=100_000_000)
    frame_index: int = Field(..., ge=0, le=100_000_000)
    class_id: int | None = Field(default=None)
    class_name: VehicleClassName
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    source: EventSource
    direction: CrossingDirection
    orientation: LineOrientation
    crossing_polarity: CrossingPolarity
    centroid_x: float = Field(..., ge=-1000.0, le=32768.0)
    centroid_y: float = Field(..., ge=-1000.0, le=32768.0)
    width: float = Field(..., ge=0.0, le=32768.0)
    height: float = Field(..., ge=0.0, le=32768.0)
    event_timestamp: datetime

    @field_validator("centroid_x", "centroid_y", "width", "height", "confidence")
    @classmethod
    def _validate_finite(cls, value: float | None) -> float | None:
        if value is not None and not math.isfinite(value):
            raise ValueError("Numeric coordinate or confidence must be finite.")
        return value

    @field_validator("class_id")
    @classmethod
    def _validate_class_id(cls, value: int | None) -> int | None:
        if value is not None and value not in ALLOWED_VEHICLE_COCO_IDS:
            raise ValueError("class_id must be a supported COCO vehicle ID (1, 2, 3, 5, 7).")
        return value

    @model_validator(mode="after")
    def _validate_orientation_direction(self) -> VehicleEventCreate:
        if self.orientation == "horizontal" and self.direction not in ("down", "up"):
            raise ValueError("Horizontal line crossings must have direction 'down' or 'up'.")
        if self.orientation == "vertical" and self.direction not in ("right", "left"):
            raise ValueError("Vertical line crossings must have direction 'right' or 'left'.")
        if self.source == "classical":
            # Classical CV never fabricates confidence or COCO class IDs
            self.confidence = None
            self.class_id = None
        return self


class VehicleEventBatchRequest(BaseModel):
    """Bounded batch of up to 100 vehicle crossing events."""

    model_config = ConfigDict(extra="forbid")

    events: list[VehicleEventCreate] = Field(..., min_length=1, max_length=100)


class VehicleEventResponse(BaseModel):
    """Persisted vehicle crossing event returned by the API."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    session_id: uuid.UUID
    client_event_id: uuid.UUID
    track_id: int
    frame_index: int
    class_id: int | None
    class_name: VehicleClassName
    confidence: float | None
    source: EventSource
    direction: CrossingDirection
    orientation: LineOrientation
    crossing_polarity: CrossingPolarity
    centroid_x: float
    centroid_y: float
    width: float
    height: float
    event_timestamp: datetime
    created_at: datetime


class VehicleEventBatchResponse(BaseModel):
    """Idempotent batch ingestion report."""

    accepted: int
    duplicate: int
    rejected: int
    session_id: uuid.UUID


class VehicleEventListResponse(BaseModel):
    """Paginated vehicle crossing events response."""

    items: list[VehicleEventResponse]
    total: int
    limit: int
    offset: int
