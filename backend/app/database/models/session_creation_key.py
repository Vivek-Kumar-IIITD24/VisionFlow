"""SessionCreationKey ORM model for durable idempotent session creation and tombstones."""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    String,
    UniqueConstraint,
    Uuid,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.database.base import Base, utc_now


class SessionCreationKey(Base):
    """Durable idempotency registry and deletion tombstone for POST /api/v1/sessions.

    Retained across AnalysisSession deletion (FK uses ON DELETE SET NULL and status
    transitions to 'deleted') so delayed or retried creation requests can never
    recreate a session that was already deleted. Stores only the salted/peppered
    token hash and canonical payload SHA-256 fingerprint — never the raw Bearer token.
    """

    __tablename__ = "session_creation_keys"
    __table_args__ = (
        CheckConstraint(
            "status IN ('active', 'deleted')",
            name="valid_idempotency_status",
        ),
        CheckConstraint(
            "(status = 'active' AND session_id IS NOT NULL) OR "
            "(status = 'deleted' AND session_id IS NULL)",
            name="valid_idempotency_session_state",
        ),
        UniqueConstraint("session_id", name="uq_session_creation_keys_session_id"),
        Index("ix_session_creation_keys_status_created_at", "status", "created_at"),
    )

    idempotency_key: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        primary_key=True,
        nullable=False,
    )
    request_fingerprint: Mapped[str] = mapped_column(String(64), nullable=False)
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    session_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("analysis_sessions.id", ondelete="SET NULL"),
        nullable=True,
    )
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )
