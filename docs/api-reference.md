# VisionFlow 2.0 — REST API Reference (`/api/v1`)

All JSON API endpoints are versioned under `/api/v1`, with lightweight operational health endpoints at `/health/live` and `/health/ready`.

Interactive Swagger UI (`/docs`) and OpenAPI JSON (`/openapi.json`) are enabled automatically in `development` and **disabled by default when `ENVIRONMENT=production`**.

---

## 1. Conventions & Error Envelope

- **Authentication**: All session-owned routes require `Authorization: Bearer <SESSION_TOKEN>`. Never pass tokens in URL query strings.
- **Correlation & Security Headers**: Every response includes `X-Request-ID`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.
- **Request Body & Payload Guardrails**: Payloads exceeding `MAX_REQUEST_BODY_BYTES` (default `524,288` bytes) return `413 Payload Too Large`. `settings_json` is bounded to `16,384` UTF-8 bytes serialized, max nesting depth `6`, max `128` keys/items, and finite JSON numbers.
- **Rate Limiting (`429 Too Many Requests`)**: Anonymous write endpoints enforce per-IP sliding-window limits (`RATE_LIMIT_SESSION_CREATE_PER_MIN`, `RATE_LIMIT_EVENT_BATCH_PER_MIN`, `RATE_LIMIT_WRITE_PER_MIN`) returning `429 RATE_LIMIT_EXCEEDED` with a `Retry-After` header. `/health/live`, `/health/ready`, and `OPTIONS` CORS preflights are exempt.
- **Null / N/A Semantics**:
  - For `detector_method: "yolox"`, `average_road_occupancy_pct` is always `null` (road occupancy is computed from foreground segmentation masks in Classical CV only).
  - For `detector_method: "classical"`, `average_inference_ms` and per-event `confidence` / `class_id` are always `null`.

