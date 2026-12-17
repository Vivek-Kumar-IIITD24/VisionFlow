"""Session token security, cross-session isolation, CORS, and logging leak tests."""

from __future__ import annotations

import logging
import secrets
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
        headers={
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
        },
        json={"source_type": "upload", "source_label": "user1.mp4", "detector_method": "classical"},
    )
    s2 = await api_client.post(
        "/api/v1/sessions",
        headers={
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
        },
        json={"source_type": "upload", "source_label": "user2.mp4", "detector_method": "classical"},
    )
    assert s1.status_code == 201
    assert s2.status_code == 201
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
        headers={
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
        },
        json={"source_type": "upload", "source_label": "log_check.mp4", "detector_method": "yolox"},
    )
    assert res.status_code == 201
    sid = res.json()["session"]["id"]
    token = res.json()["access_token"]

    await api_client.get(
        f"/api/v1/sessions/{sid}",
        headers={"Authorization": f"Bearer {token}"},
    )

    combined_logs = " ".join(record.getMessage() for record in caplog.records)
    assert token not in combined_logs


@pytest.mark.asyncio
async def test_production_settings_reject_wildcard_cors_and_disable_docs() -> None:
    from pydantic import ValidationError

    valid_pepper = "prod-strong-pepper-secret-0123456789abcdef"
    with pytest.raises(ValidationError):
        Settings(
            environment="production",
            database_url="postgresql+asyncpg://prod_user:strong_pass@db.internal:5432/visionflow",
            cors_origins="*,https://visionflow.vercel.app",
            session_token_pepper=valid_pepper,
        )

    prod_settings = Settings(
        environment="production",
        database_url="postgresql+asyncpg://prod_user:strong_pass@db.internal:5432/visionflow",
        cors_origins="https://visionflow.vercel.app",
        session_token_pepper=valid_pepper,
    )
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


@pytest.mark.asyncio
async def test_asgi_body_size_middleware_enforces_streamed_limits() -> None:
    """Directly exercises MaxBodySizeMiddleware's ASGI receive wrapper for real streaming."""
    import json

    from app.main import MaxBodySizeMiddleware
    from starlette.responses import PlainTextResponse
    from starlette.types import Message, Receive, Scope, Send

    async def echo_length_app(scope: Scope, receive: Receive, send: Send) -> None:
        total = 0
        while True:
            msg = await receive()
            if msg["type"] == "http.disconnect":
                return
            if msg["type"] == "http.request":
                total += len(msg.get("body", b""))
                if not msg.get("more_body", False):
                    break
        resp = PlainTextResponse(str(total), status_code=200)
        await resp(scope, receive, send)

    middleware = MaxBodySizeMiddleware(echo_length_app, max_bytes=100)

    async def invoke_asgi(
        chunks: list[Message],
        headers: list[tuple[bytes, bytes]] | None = None,
    ) -> tuple[int | None, bytes, int]:
        scope: Scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/stream-test",
            "raw_path": b"/stream-test",
            "query_string": b"",
            "headers": headers or [],
            "state": {"request_id": "req-asgi-test"},
        }
        idx = 0
        sent_status: int | None = None
        sent_body = bytearray()

        async def receive() -> Message:
            nonlocal idx
            if idx < len(chunks):
                msg = chunks[idx]
                idx += 1
                return msg
            return {"type": "http.disconnect"}

        async def send(message: Message) -> None:
            nonlocal sent_status
            if message["type"] == "http.response.start":
                sent_status = int(message["status"])
            elif message["type"] == "http.response.body":
                sent_body.extend(message.get("body", b""))

        await middleware(scope, receive, send)
        return sent_status, bytes(sent_body), idx

    # 1. Valid request below the limit (60 bytes, no Content-Length)
    status_below, body_below, _ = await invoke_asgi(
        [{"type": "http.request", "body": b"a" * 60, "more_body": False}]
    )
    assert status_below == 200
    assert body_below == b"60"

    # 2. Request exactly at the limit (100 bytes across 2 chunks, no Content-Length)
    status_exact, body_exact, _ = await invoke_asgi(
        [
            {"type": "http.request", "body": b"b" * 40, "more_body": True},
            {"type": "http.request", "body": b"c" * 60, "more_body": False},
        ]
    )
    assert status_exact == 200
    assert body_exact == b"100"

    # 3. Single chunk above limit WITHOUT Content-Length (101 bytes)
    status_over_single, body_over_single, _ = await invoke_asgi(
        [{"type": "http.request", "body": b"d" * 101, "more_body": False}]
    )
    assert status_over_single == 413
    parsed_single = json.loads(body_over_single.decode("utf-8"))
    assert parsed_single["error"]["code"] == "PAYLOAD_TOO_LARGE"
    assert parsed_single["error"]["request_id"] == "req-asgi-test"

    # 4. Multi-chunk streamed body exceeding limit stops reading early (chunks 4 & 5 never read!)
    streamed_chunks: list[Message] = [
        {"type": "http.request", "body": b"x" * 40, "more_body": True},
        {"type": "http.request", "body": b"x" * 40, "more_body": True},
        {"type": "http.request", "body": b"x" * 40, "more_body": True},  # 120 > 100 -> abort here
        {"type": "http.request", "body": b"x" * 40, "more_body": True},
        {"type": "http.request", "body": b"x" * 40, "more_body": False},
    ]
    status_streamed, body_streamed, chunks_consumed = await invoke_asgi(streamed_chunks)
    assert status_streamed == 413
    assert chunks_consumed == 3  # Remaining chunks were NEVER buffered into memory
    assert json.loads(body_streamed.decode("utf-8"))["error"]["code"] == "PAYLOAD_TOO_LARGE"

    # 5. Client disconnect mid-upload is forwarded cleanly (does NOT misclassify as 413)
    disconnect_seen = False

    async def disconnect_checking_app(_scope: Scope, receive: Receive, _send: Send) -> None:
        nonlocal disconnect_seen
        first = await receive()
        assert first["type"] == "http.request"
        second = await receive()
        disconnect_seen = second["type"] == "http.disconnect"

    disconnect_mw = MaxBodySizeMiddleware(disconnect_checking_app, max_bytes=100)
    disc_idx = 0
    disc_messages: list[Message] = [
        {"type": "http.request", "body": b"hello", "more_body": True},
        {"type": "http.disconnect"},
    ]

    async def disc_receive() -> Message:
        nonlocal disc_idx
        msg = disc_messages[disc_idx]
        disc_idx += 1
        return msg

    disc_responses: list[Message] = []

    async def disc_send(message: Message) -> None:
        disc_responses.append(message)

    await disconnect_mw(
        {
            "type": "http",
            "method": "POST",
            "path": "/disconnect-test",
            "headers": [],
            "state": {},
        },
        disc_receive,
        disc_send,
    )
    assert disconnect_seen is True
    assert disc_responses == []


