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
        MW["CORS + Max Body Size +\nCorrelation Logging Middleware"]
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
        T1 --> T2
        T1 --> T3
    end

    Sync -- "HTTPS REST (Structured JSON Only)\nAuthorization: Bearer <token>" --> MW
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

## 3. Session-Scoped Ownership Security Model

Phase 3 uses **anonymous session-scoped Bearer tokens** rather than full user accounts or OAuth:

1. When the user starts an actual analysis run (never on initial page load), the frontend calls `POST /api/v1/sessions`.
2. The backend generates a 256-bit cryptographically random URL-safe token via `secrets.token_urlsafe(32)`.
3. The backend hashes the token (`HMAC-SHA256` with `SESSION_TOKEN_PEPPER` when configured, or `SHA-256` otherwise) and stores **only the 64-character hex digest** in `analysis_sessions.session_token_hash`.
4. The raw token is returned **exactly once** in the `201 Created` response.
5. The frontend holds tokens **exclusively in JavaScript memory** (`SessionSyncManager`) for the active browser tab—never in `localStorage`, `sessionStorage`, cookies, or URL query parameters.
6. Every subsequent read, patch, event batch, summary, comparison-run mutation, or delete request sends `Authorization: Bearer <token>`, which the backend verifies against the stored hash using constant-time `hmac.compare_digest`.

### Documented Security Limitations
- Anonymous session tokens provide **session ownership isolation** (preventing another caller from guessing a UUID to read, mutate, or delete someone else's session), **not** multi-device user accounts, password authentication, or cross-browser session recovery.
- Refreshing or closing the browser tab clears in-memory session tokens; persisted records remain in PostgreSQL until deleted, and future phases can layer full user authentication (e.g., OAuth / JWT accounts) onto the existing schema.

---

## 4. Non-Blocking Sync & Offline Resilience

VisionFlow is engineered so **backend outages never interrupt computer vision processing**:

- **Real Health Checks**: `SessionSyncManager` probes `GET /health/ready` on mount. The UI never displays a green `Connected` badge unless the backend responds with HTTP `200` and `{"status": "ready", "database": "connected"}`.
- **Non-Blocking Event Queue**: Confirmed crossings receive a stable client UUID (`crypto.randomUUID()`) and enter a bounded in-memory queue (max `500` items). Batches of up to `25` events (backend max: `100`) flush asynchronously every `2.5 s` without stalling `requestAnimationFrame` or YOLOX inference.
- **Idempotent Retries & Backoff**: Retries preserve the exact `client_event_id` (and `client_run_id` for Comparison Lab runs), use bounded exponential backoff for network/5xx/429 failures, and immediately drop permanent `4xx` validation errors instead of looping forever.
- **Best-Effort Unload Flush**: `pagehide` triggers a `fetch(..., { keepalive: true })` attempt, which is strictly best-effort and does not guarantee delivery across browser crashes or hard disconnects.
- **Structured Observability**: `RequestLoggingMiddleware` emits single-line JSON logs with `request_id`, `method`, `route`, `status_code`, and `duration_ms`, while strictly excluding `Authorization` headers, tokens, request bodies, and secrets.