### Standard Error Response
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request payload failed validation.",
    "request_id": "9f6490a4-f1a7-4f8b-908a-7ab26d27a78e",
    "details": []
  }
}
```

---

## 2. Health Endpoints

### `GET /health/live`
Confirms the FastAPI process is running. Always returns `200 OK` when responsive.

### `GET /health/ready`
Executes `SELECT 1` against PostgreSQL.
- **`200 OK`**: `{"status": "ready", "database": "connected", ...}`
- **`503 Service Unavailable`**: `{"status": "not_ready", "database": "unavailable", ...}`

---

## 3. Analysis Session Endpoints

### `POST /api/v1/sessions`
Creates an analysis session idempotently using client-generated credentials so lost HTTP responses after a database commit can be retried safely without creating duplicate rows.

**Mandatory Headers (`POST /api/v1/sessions`)**:
```http
Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000
Authorization: Bearer <client-generated-256-bit-url-safe-token>
Content-Type: application/json
```
*(Every new session creation request **must** supply both a valid UUID `Idempotency-Key` and an independent URL-safe `Authorization: Bearer` token of 43–256 URL-safe characters representing at least 256 bits of cryptographic entropy. Headerless creation requests without `Idempotency-Key` are rejected with HTTP `400 MISSING_IDEMPOTENCY_KEY`; requests missing `Authorization` are rejected with HTTP `401 UNAUTHORIZED`.)*

**Request Body**:
```json
{
  "source_type": "upload",
  "source_label": "highway_clip.mp4",
  "detector_method": "yolox",
  "model_name": "YOLOX-Tiny",
  "model_version": "416x416",
  "execution_provider": "wasm",
  "video_width": 1280,
  "video_height": 720,
  "settings_json": { "lineOrientation": "horizontal", "lineRatio": 0.6 },
  "started_at": "2026-12-15T14:30:00Z"
}
```

**Responses**:
- **`201 Created`** (first creation) or **`200 OK`** (authorized idempotent replay with identical key, Bearer token, and validated payload):
```json
{
  "session": { "id": "uuid", "detector_method": "yolox", "average_road_occupancy_pct": null, ... },
  "access_token": "<client-supplied-bearer-token>",
  "token_type": "bearer"
}
```
- **`400 Bad Request`**: Missing `Idempotency-Key` (`MISSING_IDEMPOTENCY_KEY`) or malformed UUID `Idempotency-Key` (`INVALID_IDEMPOTENCY_KEY`).
- **`401 Unauthorized`**: Missing/malformed `Authorization: Bearer` header, token outside 43–256 URL-safe chars, or token derived from `Idempotency-Key`.
- **`403 Forbidden`**: `Idempotency-Key` already exists with a different Bearer token (verified in constant time before payload/tombstone checks; leaks no session ID or token hash).
- **`409 Conflict` (`IDEMPOTENCY_CONFLICT`)**: `Idempotency-Key` and Bearer token match an active session, but the creation payload fingerprint differs.
- **`410 Gone` (`SESSION_DELETED`)**: `Idempotency-Key` matches a deleted session tombstone; the session will never be recreated.
- **`429 Too Many Requests` (`RATE_LIMIT_EXCEEDED`)**: Client exceeded `RATE_LIMIT_SESSION_CREATE_PER_MIN`; inspect `Retry-After`.

### `GET /api/v1/sessions/{session_id}`
*Auth required (`Bearer`)* — Returns session metadata and summary metrics (`200 OK`). Returns `401` if header is missing/malformed, `403` if token does not own the session, `404` if not found.

### `PATCH /api/v1/sessions/{session_id}`
*Auth required (`Bearer`)* — Updates permitted progress metrics (`total_processed_frames`, `total_detections`, `total_counted`, `positive_direction_count`, `negative_direction_count`, `average_processing_fps`, `average_pipeline_latency_ms`, `p95_pipeline_latency_ms`, `estimated_dropped_frames`, `average_road_occupancy_pct`, `execution_provider`, `settings_json`).

### `POST /api/v1/sessions/{session_id}/complete`
*Auth required (`Bearer`)* — Persists final statistics and stamps `ended_at`.

### `DELETE /api/v1/sessions/{session_id}`
*Auth required (`Bearer`)* — Atomically transitions any associated `session_creation_keys` record to a `deleted` tombstone (`session_id = NULL`) and deletes the session plus all cascaded `vehicle_events` and `comparison_runs` (`204 No Content`). Delayed retries with the original `Idempotency-Key` are subsequently rejected with `410 Gone`.

### `GET /api/v1/sessions/{session_id}/summary`
*Auth required (`Bearer`)* — Returns aggregated totals, directional counts, `class_counts`, `directional_class_counts`, performance metrics, `road_occupancy_supported`, `average_road_occupancy_pct`, and `duration_seconds`.

---

## 4. Vehicle Crossing Event Endpoints

### `POST /api/v1/sessions/{session_id}/events/batch`
*Auth required (`Bearer`)* — Idempotently ingests `1` to `MAX_EVENT_BATCH_SIZE` (default & ceiling: `100`) confirmed crossing events inside a single database transaction.

**Request Body**:
```json
{
  "events": [
    {
      "client_event_id": "550e8400-e29b-41d4-a716-446655440000",
      "track_id": 4,
      "frame_index": 122,
      "class_id": 2,
      "class_name": "Car",
      "confidence": 0.874,
      "source": "yolox",
      "direction": "down",
      "orientation": "horizontal",
      "crossing_polarity": "negative_to_positive",
      "centroid_x": 540.2,
      "centroid_y": 433.0,
      "width": 112.5,
      "height": 68.0,
      "event_timestamp": "2026-12-15T14:30:00Z"
    }
  ]
}
```

**Response (`200 OK`)**:
```json
{
  "accepted": 1,
  "duplicate": 0,
  "rejected": 0,
  "session_id": "uuid"
}
```

### `GET /api/v1/sessions/{session_id}/events`
*Auth required (`Bearer`)* — Paginated event retrieval.
- Query params: `class_name` (`Car|Truck|Bus|Motorcycle|Bicycle|Moving Object`), `direction` (`down|up|right|left`), `limit` (`1..200`, default `50`), `offset` (`0..100000`, default `0`).

---

## 5. Comparison Lab Endpoints

### `POST /api/v1/comparison-runs`
*Auth required (`Bearer` owning `session_id`)* — Persists an operational Comparison Lab snapshot idempotently on `(session_id, client_run_id)`. Returns `201 Created` on first insert, `200 OK` on idempotent retry.

### `GET /api/v1/sessions/{session_id}/comparison-runs`
*Auth required (`Bearer`)* — Returns all comparison runs owned by the authenticated session.

### `DELETE /api/v1/comparison-runs/{run_id}`
*Auth required (`Bearer` owning the run's parent session)* — Deletes the comparison run (`204 No Content`). Cross-session delete attempts return `403 Forbidden`.