@pytest.mark.asyncio
async def test_fastapi_chunked_stream_without_content_length_rejected_with_413(
    db_manager_fixture: object,
) -> None:
    """Exercises real FastAPI endpoint with async chunked stream (no Content-Length header)."""
    from collections.abc import AsyncIterator

    from app.database.session import DatabaseManager, get_db_session
    from sqlalchemy.ext.asyncio import AsyncSession

    assert isinstance(db_manager_fixture, DatabaseManager)
    small_limit_settings = Settings(
        environment="test",
        database_url="sqlite+aiosqlite:///:memory:",
        cors_origins="http://localhost:3000",
        max_request_body_bytes=1024,
    )
    app = create_app(settings_override=small_limit_settings)

    async def _override_db() -> AsyncIterator[AsyncSession]:
        async with db_manager_fixture.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    async def oversized_stream() -> AsyncIterator[bytes]:
        # Async generator sends chunked transfer without a Content-Length header
        yield b'{"source_type":"upload","source_label":"'
        yield b"a" * 400
        yield b"b" * 400
        yield b"c" * 400
        yield b'","detector_method":"classical"}'

    async def valid_stream() -> AsyncIterator[bytes]:
        yield b'{"source_type":"upload","source_label":"ok.mp4","detector_method":"classical"}'

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        res_over = await client.post(
            "/api/v1/sessions",
            content=oversized_stream(),
            headers={
                "Content-Type": "application/json",
                "Idempotency-Key": str(uuid.uuid4()),
                "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
            },
        )
        assert res_over.status_code == 413
        assert res_over.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"
        assert "X-Request-ID" in res_over.headers

        res_ok = await client.post(
            "/api/v1/sessions",
            content=valid_stream(),
            headers={
                "Content-Type": "application/json",
                "Idempotency-Key": str(uuid.uuid4()),
                "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
            },
        )
        assert res_ok.status_code == 201


