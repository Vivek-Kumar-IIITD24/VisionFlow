# VisionFlow 2.0 — Full-Stack Browser CV, YOLOX AI & Analytics Platform

VisionFlow is a production-structured full-stack traffic analytics application combining **real-time browser-side computer vision and YOLOX-Tiny ONNX inference** with a **Python FastAPI + SQLAlchemy 2.x + PostgreSQL backend** for persistent analysis sessions, idempotent vehicle crossing logs, and Comparison Lab run history.

Video files and opt-in webcam streams **never leave the user's browser**. Only structured crossing events, session summaries, and operational metrics are synced to the backend—and the application remains **100% functional in offline / local-only mode** whenever the backend is unavailable.

---

## Architecture Overview

```mermaid
flowchart LR
    Browser["React 19 + TypeScript + Vite + Canvas\n(Classical CV + YOLOX-Tiny ONNX + Hungarian Tracker)"]
    API["FastAPI Backend (Python 3.12)\n(/health/* & /api/v1/* + Session Token Auth)"]
    DB[("PostgreSQL 16\n(SQLAlchemy 2.x + Alembic)")]

    Browser -- "HTTPS REST (Structured Analytics Only)\nAuthorization: Bearer <token>" --> API
    API -- "Async Parameterized Queries (asyncpg)" --> DB
```

### Core Capabilities

- **Method A — Classical Computer Vision (Browser)**:
  - Adaptive single-Gaussian background subtraction with shadow suppression, morphological cleanup, and connected components.
  - Separate **Road Occupancy (%)** from ROI foreground mask and **Motion Index** from intensity gradients.
- **Method B — YOLOX Deep Learning (Browser)**:
  - Pretrained Apache-2.0 **YOLOX-Tiny (`416×416`)** running via `onnxruntime-web` (WebGPU when supported, automatic WASM CPU fallback).
  - SHA-256 weight integrity verification, COCO vehicle classification (`Car`, `Truck`, `Bus`, `Motorcycle`, `Bicycle`), class-aware NMS, and confidence-weighted track class voting.
- **Shared Multi-Object Tracking & Counting**:
  - Hungarian global 1-to-1 assignment (IoU + centroid distance) with trajectory trails and genuine signed-distance directional line crossing (`down`/`up`, `right`/`left`).
- **Privacy-First Inputs**:
  - **Uploaded Video** is the default input (with validation, seek handling, and end-of-video handling).
  - **Webcam access is strictly opt-in** (never requested on page load; explicit *Enable Webcam* and *Stop Camera* controls).
  - Built-in synthetic highway scenarios (*Night Highway*, *Day Highway*, *Rush Hour*).
- **Full-Stack Persistence & Comparison Lab (Phase 3 / 3.1.1 Hardened)**:
  - **FastAPI + PostgreSQL + Alembic** backend persisting `AnalysisSession`, `SessionCreationKey` (durable idempotency + deletion tombstones), `VehicleEvent` (idempotent batch ingestion), and `ComparisonRun` records, protected by pure ASGI streaming request-body size enforcement (`413 PAYLOAD_TOO_LARGE`).
  - **Idempotent Session Creation & Client-Generated Bearer Tokens**: Before the first `POST /api/v1/sessions`, the browser generates a stable UUID `Idempotency-Key` and an independent 256-bit URL-safe Bearer token (`crypto.getRandomValues`), reusing both across retries so lost responses after database commits replay the exact original session without creating duplicates or rotating tokens. New `POST /api/v1/sessions` requests without both mandatory credentials are rejected (`400`/`401`), while the backend persists only salted/peppered token hashes, verifies them in constant time, enforces database-level uniqueness on concurrent creations, and retains deletion tombstones (`410 Gone`) so delayed retries can never resurrect deleted sessions.
  - **Current-Tab Session History & Safe Offline Deletion**: Inspect current-tab sessions, fetch live backend summaries, retry failed syncs/completions, or delete sessions with `DELETE_PENDING` retention while offline. *(Because anonymous tokens live strictly in browser JS memory—never in `localStorage` or `sessionStorage`—reloading or closing the tab clears the local session history list and previously saved anonymous sessions cannot be rediscovered without a future account system; page-unload sync is strictly best-effort via `fetch keepalive`.)*
  - **Comparison Lab**: Operational Classical CV vs. YOLOX side-by-side table, SVG charts, honest findings, backend sync badges, and CSV export *(explicitly an operational comparison, not a ground-truth accuracy benchmark)*.
  - **Offline-Independent Frontend**: In both local dev and `docker-compose.yml`, the frontend starts independently of backend or PostgreSQL health.

---

## Repository Structure

