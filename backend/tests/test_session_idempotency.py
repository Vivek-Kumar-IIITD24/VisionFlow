"""Phase 3.1.1 regression tests for idempotent session creation, concurrency, and tombstones.

Covers Tests A, B, C, D, E, F, and backend Test J against real FastAPI routes and
real SQLAlchemy async database transactions (SQLite locally, PostgreSQL 16 in CI).
"""

from __future__ import annotations

import asyncio
import logging
import secrets
import uuid
from datetime import UTC, datetime

import pytest
from app.core.config import Settings
from app.database.models.analysis_session import AnalysisSession
from app.database.models.comparison_run import ComparisonRun
from app.database.models.session_creation_key import SessionCreationKey
from app.database.models.vehicle_event import VehicleEvent
from app.database.session import DatabaseManager, get_db_session
from app.main import create_app
from app.schemas.session import SessionCreateRequest
from app.services.session_service import create_analysis_session
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.types import Message, Receive, Scope, Send


def _make_create_payload(
    *,
    source_label: str = "highway_idempotent.mp4",
    detector_method: str = "yolox",
    started_at: str | None = None,
) -> dict[str, object]:
    return {
        "source_type": "upload",
        "source_label": source_label,
        "detector_method": detector_method,
        "model_name": "YOLOX-Tiny" if detector_method == "yolox" else "Adaptive Single-Gaussian",
        "model_version": "416x416" if detector_method == "yolox" else "phase-1-cv",
        "execution_provider": "wasm" if detector_method == "yolox" else "canvas-cpu",
        "video_width": 1280,
        "video_height": 720,
        "settings_json": {"lineRatio": 0.6, "mode": "NIGHT"},
        "started_at": started_at or "2026-12-15T12:00:00+00:00",
    }


def _make_headers(idempotency_key: str, raw_token: str) -> dict[str, str]:
    return {
        "Idempotency-Key": idempotency_key,
        "Authorization": f"Bearer {raw_token}",
    }


