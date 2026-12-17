"""Phase 3.2/3.2.1 regression tests for production DATABASE_URL, CORS, and readiness."""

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

VALID_PROD_DB = "postgresql+asyncpg://prod_user:ProdStrongSecret99@db.internal:5432/visionflow"
VALID_PROD_ORIGIN = "https://visionflow.vercel.app"
VALID_PROD_PEPPER = "prod-strong-pepper-secret-0123456789abcdef"


def test_production_settings_reject_unsafe_defaults() -> None:
    # Reject DEBUG=true in production
    with pytest.raises(ValidationError, match="DEBUG"):
        Settings(
            environment="production",
            debug=True,
            database_url=VALID_PROD_DB,
            cors_origins=VALID_PROD_ORIGIN,
            session_token_pepper=VALID_PROD_PEPPER,
        )

    # Reject DB_ECHO=true in production
    with pytest.raises(ValidationError, match="DB_ECHO"):
        Settings(
            environment="production",
            db_echo=True,
            database_url=VALID_PROD_DB,
            cors_origins=VALID_PROD_ORIGIN,
            session_token_pepper=VALID_PROD_PEPPER,
        )


@pytest.mark.parametrize(
    "bad_pepper",
    [
        "",
        "                                        ",
        "short-secret-pepper",
        "   short   padded   pepper   ",
        "a" * 31,
        ("a" * 31) + (" " * 10),
    ],
)
def test_production_requires_strong_session_token_pepper_without_leaking(
    bad_pepper: str,
) -> None:
    with pytest.raises(ValidationError, match="SESSION_TOKEN_PEPPER") as exc_info:
        Settings(
            environment="production",
            database_url=VALID_PROD_DB,
            cors_origins=VALID_PROD_ORIGIN,
            session_token_pepper=bad_pepper,
        )
    if bad_pepper.strip():
        assert bad_pepper.strip() not in str(exc_info.value)

    # Exact 32 non-whitespace characters succeeds in production
    valid_prod = Settings(
        environment="production",
        database_url=VALID_PROD_DB,
        cors_origins=VALID_PROD_ORIGIN,
        session_token_pepper="x" * 32,
    )
    assert len(valid_prod.session_token_pepper) == 32

    # Development and test environments continue to allow blank optional pepper
    assert Settings(environment="development", session_token_pepper="").session_token_pepper == ""
    assert Settings(environment="test", session_token_pepper="").session_token_pepper == ""


@pytest.mark.parametrize(
    "bad_db_url",
    [
        DEFAULT_DEV_DATABASE_URL,
        "postgres://visionflow:visionflow@localhost:5432/visionflow",
        "postgresql://visionflow:visionflow@localhost:5432/visionflow",
        "postgresql+asyncpg://visionflow:visionflow@postgres-alias:5432/visionflow",
        "postgres://visionflow:visionflow_local_dev@managed-host.internal:5432/visionflow",
        "postgresql+asyncpg://prod_user:ProdStrongSecret99@localhost:5432/visionflow",
        "postgresql+asyncpg://prod_user:ProdStrongSecret99@127.0.0.1:5432/visionflow",
        "postgresql+asyncpg://prod_user:ProdStrongSecret99@[::1]:5432/visionflow",
        "sqlite+aiosqlite:///./visionflow.db",
        "sqlite+aiosqlite:///:memory:",
        "",
        "not-a-valid-database-url",
        "postgresql+asyncpg://prod_user:ProdStrongSecret99@db.internal:badport/visionflow",
        "postgresql+asyncpg://prod_user:ProdStrongSecret99@db.internal:5432/",
    ],
)
def test_production_rejects_invalid_or_dev_database_urls_without_leaking_secrets(
    bad_db_url: str,
) -> None:
    with pytest.raises(ValidationError) as exc_info:
        Settings(
            environment="production",
            database_url=bad_db_url,
            cors_origins=VALID_PROD_ORIGIN,
            session_token_pepper=VALID_PROD_PEPPER,
        )
    err_text = str(exc_info.value)
    assert "ProdStrongSecret99" not in err_text
    assert "visionflow_local_dev" not in err_text


