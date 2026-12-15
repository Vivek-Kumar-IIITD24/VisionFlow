"""Session token security, cross-session isolation, CORS, and logging leak tests."""

from __future__ import annotations

import logging
import uuid

import pytest
from app.core.config import Settings
from app.main import create_app
from httpx import ASGITransport, AsyncClient


@pytest.mark.asyncio
async def test_missing_or_malformed_auth_returns_401(api_client: AsyncClient) -> None:
    random_id = str(uuid.uuid4())

    assert (await api_client.get(f"/api/v1/sessions/{random_id}")).status_code == 401
    assert (
        await api_client.get(
            f"/api/v1/sessions/{random_id}",
            headers={"Authorization": "Basic abc123"},
        )
    ).status_code == 401
    assert (
        await api_client.get(
            f"/api/v1/sessions/{random_id}",
            headers={"Authorization": "Bearer short"},
        )
    ).status_code == 401


@pytest.mark.asyncio
async def test_cross_session_isolation_blocks_read_write_delete(api_client: AsyncClient) -> None:
    s1 = await api_client.post(
        "/api/v1/sessions",
        json={"source_type": "upload", "source_label": "user1.mp4", "detector_method": "classical"},
    )
    s2 = await api_client.post(
        "/api/v1/sessions",
        json={"source_type": "upload", "source_label": "user2.mp4", "detector_method": "classical"},
    )
    sid1 = s1.json()["session"]["id"]
    token2 = s2.json()["access_token"]
    wrong_headers = {"Authorization": f"Bearer {token2}"}

    assert (
        await api_client.get(f"/api/v1/sessions/{sid1}", headers=wrong_headers)
    ).status_code == 403
    assert (
        await api_client.patch(
            f"/api/v1/sessions/{sid1}",
            headers=wrong_headers,
            json={"total_counted": 99},
        )
    ).status_code == 403
    assert (
        await api_client.post(
            f"/api/v1/sessions/{sid1}/complete",
            headers=wrong_headers,
            json={},
        )
    ).status_code == 403
    assert (
        await api_client.delete(f"/api/v1/sessions/{sid1}", headers=wrong_headers)
    ).status_code == 403
    assert (
        await api_client.get(f"/api/v1/sessions/{sid1}/summary", headers=wrong_headers)
    ).status_code == 403
    assert (
        await api_client.get(f"/api/v1/sessions/{sid1}/events", headers=wrong_headers)
    ).status_code == 403


@pytest.mark.asyncio
async def test_authorization_token_is_never_logged(
    api_client: AsyncClient,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO)
    res = await api_client.post(
        "/api/v1/sessions",
        json={"source_type": "upload", "source_label": "log_check.mp4", "detector_method": "yolox"},
    )
    sid = res.json()["session"]["id"]
    token = res.json()["access_token"]

    await api_client.get(
        f"/api/v1/sessions/{sid}",
        headers={"Authorization": f"Bearer {token}"},
    )

    combined_logs = " ".join(record.getMessage() for record in caplog.records)
    assert token not in combined_logs


@pytest.mark.asyncio
async def test_production_settings_strip_wildcard_cors_and_disable_docs() -> None:
    prod_settings = Settings(
        environment="production",
        database_url="sqlite+aiosqlite:///:memory:",
        cors_origins="*,https://visionflow.vercel.app",
    )
    assert "*" not in prod_settings.parsed_cors_origins
    assert prod_settings.parsed_cors_origins == ["https://visionflow.vercel.app"]
    assert prod_settings.docs_enabled is False

    app = create_app(settings_override=prod_settings)
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        assert (await client.get("/docs")).status_code == 404
        assert (await client.get("/openapi.json")).status_code == 404


@pytest.mark.asyncio
async def test_oversized_content_length_rejected_with_413(api_client: AsyncClient) -> None:
    res = await api_client.post(
        "/api/v1/sessions",
        content=b"{}",
        headers={"Content-Type": "application/json", "Content-Length": str(2 * 1024 * 1024)},
    )
    assert res.status_code == 413
    assert res.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"