@pytest.mark.asyncio
async def test_a_real_http_response_loss_after_commit_replays_original_session(
    db_manager_fixture: DatabaseManager,
    test_settings: Settings,
) -> None:
    """Test A (Genuine Transport Loss): FastAPI commits DB, ASGI wrapper drops HTTP response."""
    app = create_app(settings_override=test_settings)

    async def _override_db() -> object:
        async with db_manager_fixture.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    dropped_once = False
    intercepted_status: int | None = None
    intercepted_body = bytearray()
    response_completed_before_drop = False

    async def response_dropping_asgi_wrapper(scope: Scope, receive: Receive, send: Send) -> None:
        nonlocal dropped_once, intercepted_status, response_completed_before_drop
        is_first_create = (
            not dropped_once
            and scope["type"] == "http"
            and scope.get("method") == "POST"
            and scope.get("path") == "/api/v1/sessions"
        )
        if not is_first_create:
            await app(scope, receive, send)
            return

        async def intercept_send(message: Message) -> None:
            nonlocal intercepted_status, response_completed_before_drop
            if message["type"] == "http.response.start":
                intercepted_status = int(message["status"])
            elif message["type"] == "http.response.body":
                intercepted_body.extend(message.get("body", b""))
                if not message.get("more_body", False):
                    response_completed_before_drop = True

        await app(scope, receive, intercept_send)
        assert intercepted_status == 201
        assert response_completed_before_drop is True
        dropped_once = True
        raise ConnectionResetError(
            "Simulated network drop after backend DB commit before response delivery"
        )

    key_str = str(uuid.uuid4())
    raw_token = secrets.token_urlsafe(32)
    payload = _make_create_payload()
    headers = _make_headers(key_str, raw_token)

    transport = ASGITransport(app=response_dropping_asgi_wrapper)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. First POST commits via real FastAPI + DB, then loses response at transport layer
        with pytest.raises(ConnectionResetError):
            await client.post("/api/v1/sessions", json=payload, headers=headers)

        assert dropped_once is True

        # 2. Verify in a separate DB session that commit persisted before transport loss
        async with db_manager_fixture.session_factory() as post_loss_db:
            session_count_after_loss = (
                await post_loss_db.execute(select(func.count()).select_from(AnalysisSession))
            ).scalar_one()
            key_count_after_loss = (
                await post_loss_db.execute(select(func.count()).select_from(SessionCreationKey))
            ).scalar_one()
            assert session_count_after_loss == 1
            assert key_count_after_loss == 1

            committed_key = (
                await post_loss_db.execute(
                    select(SessionCreationKey).where(
                        SessionCreationKey.idempotency_key == uuid.UUID(key_str)
                    )
                )
            ).scalar_one()
            assert committed_key.session_id is not None
            assert committed_key.status == "active"
            committed_session_id = committed_key.session_id

            committed_session = (
                await post_loss_db.execute(
                    select(AnalysisSession).where(AnalysisSession.id == committed_session_id)
                )
            ).scalar_one()
            assert committed_session.id == committed_session_id

        # 3. Retry with exact same Idempotency-Key, raw Bearer token, and payload -> 200 OK
        retry_res = await client.post("/api/v1/sessions", json=payload, headers=headers)
        assert retry_res.status_code == 200
        retry_body = retry_res.json()
        assert retry_body["session"]["id"] == str(committed_session_id)
        assert retry_body["access_token"] == raw_token
        assert retry_body["token_type"] == "bearer"

        # 4. Original Bearer token works for authenticated GET
        get_res = await client.get(
            f"/api/v1/sessions/{committed_session_id}",
            headers={"Authorization": f"Bearer {raw_token}"},
        )
        assert get_res.status_code == 200
        assert get_res.json()["id"] == str(committed_session_id)

        # 5. Final DB state in another separate session: still 1 session and 1 active key
        async with db_manager_fixture.session_factory() as verify_db:
            final_session_count = (
                await verify_db.execute(select(func.count()).select_from(AnalysisSession))
            ).scalar_one()
            final_key_row = (
                await verify_db.execute(
                    select(SessionCreationKey).where(
                        SessionCreationKey.idempotency_key == uuid.UUID(key_str)
                    )
                )
            ).scalar_one()
            assert final_session_count == 1
            assert final_key_row.status == "active"
            assert final_key_row.session_id == committed_session_id


@pytest.mark.asyncio
async def test_a_idempotent_replay_returns_original_session_and_preserves_token(
    api_client: AsyncClient,
    db_manager_fixture: DatabaseManager,
) -> None:
    """Complementary Test A check: sequential POST replay returns original session & 200 OK."""
    key_str = str(uuid.uuid4())
    raw_token = secrets.token_urlsafe(32)
    payload = _make_create_payload()
    headers = _make_headers(key_str, raw_token)

    first_res = await api_client.post("/api/v1/sessions", json=payload, headers=headers)
    assert first_res.status_code == 201
    first_session_id = first_res.json()["session"]["id"]

    retry_res = await api_client.post("/api/v1/sessions", json=payload, headers=headers)
    assert retry_res.status_code == 200
    retry_body = retry_res.json()
    assert retry_body["session"]["id"] == first_session_id
    assert retry_body["access_token"] == raw_token
    assert retry_body["token_type"] == "bearer"

    async with db_manager_fixture.session_factory() as verify_db:
        session_count = (
            await verify_db.execute(select(func.count()).select_from(AnalysisSession))
        ).scalar_one()
        key_count = (
            await verify_db.execute(select(func.count()).select_from(SessionCreationKey))
        ).scalar_one()
        assert session_count == 1
        assert key_count == 1

    get_res = await api_client.get(
        f"/api/v1/sessions/{first_session_id}",
        headers={"Authorization": f"Bearer {raw_token}"},
    )
    assert get_res.status_code == 200
    assert get_res.json()["id"] == first_session_id