@pytest.mark.asyncio
async def test_rate_limiting_enforces_429_and_exempts_health_and_preflight(
    db_manager_fixture: object,
) -> None:
    from collections.abc import AsyncIterator
    from datetime import UTC, datetime

    from app.database.session import DatabaseManager, get_db_session
    from sqlalchemy.ext.asyncio import AsyncSession

    assert isinstance(db_manager_fixture, DatabaseManager)
    origin = "http://localhost:3000"
    limited_settings = Settings(
        environment="test",
        database_url="sqlite+aiosqlite:///:memory:",
        cors_origins=origin,
        session_token_pepper="test-pepper-secret",
        rate_limit_session_create_per_min=2,
        rate_limit_event_batch_per_min=2,
        rate_limit_write_per_min=3,
    )
    app = create_app(settings_override=limited_settings)

    async def _override_db() -> AsyncIterator[AsyncSession]:
        async with db_manager_fixture.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        tokens: list[tuple[str, str]] = []
        for idx in range(2):
            tok = secrets.token_urlsafe(32)
            res = await client.post(
                "/api/v1/sessions",
                headers={
                    "Origin": origin,
                    "Idempotency-Key": str(uuid.uuid4()),
                    "Authorization": f"Bearer {tok}",
                },
                json={
                    "source_type": "upload",
                    "source_label": f"rl_{idx}.mp4",
                    "detector_method": "classical",
                },
            )
            assert res.status_code == 201
            tokens.append((res.json()["session"]["id"], tok))

        # 3rd session creation hits strict limit -> 429 + Retry-After + CORS + security headers
        blocked_create = await client.post(
            "/api/v1/sessions",
            headers={
                "Origin": origin,
                "Idempotency-Key": str(uuid.uuid4()),
                "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
            },
            json={
                "source_type": "upload",
                "source_label": "rl_blocked.mp4",
                "detector_method": "classical",
            },
        )
        assert blocked_create.status_code == 429
        assert int(blocked_create.headers["retry-after"]) >= 1
        assert blocked_create.headers.get("access-control-allow-origin") == origin
        assert blocked_create.headers.get("x-content-type-options") == "nosniff"
        assert blocked_create.headers.get("cache-control") == "no-store"
        assert "X-Request-ID" in blocked_create.headers
        assert blocked_create.json()["error"]["code"] == "RATE_LIMIT_EXCEEDED"
        assert blocked_create.json()["error"]["request_id"] is not None

        # Health endpoints & CORS preflight remain exempt even when write quotas are exhausted
        assert (await client.get("/health/live")).status_code == 200
        assert (await client.get("/health/ready")).status_code == 200
        pre = await client.options(
            "/api/v1/sessions",
            headers={"Origin": origin, "Access-Control-Request-Method": "POST"},
        )
        assert pre.status_code == 200

        sid, tok = tokens[0]
        auth_headers = {"Authorization": f"Bearer {tok}", "Origin": origin}

        # Event batch has its own higher quota (2 in this test config)
        now_iso = datetime.now(UTC).isoformat()
        for idx in range(2):
            ev_ok = await client.post(
                f"/api/v1/sessions/{sid}/events/batch",
                headers=auth_headers,
                json={
                    "events": [
                        {
                            "client_event_id": str(uuid.uuid4()),
                            "track_id": idx + 1,
                            "frame_index": 10 + idx,
                            "class_name": "Moving Object",
                            "source": "classical",
                            "direction": "down",
                            "orientation": "horizontal",
                            "crossing_polarity": "negative_to_positive",
                            "centroid_x": 200.0,
                            "centroid_y": 400.0,
                            "width": 60.0,
                            "height": 40.0,
                            "event_timestamp": now_iso,
                        }
                    ]
                },
            )
            assert ev_ok.status_code == 200

        ev_blocked = await client.post(
            f"/api/v1/sessions/{sid}/events/batch",
            headers=auth_headers,
            json={
                "events": [
                    {
                        "client_event_id": str(uuid.uuid4()),
                        "track_id": 99,
                        "frame_index": 99,
                        "class_name": "Moving Object",
                        "source": "classical",
                        "direction": "down",
                        "orientation": "horizontal",
                        "crossing_polarity": "negative_to_positive",
                        "centroid_x": 200.0,
                        "centroid_y": 400.0,
                        "width": 60.0,
                        "height": 40.0,
                        "event_timestamp": now_iso,
                    }
                ]
            },
        )
        assert ev_blocked.status_code == 429
        assert int(ev_blocked.headers["retry-after"]) >= 1
        assert ev_blocked.json()["error"]["code"] == "RATE_LIMIT_EXCEEDED"

        # Other write routes (PATCH, comparison-runs, /complete, DELETE) share write bucket (3)
        patch_ok = await client.patch(
            f"/api/v1/sessions/{sid}",
            headers=auth_headers,
            json={"total_counted": 1},
        )
        assert patch_ok.status_code == 200

        comp_ok = await client.post(
            "/api/v1/comparison-runs",
            headers=auth_headers,
            json={
                "session_id": sid,
                "client_run_id": "rl-comp-1",
                "method": "classical",
                "model_name": "Adaptive Single-Gaussian",
                "execution_provider": "canvas-cpu",
                "source_label": "rl_0.mp4",
                "video_resolution": "1280x720",
                "roi_config": "35%-95%",
                "counting_line_config": "horizontal @ 60%",
                "frames_processed": 10,
                "processing_fps": 20.0,
                "average_pipeline_latency_ms": 15.0,
                "p95_pipeline_latency_ms": 20.0,
                "total_detections": 10,
                "total_counted": 1,
                "directional_counts_json": {"positive": 1, "negative": 0},
                "class_counts_json": {"Moving Object": 1},
                "recorded_at": now_iso,
            },
        )
        assert comp_ok.status_code == 201

        complete_ok = await client.post(
            f"/api/v1/sessions/{sid}/complete",
            headers=auth_headers,
            json={"total_counted": 1},
        )
        assert complete_ok.status_code == 200

        del_blocked = await client.delete(f"/api/v1/sessions/{sid}", headers=auth_headers)
        assert del_blocked.status_code == 429
        assert int(del_blocked.headers["retry-after"]) >= 1


