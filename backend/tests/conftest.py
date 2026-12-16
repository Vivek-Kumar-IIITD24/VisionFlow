"""Shared Pytest fixtures for VisionFlow backend API and database tests."""

from __future__ import annotations

import os
from collections.abc import AsyncGenerator
from pathlib import Path

import pytest
import pytest_asyncio
from alembic import command
from alembic.config import Config
from app.core.config import Settings
from app.database.session import DatabaseManager, get_db_session
from app.main import create_app
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

BACKEND_ROOT = Path(__file__).resolve().parents[1]


def run_alembic_upgrade(sync_db_url: str) -> None:
    """Applies all Alembic migrations up to head against the specified test database."""
    alembic_cfg = Config(str(BACKEND_ROOT / "alembic.ini"))
    alembic_cfg.set_main_option("script_location", str(BACKEND_ROOT / "migrations"))
    alembic_cfg.set_main_option("sqlalchemy.url", sync_db_url)
    prev_env = os.environ.get("DATABASE_URL")
    os.environ["DATABASE_URL"] = sync_db_url
    try:
        command.upgrade(alembic_cfg, "head")
    finally:
        if prev_env is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = prev_env


@pytest_asyncio.fixture
async def db_manager_fixture(tmp_path: Path) -> AsyncGenerator[DatabaseManager, None]:
    """Creates an isolated migrated test database (PostgreSQL in CI or SQLite locally)."""
    external_pg_url = os.environ.get("TEST_DATABASE_URL", "").strip()
    if external_pg_url:
        settings = Settings(
            environment="test",
            database_url=external_pg_url,
            cors_origins="http://localhost:3000",
            session_token_pepper="test-pepper-secret",
        )
        run_alembic_upgrade(settings.sync_database_url)
        manager = DatabaseManager(settings)
        # Clean existing test rows before each test when sharing a CI PostgreSQL container
        async with manager.engine.begin() as conn:
            await conn.execute(
                text(
                    "TRUNCATE TABLE session_creation_keys, comparison_runs, "
                    "vehicle_events, analysis_sessions RESTART IDENTITY CASCADE"
                )
            )
    else:
        db_file = tmp_path / "visionflow_test.db"
        sync_url = f"sqlite:///{db_file}"
        async_url = f"sqlite+aiosqlite:///{db_file}"
        run_alembic_upgrade(sync_url)
        settings = Settings(
            environment="test",
            database_url=async_url,
            cors_origins="http://localhost:3000",
            session_token_pepper="test-pepper-secret",
        )
        manager = DatabaseManager(settings)

    yield manager
    await manager.dispose()


@pytest_asyncio.fixture
async def db_session(db_manager_fixture: DatabaseManager) -> AsyncGenerator[AsyncSession, None]:
    """Yields a direct SQLAlchemy AsyncSession for DB-level assertions."""
    async with db_manager_fixture.session_factory() as session:
        yield session


@pytest.fixture
def test_settings(db_manager_fixture: DatabaseManager) -> Settings:
    return db_manager_fixture._settings


@pytest_asyncio.fixture
async def api_client(
    db_manager_fixture: DatabaseManager,
    test_settings: Settings,
) -> AsyncGenerator[AsyncClient, None]:
    """Provides an HTTPX AsyncClient wired directly to the FastAPI ASGI app."""
    app = create_app(settings_override=test_settings)

    async def _override_db() -> AsyncGenerator[AsyncSession, None]:
        async with db_manager_fixture.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        yield client
