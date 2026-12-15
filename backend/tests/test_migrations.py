"""Alembic migration repeatability, schema constraint, and transaction rollback tests."""

from __future__ import annotations

import os
import uuid
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from app.database.models.analysis_session import AnalysisSession
from sqlalchemy import create_engine, inspect, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

BACKEND_ROOT = Path(__file__).resolve().parents[1]


def test_alembic_upgrade_downgrade_and_reupgrade_verify_schema(tmp_path: Path) -> None:
    db_file = tmp_path / "migration_check.db"
    sync_url = f"sqlite:///{db_file}"

    cfg = Config(str(BACKEND_ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    cfg.set_main_option("sqlalchemy.url", sync_url)

    prev_env = os.environ.get("DATABASE_URL")
    os.environ["DATABASE_URL"] = sync_url
    try:
        command.upgrade(cfg, "head")

        engine = create_engine(sync_url)
        inspector = inspect(engine)
        tables = set(inspector.get_table_names())
        assert {"analysis_sessions", "vehicle_events", "comparison_runs"}.issubset(tables)

        # Verify idempotency unique constraint on vehicle_events
        uniques = inspector.get_unique_constraints("vehicle_events")
        assert any(set(uc["column_names"]) == {"session_id", "client_event_id"} for uc in uniques)

        # Verify foreign keys exist
        ve_fks = inspector.get_foreign_keys("vehicle_events")
        cr_fks = inspector.get_foreign_keys("comparison_runs")
        assert any(fk["referred_table"] == "analysis_sessions" for fk in ve_fks)
        assert any(fk["referred_table"] == "analysis_sessions" for fk in cr_fks)

        # Verify indexes exist
        ve_indexes = {idx["name"] for idx in inspector.get_indexes("vehicle_events")}
        assert "ix_vehicle_events_session_timestamp" in ve_indexes
        assert "ix_vehicle_events_session_class" in ve_indexes

        engine.dispose()

        # Verify clean downgrade and repeatable re-upgrade
        command.downgrade(cfg, "base")
        engine_after_down = create_engine(sync_url)
        tables_after_down = set(inspect(engine_after_down).get_table_names())
        assert "analysis_sessions" not in tables_after_down
        engine_after_down.dispose()

        command.upgrade(cfg, "head")
        engine_reup = create_engine(sync_url)
        assert "analysis_sessions" in set(inspect(engine_reup).get_table_names())
        engine_reup.dispose()
    finally:
        if prev_env is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = prev_env


@pytest.mark.asyncio
async def test_database_transaction_rollback_on_constraint_failure(
    db_session: AsyncSession,
) -> None:
    valid_id = uuid.uuid4()
    db_session.add(
        AnalysisSession(
            id=valid_id,
            session_token_hash="a" * 64,
            source_type="upload",
            source_label="tx_ok.mp4",
            detector_method="classical",
        )
    )
    # Invalid detector_method violates CHECK constraint -> entire transaction must roll back
    db_session.add(
        AnalysisSession(
            id=uuid.uuid4(),
            session_token_hash="b" * 64,
            source_type="upload",
            source_label="tx_bad.mp4",
            detector_method="invalid_engine",
        )
    )

    with pytest.raises(IntegrityError):
        await db_session.commit()

    await db_session.rollback()

    persisted = (
        await db_session.execute(select(AnalysisSession).where(AnalysisSession.id == valid_id))
    ).scalar_one_or_none()
    assert persisted is None