@pytest.mark.asyncio
async def test_b_concurrent_identical_session_creations_resolve_to_single_session(
    db_manager_fixture: DatabaseManager,
    test_settings: Settings,
) -> None:
    """Test B: concurrent identical POSTs across separate DB sessions resolve to one session."""
    key_str = str(uuid.uuid4())
    raw_token = secrets.token_urlsafe(32)
    payload = _make_create_payload()
    headers = _make_headers(key_str, raw_token)

    app = create_app(settings_override=test_settings)

    async def _override_db() -> object:
        async with db_manager_fixture.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        res_a, res_b = await asyncio.gather(
            client.post("/api/v1/sessions", json=payload, headers=headers),
            client.post("/api/v1/sessions", json=payload, headers=headers),
        )

    assert res_a.status_code in (200, 201)
    assert res_b.status_code in (200, 201)
    body_a = res_a.json()
    body_b = res_b.json()
    assert body_a["session"]["id"] == body_b["session"]["id"]
    assert body_a["access_token"] == raw_token
    assert body_b["access_token"] == raw_token

    async with db_manager_fixture.session_factory() as verify_db:
        session_count = (
            await verify_db.execute(select(func.count()).select_from(AnalysisSession))
        ).scalar_one()
        key_count = (
            await verify_db.execute(select(func.count()).select_from(SessionCreationKey))
        ).scalar_one()
        assert session_count == 1
        assert key_count == 1

    # Deterministically exercise the real DB IntegrityError -> rollback -> re-query branch
    # across two independent DB sessions (no arbitrary sleeps).
    from app.services import session_service as session_service_mod

    race_key = uuid.uuid4()
    race_token = secrets.token_urlsafe(32)
    validated_req = SessionCreateRequest.model_validate(_make_create_payload())

    async with (
        db_manager_fixture.session_factory() as db_1,
        db_manager_fixture.session_factory() as db_2,
    ):
        s_first, t_first, replay_1 = await create_analysis_session(
            db_1,
            validated_req,
            test_settings,
            idempotency_key=race_key,
            client_token=race_token,
        )
        assert replay_1 is False
        assert t_first == race_token

        # Simulate db_2 having passed its initial SELECT before db_1 committed,
        # forcing db_2 to execute INSERT + commit() -> real IntegrityError -> rollback -> re-query
        orig_fetch = session_service_mod._fetch_idempotency_key
        first_lookup = True

        async def _simulate_stale_initial_read(
            db: AsyncSession,
            idempotency_key: uuid.UUID,
            *,
            for_share: bool = False,
        ) -> SessionCreationKey | None:
            nonlocal first_lookup
            if first_lookup:
                first_lookup = False
                return None
            return await orig_fetch(db, idempotency_key, for_share=for_share)

        monkeypatch_orig = session_service_mod._fetch_idempotency_key
        session_service_mod._fetch_idempotency_key = _simulate_stale_initial_read  # type: ignore[assignment]
        try:
            s_second, t_second, replay_2 = await create_analysis_session(
                db_2,
                validated_req,
                test_settings,
                idempotency_key=race_key,
                client_token=race_token,
            )
        finally:
            session_service_mod._fetch_idempotency_key = monkeypatch_orig  # type: ignore[assignment]

        assert replay_2 is True
        assert s_second.id == s_first.id
        assert t_second == race_token

    async with db_manager_fixture.session_factory() as verify_race_db:
        # Total sessions across both sub-checks in Test B must be exactly 2 (1 per unique key)
        total_sessions = (
            await verify_race_db.execute(select(func.count()).select_from(AnalysisSession))
        ).scalar_one()
        total_keys = (
            await verify_race_db.execute(select(func.count()).select_from(SessionCreationKey))
        ).scalar_one()
        assert total_sessions == 2
        assert total_keys == 2


