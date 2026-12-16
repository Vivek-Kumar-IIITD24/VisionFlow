"""Phase 3.2 tests for production config validation, Render DB URLs, CORS, and readiness."""

from __future__ import annotations

import secrets
import uuid

import pytest
from app.core.config import (
    DEFAULT_DEV_DATABASE_URL,
    Settings,
    normalize_async_database_url,
    normalize_sync_database_url,
)
from app.database.session import DatabaseManager, get_db_session
from app.main import create_app
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession


def test_production_settings_reject_unsafe_defaults() -> None:
    # Reject DEBUG=true in production
    with pytest.raises(ValidationError, match="DEBUG"):
        Settings(
            environment="production",
            debug=True,
            database_url="postgresql+asyncpg://prod:secret@db.internal:5432/visionflow",
            cors_origins="https://visionflow.vercel.app",
        )

    # Reject DB_ECHO=true in production
    with pytest.raises(ValidationError, match="DB_ECHO"):
        Settings(
            environment="production",
            db_echo=True,
            database_url="postgresql+asyncpg://prod:secret@db.internal:5432/visionflow",
            cors_origins="https://visionflow.vercel.app",
        )

    # Reject default dev database URL/credentials in production
    with pytest.raises(ValidationError, match="DATABASE_URL"):
        Settings(
            environment="production",
            database_url=DEFAULT_DEV_DATABASE_URL,
            cors_origins="https://visionflow.vercel.app",
        )

    # Reject wildcard-only or empty CORS_ORIGINS in production
    with pytest.raises(ValidationError, match="CORS_ORIGINS"):
        Settings(
            environment="production",
            database_url="postgresql+asyncpg://prod:secret@db.internal:5432/visionflow",
            cors_origins="*",
        )


def test_render_database_url_normalization_preserves_ssl_safely() -> None:
    render_url = (
        "postgres://user_1:pass_1@dpg-123.oregon-postgres.render.com:5432/vf?sslmode=require"
    )
    async_url = normalize_async_database_url(render_url)
    sync_url = normalize_sync_database_url(render_url)

    assert async_url == (
        "postgresql+asyncpg://user_1:pass_1@dpg-123.oregon-postgres.render.com:5432/vf?ssl=require"
    )
    assert "sslmode=" not in async_url
    assert sync_url == (
        "postgresql+psycopg2://user_1:pass_1@dpg-123.oregon-postgres.render.com:5432/vf?sslmode=require"
    )


@pytest.mark.asyncio
async def test_health_ready_returns_503_when_migrations_missing() -> None:
    """/health/ready reports not_ready when DB accepts SELECT 1 but alembic_version is missing."""
    from sqlalchemy import create_engine

    unmigrated_mgr = DatabaseManager(
        Settings(environment="test", database_url="sqlite+aiosqlite:///:memory:")
    )
    # Create an unrelated empty SQLite connection (SELECT 1 works, no alembic_version table)
    sync_probe = create_engine("sqlite:///:memory:")
    sync_probe.dispose()

    app = create_app(
        settings_override=Settings(
            environment="test",
            database_url="sqlite+aiosqlite:///:memory:",
        )
    )

    async def _unmigrated_db() -> object:
        async with unmigrated_mgr.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _unmigrated_db
    try:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://testserver") as client:
            res = await client.get("/health/ready")
        assert res.status_code == 503
        body = res.json()
        assert body["status"] == "not_ready"
        assert body["database"] == "migrations_pending"
        assert "alembic" not in res.text.lower()
    finally:
        await unmigrated_mgr.dispose()


@pytest.mark.asyncio
async def test_cors_preflight_allowed_disallowed_and_authenticated_requests(
    db_manager_fixture: DatabaseManager,
) -> None:
    """Verifies production origin preflight, local dev preflight, disallowed origin, and auth."""
    prod_origin = "https://visionflow-prod.vercel.app"
    local_origin = "http://localhost:3000"
    evil_origin = "https://untrusted.example.com"

    settings = Settings(
        environment="production",
        database_url="sqlite+aiosqlite:///:memory:",
        cors_origins=f"{prod_origin},{local_origin}",
        session_token_pepper="prod-pepper-value",
    )
    app = create_app(settings_override=settings)

    async def _override_db() -> object:
        async with db_manager_fixture.session_factory() as session:
            assert isinstance(session, AsyncSession)
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. Valid production-origin preflight
        prod_pre = await client.options(
            "/api/v1/sessions",
            headers={
                "Origin": prod_origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": (
                    "Authorization, Content-Type, Idempotency-Key, X-Request-ID"
                ),
            },
        )
        assert prod_pre.status_code == 200
        assert prod_pre.headers.get("access-control-allow-origin") == prod_origin
        allow_headers = prod_pre.headers.get("access-control-allow-headers", "").lower()
        for expected_hdr in ("authorization", "content-type", "idempotency-key", "x-request-id"):
            assert expected_hdr in allow_headers

        # 2. Valid local-development-origin preflight
        local_pre = await client.options(
            "/api/v1/sessions",
            headers={
                "Origin": local_origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Authorization, Content-Type, Idempotency-Key",
            },
        )
        assert local_pre.status_code == 200
        assert local_pre.headers.get("access-control-allow-origin") == local_origin

        # 3. Disallowed origin must NOT receive Access-Control-Allow-Origin
        bad_pre = await client.options(
            "/api/v1/sessions",
            headers={
                "Origin": evil_origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Authorization, Content-Type",
            },
        )
        assert "access-control-allow-origin" not in bad_pre.headers

        # 4. Authenticated API request from allowed production origin
        token = secrets.token_urlsafe(32)
        create_res = await client.post(
            "/api/v1/sessions",
            headers={
                "Origin": prod_origin,
                "Idempotency-Key": str(uuid.uuid4()),
                "Authorization": f"Bearer {token}",
            },
            json={
                "source_type": "upload",
                "source_label": "cors_prod.mp4",
                "detector_method": "classical",
            },
        )
        assert create_res.status_code == 201
        assert create_res.headers.get("access-control-allow-origin") == prod_origin
        sid = create_res.json()["session"]["id"]

        get_res = await client.get(
            f"/api/v1/sessions/{sid}",
            headers={"Origin": prod_origin, "Authorization": f"Bearer {token}"},
        )
        assert get_res.status_code == 200
        assert get_res.headers.get("access-control-allow-origin") == prod_origin
