"""Lightweight liveness and database/migration readiness health endpoints."""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.database.session import get_db_session

router = APIRouter(tags=["Health"])


@router.get("/health/live", status_code=status.HTTP_200_OK)
async def health_live(settings: Settings = Depends(get_settings)) -> dict[str, str]:
    """Confirms that the FastAPI process is alive and responding."""
    return {
        "status": "alive",
        "service": settings.app_name,
        "version": settings.app_version,
        "timestamp": datetime.now(UTC).isoformat(),
    }


@router.get("/health/ready")
async def health_ready(
    response: Response,
    db: AsyncSession = Depends(get_db_session),
    settings: Settings = Depends(get_settings),
) -> dict[str, str]:
    """Verifies database connectivity and applied Alembic migrations without leaking secrets."""
    try:
        res = await db.execute(text("SELECT 1"))
        if res.scalar() != 1:
            raise RuntimeError("Unexpected database readiness query result.")
    except (SQLAlchemyError, OSError, RuntimeError):
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        return {
            "status": "not_ready",
            "database": "unavailable",
            "service": settings.app_name,
            "timestamp": datetime.now(UTC).isoformat(),
        }

    try:
        mig_res = await db.execute(text("SELECT version_num FROM alembic_version LIMIT 1"))
        if not mig_res.scalar_one_or_none():
            raise RuntimeError("Database migrations have not been applied.")
    except (SQLAlchemyError, OSError, RuntimeError):
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        return {
            "status": "not_ready",
            "database": "migrations_pending",
            "service": settings.app_name,
            "timestamp": datetime.now(UTC).isoformat(),
        }

    return {
        "status": "ready",
        "database": "connected",
        "service": settings.app_name,
        "version": settings.app_version,
        "timestamp": datetime.now(UTC).isoformat(),
    }