@pytest.mark.asyncio
async def test_c_idempotency_key_collision_with_different_token_rejected_without_leak(
    api_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Test C: same Idempotency-Key with a different Bearer token is rejected with 403."""
    key_str = str(uuid.uuid4())
    token_owner = secrets.token_urlsafe(32)
    token_other = secrets.token_urlsafe(32)
    payload = _make_create_payload()

    create_res = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers=_make_headers(key_str, token_owner),
    )
    assert create_res.status_code == 201
    original_id = create_res.json()["session"]["id"]

    # Same key + different token + same payload -> 403 without leaking session ID or token hash
    collision_res = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers=_make_headers(key_str, token_other),
    )
    assert collision_res.status_code == 403
    raw_error_text = collision_res.text
    assert original_id not in raw_error_text
    assert token_owner not in raw_error_text
    assert token_other not in raw_error_text

    # Confirm stored token_hash is never exposed either
    key_row = (
        await db_session.execute(
            select(SessionCreationKey).where(
                SessionCreationKey.idempotency_key == uuid.UUID(key_str)
            )
        )
    ).scalar_one()
    assert key_row.token_hash not in raw_error_text

    # Confirm no second session row was created
    count = (
        await db_session.execute(select(func.count()).select_from(AnalysisSession))
    ).scalar_one()
    assert count == 1


@pytest.mark.asyncio
async def test_d_idempotency_key_collision_with_different_payload_returns_409(
    api_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Test D: same Idempotency-Key and Bearer token with a different payload returns 409."""
    key_str = str(uuid.uuid4())
    raw_token = secrets.token_urlsafe(32)
    payload_a = _make_create_payload(source_label="clip_a.mp4", detector_method="classical")
    payload_b = _make_create_payload(source_label="clip_b.mp4", detector_method="yolox")
    headers = _make_headers(key_str, raw_token)

    res_a = await api_client.post("/api/v1/sessions", json=payload_a, headers=headers)
    assert res_a.status_code == 201
    original_id = res_a.json()["session"]["id"]

    res_b = await api_client.post("/api/v1/sessions", json=payload_b, headers=headers)
    assert res_b.status_code == 409
    assert res_b.json()["error"]["code"] == "IDEMPOTENCY_CONFLICT"

    # Existing session must remain untouched and no second row created
    rows = (await db_session.execute(select(AnalysisSession))).scalars().all()
    assert len(rows) == 1
    assert str(rows[0].id) == original_id
    assert rows[0].source_label == "clip_a.mp4"
    assert rows[0].detector_method == "classical"


@pytest.mark.asyncio
async def test_e_deleted_session_tombstone_prevents_resurrection(
    api_client: AsyncClient,
    db_manager_fixture: DatabaseManager,
) -> None:
    """Test E: deleting a session removes children, keeps tombstone, and rejects retry with 410."""
    key_str = str(uuid.uuid4())
    raw_token = secrets.token_urlsafe(32)
    payload = _make_create_payload(detector_method="classical")
    headers = _make_headers(key_str, raw_token)

    create_res = await api_client.post("/api/v1/sessions", json=payload, headers=headers)
    assert create_res.status_code == 201
    sid = create_res.json()["session"]["id"]
    auth_only = {"Authorization": f"Bearer {raw_token}"}

    # Attach both a VehicleEvent and a ComparisonRun
    now_iso = datetime.now(UTC).isoformat()
    ev_res = await api_client.post(
        f"/api/v1/sessions/{sid}/events/batch",
        headers=auth_only,
        json={
            "events": [
                {
                    "client_event_id": str(uuid.uuid4()),
                    "track_id": 1,
                    "frame_index": 5,
                    "class_name": "Moving Object",
                    "source": "classical",
                    "direction": "down",
                    "orientation": "horizontal",
                    "crossing_polarity": "negative_to_positive",
                    "centroid_x": 300.0,
                    "centroid_y": 420.0,
                    "width": 70.0,
                    "height": 50.0,
                    "event_timestamp": now_iso,
                }
            ]
        },
    )
    assert ev_res.status_code == 200

    comp_res = await api_client.post(
        "/api/v1/comparison-runs",
        headers=auth_only,
        json={
            "session_id": sid,
            "client_run_id": "tombstone-comp-1",
            "method": "classical",
            "model_name": "Adaptive Single-Gaussian",
            "execution_provider": "canvas-cpu",
            "source_label": "highway_idempotent.mp4",
            "video_resolution": "1280x720",
            "roi_config": "35%-95%",
            "counting_line_config": "horizontal @ 60%",
            "frames_processed": 30,
            "processing_fps": 25.0,
            "average_pipeline_latency_ms": 10.0,
            "p95_pipeline_latency_ms": 15.0,
            "model_initialization_ms": 0.0,
            "estimated_dropped_frames": 0,
            "total_detections": 40,
            "total_counted": 1,
            "directional_counts_json": {"positive": 1, "negative": 0},
            "class_counts_json": {"Moving Object": 1},
            "average_road_occupancy_pct": 12.0,
            "recorded_at": now_iso,
        },
    )
    assert comp_res.status_code == 201

    # Delete session
    del_res = await api_client.delete(f"/api/v1/sessions/{sid}", headers=auth_only)
    assert del_res.status_code == 204

    # Verify session & child rows are gone while tombstone survives
    async with db_manager_fixture.session_factory() as check_db:
        assert (
            await check_db.execute(select(func.count()).select_from(AnalysisSession))
        ).scalar_one() == 0
        assert (
            await check_db.execute(select(func.count()).select_from(VehicleEvent))
        ).scalar_one() == 0
        assert (
            await check_db.execute(select(func.count()).select_from(ComparisonRun))
        ).scalar_one() == 0
        tombstone = (
            await check_db.execute(
                select(SessionCreationKey).where(
                    SessionCreationKey.idempotency_key == uuid.UUID(key_str)
                )
            )
        ).scalar_one()
        assert tombstone.status == "deleted"
        assert tombstone.session_id is None

    # Retrying with original credentials must be rejected with 410 Gone (never recreate)
    retry_res = await api_client.post("/api/v1/sessions", json=payload, headers=headers)
    assert retry_res.status_code == 410
    assert retry_res.json()["error"]["code"] == "SESSION_DELETED"

    # Retrying with wrong credentials gets 403 (does not leak deleted tombstone existence)
    wrong_token_res = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers=_make_headers(key_str, secrets.token_urlsafe(32)),
    )
    assert wrong_token_res.status_code == 403

    # Still 0 sessions and 1 tombstone
    async with db_manager_fixture.session_factory() as verify_db:
        assert (
            await verify_db.execute(select(func.count()).select_from(AnalysisSession))
        ).scalar_one() == 0
        tombstone_after = (
            await verify_db.execute(
                select(SessionCreationKey).where(
                    SessionCreationKey.idempotency_key == uuid.UUID(key_str)
                )
            )
        ).scalar_one()
        assert tombstone_after.status == "deleted"
        assert tombstone_after.session_id is None