```text
.
├── src/
│   ├── App.tsx                             # Main React app & dual CV/YOLOX + sync orchestration
│   ├── core/
│   │   ├── config.ts                       # Scene presets & ROI/line settings
│   │   ├── detector.ts                     # Adaptive single-Gaussian background subtractor
│   │   ├── hungarian.ts                    # Global 1-to-1 Hungarian assignment solver
│   │   ├── tracker.ts                      # Multi-object tracker + decayed class voting
│   │   ├── vehicleCounter.ts               # Directional & class-wise line-crossing counter
│   │   ├── densityEstimator.ts             # Road Occupancy (%) & gradient Motion Index
│   │   ├── perfMonitor.ts                  # Frame Pipeline Latency, FPS, p95 & stage timings
│   │   ├── comparisonLab.ts                # Comparison Lab CSV builder & operational findings
│   │   ├── pipeline.test.ts                # 23 deterministic CV & YOLOX tests
│   │   └── detection/                      # Unified VehicleDetector, YOLOX manifest/pre/post/NMS/manager
│   ├── services/                           # Phase 3 typed REST clients & SessionSyncManager + tests
│   ├── components/                         # TopBar, MetricsBar, PipelineControls, Inspector, ComparisonLab, SessionHistory
│   └── utils/uiDraw.ts                     # Full-frame canvas overlay renderer
├── backend/
│   ├── app/
│   │   ├── main.py                         # FastAPI factory, CORS, body-size guard, lifespan
│   │   ├── api/                            # /health/live, /health/ready, /api/v1/* routes
│   │   ├── core/                           # Pydantic Settings, token security, JSON logging, error handlers
│   │   ├── database/                       # SQLAlchemy 2.x async engine, Base, ORM models
│   │   ├── schemas/                        # Strict Pydantic v2 request/response schemas
│   │   └── services/                       # Transactional session, event batch & comparison services
│   ├── migrations/                         # Alembic versioned migrations
│   ├── tests/                              # Pytest + HTTPX API, security & migration test suite
│   ├── Dockerfile                          # Production non-root Python 3.12 container
│   ├── requirements.txt                    # Pinned production dependencies
│   └── requirements-dev.txt                # Pinned dev/test dependencies (Pytest, HTTPX, Ruff)
├── .github/workflows/ci.yml                # GitHub Actions CI (Frontend + Backend + PostgreSQL 16)
├── docker-compose.yml                      # Full local stack: Postgres 16 + Alembic + FastAPI + Vite
├── Dockerfile.frontend                     # Non-root Node 22 dev container
├── vercel.json                             # Vercel SPA build & WASM caching config
├── render.yaml                             # Render Docker Blueprint + PostgreSQL + preDeploy Alembic
├── docs/                                   # Architecture, API, DB, Docker, CI/CD, Deployment & Benchmarks
├── package.json
└── package-lock.json                       # Standardized npm lockfile
```

---

## Quick Start

### Option A — Full Stack with Docker Compose (Recommended)
```bash
cp .env.docker.example .env
docker compose up --build
```
- Frontend: `http://localhost:3000`
- Backend API: `http://localhost:8000`
- Swagger UI (dev): `http://localhost:8000/docs`

### Option B — Run Frontend & Backend Locally (Without Docker)

**Frontend (Node 22 + npm)**:
```bash
npm ci
npm run dev       # http://localhost:3000 (works with or without backend!)
npm run test      # 23 CV/YOLOX tests + frontend sync unit tests
npm run typecheck # TypeScript strict check (tsc --noEmit)
npm run build     # Production build + copy ONNX Runtime WASM to dist/ort-wasm/
```

**Backend (Python 3.12 + PostgreSQL)**:
```bash
cd backend
python -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt

# Apply Alembic migrations
DATABASE_URL=postgresql+psycopg2://visionflow:visionflow@localhost:5432/visionflow alembic upgrade head

# Start FastAPI server on port 8000
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload

# Run backend quality checks & tests
ruff check .
ruff format --check .
PYTHONPATH=. pytest -v tests
```

---

## Documentation

- [Backend Architecture & Security](docs/backend-architecture.md)
- [REST API Reference (`/api/v1`)](docs/api-reference.md)
- [Database Design & Alembic Migrations](docs/database-design.md)
- [Docker Local Development](docs/docker-development.md)
- [Production Deployment & Runtime Validation Guide](docs/production-deployment.md)
- [Production Deployment Guide (Vercel + Render + PostgreSQL)](docs/deployment-guide.md)
- [GitHub Actions CI/CD](docs/ci-cd.md)
- [YOLOX Browser Integration](docs/yolox-integration.md)
- [Measured Model & Pipeline Benchmarks](docs/model-benchmark.md)
