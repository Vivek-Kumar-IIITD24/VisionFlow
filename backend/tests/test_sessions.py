"""AnalysisSession CRUD, token hashing, completion, summary, and cascade delete tests."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime

import pytest
from app.core.config import Settings
from app.core.security import hash_session_token
from app.database.models.analysis_session import AnalysisSession
from app.database.models.comparison_run import ComparisonRun
from app.database.models.vehicle_event import VehicleEvent
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession


def _make_create_headers() -> tuple[str, str, dict[str, str]]:
    key = str(uuid.uuid4())
    token = secrets.token_urlsafe(32)
    return key, token, {"Idempotency-Key": key, "Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_create_session_stores_only_token_hash_and_returns_token_once(
    api_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    _key, client_token, headers = _make_create_headers()
    res = await api_client.post(
        "/api/v1/sessions",
        headers=headers,
        json={
            "source_type": "upload",
            "source_label": "highway_clip.mp4",
            "detector_method": "classical",
            "model_name": "Adaptive Single-Gaussian",
            "execution_provider": "canvas-cpu",
            "video_width": 1280,
            "video_height": 720,
            "settings_json": {"mode": "NIGHT", "lineRatio": 0.6},
        },
    )
    assert res.status_code == 201
    payload = res.json()
    raw_token = payload["access_token"]
    session_id = payload["session"]["id"]

    assert payload["token_type"] == "bearer"
    assert raw_token == client_token
    assert len(raw_token) >= 32
    assert "session_token_hash" not in payload["session"]

    # Verify DB stores ONLY the hash and never the raw token
    db_row = (
        await db_session.execute(
            select(AnalysisSession).where(AnalysisSession.id == uuid.UUID(session_id))
        )
    ).scalar_one()
    assert db_row.session_token_hash != raw_token
    assert len(db_row.session_token_hash) == 64

    # Subsequent GET never exposes the raw token or hash
    get_res = await api_client.get(
        f"/api/v1/sessions/{session_id}",
        headers={"Authorization": f"Bearer {raw_token}"},
    )
    assert get_res.status_code == 200
    assert "access_token" not in get_res.json()
    assert "session_token_hash" not in get_res.json()


@pytest.mark.asyncio
async def test_patch_complete_and_summary_respect_yolox_null_occupancy(
    api_client: AsyncClient,
) -> None:
    _key, token, create_headers = _make_create_headers()
    create_res = await api_client.post(
        "/api/v1/sessions",
        headers=create_headers,
        json={
            "source_type": "upload",
            "source_label": "city_traffic.webm",
            "detector_method": "yolox",
            "model_name": "YOLOX-Tiny",
            "model_version": "416x416",
            "execution_provider": "wasm",
            "video_width": 1280,
            "video_height": 720,
        },
    )
    assert create_res.status_code == 201
    session_id = create_res.json()["session"]["id"]
    assert create_res.json()["access_token"] == token
    headers = {"Authorization": f"Bearer {token}"}

    # Even if a client sends average_road_occupancy_pct for YOLOX, backend enforces null
    patch_res = await api_client.patch(
        f"/api/v1/sessions/{session_id}",
        headers=headers,
        json={
            "total_processed_frames": 120,
            "total_detections": 245,
            "total_counted": 2,
            "positive_direction_count": 1,
            "negative_direction_count": 1,
            "average_processing_fps": 14.5,
            "average_pipeline_latency_ms": 68.4,
            "p95_pipeline_latency_ms": 92.1,
            "estimated_dropped_frames": 5,
            "average_road_occupancy_pct": 42.0,
        },
    )
    assert patch_res.status_code == 200
    assert patch_res.json()["average_road_occupancy_pct"] is None

    # Ingest 2 YOLOX events so summary aggregates class & direction totals
    now_iso = datetime.now(UTC).isoformat()
    batch_res = await api_client.post(
        f"/api/v1/sessions/{session_id}/events/batch",
        headers=headers,
        json={
            "events": [
                {
                    "client_event_id": str(uuid.uuid4()),
                    "track_id": 1,
                    "frame_index": 15,
                    "class_id": 2,
                    "class_name": "Car",
                    "confidence": 0.87,
                    "source": "yolox",
                    "direction": "down",
                    "orientation": "horizontal",
                    "crossing_polarity": "negative_to_positive",
                    "centroid_x": 420.0,
                    "centroid_y": 435.0,
                    "width": 110.0,
                    "height": 70.0,
                    "event_timestamp": now_iso,
                },
                {
                    "client_event_id": str(uuid.uuid4()),
                    "track_id": 2,
                    "frame_index": 38,
                    "class_id": 7,
                    "class_name": "Truck",
                    "confidence": 0.91,
                    "source": "yolox",
                    "direction": "up",
                    "orientation": "horizontal",
                    "crossing_polarity": "positive_to_negative",
                    "centroid_x": 860.0,
                    "centroid_y": 425.0,
                    "width": 180.0,
                    "height": 120.0,
                    "event_timestamp": now_iso,
                },
            ]
        },
    )
    assert batch_res.status_code == 200

    complete_res = await api_client.post(
        f"/api/v1/sessions/{session_id}/complete",
        headers=headers,
        json={"total_processed_frames": 150, "total_counted": 2},
    )
    assert complete_res.status_code == 200
    assert complete_res.json()["ended_at"] is not None

    summary_res = await api_client.get(f"/api/v1/sessions/{session_id}/summary", headers=headers)
    assert summary_res.status_code == 200
    summary = summary_res.json()
    assert summary["total_counted"] == 2
    assert summary["persisted_event_count"] == 2
    assert summary["class_counts"]["Car"] == 1
    assert summary["class_counts"]["Truck"] == 1
    assert summary["directional_class_counts"]["down"]["Car"] == 1
    assert summary["directional_class_counts"]["up"]["Truck"] == 1
    assert summary["average_road_occupancy_pct"] is None
    assert summary["road_occupancy_supported"] is False
    assert summary["duration_seconds"] is not None


@pytest.mark.asyncio
async def test_delete_session_cascades_events_and_comparison_runs(
    api_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    _key, token, create_headers = _make_create_headers()
    create_res = await api_client.post(
        "/api/v1/sessions",
        headers=create_headers,
        json={
            "source_type": "synthetic_sample",
            "source_label": "Night Highway (Sample)",
            "detector_method": "classical",
        },
    )
    assert create_res.status_code == 201
    session_id = create_res.json()["session"]["id"]
    headers = {"Authorization": f"Bearer {token}"}

    now_iso = datetime.now(UTC).isoformat()
    await api_client.post(
        f"/api/v1/sessions/{session_id}/events/batch",
        headers=headers,
        json={
            "events": [
                {
                    "client_event_id": str(uuid.uuid4()),
                    "track_id": 10,
                    "frame_index": 20,
                    "class_name": "Moving Object",
                    "source": "classical",
                    "direction": "down",
                    "orientation": "horizontal",
                    "crossing_polarity": "negative_to_positive",
                    "centroid_x": 300.0,
                    "centroid_y": 430.0,
                    "width": 80.0,
                    "height": 60.0,
                    "event_timestamp": now_iso,
                }
            ]
        },
    )
    await api_client.post(
        "/api/v1/comparison-runs",
        headers=headers,
        json={
            "session_id": session_id,
            "client_run_id": "classical-run-1",
            "method": "classical",
            "model_name": "Adaptive Single-Gaussian",
            "execution_provider": "canvas-cpu",
            "source_label": "Night Highway (Sample)",
            "video_resolution": "1280x720",
            "roi_config": "35%-95%",
            "counting_line_config": "horizontal @ 60%",
            "frames_processed": 100,
            "processing_fps": 28.5,
            "average_pipeline_latency_ms": 11.2,
            "p95_pipeline_latency_ms": 18.4,
            "model_initialization_ms": 0,
            "estimated_dropped_frames": 0,
            "total_detections": 180,
            "total_counted": 8,
            "directional_counts_json": {"positive": 5, "negative": 3},
            "class_counts_json": {"Moving Object": 8},
            "average_road_occupancy_pct": 14.5,
            "recorded_at": now_iso,
        },
    )

    del_res = await api_client.delete(f"/api/v1/sessions/{session_id}", headers=headers)
    assert del_res.status_code == 204

    sid = uuid.UUID(session_id)
    events_left = (
        (await db_session.execute(select(VehicleEvent).where(VehicleEvent.session_id == sid)))
        .scalars()
        .all()
    )
    runs_left = (
        (await db_session.execute(select(ComparisonRun).where(ComparisonRun.session_id == sid)))
        .scalars()
        .all()
    )
    assert len(events_left) == 0
    assert len(runs_left) == 0


@pytest.mark.asyncio
async def test_historical_session_without_idempotency_key_remains_operable(
    api_client: AsyncClient,
    db_session: AsyncSession,
    test_settings: Settings,
) -> None:
    """F1/F2: Pre-existing historical sessions without SessionCreationKey still work cleanly."""
    historical_id = uuid.uuid4()
    historical_token = secrets.token_urlsafe(32)
    token_hash = hash_session_token(historical_token, pepper=test_settings.session_token_pepper)

    db_session.add(
        AnalysisSession(
            id=historical_id,
            session_token_hash=token_hash,
            source_type="upload",
            source_label="legacy_phase3_record.mp4",
            detector_method="classical",
        )
    )
    await db_session.commit()

    headers = {"Authorization": f"Bearer {historical_token}"}
    get_res = await api_client.get(f"/api/v1/sessions/{historical_id}", headers=headers)
    assert get_res.status_code == 200

    patch_res = await api_client.patch(
        f"/api/v1/sessions/{historical_id}",
        headers=headers,
        json={"total_processed_frames": 42, "total_counted": 3},
    )
    assert patch_res.status_code == 200

    complete_res = await api_client.post(
        f"/api/v1/sessions/{historical_id}/complete",
        headers=headers,
        json={"total_processed_frames": 42, "total_counted": 3},
    )
    assert complete_res.status_code == 200

    summary_res = await api_client.get(f"/api/v1/sessions/{historical_id}/summary", headers=headers)
    assert summary_res.status_code == 200
    assert summary_res.json()["total_counted"] == 3

    del_res = await api_client.delete(f"/api/v1/sessions/{historical_id}", headers=headers)
    assert del_res.status_code == 204


@pytest.mark.asyncio
async def test_settings_json_bounds_enforced_on_create_and_patch(
    api_client: AsyncClient,
) -> None:
    from app.schemas.session import SessionCreateRequest, SessionUpdateRequest
    from pydantic import ValidationError

    # 1. Valid realistic frontend settings payload succeeds
    _key, token, create_headers = _make_create_headers()
    valid_settings = {
        "sceneMode": "DAY",
        "roiStart": 0.35,
        "roiEnd": 0.95,
        "lineOrientation": "horizontal",
        "lineRatio": 0.6,
        "confidenceThreshold": 0.35,
        "nmsIouThreshold": 0.45,
    }
    create_res = await api_client.post(
        "/api/v1/sessions",
        headers=create_headers,
        json={
            "source_type": "upload",
            "source_label": "settings_ok.mp4",
            "detector_method": "yolox",
            "settings_json": valid_settings,
        },
    )
    assert create_res.status_code == 201
    sid = create_res.json()["session"]["id"]
    auth_headers = {"Authorization": f"Bearer {token}"}

    # 2. Oversized settings_json (> 16 KB) rejected on POST and PATCH
    oversized_settings = {"blob": "x" * 17_000}
    over_create = await api_client.post(
        "/api/v1/sessions",
        headers=_make_create_headers()[2],
        json={
            "source_type": "upload",
            "source_label": "settings_big.mp4",
            "detector_method": "classical",
            "settings_json": oversized_settings,
        },
    )
    assert over_create.status_code == 422
    assert over_create.json()["error"]["code"] == "VALIDATION_ERROR"

    over_patch = await api_client.patch(
        f"/api/v1/sessions/{sid}",
        headers=auth_headers,
        json={"settings_json": oversized_settings},
    )
    assert over_patch.status_code == 422

    # 3. Deeply nested settings_json (> 6 levels) rejected on POST and PATCH
    deep_settings: dict[str, object] = {"leaf": 1}
    for _ in range(6):
        deep_settings = {"nested": deep_settings}

    deep_create = await api_client.post(
        "/api/v1/sessions",
        headers=_make_create_headers()[2],
        json={
            "source_type": "upload",
            "source_label": "settings_deep.mp4",
            "detector_method": "classical",
            "settings_json": deep_settings,
        },
    )
    assert deep_create.status_code == 422

    deep_patch = await api_client.patch(
        f"/api/v1/sessions/{sid}",
        headers=auth_headers,
        json={"settings_json": deep_settings},
    )
    assert deep_patch.status_code == 422

    # 4. Excessive node/key count (> 128) rejected
    many_keys = {f"k{i}": i for i in range(130)}
    many_create = await api_client.post(
        "/api/v1/sessions",
        headers=_make_create_headers()[2],
        json={
            "source_type": "upload",
            "source_label": "settings_many.mp4",
            "detector_method": "classical",
            "settings_json": many_keys,
        },
    )
    assert many_create.status_code == 422

    # 5. Non-finite float (NaN / Infinity) rejected by schema & raw JSON endpoint
    with pytest.raises(ValidationError):
        SessionCreateRequest.model_validate(
            {
                "source_type": "upload",
                "source_label": "nan.mp4",
                "detector_method": "classical",
                "settings_json": {"lineRatio": float("nan")},
            }
        )
    with pytest.raises(ValidationError):
        SessionUpdateRequest.model_validate({"settings_json": {"lineRatio": float("inf")}})


@pytest.mark.asyncio
async def test_non_finite_settings_json_rejected_over_http(
    api_client: AsyncClient,
) -> None:
    # Send literal JSON bytes because Python's normal JSON encoder
    # does not emit NaN by default.
    _key, _token, invalid_headers = _make_create_headers()

    invalid_create_body = (
        b'{"source_type":"upload","source_label":"nan.mp4",'
        b'"detector_method":"classical","settings_json":{"lineRatio":NaN}}'
    )

    invalid_create = await api_client.post(
        "/api/v1/sessions",
        content=invalid_create_body,
        headers={**invalid_headers, "Content-Type": "application/json"},
    )
    assert invalid_create.status_code == 422

    # Create a valid session before testing the authenticated PATCH route.
    _key, token, create_headers = _make_create_headers()

    create_res = await api_client.post(
        "/api/v1/sessions",
        headers=create_headers,
        json={
            "source_type": "upload",
            "source_label": "finite-settings.mp4",
            "detector_method": "classical",
        },
    )
    assert create_res.status_code == 201

    session_id = create_res.json()["session"]["id"]
    assert create_res.json()["access_token"] == token

    invalid_patch = await api_client.patch(
        f"/api/v1/sessions/{session_id}",
        content=b'{"settings_json":{"lineRatio":Infinity}}',
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    assert invalid_patch.status_code == 422