@pytest.mark.asyncio
async def test_f_delayed_create_retry_during_or_after_deletion_never_resurrects_session(
    db_manager_fixture: DatabaseManager,
    test_settings: Settings,
) -> None:
    """Test F: concurrent DELETE + delayed creation retry leaves zero orphans and blocks retries."""
    key_str = str(uuid.uuid4())
    raw_token = secrets.token_urlsafe(32)
    payload = _make_create_payload()
    headers = _make_headers(key_str, raw_token)

    app = create_app(settings_override=test_settings)

    async def _override_db() -> object:
        async with db_manager_fixture.session_factory() as session:
            yield session

    app.dependency_overrides[get_db_session] = _override_db

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        create_res = await client.post("/api/v1/sessions", json=payload, headers=headers)
        assert create_res.status_code == 201
        sid = create_res.json()["session"]["id"]

        # Fire DELETE and a delayed creation retry concurrently on independent DB sessions
        del_res, delayed_retry_res = await asyncio.gather(
            client.delete(
                f"/api/v1/sessions/{sid}",
                headers={"Authorization": f"Bearer {raw_token}"},
            ),
            client.post("/api/v1/sessions", json=payload, headers=headers),
        )
        assert del_res.status_code == 204
        # Delayed retry must NEVER create a second session (201) or crash (500)
        assert delayed_retry_res.status_code in (200, 410)

        # Any subsequent stale retry after deletion must strictly return 410 Gone
        stale_retry = await client.post("/api/v1/sessions", json=payload, headers=headers)
        assert stale_retry.status_code == 410
        assert stale_retry.json()["error"]["code"] == "SESSION_DELETED"

    async with db_manager_fixture.session_factory() as verify_db:
        assert (
            await verify_db.execute(select(func.count()).select_from(AnalysisSession))
        ).scalar_one() == 0
        key_row = (
            await verify_db.execute(
                select(SessionCreationKey).where(
                    SessionCreationKey.idempotency_key == uuid.UUID(key_str)
                )
            )
        ).scalar_one()
        assert key_row.status == "deleted"
        assert key_row.session_id is None


