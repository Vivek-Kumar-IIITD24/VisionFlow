# VisionFlow 2.0 — Free-Tier Demo Deployment & Runtime Validation Guide

This guide covers local Docker Compose validation and a zero-cost personal/demo deployment using **Vercel Hobby** (frontend), **Render Free** (FastAPI Docker service), and **Neon Free** (managed PostgreSQL).

---

> **Zero-cost hosting target:** This guide targets a personal portfolio/demo, not a production service with an uptime guarantee. Use only Vercel Hobby, Render Free, and Neon Free. Do not start paid trials, select paid compute plans, or add paid services. Render Free can spin down after 15 minutes without inbound traffic and typically takes about one minute to wake. It may restart, and its filesystem is ephemeral. Render grants 750 free instance-hours per workspace per calendar month, shared across free web services. Neon Free can suspend database compute when its monthly compute or network-transfer allowance is exhausted. Keep the Render account without a payment method if you require a hard zero-cost ceiling; certain over-limit usage is suspended rather than billed when no payment method is attached.

## 1. Architecture Overview

VisionFlow keeps **100% of video decoding, Classical Computer Vision, YOLOX-Tiny ONNX inference, tracking, and counting inside the browser**. Only structured JSON session metadata, crossing events, and Comparison Lab summaries cross the network to the FastAPI backend.

### Local Development Architecture (Docker Compose)

```text
                 USER / BROWSER (Host)
              http://localhost:3000 (Vite)
                        |
             HTTPS/HTTP REST API calls
             (http://localhost:8000)
                        |
                        v
               FASTAPI API (:8000)
            (Container: backend, uvicorn)
                        |
          Async PostgreSQL (asyncpg)
                        |
                        v
            POSTGRESQL 16 CONTAINER
          (postgres:16-alpine, :5432)
```

### Free-Tier Demo Deployment Architecture (Vercel + Render + Neon)

```text
                 USER / BROWSER
                        |
                        v
                  VERCEL FRONTEND
               React 19 + Vite SPA
               (+ /ort-wasm/ assets)
                        |
                  HTTPS API calls
              (VITE_API_BASE_URL)
                        |
                        v
                  RENDER BACKEND
              FastAPI Docker Service
                  (Free plan)
                        |
                        v
                  NEON POSTGRESQL
                   (Singapore)
```

---

## 2. Local Prerequisites

- **Docker Engine / Docker Desktop** with **Docker Compose v2** (`docker compose version`)
- **Python 3.12+** (for running `scripts/fullstack_smoke_test.py` or backend tests outside containers)
- **Node.js 22+** and **npm** (for local frontend tests/build outside containers)
- Free local TCP ports `3000`, `8000`, and `5432`

---

## 3. Environment Variables Reference

### Frontend (`Vite` — Build-Time Public Variables)

> **Security Rule**: Every `VITE_*` variable is compiled into the browser JavaScript bundle at build time. Never put database credentials, `SESSION_TOKEN_PEPPER`, or private secrets in any `VITE_*` variable.

| Name | Component | Purpose | Required | Local Dev Value | Production Requirement | Sensitive |
| --- | --- | --- | --- | --- | --- | --- |
| `VITE_API_BASE_URL` | Frontend (`src/services/apiClient.ts`) | Base URL for FastAPI REST calls | Optional (leave empty for offline-only mode) | `http://localhost:8000` | `https://YOUR-RENDER-BACKEND.onrender.com` (never `localhost`) | No |

### Backend & Database (`FastAPI` / `Alembic` / `Docker Compose`)

