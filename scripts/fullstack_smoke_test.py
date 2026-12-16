#!/usr/bin/env python3
"""Repeatable full-stack smoke test for a running VisionFlow Docker Compose stack.

Uses Python standard library only so it runs inside GitHub Actions or locally
without extra pip dependencies. Verifies:
- Frontend HTTP serving and ONNX Runtime WASM asset availability
- Backend liveness and database/migration readiness
- CORS preflight, disallowed origins, and authenticated cross-origin requests
- Complete AnalysisSession lifecycle, events, Comparison Lab runs, summary, deletion,
  and SessionCreationKey deletion tombstones (410 Gone)
- Idempotency conflict/auth validation and concurrent creation reconciliation
- Raw-video / oversized-body data boundaries
"""

from __future__ import annotations

import argparse
import json
import secrets
import sys
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any


@dataclass
class HttpResult:
    status: int
    headers: dict[str, str]
    body_bytes: bytes

    def json(self) -> Any:
        return json.loads(self.body_bytes.decode("utf-8"))

    def text(self) -> str:
        return self.body_bytes.decode("utf-8", errors="replace")


def _request(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    json_body: Any = None,
    raw_body: bytes | None = None,
    timeout: float = 10.0,
) -> HttpResult:
    req_headers = dict(headers or {})
    data: bytes | None = raw_body
    if json_body is not None:
        data = json.dumps(json_body).encode("utf-8")
        req_headers.setdefault("Content-Type", "application/json")

    if not url.startswith(("http://", "https://")):
        raise ValueError(f"Unsupported URL scheme for smoke request: {url}")

    req = urllib.request.Request(url=url, data=data, headers=req_headers, method=method)  # noqa: S310
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
            return HttpResult(
                status=resp.status,
                headers={k.lower(): v for k, v in resp.headers.items()},
                body_bytes=resp.read(),
            )
    except urllib.error.HTTPError as exc:
        return HttpResult(
            status=exc.code,
            headers={k.lower(): v for k, v in exc.headers.items()},
            body_bytes=exc.read(),
        )


