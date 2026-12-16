# VisionFlow 2.0 — Continuous Integration & Delivery (`ci.yml`)

VisionFlow uses GitHub Actions (`.github/workflows/ci.yml`) to validate both frontend and backend on every pull request targeting `main`, every push to `main`, and manual `workflow_dispatch` runs.

---

## 1. Workflow Overview

```mermaid
flowchart LR
    Trigger["Push / PR to main\nor workflow_dispatch"] --> FE["Job: frontend\nNode 22 + npm cache"]
    Trigger --> BE["Job: backend\nPython 3.12 + PostgreSQL 16 service"]

    FE --> FE1["npm ci (package-lock.json)"]
    FE1 --> FE2["npm run test\n(23 CV/YOLOX + Sync tests)"]
    FE2 --> FE3["npm run typecheck\n(tsc --noEmit)"]
    FE3 --> FE4["npm run build\n(Vite + dist/ort-wasm/)"]

    BE --> BE1["pip install -r requirements-dev.txt"]
    BE1 --> BE2["ruff check . & ruff format --check ."]
    BE2 --> BE3["alembic upgrade/downgrade/upgrade\n(PostgreSQL 16)"]
    BE3 --> BE4["pytest -v tests\n(against PostgreSQL 16)"]

    Trigger --> DC["Job: compose-integration\nFull Docker Compose + smoke tests"]
```

---

## 2. Frontend Checks

- **Package Manager Standardization**: Standardized on `npm` with a committed `package-lock.json` (`npm ci` guarantees deterministic installs).
- **Unit Tests (`npm run test`)**: Runs all **23** Phase 1/Phase 2 computer vision and YOLOX tests (`src/core/pipeline.test.ts`) plus frontend synchronization tests (`src/services/sessionSyncManager.test.ts`) using `tsx --test`.
- **Type-Check (`npm run typecheck` / `npm run lint`)**: Executes strict TypeScript checking (`tsc --noEmit`). Note accurately that `npm run lint` currently executes TypeScript strict checking (`tsc --noEmit`), not ESLint.
- **Production Build (`npm run build`)**: Compiles the Vite production bundle and verifies `/ort-wasm/` ONNX Runtime Web binaries are copied into `dist/ort-wasm/`.
- **Docker Build Integrity (`docker-frontend`)**: Runs `docker build -f Dockerfile.frontend -t visionflow-frontend:test .` from a clean Git checkout, verifies `/app/public/.gitkeep` is present without prompt files, and confirms builds fail cleanly if `public/` is absent.

---

## 3. Backend Checks

- **PostgreSQL 16 Service Container**: Spins up an isolated `postgres:16-alpine` test database with `pg_isready` health checks (never touches production databases).
- **Static Quality (`ruff`)**: Runs `ruff check .` (linting + Bandit security rules `S`) and `ruff format --check .`.
- **Migration Repeatability (`alembic`)**: Runs `alembic upgrade head`, `alembic downgrade base`, and `alembic upgrade head` against PostgreSQL 16.
- **Integration & Security Tests (`pytest`)**: Runs the full Pytest suite against the live PostgreSQL container via `TEST_DATABASE_URL`, covering health checks, session token hashing/isolation, production config validation, idempotent event batching, Comparison Lab persistence, cascade deletion, and transaction rollbacks.

---

## 4. Full-Stack Compose Integration (`compose-integration`)

1. Verifies `.env.docker.example` exists at repository root and copies it to `.env`.
2. Runs `docker compose config --quiet` and `docker compose up --build -d --wait`.
3. Confirms `migrate` exited cleanly with exit code `0` and `postgres`, `backend`, and `frontend` report `healthy`.
4. Verifies `/health/live`, `/health/ready`, and `http://127.0.0.1:3000/`.
5. Executes `python3 scripts/fullstack_smoke_test.py` against the live containerized stack and PostgreSQL 16.
6. Runs failing SQL assertions directly against PostgreSQL verifying `alembic_version`, cascaded cleanup of temporary smoke data, and retained `deleted` tombstones in `session_creation_keys`.
7. Collects logs on failure and always runs `docker compose down -v --remove-orphans` to tear down disposable containers and volumes.

---

## 5. Security Hardening in CI

- Minimal workflow permissions: `permissions: { contents: read }`.
- Pinned stable action majors (`actions/checkout@v4`, `actions/setup-node@v4`, `actions/setup-python@v5`).
- Zero production secrets referenced in CI workflows, preventing secret exposure to pull requests from forks.
- Concurrency cancellation (`cancel-in-progress: true`) avoids redundant runner exhaustion on rapid pushes.