| Name | Component | Purpose | Required | Local Dev Example | Production Requirement | Sensitive |
| --- | --- | --- | --- | --- | --- | --- |
| `ENVIRONMENT` | Backend (`Settings`) | Controls production guardrails (`development`, `test`, `staging`, `production`) | Yes in prod | `development` | Must be `production` | No |
| `DEBUG` | Backend (`Settings`) | Debug toggle (rejected if `true` in production) | Optional (`false`) | `false` | Must be `false` | No |
| `LOG_LEVEL` | Backend (`Settings`) | JSON stdout logger level | Optional (`INFO`) | `INFO` | `INFO` or `WARNING` | No |
| `DATABASE_URL` | Backend + Alembic | PostgreSQL connection URL (`postgres://`, `postgresql://`, or `postgresql+asyncpg://`; `?sslmode=` normalized automatically) | **Yes** | `postgresql+asyncpg://visionflow:visionflow_local_dev@postgres:5432/visionflow` | Neon direct PostgreSQL connection string, stored as a secret in Render | **Yes** |
| `DB_POOL_SIZE` | Backend (`DatabaseManager`) | SQLAlchemy async pool size (`1..50`) | Optional (`5`) | `5` | `5`–`15` depending on DB plan | No |
| `DB_MAX_OVERFLOW` | Backend (`DatabaseManager`) | Max burst connections (`0..100`) | Optional (`10`) | `10` | `10` | No |
| `DB_ECHO` | Backend (`DatabaseManager`) | SQL query logging (rejected if `true` in production) | Optional (`false`) | `false` | Must be `false` | No |
| `CORS_ORIGINS` | Backend (`CORSMiddleware`) | Comma-separated allowed browser origins | **Yes in prod** | `http://localhost:3000,http://127.0.0.1:3000` | Exact Vercel origin(s), e.g. `https://visionflow.vercel.app` (never `*`) | No |
| `ENABLE_DOCS` | Backend (`FastAPI`) | Exposes `/docs` and `/openapi.json` | Optional (`false` in prod) | `true` | `false` | No |
| `SESSION_TOKEN_PEPPER` | Backend (`security.py`) | Server-side HMAC-SHA256 key for session token hashes (rotating invalidates active anonymous sessions) | **Yes in prod** | *(blank optional in local dev)* | **Required >= 32 non-whitespace chars** (`generateValue: true` in `render.yaml`) | **Yes** |
| `MAX_EVENT_BATCH_SIZE` | Backend (`events.py`) | Enforced max events per batch (`1..100`) | Optional (`100`) | `100` | `100` | No |
| `MAX_REQUEST_BODY_BYTES` | Backend (`MaxBodySizeMiddleware`) | Streaming request body limit (`1024..5242880`) | Optional (`524288`) | `524288` | `524288` (512 KB) | No |
| `RATE_LIMIT_ENABLED` | Backend (`RateLimitMiddleware`) | Enables single-instance in-memory sliding-window rate limiting on write routes | Optional (`true`) | `true` | `true` | No |
| `TRUST_CF_CONNECTING_IP` | Backend (`RateLimitMiddleware`) | Uses one validated `CF-Connecting-IP` value for public Render ingress; `X-Forwarded-For` is ignored | Optional (`false`) | `false` | `true` for public Render ingress only; disable if untrusted private-network callers can reach the service | No |
| `RATE_LIMIT_SESSION_CREATE_PER_MIN` | Backend (`RateLimitMiddleware`) | Max `POST /api/v1/sessions` requests per client IP per minute | Optional (`30`) | `30` | `30` (or tuned per traffic) | No |
| `RATE_LIMIT_EVENT_BATCH_PER_MIN` | Backend (`RateLimitMiddleware`) | Max `POST /api/v1/sessions/{id}/events/batch` requests per client IP per minute | Optional (`120`) | `120` | `120` | No |
| `RATE_LIMIT_WRITE_PER_MIN` | Backend (`RateLimitMiddleware`) | Max `PATCH`/`/complete`/`DELETE`/Comparison write requests per client IP per minute | Optional (`120`) | `120` | `120` | No |
| `POSTGRES_USER` | Compose PostgreSQL | Local Compose DB username | Local Docker only | `visionflow` | Not used in Render | **Yes** |
| `POSTGRES_PASSWORD` | Compose PostgreSQL | Local Compose DB password | Local Docker only | `visionflow_local_dev` | Not used in Render | **Yes** |
| `POSTGRES_DB` | Compose PostgreSQL | Local Compose DB name | Local Docker only | `visionflow` | Not used in Render | No |

---

## 4. Docker Compose Startup

1. Copy the local Docker environment template:
   ```bash
   cp .env.docker.example .env
   ```
2. Validate the resolved Compose configuration:
   ```bash
   docker compose config --quiet
   docker compose config
   ```