@pytest.mark.parametrize(
    ("render_url", "expected_async", "expected_sync"),
    [
        (
            "postgres://user_1:pass_1@dpg-123.oregon-postgres.render.com:5432/vf?sslmode=require",
            "postgresql+asyncpg://user_1:pass_1@dpg-123.oregon-postgres.render.com:5432/vf?ssl=require",
            "postgresql+psycopg2://user_1:pass_1@dpg-123.oregon-postgres.render.com:5432/vf?sslmode=require",
        ),
        (
            "postgresql://vf_app:RenderSecret88@dpg-internal-a/visionflow",
            "postgresql+asyncpg://vf_app:RenderSecret88@dpg-internal-a/visionflow",
            "postgresql+psycopg2://vf_app:RenderSecret88@dpg-internal-a/visionflow",
        ),
        (
            "postgresql+asyncpg://vf_app:RenderSecret88@dpg-internal-a:5432/visionflow?ssl=require",
            "postgresql+asyncpg://vf_app:RenderSecret88@dpg-internal-a:5432/visionflow?ssl=require",
            "postgresql+psycopg2://vf_app:RenderSecret88@dpg-internal-a:5432/visionflow?sslmode=require",
        ),
        (
            "postgresql://vf_app:RenderSecret88@dpg-internal-a:5432/visionflow?ssl=verify-full&application_name=vf",
            "postgresql+asyncpg://vf_app:RenderSecret88@dpg-internal-a:5432/visionflow?ssl=verify-full&application_name=vf",
            "postgresql+psycopg2://vf_app:RenderSecret88@dpg-internal-a:5432/visionflow?sslmode=verify-full&application_name=vf",
        ),
    ],
)
def test_render_database_url_accepted_and_normalized_in_production(
    render_url: str,
    expected_async: str,
    expected_sync: str,
) -> None:
    prod_settings = Settings(
        environment="production",
        database_url=render_url,
        cors_origins=VALID_PROD_ORIGIN,
        session_token_pepper=VALID_PROD_PEPPER,
    )
    assert prod_settings.async_database_url == expected_async
    assert prod_settings.sync_database_url == expected_sync
    assert normalize_async_database_url(render_url) == expected_async
    assert normalize_sync_database_url(render_url) == expected_sync


def test_normalize_sync_database_url_preserves_existing_sslmode_and_sqlite() -> None:
    assert (
        normalize_sync_database_url(
            "postgresql+asyncpg://u:p@db.internal:5432/vf?ssl=require&sslmode=verify-full"
        )
        == "postgresql+psycopg2://u:p@db.internal:5432/vf?sslmode=verify-full"
    )
    assert (
        normalize_sync_database_url("postgresql+psycopg2://u:p@db.internal:5432/vf?ssl=require")
        == "postgresql+psycopg2://u:p@db.internal:5432/vf?sslmode=require"
    )
    assert (
        normalize_sync_database_url("sqlite+aiosqlite:///./visionflow.db")
        == "sqlite:///./visionflow.db"
    )


@pytest.mark.parametrize(
    "bad_cors",
    [
        "",
        "   ",
        "*",
        "*,https://visionflow.vercel.app",
        "https://*.vercel.app",
        "http://visionflow.vercel.app",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "https://localhost",
        "https://127.0.0.1",
        "https://[::1]",
        "https://user:pass@visionflow.vercel.app",
        "https://visionflow.vercel.app/app",
        "https://visionflow.vercel.app?foo=bar",
        "https://visionflow.vercel.app#frag",
        "not-a-url",
    ],
)
def test_production_rejects_unsafe_or_missing_cors_origins(bad_cors: str) -> None:
    with pytest.raises(ValidationError):
        Settings(
            environment="production",
            database_url=VALID_PROD_DB,
            cors_origins=bad_cors,
            session_token_pepper=VALID_PROD_PEPPER,
        )


