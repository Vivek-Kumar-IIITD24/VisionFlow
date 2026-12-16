"""Alembic migration repeatability, schema constraint, and transaction rollback tests."""

from __future__ import annotations

import asyncio
import os
import secrets
import uuid
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from app.core.config import Settings
from app.database.models.analysis_session import AnalysisSession
from app.database.session import DatabaseManager, get_db_session
from app.main import create_app
from httpx import ASGITransport, AsyncClient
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
        # 1. Start at Phase 3 schema (20261215_0001) and insert a historical session row
        command.upgrade(cfg, "20261215_0001")
        legacy_engine = create_engine(sync_url)
        legacy_session_id = uuid.uuid4()
        with legacy_engine.begin() as conn:
            conn.exec_driver_sql(
                "INSERT INTO analysis_sessions ("
                "id, session_token_hash, source_type, source_label, detector_method, "
                "video_width, video_height, settings_json, started_at, "
                "total_processed_frames, total_detections, total_counted, "
                "positive_direction_count, negative_direction_count, "
                "average_processing_fps, average_pipeline_latency_ms, "
                "p95_pipeline_latency_ms, estimated_dropped_frames, created_at, updated_at"
                ") VALUES ("
                ":id, :hash, 'upload', 'legacy_phase3.mp4', 'classical', "
                "1280, 720, '{}', '2026-12-15 00:00:00', "
                "10, 20, 2, 1, 1, 25.0, 12.0, 18.0, 0, "
                "'2026-12-15 00:00:00', '2026-12-15 00:00:00')",
                {"id": legacy_session_id.hex, "hash": "c" * 64},
            )
        legacy_engine.dispose()

        # 2. Upgrade to head (20261215_0002) and verify historical row survives
        #    without requiring any fabricated idempotency key
        command.upgrade(cfg, "head")

        engine = create_engine(sync_url)
        inspector = inspect(engine)
        tables = set(inspector.get_table_names())
        assert {
            "analysis_sessions",
            "vehicle_events",
            "comparison_runs",
            "session_creation_keys",
        }.issubset(tables)

        with engine.connect() as conn:
            legacy_count = conn.exec_driver_sql(
                "SELECT COUNT(*) FROM analysis_sessions WHERE source_label = 'legacy_phase3.mp4'"
            ).scalar_one()
            key_count = conn.exec_driver_sql(
                "SELECT COUNT(*) FROM session_creation_keys"
            ).scalar_one()
            assert legacy_count == 1
            assert key_count == 0

        # Verify idempotency unique constraint on vehicle_events
        uniques = inspector.get_unique_constraints("vehicle_events")
        assert any(set(uc["column_names"]) == {"session_id", "client_event_id"} for uc in uniques)

        # Verify session_creation_keys PK, FK (SET NULL, never CASCADE), and unique session_id
        sck_pk = inspector.get_pk_constraint("session_creation_keys")
        assert sck_pk["constrained_columns"] == ["idempotency_key"]
        sck_fks = inspector.get_foreign_keys("session_creation_keys")
        assert any(fk["referred_table"] == "analysis_sessions" for fk in sck_fks)
        sck_uniques = inspector.get_unique_constraints("session_creation_keys")
        assert any(set(uc["column_names"]) == {"session_id"} for uc in sck_uniques)

        # Verify foreign keys exist
        ve_fks = inspector.get_foreign_keys("vehicle_events")
        cr_fks = inspector.get_foreign_keys("comparison_runs")
        assert any(fk["referred_table"] == "analysis_sessions" for fk in ve_fks)
        assert any(fk["referred_table"] == "analysis_sessions" for fk in cr_fks)

        # Verify indexes exist
        ve_indexes = {idx["name"] for idx in inspector.get_indexes("vehicle_events")}
        assert "ix_vehicle_events_session_timestamp" in ve_indexes
        assert "ix_vehicle_events_session_class" in ve_indexes
        sck_indexes = {idx["name"] for idx in inspector.get_indexes("session_creation_keys")}
        assert "ix_session_creation_keys_status_created_at" in sck_indexes

        engine.dispose()

        # Verify full idempotent create -> replay -> delete -> tombstone replay on migrated schema
        async def _verify_migrated_runtime() -> None:
            async_url = f"sqlite+aiosqlite:///{db_file}"
            mig_settings = Settings(database_url=async_url, auto_create_schema=False)
            db_mgr = DatabaseManager(mig_settings)
            app = create_app(settings_override=mig_settings)

            async def _override_db() -> object:
                async with db_mgr.session_factory() as session:
                    yield session

            app.dependency_overrides[get_db_session] = _override_db
            key = str(uuid.uuid4())
            token = secrets.token_urlsafe(32)
            payload = {
                "source_type": "upload",
                "source_label": "migrated_check.mp4",
                "detector_method": "classical",
                "video_width": 1280,
                "video_height": 720,
                "settings_json": {"lineRatio": 0.6},
            }
            headers = {"Idempotency-Key": key, "Authorization": f"Bearer {token}"}
            try:
                transport = ASGITransport(app=app)
                async with AsyncClient(transport=transport, base_url="http://testserver") as c:
                    r1 = await c.post("/api/v1/sessions", json=payload, headers=headers)
                    assert r1.status_code == 201
                    sid = r1.json()["session"]["id"]

                    r2 = await c.post("/api/v1/sessions", json=payload, headers=headers)
                    assert r2.status_code == 200
                    assert r2.json()["session"]["id"] == sid

                    d1 = await c.delete(
                        f"/api/v1/sessions/{sid}",
                        headers={"Authorization": f"Bearer {token}"},
                    )
                    assert d1.status_code == 204

                    r3 = await c.post("/api/v1/sessions", json=payload, headers=headers)
                    assert r3.status_code == 410
            finally:
                await db_mgr.dispose()

        asyncio.run(_verify_migrated_runtime())

        # Verify downgrade to Phase 3 preserves historical analysis_sessions cleanly
        command.downgrade(cfg, "20261215_0001")
        engine_after_step_down = create_engine(sync_url)
        tables_after_step_down = set(inspect(engine_after_step_down).get_table_names())
        assert "session_creation_keys" not in tables_after_step_down
        assert "analysis_sessions" in tables_after_step_down
        engine_after_step_down.dispose()

        # Verify clean downgrade to base and repeatable re-upgrade to head
        command.downgrade(cfg, "base")
        engine_after_down = create_engine(sync_url)
        tables_after_down = set(inspect(engine_after_down).get_table_names())
        assert "analysis_sessions" not in tables_after_down
        assert "session_creation_keys" not in tables_after_down
        engine_after_down.dispose()

        command.upgrade(cfg, "head")
        engine_reup = create_engine(sync_url)
        tables_reup = set(inspect(engine_reup).get_table_names())
        assert "analysis_sessions" in tables_reup
        assert "session_creation_keys" in tables_reup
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