@pytest.mark.asyncio
async def test_rate_limit_prevents_x_forwarded_for_spoofing(
    db_manager_fixture: object,
) -> None:
    from collections.abc import AsyncIterator

    from app.core.rate_limit import resolve_client_ip
    from app.database.session import DatabaseManager, get_db_session
    from sqlalchemy.ext.asyncio import AsyncSession

    # 1. Only one valid CF-Connecting-IP may override the socket peer.
    public_proxy_scope = {
        "type": "http",
        "client": ("100.64.0.5", 443),
        "headers": [
            (b"x-forwarded-for", b"198.51.100.10, 198.51.100.11"),
            (b"cf-connecting-ip", b"8.8.8.8"),
        ],
    }

    # Default mode ignores both forwarded headers.
    assert resolve_client_ip(public_proxy_scope, trust_cf_connecting_ip=False) == "100.64.0.5"

    # Explicit public-ingress mode accepts the single valid Cloudflare IP.
    assert resolve_client_ip(public_proxy_scope, trust_cf_connecting_ip=True) == "8.8.8.8"

    # X-Forwarded-For alone is never trusted.
    xff_only_scope = {
        "type": "http",
        "client": ("100.64.0.5", 443),
        "headers": [(b"x-forwarded-for", b"8.8.8.8")],
    }
    assert resolve_client_ip(xff_only_scope, trust_cf_connecting_ip=True) == "100.64.0.5"

    # Missing CF-Connecting-IP falls back to the socket peer.
    assert (
        resolve_client_ip(
            {"type": "http", "client": ("100.64.0.5", 443), "headers": []},
            trust_cf_connecting_ip=True,
        )
        == "100.64.0.5"
    )

    # Malformed or comma-separated values are rejected.
    malformed_scope = {
        "type": "http",
        "client": ("100.64.0.5", 443),
        "headers": [(b"cf-connecting-ip", b"8.8.8.8, 1.1.1.1")],
    }
    assert resolve_client_ip(malformed_scope, trust_cf_connecting_ip=True) == "100.64.0.5"

    # Duplicate client-IP headers are rejected rather than choosing one.
    duplicate_scope = {
        "type": "http",
        "client": ("100.64.0.5", 443),
        "headers": [
            (b"cf-connecting-ip", b"8.8.8.8"),
            (b"cf-connecting-ip", b"1.1.1.1"),
        ],
    }
    assert resolve_client_ip(duplicate_scope, trust_cf_connecting_ip=True) == "100.64.0.5"

    # IPv6 client addresses are accepted.
    ipv6_scope = {
        "type": "http",
        "client": ("100.64.0.5", 443),
        "headers": [(b"cf-connecting-ip", b"2001:4860:4860::8888")],
    }
    assert resolve_client_ip(ipv6_scope, trust_cf_connecting_ip=True) == "2001:4860:4860::8888"

    # 2. HTTP integration: spoofed forwarding headers cannot bypass default limiter
    assert isinstance(db_manager_fixture, DatabaseManager)
    settings = Settings(
        environment="test",
        database_url="sqlite+aiosqlite:///:memory:",
        cors_origins="http://localhost:3000",
        session_token_pepper="test-pepper-secret",
        trust_cf_connecting_ip=False,
        rate_limit_session_create_per_min=2,
    )
    app = create_app(settings_override=settings)

    async def _override_db() -> AsyncIterator[AsyncSession]:
        async with db_manager_fixture.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        statuses = []
        for idx in range(3):
            res = await client.post(
                "/api/v1/sessions",
                headers={
                    "Idempotency-Key": str(uuid.uuid4()),
                    "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
                    "X-Forwarded-For": f"192.0.2.{idx + 1}",
                    "CF-Connecting-IP": f"8.8.8.{idx + 1}",
                },
                json={
                    "source_type": "upload",
                    "source_label": "spoof.mp4",
                    "detector_method": "classical",
                },
            )
            statuses.append(res.status_code)
        assert statuses == [201, 201, 429]


