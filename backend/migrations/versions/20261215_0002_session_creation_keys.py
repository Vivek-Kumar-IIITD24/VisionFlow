"""Add session_creation_keys table for idempotent session creation and tombstones.

Revision ID: 20261215_0002
Revises: 20261215_0001
Create Date: 2026-12-15 00:02:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20261215_0002"
down_revision: str | None = "20261215_0001"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "session_creation_keys",
        sa.Column("idempotency_key", sa.Uuid(as_uuid=True), nullable=False),
        sa.Column("request_fingerprint", sa.String(length=64), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("session_id", sa.Uuid(as_uuid=True), nullable=True),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "status IN ('active', 'deleted')",
            name=op.f("ck_session_creation_keys_valid_idempotency_status"),
        ),
        sa.CheckConstraint(
            "(status = 'active' AND session_id IS NOT NULL) OR "
            "(status = 'deleted' AND session_id IS NULL)",
            name=op.f("ck_session_creation_keys_valid_idempotency_session_state"),
        ),
        sa.ForeignKeyConstraint(
            ["session_id"],
            ["analysis_sessions.id"],
            name=op.f("fk_session_creation_keys_session_id_analysis_sessions"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("idempotency_key", name=op.f("pk_session_creation_keys")),
        sa.UniqueConstraint(
            "session_id",
            name="uq_session_creation_keys_session_id",
        ),
    )
    op.create_index(
        "ix_session_creation_keys_status_created_at",
        "session_creation_keys",
        ["status", "created_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index(
        "ix_session_creation_keys_status_created_at",
        table_name="session_creation_keys",
    )
    op.drop_table("session_creation_keys")
