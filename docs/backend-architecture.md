# VisionFlow 2.0 — Backend Architecture & System Design

VisionFlow 2.0 is a full-stack traffic analytics platform that keeps **100% of video decoding, Classical Computer Vision, and YOLOX-Tiny deep learning inference inside the user's browser**, while delegating **structured analytics persistence, session summaries, and Comparison Lab storage** to a Python FastAPI + SQLAlchemy + PostgreSQL backend.

---

## 1. High-Level System Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser (React 19 + TypeScript + Vite + Canvas)"]
        Video["Uploaded Video / Synthetic Sample / Opt-In Webcam"]
        CV["Classical CV\n(Adaptive Single-Gaussian)"]
        YOLOX["YOLOX-Tiny ONNX\n(WebGPU / WASM CPU)"]
        Track["Shared Hungarian Tracker\n& Directional Counter"]
        Sync["SessionSyncManager\n(In-Memory Bearer Tokens,\nBounded Queue, Backoff)"]
        UI["Live Pipeline / Comparison Lab /\nSession History UI"]

        Video --> CV
        Video --> YOLOX
        CV --> Track
        YOLOX --> Track
        Track --> UI
        Track --> Sync
        UI <--> Sync
    end

    subgraph API["FastAPI Backend (Python 3.12 + Uvicorn)"]
        MW["Logging + Security Headers + CORS +\nRate Limit + Max Body Size Middleware"]
        Auth["Session Token Ownership\n(SHA-256 / HMAC + compare_digest)"]
        Routes["/health/* & /api/v1/* Routers"]
        Services["Session / Event / Comparison\nTransactional Services"]

        MW --> Routes
        Routes --> Auth
        Auth --> Services
    end

    subgraph DB["PostgreSQL 16 (SQLAlchemy 2.x + Alembic)"]
        T1[("analysis_sessions")]
        T2[("vehicle_events")]
        T3[("comparison_runs")]
        T4[("session_creation_keys")]
        T1 --> T2
        T1 --> T3
        T4 -. "ON DELETE SET NULL\n(tombstone retained)" .-> T1
    end

    Sync -- "HTTPS REST (Structured JSON Only)\nIdempotency-Key + Authorization: Bearer <token>" --> MW
    Services -- "Parameterized Async SQL (asyncpg)" --> DB