3. Build images and wait for `postgres`, `migrate`, `backend`, and `frontend` to become healthy/completed:
   ```bash
   docker compose -p visionflow-local up --build -d --wait
   docker compose -p visionflow-local ps
   ```
4. Inspect logs if needed:
   ```bash
   docker compose -p visionflow-local logs -f backend frontend
   ```
5. Shut down and optionally clean volumes when finished:
   ```bash
   docker compose -p visionflow-local down -v
   ```

---

## 5. Health-Check Verification

- **Liveness (`/health/live`)** — confirms the FastAPI process is responding (`200 OK`, `{"status": "alive", ...}`). Never queries PostgreSQL so temporary DB outages do not trigger unnecessary container restarts unless orchestration requires it.
- **Readiness (`/health/ready`)** — executes `SELECT 1` and verifies `alembic_version` has an applied revision (`200 OK`, `{"status": "ready", "database": "connected", ...}`; returns `503` `not_ready` with `database: "unavailable"` or `"migrations_pending"` otherwise). Never exposes credentials, DSNs, tokens, or stack traces.

```bash
curl -fsS http://127.0.0.1:8000/health/live
curl -fsS http://127.0.0.1:8000/health/ready
curl -fsSI http://127.0.0.1:3000/
```

---

## 6. Full-Stack Smoke Testing

Run the repeatable stdlib-only smoke suite against the disposable Docker Compose stack:

```bash
python3 scripts/fullstack_smoke_test.py \
  --frontend-url http://127.0.0.1:3000 \
  --backend-url http://127.0.0.1:8000 \
  --allowed-origin http://localhost:3000
```

This verifies frontend HTTP & `/ort-wasm/` asset delivery, `/health/live`, `/health/ready`, CORS preflight/disallowed origins, the full 16-step `AnalysisSession` lifecycle, idempotent event batching, Comparison Lab run persistence, `DELETE` cascade + `410 SESSION_DELETED` tombstones, 5-way concurrent creation against PostgreSQL 16, and raw-frame/oversized (`413`/`422`) data boundaries.

---

## 7. Vercel Frontend Deployment

**Provisioning order:** Obtain the Vercel HTTPS origin first, create the Neon project using Section 9, and then return to Section 8 to create the Render Blueprint. Have the Neon connection string and exact Vercel origin ready. Render prompts for `DATABASE_URL` and `CORS_ORIGINS` during initial Blueprint creation because both use `sync: false`. When updating an existing service, set or update these values manually in the Render Dashboard if needed.

**Free-plan restriction:** Vercel Hobby is for personal, non-commercial projects. Use it only for this student portfolio/demo, not for commercial use. Included usage limits apply; when a limit is reached, affected features may remain unavailable until their reset window.

