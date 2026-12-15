# VisionFlow 2.0 — Database Design & Migrations

VisionFlow uses **PostgreSQL 16** in development (Docker Compose) and production (Render Managed PostgreSQL), modeled via **SQLAlchemy 2.x** with **Alembic** versioned migrations. All column types (`Uuid`, `JSON`, `DateTime(timezone=True)`) remain portable so automated unit tests can run against both PostgreSQL and SQLite (`aiosqlite`).

---

## 1. Entity-Relationship Diagram

```mermaid
erDiagram
    analysis_sessions ||--o{ vehicle_events : "has many (ON DELETE CASCADE)"
    analysis_sessions ||--o{ comparison_runs : "has many (ON DELETE CASCADE)"

    analysis_sessions {
        uuid id PK
        varchar_64 session_token_hash "Indexed; SHA-256 / HMAC digest"
        varchar_32 source_type "upload | synthetic_sample | webcam"
        varchar_255 source_label
        varchar_32 detector_method "classical | yolox"
        varchar_128 model_name "Nullable"
        varchar_64 model_version "Nullable"
        varchar_64 execution_provider "Nullable"
        int video_width
        int video_height
        json settings_json
        timestamptz started_at
        timestamptz ended_at "Nullable"
        int total_processed_frames
        int total_detections
        int total_counted
        int positive_direction_count
        int negative_direction_count
        float average_processing_fps
        float average_pipeline_latency_ms
        float p95_pipeline_latency_ms
        int estimated_dropped_frames
        float average_road_occupancy_pct "Nullable (NULL for YOLOX)"
        timestamptz created_at
        timestamptz updated_at
    }

    vehicle_events {
        uuid id PK
        uuid session_id FK
        uuid client_event_id "UNIQUE(session_id, client_event_id)"
        int track_id
        int frame_index
        int class_id "Nullable"
        varchar_32 class_name
        float confidence "Nullable (0.0..1.0)"
        varchar_32 source "classical | yolox"
        varchar_16 direction "down | up | right | left"
        varchar_16 orientation "horizontal | vertical"
        varchar_32 crossing_polarity
        float centroid_x
        float centroid_y
        float width
        float height
        timestamptz event_timestamp
        timestamptz created_at
    }

    comparison_runs {
        uuid id PK
        uuid session_id FK
        varchar_128 client_run_id "UNIQUE(session_id, client_run_id)"
        varchar_32 method "classical | yolox"
        varchar_128 model_name
        varchar_64 execution_provider
        varchar_255 source_label
        varchar_32 video_resolution
        varchar_64 roi_config
        varchar_64 counting_line_config
        int frames_processed
        float processing_fps
        float average_pipeline_latency_ms
        float p95_pipeline_latency_ms
        float average_inference_ms "Nullable"
        float model_initialization_ms "Nullable"
        int estimated_dropped_frames
        int total_detections
        int total_counted
        json directional_counts_json
        json class_counts_json
        float average_road_occupancy_pct "Nullable"
        timestamptz recorded_at
        timestamptz created_at
    }
```

---

## 2. Integrity Constraints & Indexes

- **Idempotency**:
  - `uq_vehicle_events_session_client_event` on `(session_id, client_event_id)` prevents duplicate crossing events when browser network retries occur.
  - `uq_comparison_runs_session_client_run` on `(session_id, client_run_id)` prevents duplicate Comparison Lab records on retry.
- **Cascading Ownership Cleanup**:
  - `vehicle_events.session_id` and `comparison_runs.session_id` enforce `ON DELETE CASCADE` referencing `analysis_sessions.id`.
- **Check Constraints**:
  - Non-negative frame/detection/vehicle/drop counts and bounding-box dimensions.
  - Valid enum values for `source_type`, `detector_method`, `source`, `direction`, `orientation`, and `crossing_polarity`.
  - Bounded ranges for `confidence` (`0.0 <= confidence <= 1.0`) and `average_road_occupancy_pct` (`0 <= value <= 100`).
- **Query Indexes**:
  - `ix_analysis_sessions_session_token_hash`, `ix_analysis_sessions_created_at`, `ix_analysis_sessions_detector_method`
  - `ix_vehicle_events_session_id`, `ix_vehicle_events_session_timestamp`, `ix_vehicle_events_session_class`, `ix_vehicle_events_session_direction`
  - `ix_comparison_runs_session_id`, `ix_comparison_runs_session_recorded_at`

---

## 3. Alembic Migration Workflow

Production never uses `Base.metadata.create_all()`. All schema changes are managed exclusively through versioned Alembic revisions in `backend/migrations/versions/`.

### Creating & Reviewing a New Migration
```bash
cd backend
alembic revision --autogenerate -m "describe_change"
# Inspect the generated file in backend/migrations/versions/ before applying!
alembic upgrade head --sql  # Preview raw SQL without mutating the database
```

### Applying Migrations Locally
```bash
cd backend
DATABASE_URL=postgresql+psycopg2://visionflow:visionflow_local_dev@localhost:5432/visionflow \
  alembic upgrade head
```

### Applying Migrations During Deployment
- **Docker Compose**: Executed by the dedicated one-shot `migrate` service before `backend` starts (`condition: service_completed_successfully`).
- **Render**: Executed via `preDeployCommand: alembic upgrade head` in `render.yaml`, running **once** after the Docker image builds and **before** traffic shifts to the new container. If a migration fails, Render aborts the deploy and keeps the previous healthy version live.

### Rollback & Safety Guidelines
- Always prefer additive, backwards-compatible migrations (add nullable column -> backfill -> enforce constraint in a later deploy).
- Never drop production tables or columns destructively without a verified backup.
- To test rollback safely on a non-production database:
  ```bash
  alembic downgrade -1
  ```
