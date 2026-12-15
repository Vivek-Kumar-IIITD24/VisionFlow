"""Health liveness and readiness endpoint tests."""

from __future__ import annotations

import pytest
from app.core.config import Settings
from app.database.session import get_db_session
from app.main import create_app
from httpx import ASGITransport, AsyncClient
from sqlalchemy.exc import OperationalError


@pytest.mark.asyncio
async def test_health_live_returns_200(api_client: AsyncClient) -> None:
    response = await api_client.get("/health/live")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "alive"
    assert "X-Request-ID" in response.headers


@pytest.mark.asyncio
async def test_health_ready_returns_200_when_database_available(api_client: AsyncClient) -> None:
    response = await api_client.get("/health/ready")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ready"
    assert body["database"] == "connected"


@pytest.mark.asyncio
async def test_health_ready_returns_503_when_database_unavailable() -> None:
    settings = Settings(environment="test", database_url="sqlite+aiosqlite:///:memory:")
    app = create_app(settings_override=settings)

    class BrokenSession:
        async def execute(self, _stmt: object) -> None:
            raise OperationalError("SELECT 1", {}, Exception("connection refused"))

    async def _broken_db():
        yield BrokenSession()

    app.dependency_overrides[get_db_session] = _broken_db

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.get("/health/ready")

    assert response.status_code == 503
    body = response.json()
    assert body["status"] == "not_ready"
    assert body["database"] == "unavailable"
