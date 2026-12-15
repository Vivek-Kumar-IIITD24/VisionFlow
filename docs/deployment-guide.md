# VisionFlow 2.0 — Production Deployment Guide (Vercel + Render + PostgreSQL)

VisionFlow deploys using **native GitHub integrations** with **Vercel** (frontend) and **Render** (Docker FastAPI backend + managed PostgreSQL).

> **Important**: No hosting resources or paid databases are provisioned automatically by this repository. Review plan tiers, regions, and billing explicitly inside your Vercel and Render accounts before authorizing deployment.

---

## 1. Deployment Topology

```mermaid
flowchart TB
    GH["GitHub Repository (main branch)"]
    CI["GitHub Actions CI\n(Tests, Type-Check, Ruff, PG Migrations)"]
    Vercel["Vercel\n(React + Vite Static SPA + /ort-wasm/)"]
    Render["Render Web Service (Docker)\n(FastAPI + Uvicorn + preDeploy Alembic)"]
    PG[("Render Managed PostgreSQL\n(Internal Private Connection String)")]

    GH --> CI
    GH -- "Native GitHub Auto-Deploy" --> Vercel
    GH -- "Native GitHub Auto-Deploy" --> Render
    Vercel -- "Browser HTTPS REST\n(VITE_API_BASE_URL)" --> Render
    Render -- "asyncpg / psycopg2\n(DATABASE_URL)" --> PG
```

We intentionally use **native GitHub integrations** on Vercel and Render (rather than custom push-triggered deploy scripts in GitHub Actions) so each commit to `main` triggers **exactly one** frontend deploy and **exactly one** backend deploy.

---

## 2. Step 1 — Backend & Managed PostgreSQL on Render (`render.yaml`)

1. Sign in to [Render](https://render.com) and select **New -> Blueprint**.
2. Connect your GitHub repository (`Vivek-Kumar-IIITD24/VisionFlow`) and select branch `main`.
3. Render reads `/render.yaml`, which defines:
   - **`visionflow-postgres`** (Managed PostgreSQL database)
   - **`visionflow-api`** (Docker Web Service built from `./backend/Dockerfile`, context `./backend`)
   - **`preDeployCommand: alembic upgrade head`** (runs database migrations once before switching live traffic)
   - **`healthCheckPath: /health/ready`** (verifies both FastAPI and PostgreSQL connectivity before marking deploy live)
4. **Choose plan, region, and billing explicitly**:
   - `free` plans are suitable only for short-lived evaluation (Render Free Web Services spin down after idle periods and Free PostgreSQL databases expire after their trial window).
   - For persistent production use, select a paid web service tier (e.g., `starter`) and a persistent managed PostgreSQL plan (e.g., `basic-256mb` or higher) in the same region (e.g., `oregon` or `singapore`).
5. **Configure required environment variables in Render Dashboard**:

| Variable | Value / Source | Notes |
| --- | --- | --- |
| `ENVIRONMENT` | `production` | Disables wildcard CORS & detailed 500 traces |
| `ENABLE_DOCS` | `false` | Disables `/docs` and `/openapi.json` in production |
| `LOG_LEVEL` | `INFO` | Structured JSON request logs (tokens stripped) |
| `DATABASE_URL` | Injected via `fromDatabase` | Backend automatically normalizes `postgres://` or `postgresql://` to `postgresql+asyncpg://` and `postgresql+psycopg2://` |
| `SESSION_TOKEN_PEPPER` | `generateValue: true` | Cryptographically random server-side HMAC pepper |
| `CORS_ORIGINS` | `https://YOUR-PROJECT.vercel.app` | Exact Vercel production origin (comma-separated if using custom domain; **never `*`**) |

6. After Render completes the deploy, verify:
   ```bash
   curl -fsS https://YOUR-RENDER-BACKEND.onrender.com/health/live
   curl -fsS https://YOUR-RENDER-BACKEND.onrender.com/health/ready
   ```

---

## 3. Step 2 — Frontend on Vercel (`vercel.json`)

1. Sign in to [Vercel](https://vercel.com) and click **Add New -> Project**.
2. Import the GitHub repository (`Vivek-Kumar-IIITD24/VisionFlow`).
3. Verify build settings (auto-detected from `/vercel.json`):
   - **Root Directory**: `.` (repository root)
   - **Framework Preset**: `Vite`
   - **Build Command**: `npm run build`
   - **Output Directory**: `dist`
4. Add Production Environment Variable in **Project Settings -> Environment Variables**:

| Variable | Value | Scope |
| --- | --- | --- |
| `VITE_API_BASE_URL` | `https://YOUR-RENDER-BACKEND.onrender.com` | Production (and Preview if desired) |

> **Vite Build-Time Rule**: `VITE_API_BASE_URL` is embedded into the static JavaScript bundle during `npm run build`. Changing it in Vercel requires triggering a new deployment. Never put private secrets or database passwords in any `VITE_*` variable.

5. Return to Render and set `CORS_ORIGINS` to your exact deployed Vercel URL (e.g., `https://visionflow.vercel.app`), then redeploy `visionflow-api` once so CORS matches.

---

## 4. Automated Push-to-Main Flow

Once connected:
1. Push or merge to `main`.
2. GitHub Actions (`VisionFlow CI`) runs frontend tests/type-check/build and backend Ruff/Alembic/PostgreSQL Pytest checks.
3. Vercel automatically builds and deploys the updated SPA (including `/ort-wasm/` ONNX Runtime binaries).
4. Render automatically builds `backend/Dockerfile`, executes `alembic upgrade head` via `preDeployCommand`, verifies `/health/ready`, and cuts over traffic with zero downtime.

---

## 5. Offline / Local-Only Fallback Verification

If Render is sleeping, undergoing maintenance, or `VITE_API_BASE_URL` is unset:
- The TopBar status badge honestly displays **`Offline`**.
- Uploaded video processing, Classical CV, YOLOX-Tiny inference, Hungarian tracking, directional counting, Comparison Lab charts, and CSV exports continue operating 100% locally in the browser without blocking.