def _assert(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(msg)


def _wait_for_ready(frontend_url: str, backend_url: str, timeout_s: float = 60.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_err = "unknown"
    while time.monotonic() < deadline:
        try:
            fe = _request(f"{frontend_url}/", timeout=5.0)
            be = _request(f"{backend_url}/health/ready", timeout=5.0)
            if fe.status == 200 and be.status == 200:
                return
            last_err = f"fe={fe.status}, be={be.status}"
        except Exception as exc:  # noqa: BLE001
            last_err = str(exc)
        time.sleep(1.5)
    raise RuntimeError(f"Stack did not become ready within {timeout_s}s ({last_err}).")


def _new_token() -> str:
    tok = secrets.token_urlsafe(32)
    _assert(len(tok) == 43, f"Expected 43-char 256-bit token, got {len(tok)}")
    return tok


def _create_payload(label: str = "compose_smoke.mp4", method: str = "yolox") -> dict[str, Any]:
    return {
        "source_type": "upload",
        "source_label": label,
        "detector_method": method,
        "model_name": "YOLOX-Tiny" if method == "yolox" else "Adaptive Single-Gaussian",
        "model_version": "416x416" if method == "yolox" else "phase-1-cv",
        "execution_provider": "wasm" if method == "yolox" else "canvas-cpu",
        "video_width": 1280,
        "video_height": 720,
        "settings_json": {"lineOrientation": "horizontal", "lineRatio": 0.6},
        "started_at": "2026-12-15T12:00:00+00:00",
    }


def run_smoke_suite(frontend_url: str, backend_url: str, allowed_origin: str) -> dict[str, Any]:
    frontend_url = frontend_url.rstrip("/")
    backend_url = backend_url.rstrip("/")

    _wait_for_ready(frontend_url, backend_url)

    # 1. Frontend HTTP & WASM asset serving + prompt-leak sanity
    fe_html = _request(f"{frontend_url}/")
    _assert(fe_html.status == 200, f"Frontend GET / returned {fe_html.status}")
    html_text = fe_html.text()
    _assert("VisionFlow" in html_text, "Frontend HTML missing VisionFlow title/content")
    _assert("Paste_December" not in html_text, "Unexpected prompt string in frontend HTML")

    wasm_res = _request(f"{frontend_url}/ort-wasm/ort-wasm-simd-threaded.jsep.wasm")
    _assert(
        wasm_res.status == 200 and len(wasm_res.body_bytes) > 1000,
        f"Expected /ort-wasm/ runtime WASM binary, got status={wasm_res.status}",
    )

    # 2. Health & readiness (ensure no DSN/secret leakage)
    live = _request(f"{backend_url}/health/live")
    _assert(live.status == 200, f"/health/live returned {live.status}")
    _assert(live.json()["status"] == "alive", "Unexpected /health/live payload")
    _assert("x-request-id" in live.headers, "Missing X-Request-ID header on /health/live")

    ready = _request(f"{backend_url}/health/ready")
    _assert(ready.status == 200, f"/health/ready returned {ready.status}")
    ready_text = ready.text()
    _assert(ready.json()["status"] == "ready", "Unexpected /health/ready status")
    _assert(ready.json()["database"] == "connected", "Unexpected /health/ready db status")
    for forbidden in ("postgresql://", "asyncpg", "password", "visionflow_local_dev"):
        _assert(forbidden not in ready_text.lower(), f"Health payload leaked {forbidden!r}")

    # 3. CORS preflight & disallowed-origin checks
    preflight_ok = _request(
        f"{backend_url}/api/v1/sessions",
        method="OPTIONS",
        headers={
            "Origin": allowed_origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": (
                "Authorization, Content-Type, Idempotency-Key, X-Request-ID"
            ),
        },
    )
    _assert(preflight_ok.status == 200, f"Allowed CORS preflight returned {preflight_ok.status}")
    _assert(
        preflight_ok.headers.get("access-control-allow-origin") == allowed_origin,
        f"Unexpected Allow-Origin: {preflight_ok.headers.get('access-control-allow-origin')}",
    )
    allow_headers = preflight_ok.headers.get("access-control-allow-headers", "").lower()
    for required_hdr in ("authorization", "content-type", "idempotency-key", "x-request-id"):
        _assert(required_hdr in allow_headers, f"CORS missing allowed header {required_hdr}")

    preflight_bad = _request(
        f"{backend_url}/api/v1/sessions",
        method="OPTIONS",
        headers={
            "Origin": "https://disallowed-origin.example.com",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "Authorization, Content-Type",
        },
    )
    _assert(
        "access-control-allow-origin" not in preflight_bad.headers,
        "Disallowed origin unexpectedly received Access-Control-Allow-Origin",
    )

    # 4. Complete session lifecycle (steps 1-16)
    idem_key = str(uuid.uuid4())
    raw_token = _new_token()
    create_headers = {
        "Origin": allowed_origin,
        "Idempotency-Key": idem_key,
        "Authorization": f"Bearer {raw_token}",
    }
    payload = _create_payload("smoke_lifecycle.mp4", "yolox")

    created = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers=create_headers,
        json_body=payload,
    )
    _assert(created.status == 201, f"Create session returned {created.status}: {created.text()}")
    _assert(
        created.headers.get("access-control-allow-origin") == allowed_origin,
        "Authenticated POST missing CORS Allow-Origin",
    )
    created_body = created.json()
    session_id = created_body["session"]["id"]
    _assert(created_body["access_token"] == raw_token, "Returned token mismatch")

    auth_headers = {"Authorization": f"Bearer {raw_token}", "Origin": allowed_origin}
    fetched = _request(f"{backend_url}/api/v1/sessions/{session_id}", headers=auth_headers)
    _assert(fetched.status == 200, f"GET session returned {fetched.status}")

    patched = _request(
        f"{backend_url}/api/v1/sessions/{session_id}",
        method="PATCH",
        headers=auth_headers,
        json_body={
            "total_processed_frames": 120,
            "total_detections": 240,
            "total_counted": 2,
            "positive_direction_count": 1,
            "negative_direction_count": 1,
            "average_processing_fps": 22.5,
            "average_pipeline_latency_ms": 38.0,
            "p95_pipeline_latency_ms": 51.0,
            "estimated_dropped_frames": 1,
            "average_road_occupancy_pct": None,
        },
    )
    _assert(patched.status == 200, f"PATCH session returned {patched.status}: {patched.text()}")
    _assert(
        patched.json()["average_road_occupancy_pct"] is None, "YOLOX occupancy must remain null"
    )

    evt_id_1 = str(uuid.uuid4())
    evt_id_2 = str(uuid.uuid4())
    events_payload = {
        "events": [
            {
                "client_event_id": evt_id_1,
                "track_id": 1,
                "frame_index": 30,
                "class_id": 2,
                "class_name": "Car",
                "confidence": 0.91,
                "source": "yolox",
                "direction": "down",
                "orientation": "horizontal",
                "crossing_polarity": "negative_to_positive",
                "centroid_x": 320.0,
                "centroid_y": 430.0,
                "width": 110.0,
                "height": 70.0,
                "event_timestamp": "2026-12-15T12:00:05+00:00",
            },
            {
                "client_event_id": evt_id_2,
                "track_id": 2,
                "frame_index": 75,
                "class_id": 7,
                "class_name": "Truck",
                "confidence": 0.86,
                "source": "yolox",
                "direction": "up",
                "orientation": "horizontal",
                "crossing_polarity": "positive_to_negative",
                "centroid_x": 810.0,
                "centroid_y": 410.0,
                "width": 160.0,
                "height": 95.0,
                "event_timestamp": "2026-12-15T12:00:08+00:00",
            },
        ]
    }
    evt_first = _request(
        f"{backend_url}/api/v1/sessions/{session_id}/events/batch",
        method="POST",
        headers=auth_headers,
        json_body=events_payload,
    )
    _assert(evt_first.status == 200, f"Event batch returned {evt_first.status}: {evt_first.text()}")
    _assert(evt_first.json()["accepted"] == 2, "Expected 2 accepted events")
    _assert(evt_first.json()["duplicate"] == 0, "Expected 0 duplicate events")

    # Duplicate event batch retry -> idempotent deduplication
    evt_retry = _request(
        f"{backend_url}/api/v1/sessions/{session_id}/events/batch",
        method="POST",
        headers=auth_headers,
        json_body=events_payload,
    )
    _assert(evt_retry.status == 200, f"Duplicate event batch returned {evt_retry.status}")
    _assert(evt_retry.json()["accepted"] == 0, "Expected 0 accepted on duplicate batch")
    _assert(evt_retry.json()["duplicate"] == 2, "Expected 2 duplicates on retry batch")

    # Comparison Lab persistence + replay idempotency
    comp_payload = {
        "session_id": session_id,
        "client_run_id": f"smoke-run-{uuid.uuid4()}",
        "method": "yolox",
        "model_name": "YOLOX-Tiny",
        "execution_provider": "wasm",
        "source_label": "smoke_lifecycle.mp4",
        "video_resolution": "1280x720",
        "roi_config": "y:0.25-0.95",
        "counting_line_config": "horizontal@0.60",
        "frames_processed": 120,
        "processing_fps": 22.5,
        "average_pipeline_latency_ms": 38.0,
        "p95_pipeline_latency_ms": 51.0,
        "average_inference_ms": 31.2,
        "model_initialization_ms": 420.0,
        "estimated_dropped_frames": 1,
        "total_detections": 240,
        "total_counted": 2,
        "directional_counts_json": {"positive": 1, "negative": 1},
        "class_counts_json": {"Car": 1, "Truck": 1},
        "average_road_occupancy_pct": None,
        "recorded_at": "2026-12-15T12:00:10+00:00",
    }
    comp_first = _request(
        f"{backend_url}/api/v1/comparison-runs",
        method="POST",
        headers=auth_headers,
        json_body=comp_payload,
    )
    _assert(comp_first.status == 201, f"Comparison create returned {comp_first.status}")
    comp_replay = _request(
        f"{backend_url}/api/v1/comparison-runs",
        method="POST",
        headers=auth_headers,
        json_body=comp_payload,
    )
    _assert(comp_replay.status == 200, f"Comparison replay returned {comp_replay.status}")
    _assert(comp_first.json()["id"] == comp_replay.json()["id"], "Comparison replay ID mismatch")

    # Complete session & verify summary
    completed = _request(
        f"{backend_url}/api/v1/sessions/{session_id}/complete",
        method="POST",
        headers=auth_headers,
        json_body={"total_processed_frames": 150, "total_counted": 2},
    )
    _assert(completed.status == 200, f"Complete session returned {completed.status}")
    _assert(completed.json()["ended_at"] is not None, "ended_at missing after completion")

    summary = _request(f"{backend_url}/api/v1/sessions/{session_id}/summary", headers=auth_headers)
    _assert(summary.status == 200, f"Summary returned {summary.status}")
    summary_body = summary.json()
    _assert(summary_body["persisted_event_count"] == 2, "Expected 2 persisted events in summary")
    _assert(summary_body["class_counts"].get("Car") == 1, "Summary Car count mismatch")
    _assert(summary_body["class_counts"].get("Truck") == 1, "Summary Truck count mismatch")
    _assert(summary_body["road_occupancy_supported"] is False, "YOLOX summary occupancy flag")

    # 5. Idempotency & auth validation on active session before deleting
    replay = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers=create_headers,
        json_body=payload,
    )
    _assert(replay.status == 200, f"Idempotent replay returned {replay.status}")
    _assert(replay.json()["session"]["id"] == session_id, "Replay returned wrong session_id")

    wrong_tok_res = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers={
            "Idempotency-Key": idem_key,
            "Authorization": f"Bearer {_new_token()}",
        },
        json_body=payload,
    )
    _assert(
        wrong_tok_res.status == 403, f"Different token expected 403, got {wrong_tok_res.status}"
    )

    diff_payload_res = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers=create_headers,
        json_body=_create_payload("tampered_payload.mp4", "yolox"),
    )
    _assert(
        diff_payload_res.status == 409,
        f"Different payload expected 409, got {diff_payload_res.status}",
    )

    # 6. Delete session & verify cascade + tombstone 410
    deleted = _request(
        f"{backend_url}/api/v1/sessions/{session_id}",
        method="DELETE",
        headers=auth_headers,
    )
    _assert(deleted.status == 204, f"DELETE returned {deleted.status}")

    after_del = _request(f"{backend_url}/api/v1/sessions/{session_id}", headers=auth_headers)
    _assert(after_del.status == 404, f"GET after delete expected 404, got {after_del.status}")

    comps_after_del = _request(
        f"{backend_url}/api/v1/sessions/{session_id}/comparison-runs",
        headers=auth_headers,
    )
    _assert(
        comps_after_del.status == 404,
        f"Comparison runs after delete expected 404, got {comps_after_del.status}",
    )

    tombstone_retry = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers=create_headers,
        json_body=payload,
    )
    _assert(
        tombstone_retry.status == 410,
        f"Deleted tombstone expected 410, got {tombstone_retry.status}",
    )
    _assert(
        tombstone_retry.json()["error"]["code"] == "SESSION_DELETED",
        "Expected SESSION_DELETED error code",
    )

    # 7. Validation & security guardrails + data boundary checks
    no_key = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers={"Authorization": f"Bearer {_new_token()}"},
        json_body=payload,
    )
    _assert(no_key.status == 400, f"Missing Idempotency-Key expected 400, got {no_key.status}")

    no_auth = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers={"Idempotency-Key": str(uuid.uuid4())},
        json_body=payload,
    )
    _assert(no_auth.status == 401, f"Missing Authorization expected 401, got {no_auth.status}")

    short_tok = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers={
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": f"Bearer {'A' * 42}",
        },
        json_body=payload,
    )
    _assert(short_tok.status == 401, f"42-char token expected 401, got {short_tok.status}")

    # Data boundary: reject raw media / unknown fields and oversized payloads
    bad_media_payload = dict(payload)
    bad_media_payload["raw_frame"] = "data:image/png;base64,iVBORw0KGgo="
    rejected_media = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers={
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": f"Bearer {_new_token()}",
        },
        json_body=bad_media_payload,
    )
    _assert(
        rejected_media.status == 422,
        f"Unexpected raw_frame field expected 422, got {rejected_media.status}",
    )

    oversized_body = b'{"source_type":"upload","source_label":"' + (b"x" * 600_000) + b'"}'
    oversized_res = _request(
        f"{backend_url}/api/v1/sessions",
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": f"Bearer {_new_token()}",
        },
        raw_body=oversized_body,
    )
    _assert(
        oversized_res.status == 413, f"Oversized payload expected 413, got {oversized_res.status}"
    )

    # 8. Real PostgreSQL concurrency check (5 parallel POSTs with same key & token)
    conc_key = str(uuid.uuid4())
    conc_token = _new_token()
    conc_headers = {"Idempotency-Key": conc_key, "Authorization": f"Bearer {conc_token}"}
    conc_payload = _create_payload("concurrent_smoke.mp4", "classical")

    def _fire_concurrent(_idx: int) -> HttpResult:
        return _request(
            f"{backend_url}/api/v1/sessions",
            method="POST",
            headers=conc_headers,
            json_body=conc_payload,
        )

    with ThreadPoolExecutor(max_workers=5) as pool:
        conc_results = list(pool.map(_fire_concurrent, range(5)))

    statuses = [res.status for res in conc_results]
    _assert(
        all(code in (200, 201) for code in statuses),
        f"Concurrent creation returned unexpected statuses: {statuses}",
    )
    conc_ids = {res.json()["session"]["id"] for res in conc_results}
    _assert(len(conc_ids) == 1, f"Concurrent requests created multiple sessions: {conc_ids}")

    # Cleanup concurrent test session too
    conc_sid = next(iter(conc_ids))
    conc_del = _request(
        f"{backend_url}/api/v1/sessions/{conc_sid}",
        method="DELETE",
        headers={"Authorization": f"Bearer {conc_token}"},
    )
    _assert(conc_del.status == 204, f"Concurrent cleanup DELETE returned {conc_del.status}")

    return {
        "status": "passed",
        "deleted_tombstone_keys": [idem_key, conc_key],
        "deleted_session_ids": [session_id, conc_sid],
        "concurrent_statuses": statuses,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="VisionFlow full-stack Docker Compose smoke test")
    parser.add_argument("--frontend-url", default="http://127.0.0.1:3000")
    parser.add_argument("--backend-url", default="http://127.0.0.1:8000")
    parser.add_argument("--allowed-origin", default="http://localhost:3000")
    args = parser.parse_args()

    summary = run_smoke_suite(args.frontend_url, args.backend_url, args.allowed_origin)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