@pytest.mark.asyncio
async def test_j_token_security_validation_no_raw_storage_no_logs(
    api_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Test J (Backend): validates headers, hashes tokens, blocks leaks in DB and logs."""
    caplog.set_level(logging.INFO)
    payload = _make_create_payload()
    valid_key = str(uuid.uuid4())
    valid_token = secrets.token_urlsafe(32)

    # 0. Legacy headerless POST (neither Idempotency-Key nor Authorization) -> 400
    headerless = await api_client.post("/api/v1/sessions", json=payload)
    assert headerless.status_code == 400
    assert headerless.json()["error"]["code"] == "MISSING_IDEMPOTENCY_KEY"

    # 1. Invalid or blank UUID in Idempotency-Key -> 400
    bad_key = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers=_make_headers("not-a-uuid", valid_token),
    )
    assert bad_key.status_code == 400
    assert bad_key.json()["error"]["code"] == "INVALID_IDEMPOTENCY_KEY"

    blank_key = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers=_make_headers("   ", valid_token),
    )
    assert blank_key.status_code == 400
    assert blank_key.json()["error"]["code"] == "INVALID_IDEMPOTENCY_KEY"

    # 2. Idempotency-Key without Authorization header -> 401
    missing_auth = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers={"Idempotency-Key": valid_key},
    )
    assert missing_auth.status_code == 401

    # 3. Authorization header without Idempotency-Key -> 400
    missing_key = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers={"Authorization": f"Bearer {valid_token}"},
    )
    assert missing_key.status_code == 400
    assert missing_key.json()["error"]["code"] == "MISSING_IDEMPOTENCY_KEY"

    # 4. Token derived directly from Idempotency-Key -> 401
    derived_tok = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers=_make_headers(valid_key, valid_key),
    )
    assert derived_tok.status_code == 401

    # 5. Short weak token (< 43 chars, e.g., 42-char boundary) -> 401
    short_tok = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers=_make_headers(valid_key, "A" * 42),
    )
    assert short_tok.status_code == 401

    # 5b. Invalid characters in a 43-char token (=, +, /, space) -> 401
    for invalid_token in (
        f"{'A' * 42}=",
        f"{'A' * 42}+",
        f"{'A' * 42}/",
        f"{'A' * 42} ",
    ):
        invalid_char_res = await api_client.post(
            "/api/v1/sessions",
            json=payload,
            headers=_make_headers(valid_key, invalid_token),
        )
        assert invalid_char_res.status_code == 401

    # 5c. Exact 43-char URL-safe boundary token -> 201 Created
    boundary_key = str(uuid.uuid4())
    boundary_token = "AbCdEf0123456789_-AbCdEf0123456789_-AbCdEf0"
    assert len(boundary_token) == 43
    boundary_res = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers=_make_headers(boundary_key, boundary_token),
    )
    assert boundary_res.status_code == 201
    assert boundary_res.json()["access_token"] == boundary_token

    # 6. Valid idempotent create stores only salted/peppered hash (never raw token)
    ok_res = await api_client.post(
        "/api/v1/sessions",
        json=payload,
        headers=_make_headers(valid_key, valid_token),
    )
    assert ok_res.status_code == 201
    sid = uuid.UUID(ok_res.json()["session"]["id"])

    session_row = (
        await db_session.execute(select(AnalysisSession).where(AnalysisSession.id == sid))
    ).scalar_one()
    key_row = (
        await db_session.execute(
            select(SessionCreationKey).where(
                SessionCreationKey.idempotency_key == uuid.UUID(valid_key)
            )
        )
    ).scalar_one()

    assert session_row.session_token_hash != valid_token
    assert key_row.token_hash != valid_token
    assert session_row.session_token_hash == key_row.token_hash
    assert len(key_row.token_hash) == 64

    # Confirm raw token never appeared in any server log record
    combined_logs = " ".join(record.getMessage() for record in caplog.records)
    assert valid_token not in combined_logs
