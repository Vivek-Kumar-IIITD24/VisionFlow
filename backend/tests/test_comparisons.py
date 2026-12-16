"""Comparison Lab persistence, idempotency, validation, and cross-session isolation tests."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime

import pytest
from httpx import AsyncClient


def _comparison_payload(
    session_id: str, client_run_id: str, method: str = "yolox"
) -> dict[str, object]:
    return {
        "session_id": session_id,
        "client_run_id": client_run_id,
        "method": method,
        "model_name": "YOLOX-Tiny (416x416)" if method == "yolox" else "Adaptive Single-Gaussian",
        "execution_provider": "wasm" if method == "yolox" else "canvas-cpu",
        "source_label": "highway_test.mp4",
        "video_resolution": "1280x720",
        "roi_config": "35%-95%",
        "counting_line_config": "horizontal @ 60%",
        "frames_processed": 60,
        "processing_fps": 12.4,
        "average_pipeline_latency_ms": 80.5,
        "p95_pipeline_latency_ms": 120.2,
        "average_inference_ms": 62.1 if method == "yolox" else 99.0,
        "model_initialization_ms": 4200.0 if method == "yolox" else 0.0,
        "estimated_dropped_frames": 4,
        "total_detections": 90,
        "total_counted": 6,
        "directional_counts_json": {"positive": 4, "negative": 2},
        "class_counts_json": {"Car": 5, "Truck": 1},
        "average_road_occupancy_pct": 25.0,
        "recorded_at": datetime.now(UTC).isoformat(),
    }


@pytest.mark.asyncio
async def test_comparison_run_crud_idempotency_and_semantics(api_client: AsyncClient) -> None:
    token1 = secrets.token_urlsafe(32)
    s1 = await api_client.post(
        "/api/v1/sessions",
        headers={"Idempotency-Key": str(uuid.uuid4()), "Authorization": f"Bearer {token1}"},
        json={"source_type": "upload", "source_label": "a.mp4", "detector_method": "yolox"},
    )
    assert s1.status_code == 201
    sid1 = s1.json()["session"]["id"]
    h1 = {"Authorization": f"Bearer {s1.json()['access_token']}"}

    # Persist YOLOX run — road occupancy must be coerced to null
    create_res = await api_client.post(
        "/api/v1/comparison-runs",
        headers=h1,
        json=_comparison_payload(sid1, "run-yolox-1", method="yolox"),
    )
    assert create_res.status_code == 201
    run = create_res.json()
    assert run["average_road_occupancy_pct"] is None
    assert run["average_inference_ms"] == 62.1

    # Retrying with same (session_id, client_run_id) returns 200 without creating a duplicate
    retry_res = await api_client.post(
        "/api/v1/comparison-runs",
        headers=h1,
        json=_comparison_payload(sid1, "run-yolox-1", method="yolox"),
    )
    assert retry_res.status_code == 200
    assert retry_res.json()["id"] == run["id"]

    list_res = await api_client.get(f"/api/v1/sessions/{sid1}/comparison-runs", headers=h1)
    assert list_res.status_code == 200
    assert list_res.json()["total"] == 1

    # Classical run coerces average_inference_ms to null and keeps road occupancy
    classical_res = await api_client.post(
        "/api/v1/comparison-runs",
        headers=h1,
        json=_comparison_payload(sid1, "run-classical-1", method="classical"),
    )
    assert classical_res.status_code == 201
    assert classical_res.json()["average_inference_ms"] is None
    assert classical_res.json()["average_road_occupancy_pct"] == 25.0

    # Delete authorized run
    del_res = await api_client.delete(f"/api/v1/comparison-runs/{run['id']}", headers=h1)
    assert del_res.status_code == 204


@pytest.mark.asyncio
async def test_comparison_run_blocks_cross_session_access_and_invalid_data(
    api_client: AsyncClient,
) -> None:
    s1 = await api_client.post(
        "/api/v1/sessions",
        headers={
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
        },
        json={"source_type": "upload", "source_label": "s1.mp4", "detector_method": "yolox"},
    )
    s2 = await api_client.post(
        "/api/v1/sessions",
        headers={
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
        },
        json={"source_type": "upload", "source_label": "s2.mp4", "detector_method": "yolox"},
    )
    assert s1.status_code == 201
    assert s2.status_code == 201
    sid1, h1 = s1.json()["session"]["id"], {"Authorization": f"Bearer {s1.json()['access_token']}"}
    h2 = {"Authorization": f"Bearer {s2.json()['access_token']}"}

    saved = await api_client.post(
        "/api/v1/comparison-runs",
        headers=h1,
        json=_comparison_payload(sid1, "run-private-1"),
    )
    run_id = saved.json()["id"]

    # Session 2 cannot list or delete Session 1's comparison runs
    assert (
        await api_client.get(f"/api/v1/sessions/{sid1}/comparison-runs", headers=h2)
    ).status_code == 403
    assert (
        await api_client.delete(f"/api/v1/comparison-runs/{run_id}", headers=h2)
    ).status_code == 403

    # Invalid negative FPS fails validation
    bad_payload = _comparison_payload(sid1, "run-bad")
    bad_payload["processing_fps"] = -5.0
    assert (
        await api_client.post("/api/v1/comparison-runs", headers=h1, json=bad_payload)
    ).status_code == 422
