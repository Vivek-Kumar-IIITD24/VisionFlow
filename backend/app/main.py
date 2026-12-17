"""FastAPI application factory, lifecycle management, middleware, and security guardrails."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.api.router import api_v1_router
from app.api.v1.health import router as health_router
from app.core.config import Settings, get_settings
from app.core.exceptions import PayloadTooLargeError, register_exception_handlers
from app.core.logging import RequestLoggingMiddleware, configure_logging
from app.core.rate_limit import RateLimitMiddleware, SlidingWindowRateLimiter
from app.database.session import db_manager


class SecurityHeadersMiddleware:
    """Pure ASGI middleware adding defensive security and cache headers to all responses."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_security_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                response_headers = MutableHeaders(scope=message)
                response_headers["X-Content-Type-Options"] = "nosniff"
                response_headers["Cache-Control"] = "no-store"
            await send(message)

        await self.app(scope, receive, send_with_security_headers)


class MaxBodySizeMiddleware:
    """Pure ASGI middleware enforcing request body limits on actual streamed bytes.

    Rejects requests immediately when Content-Length exceeds max_bytes, AND wraps
    the ASGI receive channel to count received bytes incrementally for chunked,
    streamed, or headerless requests without buffering oversized bodies in memory.
    """

    def __init__(self, app: ASGIApp, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    def _build_413_response(self, scope: Scope) -> JSONResponse:
        state = scope.get("state")
        request_id = state.get("request_id") if isinstance(state, dict) else None
        return JSONResponse(
            status_code=413,
            content={
                "error": {
                    "code": "PAYLOAD_TOO_LARGE",
                    "message": f"Request body exceeds maximum size of {self.max_bytes} bytes.",
                    "request_id": request_id,
                }
            },
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        content_length = headers.get("content-length")
        if content_length is not None:
            try:
                if int(content_length) > self.max_bytes:
                    response = self._build_413_response(scope)
                    await response(scope, receive, send)
                    return
            except ValueError:
                pass

        bytes_received = 0
        limit_exceeded = False
        response_started = False

        async def tracked_send(message: Message) -> None:
            nonlocal response_started
            # FastAPI's body-parsing handler catches generic exceptions from receive()
            # and tries to emit a 400 Bad Request. Suppress that downstream response
            # whenever the byte limit has already been exceeded so we return 413.
            if limit_exceeded and not response_started:
                return
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        async def limited_receive() -> Message:
            nonlocal bytes_received, limit_exceeded
            message = await receive()
            msg_type = message["type"]
            if msg_type == "http.disconnect":
                return message
            if msg_type == "http.request":
                body_chunk = message.get("body", b"")
                if body_chunk:
                    bytes_received += len(body_chunk)
                    if bytes_received > self.max_bytes:
                        limit_exceeded = True
                        raise PayloadTooLargeError(
                            f"Request body exceeds maximum size of {self.max_bytes} bytes."
                        )
            return message

        try:
            await self.app(scope, limited_receive, tracked_send)
        except PayloadTooLargeError:
            if not response_started:
                response = self._build_413_response(scope)
                await response(scope, receive, send)
                return
            raise

        if limit_exceeded and not response_started:
            response = self._build_413_response(scope)
            await response(scope, receive, send)


@asynccontextmanager
async def lifespan(app_instance: FastAPI) -> AsyncIterator[None]:
    """Handles graceful application startup and database connection cleanup."""
    settings: Settings = getattr(app_instance.state, "settings", None) or get_settings()
    logging.getLogger("visionflow.startup").info(
        "VisionFlow API started",
        extra={
            "environment": settings.environment,
            "docs_enabled": settings.docs_enabled,
            "cors_origins_count": len(settings.parsed_cors_origins),
        },
    )
    yield
    await db_manager.dispose()


def create_app(settings_override: Settings | None = None) -> FastAPI:
    """Constructs a configured FastAPI application instance."""
    settings = settings_override or get_settings()
    configure_logging(settings.log_level)

    docs_url = "/docs" if settings.docs_enabled else None
    redoc_url = "/redoc" if settings.docs_enabled else None
    openapi_url = "/openapi.json" if settings.docs_enabled else None

    app = FastAPI(
        title=settings.app_name,
        version=settings.app_version,
        docs_url=docs_url,
        redoc_url=redoc_url,
        openapi_url=openapi_url,
        lifespan=lifespan,
    )

    rate_limiter = SlidingWindowRateLimiter()
    app.state.settings = settings
    app.state.rate_limiter = rate_limiter
    if settings_override is not None:
        app.dependency_overrides[get_settings] = lambda: settings_override

    # Starlette inserts each middleware at the front of its middleware list.
    # Execution order: RequestLogging -> SecurityHeaders -> CORS -> MaxBodySize
    # -> RateLimit -> FastAPI routes. Reject declared oversized bodies before
    # they consume the rate-limit budget.
    app.add_middleware(RateLimitMiddleware, limiter=rate_limiter, settings=settings)
    app.add_middleware(MaxBodySizeMiddleware, max_bytes=settings.max_request_body_bytes)
    app.add_middleware(RateLimitMiddleware, limiter=rate_limiter, settings=settings)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.parsed_cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "Idempotency-Key", "X-Request-ID"],
        expose_headers=["X-Request-ID", "Retry-After"],
    )
    app.add_middleware(SecurityHeadersMiddleware)
    app.add_middleware(RequestLoggingMiddleware)

    register_exception_handlers(app, is_production=settings.is_production)

    app.include_router(health_router)
    app.include_router(api_v1_router)

    return app


app = create_app()