```

---

## 2. Responsibility Boundary & Privacy Architecture

| Capability | Executed In | Data Sent Over Network |
| --- | --- | --- |
| Uploaded video decoding & frame extraction | Browser (`<video>` + `<canvas>`) | **None** — video files never leave the device |
| Opt-in webcam capture | Browser (`getUserMedia`) | **None** — streams never leave the device |
| Classical CV background subtraction & ROI occupancy | Browser (CPU typed arrays) | **None** — only aggregate percentages & crossing metadata |
| YOLOX-Tiny ONNX download, SHA-256 verification & inference | Browser (`onnxruntime-web`) | Model weights downloaded once from pinned Hugging Face URL and cached locally |
| Hungarian multi-object tracking & line-crossing detection | Browser | Only confirmed crossing events (`VehicleEvent`) |
| Persistent session storage, event history & summaries | FastAPI + PostgreSQL | Structured JSON metadata, counts, and timing metrics |

---

## 3. Session-Scoped Ownership Security & Idempotent Creation Protocol (Phase 3.1.1)

VisionFlow uses **anonymous session-scoped Bearer tokens** paired with **durable client-driven idempotency** rather than full user accounts or OAuth:

1. **Client-Generated 256-Bit Credentials (Before First Request)**:
   - When a logical analysis session starts in `SessionSyncManager`, the browser generates two strictly independent values:
     - A stable UUID `Idempotency-Key` (`localId`).
     - A 256-bit cryptographically random URL-safe Bearer token via `crypto.getRandomValues(new Uint8Array(32))` (unpadded base64url, 43 characters; never `Math.random()`, never derived from the idempotency key).
   - Both the `Idempotency-Key`, the raw Bearer token, and the frozen creation payload are held **exclusively in JavaScript memory** for the active browser tab (never in `localStorage`, `sessionStorage`, cookies, logs, or URLs). Every new `POST /api/v1/sessions` request strictly requires both headers (missing `Idempotency-Key` returns `400 MISSING_IDEMPOTENCY_KEY`; missing `Authorization` returns `401 UNAUTHORIZED`), while pre-existing historical `analysis_sessions` records remain operable via their original Bearer tokens.
2. **Why Key + Token Must Be Reused Across Retries**:
   - If the backend commits a new session into PostgreSQL and the HTTP response is lost before reaching the browser, the client retries `POST /api/v1/sessions` with the **exact same `Idempotency-Key` header, `Authorization: Bearer <token>` header, and frozen payload**. Because the browser already holds the credential in memory, the backend can authenticate the retry and return the original session without storing the raw token or creating a duplicate orphan row.
3. **Atomic Creation, Hashing & Duplicate Detection**:
   - The server computes a salted/peppered 64-character hex digest (`HMAC-SHA256` with `SESSION_TOKEN_PEPPER`—required `>= 32` non-whitespace chars in `ENVIRONMENT=production`, optional in development/test) and a canonical SHA-256 `request_fingerprint` of the validated creation payload. **Pepper rotation notice**: rotating `SESSION_TOKEN_PEPPER` changes the HMAC digest for every token and invalidates existing active anonymous sessions (`403 Forbidden`); key rotation is intentionally not implemented for ephemeral anonymous sessions.
   - The `AnalysisSession` row and `SessionCreationKey` row are committed **atomically in one database transaction**. Raw Bearer tokens are **never persisted** in either table and never written to server logs.
   - When an existing `idempotency_key` is seen, the backend validates in strict security order:
     1. **Credential check first (constant-time `hmac.compare_digest`)**: mismatches immediately return `403 Forbidden` without revealing whether the payload matched, whether the session was deleted, or any session ID / token hash.
     2. **Tombstone check**: if `status == "deleted"`, return `410 Gone` (`SESSION_DELETED`) and never recreate the session.
     3. **Payload fingerprint check**: if `request_fingerprint` differs from the original validated payload, return `409 Conflict` (`IDEMPOTENCY_CONFLICT`) without modifying the existing session.
     4. **Authorized active replay**: return `200 OK` with the original `AnalysisSession` and the retrying client's authenticated Bearer token.
4. **Database-Level Concurrency Reconciliation**:
   - `session_creation_keys.idempotency_key` is a database `PRIMARY KEY`. If two identical requests race concurrently on separate database sessions, one commits atomically and the racing transaction catches `IntegrityError`, rolls back cleanly (zero orphan rows), re-queries the committed key (using PostgreSQL `FOR SHARE` row locking), validates credentials/fingerprint, and returns the exact same session.
5. **Deletion Tombstones & Retention Policy**:
   - `DELETE /api/v1/sessions/{session_id}` atomically locks the matching `session_creation_keys` row (`FOR UPDATE` on PostgreSQL), sets `status = 'deleted'` and `session_id = NULL`, and deletes the `AnalysisSession` (cascading to `vehicle_events` and `comparison_runs`). The foreign key uses `ON DELETE SET NULL`, so tombstones survive deletion.
   - **Retention policy**: Tombstone rows are retained indefinitely for the lifetime of the logical UUID key (they contain only a UUID, SHA-256 hashes, timestamps, and status—no raw tokens or media data) so delayed or replayed creation requests can never resurrect a deleted session.

### Documented Security & Current-Tab Limitations
- Anonymous session tokens provide **session ownership isolation** (preventing another caller from guessing a UUID to read, mutate, or delete someone else's session), **not** multi-device user accounts, password authentication, or cross-browser session recovery.
- **Why Browser Memory Remains the Only Token Storage Location**: Avoiding `localStorage` and `sessionStorage` prevents session tokens from persisting on shared devices or being trivially exfiltrated from Web Storage.
- **Current-Tab Session History Limitation**: Because session tokens and local session mappings live exclusively in browser JavaScript memory, **reloading or closing the browser tab clears those tokens and clears the Session History list**. Previously saved backend records remain in PostgreSQL until deleted, and cannot be rediscovered after a reload without an account system (planned as a future enhancement rather than weakening token storage).
- **Single-Instance Rate Limiting Limitation**: Write endpoints are protected by a bounded in-memory sliding-window limiter (`RateLimitMiddleware`) without adding external Redis dependencies. Counters reset on process restart and are not shared across multiple replicas; horizontal scaling requires edge/WAF or Redis-backed distributed rate limiting.
- **API Response Security Headers**: `SecurityHeadersMiddleware` attaches `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` to all HTTP responses (`2xx`, `4xx` including `413`/`429`, and `5xx`).

---

## 4. Non-Blocking Sync, Lifecycle Reliability & Offline Resilience

VisionFlow is engineered so **backend outages never interrupt computer vision processing**, while maintaining strict data integrity across asynchronous operations:

- **Real Health Checks**: `SessionSyncManager` probes `GET /health/ready` on mount. The UI never displays a green `Connected` badge unless the backend responds with HTTP `200` and `{"status": "ready", "database": "connected"}`.
- **Coordinated Session Lifecycle**: Every session follows an explicit state machine:
  `LOCAL_CREATED → BACKEND_CREATING → BACKEND_ACTIVE → COMPLETING → COMPLETED` (plus `CANCELLED` and `ACTIVE → DELETE_PENDING → DELETED`).
  - Backend session creation is deferred until meaningful analysis activity (first processed frame, counted event, or comparison run) so zero-frame cancellations never create orphaned backend rows. If a create request was already transmitted (in flight or failed with a lost response) when a zero-frame session is cancelled, `SessionSyncManager` transitions it to `DELETE_PENDING`, reconciles the original backend ID via idempotent replay using the preserved key and token, deletes the row, and leaves a permanent tombstone so stale retries receive `410 Gone`.
  - Concurrent session creation, completion, and deletion calls are deduplicated per session. Completion always awaits any in-flight creation promise, retries work even when a session has zero queued events and zero comparison runs, and permanent `409`/`410`/`422` errors stop retrying immediately.
- **Non-Blocking Event & Comparison Queues**: Confirmed crossings receive a stable client UUID (`crypto.randomUUID()`) and enter a bounded in-memory queue (max `500` items). Batches of up to `25` events (backend max: `100`) flush asynchronously every `2.5 s` without stalling `requestAnimationFrame` or YOLOX inference. Retries preserve identical `client_event_id` / `client_run_id` keys, apply bounded exponential backoff for retryable errors, and drop permanent `4xx` validation errors.
- **Safe Offline Deletion (`DELETE_PENDING`)**: Deleting a backend-persisted session while offline never silently discards the session or its in-memory Bearer token. Instead, the session transitions to `DELETE_PENDING`, stays visible in the UI with a `Delete Pending` badge, and retries automatically once connectivity returns (or via *Sync Pending*). Only after the server confirms deletion (`204`, `404`, or `410`) are the local record, queues, and in-memory token cleared. *(Note: because tokens stay strictly in memory, pending deletions cannot auto-retry after a full browser reload.)*
- **Best-Effort Unload Flush (`pagehide`)**: `flushBestEffortOnUnload()` attempts to flush in-flight session creation, queued events, queued Comparison Lab runs, final statistics, completion, and pending deletions using `fetch(..., { keepalive: true })`. **Browser limitation**: unload delivery is strictly best-effort and cannot be guaranteed if the browser terminates the process or drops requests; unconfirmed operations are never falsely marked completed or cleared so foreground retries can resume if the tab stays alive.
- **Streaming ASGI Body-Size Enforcement & Structured Logging**: Both `RequestLoggingMiddleware` and `MaxBodySizeMiddleware` are implemented as pure ASGI middlewares. `MaxBodySizeMiddleware` rejects oversized `Content-Length` headers immediately and wraps the ASGI `receive` channel to count actual streamed bytes incrementally—aborting chunked/headerless oversized payloads with HTTP `413 PAYLOAD_TOO_LARGE` without buffering the full body in memory, while forwarding `http.disconnect` cleanly. `RequestLoggingMiddleware` emits single-line JSON logs with `request_id`, `method`, `route`, `status_code`, and `duration_ms`, while strictly excluding `Authorization` headers, tokens, request bodies, and secrets.
