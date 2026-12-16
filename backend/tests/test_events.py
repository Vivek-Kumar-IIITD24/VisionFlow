"""VehicleEvent batch ingestion, idempotency, validation, and filtering tests."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime

import pytest
from httpx import AsyncClient


def _make_event(
    *,
    client_event_id: str | None = None,
    track_id: int = 1,
    frame_index: int = 10,
    class_id: int | None = 2,
    class_name: str = "Car",
    confidence: float | None = 0.88,
    source: str = "yolox",
    direction: str = "down",
    orientation: str = "horizontal",
    polarity: str = "negative_to_positive",
) -> dict[str, object]:
    return {
        "client_event_id": client_event_id or str(uuid.uuid4()),
        "track_id": track_id,
        "frame_index": frame_index,
        "class_id": class_id,
        "class_name": class_name,
        "confidence": confidence,
        "source": source,
        "direction": direction,
        "orientation": orientation,
        "crossing_polarity": polarity,
        "centroid_x": 512.0,
        "centroid_y": 440.0,
        "width": 95.0,
        "height": 64.0,
        "event_timestamp": datetime.now(UTC).isoformat(),
    }


async def _create_session(client: AsyncClient) -> tuple[str, dict[str, str]]:
    token = secrets.token_urlsafe(32)
    res = await client.post(
        "/api/v1/sessions",
        headers={
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": f"Bearer {token}",
        },
        json={
            "source_type": "upload",
            "source_label": "events_test.mp4",
            "detector_method": "yolox",
        },
    )
    assert res.status_code == 201
    data = res.json()
    return data["session"]["id"], {"Authorization": f"Bearer {data['access_token']}"}


@pytest.mark.asyncio
async def test_ingest_single_batch_and_idempotent_retries(api_client: AsyncClient) -> None:
    session_id, headers = await _create_session(api_client)
    shared_id = str(uuid.uuid4())
    second_id = str(uuid.uuid4())

    # Batch contains an intra-batch duplicate of shared_id
    first_res = await api_client.post(
        f"/api/v1/sessions/{session_id}/events/batch",
        headers=headers,
        json={
            "events": [
                _make_event(
                    client_event_id=shared_id, track_id=1, class_name="Car", direction="down"
                ),
                _make_event(
                    client_event_id=shared_id, track_id=1, class_name="Car", direction="down"
                ),
                _make_event(
                    client_event_id=second_id,
                    track_id=2,
                    class_id=5,
                    class_name="Bus",
                    direction="up",
                    polarity="positive_to_negative",
                ),
            ]
        },
    )
    assert first_res.status_code == 200
    assert first_res.json() == {
        "accepted": 2,
        "duplicate": 1,
        "rejected": 0,
        "session_id": session_id,
    }

    # Re-sending the exact same events must record 0 new rows and 2 duplicates
    retry_res = await api_client.post(
        f"/api/v1/sessions/{session_id}/events/batch",
        headers=headers,
        json={
            "events": [
                _make_event(client_event_id=shared_id, track_id=1),
                _make_event(client_event_id=second_id, track_id=2, class_id=5, class_name="Bus"),
            ]
        },
    )
    assert retry_res.status_code == 200
    assert retry_res.json()["accepted"] == 0
    assert retry_res.json()["duplicate"] == 2

    # Verify paginated listing and class/direction filters
    all_res = await api_client.get(f"/api/v1/sessions/{session_id}/events", headers=headers)
    assert all_res.status_code == 200
    assert all_res.json()["total"] == 2

    bus_res = await api_client.get(
        f"/api/v1/sessions/{session_id}/events",
        headers=headers,
        params={"class_name": "Bus", "direction": "up"},
    )
    assert bus_res.status_code == 200
    assert bus_res.json()["total"] == 1
    assert bus_res.json()["items"][0]["class_name"] == "Bus"
    assert bus_res.json()["items"][0]["direction"] == "up"


@pytest.mark.asyncio
async def test_rejects_oversized_batch_and_invalid_payloads(api_client: AsyncClient) -> None:
    session_id, headers = await _create_session(api_client)

    # > 100 events must fail Pydantic validation with 422
    oversized = [_make_event(track_id=i) for i in range(101)]
    over_res = await api_client.post(
        f"/api/v1/sessions/{session_id}/events/batch",
        headers=headers,
        json={"events": oversized},
    )
    assert over_res.status_code == 422
    assert over_res.json()["error"]["code"] == "VALIDATION_ERROR"

    # Invalid confidence > 1.0
    bad_conf = await api_client.post(
        f"/api/v1/sessions/{session_id}/events/batch",
        headers=headers,
        json={"events": [_make_event(confidence=1.5)]},
    )
    assert bad_conf.status_code == 422

    # Mismatched orientation vs direction (vertical line with 'down')
    bad_dir = await api_client.post(
        f"/api/v1/sessions/{session_id}/events/batch",
        headers=headers,
        json={"events": [_make_event(orientation="vertical", direction="down")]},
    )
    assert bad_dir.status_code == 422

    # Unsupported class name
    bad_cls = await api_client.post(
        f"/api/v1/sessions/{session_id}/events/batch",
        headers=headers,
        json={"events": [_make_event(class_name="Airplane")]},
    )
    assert bad_cls.status_code == 422


@pytest.mark.asyncio
async def test_configured_max_event_batch_size_enforced(
    db_manager_fixture: object,
) -> None:
    from collections.abc import AsyncIterator

    from app.core.config import Settings
    from app.database.session import DatabaseManager, get_db_session
    from app.main import create_app
    from httpx import ASGITransport
    from sqlalchemy.ext.asyncio import AsyncSession

    assert isinstance(db_manager_fixture, DatabaseManager)
    small_batch_settings = Settings(
        environment="test",
        database_url="sqlite+aiosqlite:///:memory:",
        cors_origins="http://localhost:3000",
        session_token_pepper="test-pepper-secret",
        max_event_batch_size=2,
    )
    app = create_app(settings_override=small_batch_settings)

    async def _override_db() -> AsyncIterator[AsyncSession]:
        async with db_manager_fixture.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        session_id, headers = await _create_session(client)

        too_many = await client.post(
            f"/api/v1/sessions/{session_id}/events/batch",
            headers=headers,
            json={"events": [_make_event(track_id=i) for i in range(3)]},
        )
        assert too_many.status_code == 422
        assert too_many.json()["error"]["code"] == "VALIDATION_ERROR"

        within_limit = await client.post(
            f"/api/v1/sessions/{session_id}/events/batch",
            headers=headers,
            json={"events": [_make_event(track_id=i) for i in range(2)]},
        )
        assert within_limit.status_code == 200
        assert within_limit.json()["accepted"] == 2
