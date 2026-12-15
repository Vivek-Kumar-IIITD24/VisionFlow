"""Versioned API router aggregating all v1 endpoints."""

from fastapi import APIRouter

from app.api.v1 import comparisons, events, sessions

api_v1_router = APIRouter(prefix="/api/v1")
api_v1_router.include_router(sessions.router)
api_v1_router.include_router(events.router)
api_v1_router.include_router(comparisons.router)
