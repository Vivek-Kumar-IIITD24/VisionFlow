# VisionFlow 2.0 — Docker Local Development Guide

VisionFlow ships with a complete `docker-compose.yml` stack running PostgreSQL 16, a dedicated Alembic migration runner, the FastAPI backend, and the React + Vite frontend.

---

## 1. Prerequisites

- Docker Desktop (or Docker Engine + Docker Compose v2)
- Ports `3000`, `8000`, and `5432` available locally

---

## 2. Quick Start

1. Copy the Docker environment template (optional — sensible local dev defaults are provided in `docker-compose.yml`):
   ```bash
   cp .env.docker.example .env
   ```
2. Build and start the full stack:
   ```bash
   docker compose up --build
   ```
3. Access the services:
   - **Frontend (React + Canvas + YOLOX)**: `http://localhost:3000`
   - **Backend API (FastAPI)**: `http://localhost:8000`
   - **Interactive API Docs (Swagger UI)**: `http://localhost:8000/docs`
   - **Health Checks**:
     - `http://localhost:8000/health/live`
     - `http://localhost:8000/health/ready`

---

## 3. Service Dependency & Readiness Order

```mermaid
flowchart LR
    PG["postgres:16-alpine\n(pg_isready healthcheck)"] -->|service_healthy| MIG["migrate\n(alembic upgrade head)"]
    MIG -->|service_completed_successfully| API["backend\n(uvicorn :8000,\n/health/ready healthcheck)"]
    PG -->|service_healthy| API
    FE["frontend\n(vite :3000 — independent startup)"] -. "optional HTTPS REST\n(graceful offline fallback)" .-> API
```

- **Frontend Startup Independence**: `frontend` intentionally has **no `depends_on` gate** on `backend` or `postgres`. Even if PostgreSQL is unavailable or the FastAPI container is still starting or unhealthy, the frontend starts immediately and runs all browser-side CV, YOLOX AI, tracking, counting, and CSV export in honest `Offline` / local-only mode.
- **PostgreSQL Persistence**: Stored in named Docker volume `visionflow_pgdata`. Stopping containers (`docker compose down`) preserves database rows; inspect volumes with `docker volume ls` or `docker compose exec postgres psql -U visionflow -d visionflow` and run `docker compose down -v` only when wiping local development data.
- **Local-Only `.env.docker.example` Defaults**: `POSTGRES_USER`, `POSTGRES_PASSWORD=visionflow_local_dev`, `POSTGRES_DB`, `ENVIRONMENT=development`, `ENABLE_DOCS=true`, `CORS_ORIGINS=http://localhost:3000,http://127.0.0.1:3000`, and `VITE_API_BASE_URL=http://localhost:8000` are strictly for local Docker Compose and are rejected or overridden in production.
- **Non-Root Security**: Both `backend/Dockerfile` (`appuser`) and `Dockerfile.frontend` (`node`) run as unprivileged non-root users.
- **Graceful Shutdown**: `backend/Dockerfile` starts Uvicorn via `exec`, forwarding `SIGTERM` cleanly so active requests and pooled DB connections close cleanly.

---

## 4. Common Commands & Troubleshooting

| Task | Command |
| --- | --- |
| Validate Compose config | `cp .env.docker.example .env && docker compose config --quiet` |
| Start in background | `docker compose up --build -d --wait` |
| Tail backend logs | `docker compose logs -f backend` |
| Inspect DB volumes | `docker volume ls \| grep visionflow` |
| Open PostgreSQL shell | `docker compose exec postgres psql -U visionflow -d visionflow` |
| Stop stack (preserve DB) | `docker compose down` |
| Stop stack & wipe local DB volume | `docker compose down -v --remove-orphans` |

### Troubleshooting
- **Frontend shows `Offline`**: Confirm `http://localhost:8000/health/ready` returns `200 OK` and `CORS_ORIGINS` includes `http://localhost:3000`. Note that even when `backend` is stopped (`docker compose stop backend`), VisionFlow's CV, YOLOX AI, tracking, counting, and CSV export continue working seamlessly in local-only mode.
- **Port conflict on `5432`, `8000`, or `3000`**: Stop any local PostgreSQL or dev server using those ports before running `docker compose up --build`.
