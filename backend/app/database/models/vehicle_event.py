"""VehicleEvent ORM model for confirmed directional vehicle crossings."""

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

from app.database.base import Base, utc_now

if TYPE_CHECKING:
    from app.database.models.analysis_session import AnalysisSession


class VehicleEvent(Base):
    """Represents one confirmed directional line-crossing event within a session."""

    __tablename__ = "vehicle_events"
    __table_args__ = (
        UniqueConstraint(
            "session_id",
            "client_event_id",
            name="uq_vehicle_events_session_client_event",
        ),
        CheckConstraint("track_id >= 0 AND frame_index >= 0", name="non_negative_track_frame"),
        CheckConstraint(
            "confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0)",
            name="valid_confidence_range",
        ),
        CheckConstraint("source IN ('classical', 'yolox')", name="valid_event_source"),
        CheckConstraint(
            "direction IN ('down', 'up', 'right', 'left')",
            name="valid_event_direction",
        ),
        CheckConstraint(
            "orientation IN ('horizontal', 'vertical')",
            name="valid_event_orientation",
        ),
        CheckConstraint(
            "crossing_polarity IN ('negative_to_positive', 'positive_to_negative')",
            name="valid_crossing_polarity",
        ),
        CheckConstraint("width >= 0 AND height >= 0", name="non_negative_box_size"),
        Index("ix_vehicle_events_session_timestamp", "session_id", "event_timestamp"),
        Index("ix_vehicle_events_session_class", "session_id", "class_name"),
        Index("ix_vehicle_events_session_direction", "session_id", "direction"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("analysis_sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    client_event_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), nullable=False)

    track_id: Mapped[int] = mapped_column(Integer, nullable=False)
    frame_index: Mapped[int] = mapped_column(Integer, nullable=False)
    class_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    class_name: Mapped[str] = mapped_column(String(32), nullable=False)
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    source: Mapped[str] = mapped_column(String(32), nullable=False)

    direction: Mapped[str] = mapped_column(String(16), nullable=False)
    orientation: Mapped[str] = mapped_column(String(16), nullable=False)
    crossing_polarity: Mapped[str] = mapped_column(String(32), nullable=False)

    centroid_x: Mapped[float] = mapped_column(Float, nullable=False)
    centroid_y: Mapped[float] = mapped_column(Float, nullable=False)
    width: Mapped[float] = mapped_column(Float, nullable=False)
    height: Mapped[float] = mapped_column(Float, nullable=False)

    event_timestamp: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )

    session: Mapped[AnalysisSession] = relationship("AnalysisSession", back_populates="events")