@pytest.mark.asyncio
async def test_security_headers_present_across_all_response_classes(
    db_manager_fixture: object,
) -> None:
    from collections.abc import AsyncIterator

    from app.database.session import DatabaseManager, get_db_session
    from sqlalchemy.ext.asyncio import AsyncSession

    assert isinstance(db_manager_fixture, DatabaseManager)
    prod_settings = Settings(
        environment="production",
        database_url="postgresql+asyncpg://prod_user:strong_pass@db.internal:5432/visionflow",
        cors_origins="https://visionflow.vercel.app",
        session_token_pepper="prod-strong-pepper-secret-0123456789abcdef",
        rate_limit_session_create_per_min=2,
    )
    app = create_app(settings_override=prod_settings)

    async def _override_db() -> AsyncIterator[AsyncSession]:
        async with db_manager_fixture.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    @app.get("/api/v1/_test_500")
    async def _trigger_500() -> dict[str, str]:
        raise RuntimeError("sensitive internal trace")

    from httpx import Response

    def _assert_sec_headers(resp: Response) -> None:
        assert resp.headers.get("x-content-type-options") == "nosniff"
        assert resp.headers.get("cache-control") == "no-store"

    transport = ASGITransport(app=app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 200 & OPTIONS preflight
        r_live = await client.get("/health/live")
        assert r_live.status_code == 200
        _assert_sec_headers(r_live)

        r_pre = await client.options(
            "/api/v1/sessions",
            headers={
                "Origin": "https://visionflow.vercel.app",
                "Access-Control-Request-Method": "POST",
            },
        )
        assert r_pre.status_code == 200
        _assert_sec_headers(r_pre)

        # 201
        tok = secrets.token_urlsafe(32)
        r_201 = await client.post(
            "/api/v1/sessions",
            headers={
                "Idempotency-Key": str(uuid.uuid4()),
                "Authorization": f"Bearer {tok}",
            },
            json={
                "source_type": "upload",
                "source_label": "headers.mp4",
                "detector_method": "classical",
            },
        )
        assert r_201.status_code == 201
        _assert_sec_headers(r_201)

        # 401 & 404 & 422
        r_401 = await client.get(f"/api/v1/sessions/{uuid.uuid4()}")
        assert r_401.status_code == 401
        _assert_sec_headers(r_401)

        r_404 = await client.get(
            f"/api/v1/sessions/{uuid.uuid4()}",
            headers={"Authorization": f"Bearer {tok}"},
        )
        assert r_404.status_code == 404
        _assert_sec_headers(r_404)

        r_422 = await client.post(
            "/api/v1/sessions",
            headers={
                "Idempotency-Key": str(uuid.uuid4()),
                "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
            },
            json={"source_type": "invalid"},
        )
        assert r_422.status_code == 422
        _assert_sec_headers(r_422)

        # 413
        r_413 = await client.post(
            "/api/v1/sessions",
            content=b"{}",
            headers={"Content-Type": "application/json", "Content-Length": str(2 * 1024 * 1024)},
        )
        assert r_413.status_code == 413
        _assert_sec_headers(r_413)

        # 429
        r_429 = await client.post(
            "/api/v1/sessions",
            headers={
                "Idempotency-Key": str(uuid.uuid4()),
                "Authorization": f"Bearer {secrets.token_urlsafe(32)}",
            },
            json={
                "source_type": "upload",
                "source_label": "headers_limit.mp4",
                "detector_method": "classical",
            },
        )
        assert r_429.status_code == 429
        _assert_sec_headers(r_429)

        # 500
        r_500 = await client.get("/api/v1/_test_500")
        assert r_500.status_code == 500
        _assert_sec_headers(r_500)
        request_id = r_500.headers.get("X-Request-ID")
        assert request_id
        assert request_id == r_500.json()["error"]["request_id"]
        assert "sensitive internal trace" not in r_500.text