1. Sign in to [Vercel](https://vercel.com) and choose **Add New -> Project**, connecting your GitHub repository.
2. Select the repository root (`.`) as the project root directory.
3. Confirm the build settings (auto-configured via `vercel.json`):
   - **Framework Preset**: `Vite`
   - **Package Manager**: `npm` (`package-lock.json`)
   - **Build Command**: `npm run build`
   - **Output Directory**: `dist`
4. Leave `VITE_API_BASE_URL` unset for the initial deployment. This variable is optional, and an empty value puts the frontend into its documented offline-only mode.
5. Deploy the initial build to obtain the Vercel project's stable HTTPS domain (for example, `https://visionflow.vercel.app`). Verify static `/assets/*` and `/ort-wasm/*.wasm` files load with `200 OK`. The backend indicator is expected to remain disconnected at this stage.
6. Create the Neon project in Singapore (Section 9), then create the Render Blueprint (Section 8). During initial Render Blueprint setup, provide `DATABASE_URL` from Neon and set `CORS_ORIGINS` to the exact Vercel HTTPS origin. Do not use a wildcard.
7. Once the Render backend is healthy, set `VITE_API_BASE_URL` in Vercel Preview and Production to `https://YOUR-RENDER-BACKEND.onrender.com`, then redeploy. Verify the TopBar backend indicator reads **`Connected`** and repeat the static-asset checks. Promote the verified build to Production if you deployed a Preview.

---

## 8. Render Backend Deployment (`render.yaml`)

1. Sign in to [Render](https://render.com) and select **New -> Blueprint** pointing to the repository (`main` branch).
2. Confirm `render.yaml` creates `visionflow-api` (`runtime: docker`, `dockerfilePath: ./backend/Dockerfile`, `dockerContext: ./backend`).
3. Verify settings:
   - `ENVIRONMENT=production`, `DEBUG=false`, `ENABLE_DOCS=false`, `LOG_LEVEL=INFO`
   - `SESSION_TOKEN_PEPPER` auto-generated (`generateValue: true`); **must be >= 32 non-whitespace characters** when `ENVIRONMENT=production`. Warning: rotating `SESSION_TOKEN_PEPPER` changes HMAC-SHA256 token digests and invalidates active anonymous session tokens (`403 Forbidden`).
   - `TRUST_CF_CONNECTING_IP=true` is declared in the Render Blueprint for public Render ingress. Render routes public web-service traffic through Cloudflare, which supplies `CF-Connecting-IP`. Do not enable this setting if untrusted private-network callers can reach this service.
   - `dockerCommand` runs `alembic upgrade head` before launching Uvicorn. This is intentional: Render Free does not support `preDeployCommand`. Migrations therefore run at each container start; Uvicorn starts only when migrations succeed.
   - `DATABASE_URL` is supplied separately from Neon. The Blueprint marks it `sync: false`, so enter the Neon connection string securely during service setup or in the Render Dashboard.
   - The service uses one free instance and an in-memory rate limiter. Counters reset on process restart and are not shared across replicas.
   - Render Free spins down after 15 minutes without inbound traffic and typically takes about one minute to wake. It may restart at any time and has an ephemeral filesystem; do not store persistent application data locally.
   - Render may suspend a Free service that initiates unusually high public-internet traffic. External database requests are one example, so keep demo API and database traffic modest.
   - `healthCheckPath: /health/ready`
   - Start command binds `0.0.0.0:$PORT` via `exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000} --proxy-headers`.

---

## 9. Neon Free PostgreSQL Setup

1. Create a free project in [Neon](https://neon.com/). Select **AWS Asia Pacific 1 (Singapore)** (`ap-southeast-1`) when creating it. A Neon project's region cannot be changed later, so choose Singapore before confirming creation.
2. Keep the default PostgreSQL database and role created by Neon, or note the database and role names you choose. VisionFlow's Alembic migrations create the application tables; do not manually create them.
3. Open Neon's **Connect** dialog, select the intended project, branch, database, and role, and copy the **direct (non-pooled) PostgreSQL connection string**. Use the SSL-enabled connection string provided by Neon. Do not paste the password into Git, source code, screenshots, or public messages.
4. In Render, open `visionflow-api` -> **Environment** and set `DATABASE_URL` to the Neon connection string. Treat it as a secret. Never commit it to `render.yaml`, `.env.example`, or any `VITE_*` variable.
5. The application normalizes the PostgreSQL URL for both `asyncpg` (FastAPI) and `psycopg2` (Alembic). The `?sslmode=require` option is translated for each driver.

**Neon Free limits:** The Free plan includes 100 CU-hours per project per month, 1 GB of PostgreSQL storage per project, and 5 GB of public network transfer per project per month. Compute scales to zero after 5 minutes of inactivity and resumes on the next connection. If CU-hours or public network transfer are exhausted, compute is suspended until the next monthly period or a plan change. Reaching the storage cap blocks writes that would increase storage. These limits do not delete existing data. Monitor usage in the Neon Console and take periodic database exports while the database is available.

---

## 10. Production CORS Configuration

1. `Settings.cors_origins` intentionally defaults to empty so Render cannot silently inherit `http://localhost:3000` when `CORS_ORIGINS` is omitted; in Render Dashboard -> `visionflow-api` -> **Environment**, set `CORS_ORIGINS` explicitly to your exact Vercel HTTPS origin(s), e.g.:
   ```text
   https://visionflow.vercel.app
   ```
   *(Comma-separated without paths, queries, credentials, or trailing slashes if you also have a custom domain.)*
2. Production origins **must** use **HTTPS** to prevent cleartext downgrade / token interception across origins; `*`, wildcard host patterns (`https://*.vercel.app`), HTTP origins, and `localhost`/`127.0.0.1`/`::1` all fail startup validation cleanly.

---

## 11. Migration Procedure

- Render Free does not support `preDeployCommand`. The Blueprint's `dockerCommand` runs `alembic upgrade head` before Uvicorn starts. If the migration command fails, the `&&` prevents the API process from starting.
- Migrations run at every container start, including after a free-service spin-down or restart. `alembic upgrade head` checks the current revision and applies only migrations that have not yet run.
- Keep migrations backward-compatible with the application version being deployed. Do not rely on multiple application replicas: Render Free supports a single instance.
- Never run `alembic downgrade` destructively or recreate the Neon project to fix an application issue.
- Before a risky schema change, test it against a disposable Neon branch or PostgreSQL 16 test database. Export important data with `pg_dump` before major changes.

---

## 12. Production Verification

```bash
# 1. Backend liveness & DB/migration readiness
curl -fsS https://YOUR-RENDER-BACKEND.onrender.com/health/live
curl -fsS https://YOUR-RENDER-BACKEND.onrender.com/health/ready

# 2. Verify docs are disabled in production (404)
curl -i https://YOUR-RENDER-BACKEND.onrender.com/docs

# 3. Verify CORS preflight for your exact Vercel origin
curl -i -X OPTIONS https://YOUR-RENDER-BACKEND.onrender.com/api/v1/sessions \
  -H "Origin: https://YOUR-PROJECT.vercel.app" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: Authorization, Content-Type, Idempotency-Key"
```

---

## 13. Common Deployment Errors

- **Frontend stays `Offline` on Vercel**: `VITE_API_BASE_URL` was added/changed after build (redeploy Vercel so Vite embeds the URL) or Render `CORS_ORIGINS` does not match the exact `https://` origin.
- **Container fails startup with `DATABASE_URL must be explicitly configured`**: `ENVIRONMENT=production` was set without overriding the local default `DATABASE_URL` or with `DEBUG=true`.
- **`503 not_ready` with `migrations_pending`**: `alembic upgrade head` has not been run against the target PostgreSQL database yet.
- **WASM 404 on Vercel**: Verify `vercel.json` excludes `ort-wasm/` in `rewrites` and `npm run build` outputs `dist/ort-wasm/`.

---

## 14. Rollback Guidance

1. **Frontend (Vercel)**: In Vercel Deployments, select the previous known-good deployment and click **Instant Rollback**.
2. **Backend (Render)**: In Render -> `visionflow-api` -> **Events / Deploys**, redeploy the previous working commit/image.
3. **Database**: Only run `alembic downgrade -1` manually if the rolled-back backend requires reverting an additive migration and after verifying no data loss occurs (and taking a Render PostgreSQL snapshot first).

---

## 15. Security Checklist

- [ ] No real secrets or `.env` files committed to Git (`.gitignore` protects `.env` and `.env.*`).
- [ ] `ENVIRONMENT=production`, `DEBUG=false`, `DB_ECHO=false`, and `ENABLE_DOCS=false` on Render.
- [ ] Unique 32+ char `SESSION_TOKEN_PEPPER` generated on Render (startup refuses weaker/blank peppers in production).
- [ ] `CORS_ORIGINS` restricted to exact HTTPS Vercel origin(s); no `*`.
- [ ] Public Render ingress trusts `CF-Connecting-IP` only when the service is not reachable by untrusted private-network callers; `X-Forwarded-For` is not used for rate-limit identity.
- [ ] Render service remains on the `free` plan; do not add paid resources, persistent disks, or extra instances.
- [ ] Neon project remains on the Free plan; monitor CU-hours, storage, and public data transfer.
- [ ] Vercel project remains on Hobby and is used only for personal, non-commercial purposes.
- [ ] All API responses emit `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
- [ ] No private secrets or DB URLs in any `VITE_*` variable or `dist/`.
- [ ] Video files and webcam frames stay 100% browser-local; raw Bearer tokens stay in current-tab JS memory only and are hashed server-side (`compare_digest`) without appearing in logs.