def test_production_accepts_valid_https_origins_and_dev_preserves_localhost() -> None:
    single = Settings(
        environment="production",
        database_url=VALID_PROD_DB,
        cors_origins="https://visionflow.vercel.app",
        session_token_pepper=VALID_PROD_PEPPER,
    )
    assert single.parsed_cors_origins == ["https://visionflow.vercel.app"]

    multi = Settings(
        environment="production",
        database_url=VALID_PROD_DB,
        cors_origins="https://visionflow.vercel.app, https://www.visionflow.example:8443",
        session_token_pepper=VALID_PROD_PEPPER,
    )
    assert multi.parsed_cors_origins == [
        "https://visionflow.vercel.app",
        "https://www.visionflow.example:8443",
    ]

    dev_default = Settings(environment="development")
    assert dev_default.parsed_cors_origins == [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ]


@pytest.mark.asyncio
async def test_health_ready_returns_503_when_migrations_missing() -> None:
    """/health/ready reports not_ready when DB accepts SELECT 1 but alembic_version is missing."""
    unmigrated_mgr = DatabaseManager(
        Settings(environment="test", database_url="sqlite+aiosqlite:///:memory:")
    )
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
            res = await client.get("/health/live")
            assert res.status_code == 200
            res_ready = await client.get("/health/ready")
        assert res_ready.status_code == 503
        assert res_ready.headers.get("x-content-type-options") == "nosniff"
        assert res_ready.headers.get("cache-control") == "no-store"
        body = res_ready.json()
        assert body["status"] == "not_ready"
        assert body["database"] == "migrations_pending"
        assert "alembic" not in res_ready.text.lower()
    finally:
        await unmigrated_mgr.dispose()


@pytest.mark.asyncio
async def test_cors_preflight_allowed_disallowed_and_authenticated_requests(
    db_manager_fixture: DatabaseManager,
) -> None:
    """Verifies production HTTPS CORS, dev localhost CORS, disallowed origin, and auth flows."""
    prod_origin = "https://visionflow-prod.vercel.app"
    custom_origin = "https://www.visionflow.example"
    evil_origin = "https://untrusted.example.com"

    prod_settings = Settings(
        environment="production",
        database_url=VALID_PROD_DB,
        cors_origins=f"{prod_origin},{custom_origin}",
        session_token_pepper=VALID_PROD_PEPPER,
    )
    prod_app = create_app(settings_override=prod_settings)

    async def _override_db() -> object:
        async with db_manager_fixture.session_factory() as session:
            assert isinstance(session, AsyncSession)
            yield session

    prod_app.dependency_overrides[get_db_session] = _override_db

    transport = ASGITransport(app=prod_app)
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

        # 2. Disallowed origin must NOT receive Access-Control-Allow-Origin
        bad_pre = await client.options(
            "/api/v1/sessions",
            headers={
                "Origin": evil_origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Authorization, Content-Type",
            },
        )
        assert "access-control-allow-origin" not in bad_pre.headers

        # 3. Authenticated API request from allowed production origin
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

    # 4. Local development environment preserves localhost preflight
    dev_settings = Settings(environment="development", database_url="sqlite+aiosqlite:///:memory:")
    dev_app = create_app(settings_override=dev_settings)
    dev_app.dependency_overrides[get_db_session] = _override_db
    dev_transport = ASGITransport(app=dev_app)
    async with AsyncClient(transport=dev_transport, base_url="http://testserver") as dev_client:
        local_pre = await dev_client.options(
            "/api/v1/sessions",
            headers={
                "Origin": "http://localhost:3000",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Authorization, Content-Type, Idempotency-Key",
            },
        )
        assert local_pre.status_code == 200
        assert local_pre.headers.get("access-control-allow-origin") == "http://localhost:3000"
