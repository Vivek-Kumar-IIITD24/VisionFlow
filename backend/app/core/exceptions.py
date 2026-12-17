"""Consistent API exception hierarchy and global FastAPI error handlers."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy.exc import IntegrityError, OperationalError, SQLAlchemyError

logger = logging.getLogger("visionflow.errors")


class AppError(Exception):
    """Base domain error with explicit HTTP status and machine-readable code."""

    def __init__(
        self,
        message: str,
        status_code: int = 400,
        code: str = "BAD_REQUEST",
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code
        self.headers = headers


class UnauthorizedError(AppError):
    def __init__(self, message: str = "Missing or invalid session authorization token.") -> None:
        super().__init__(
            message=message, status_code=status.HTTP_401_UNAUTHORIZED, code="UNAUTHORIZED"
        )


class ForbiddenError(AppError):
    def __init__(self, message: str = "Access denied for the requested resource.") -> None:
        super().__init__(message=message, status_code=status.HTTP_403_FORBIDDEN, code="FORBIDDEN")


class NotFoundError(AppError):
    def __init__(self, message: str = "Requested resource was not found.") -> None:
        super().__init__(message=message, status_code=status.HTTP_404_NOT_FOUND, code="NOT_FOUND")


class BadRequestError(AppError):
    def __init__(self, message: str = "Invalid request.", code: str = "BAD_REQUEST") -> None:
        super().__init__(message=message, status_code=status.HTTP_400_BAD_REQUEST, code=code)


class ConflictError(AppError):
    def __init__(
        self,
        message: str = "Request conflicts with an existing resource.",
        code: str = "CONFLICT",
    ) -> None:
        super().__init__(message=message, status_code=status.HTTP_409_CONFLICT, code=code)


class GoneError(AppError):
    def __init__(
        self,
        message: str = "Requested resource has been permanently deleted.",
        code: str = "GONE",
    ) -> None:
        super().__init__(message=message, status_code=status.HTTP_410_GONE, code=code)


class PayloadTooLargeError(AppError):
    def __init__(
        self, message: str = "Request payload exceeds the maximum permitted size."
    ) -> None:
        super().__init__(
            message=message,
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            code="PAYLOAD_TOO_LARGE",
        )


class RateLimitExceededError(AppError):
    def __init__(
        self,
        retry_after_seconds: int,
        message: str = "Rate limit exceeded for this endpoint. Please retry shortly.",
    ) -> None:
        super().__init__(
            message=message,
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            code="RATE_LIMIT_EXCEEDED",
            headers={"Retry-After": str(max(1, retry_after_seconds))},
        )


def _error_payload(
    request: Request,
    code: str,
    message: str,
    details: Any = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "error": {
            "code": code,
            "message": message,
            "request_id": getattr(request.state, "request_id", None),
        }
    }
    if details is not None:
        body["error"]["details"] = details
    return body


def register_exception_handlers(app: FastAPI, *, is_production: bool) -> None:
    """Attaches consistent, leak-free exception handlers to the FastAPI app."""

    @app.exception_handler(AppError)
    async def handle_app_error(request: Request, exc: AppError) -> JSONResponse:
        headers: dict[str, str] = {}
        if exc.status_code == 401:
            headers["WWW-Authenticate"] = "Bearer"
        if exc.headers:
            headers.update(exc.headers)
        return JSONResponse(
            status_code=exc.status_code,
            content=_error_payload(request, exc.code, exc.message),
            headers=headers or None,
        )

    @app.exception_handler(HTTPException)
    async def handle_http_exception(request: Request, exc: HTTPException) -> JSONResponse:
        message = exc.detail if isinstance(exc.detail, str) else "Request failed."
        return JSONResponse(
            status_code=exc.status_code,
            content=_error_payload(request, f"HTTP_{exc.status_code}", message),
            headers=exc.headers,
        )

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        safe_details = [
            {
                "loc": [str(part) for part in err.get("loc", ())],
                "msg": str(err.get("msg", "Invalid value")),
                "type": str(err.get("type", "validation_error")),
            }
            for err in exc.errors()[:20]
        ]
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content=_error_payload(
                request,
                "VALIDATION_ERROR",
                "Request payload failed validation.",
                details=safe_details,
            ),
        )

    @app.exception_handler(IntegrityError)
    async def handle_integrity_error(request: Request, exc: IntegrityError) -> JSONResponse:
        logger.warning(
            "Database integrity constraint violation",
            extra={
                "request_id": getattr(request.state, "request_id", None),
                "error_type": type(exc).__name__,
            },
        )
        return JSONResponse(
            status_code=status.HTTP_409_CONFLICT,
            content=_error_payload(
                request,
                "CONFLICT",
                "A database constraint conflict occurred while saving the record.",
            ),
        )

    @app.exception_handler(OperationalError)
    async def handle_db_operational_error(request: Request, exc: OperationalError) -> JSONResponse:
        logger.error(
            "Database connection or operational error",
            extra={
                "request_id": getattr(request.state, "request_id", None),
                "error_type": type(exc).__name__,
            },
        )
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content=_error_payload(
                request,
                "DATABASE_UNAVAILABLE",
                "Database service is temporarily unavailable.",
            ),
        )

    @app.exception_handler(SQLAlchemyError)
    async def handle_sqlalchemy_error(request: Request, exc: SQLAlchemyError) -> JSONResponse:
        logger.error(
            "Unexpected database error",
            extra={
                "request_id": getattr(request.state, "request_id", None),
                "error_type": type(exc).__name__,
            },
        )
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content=_error_payload(
                request,
                "DATABASE_ERROR",
                "An unexpected database error occurred.",
            ),
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_error(request: Request, exc: Exception) -> JSONResponse:
        logger.error(
            "Unhandled server exception",
            extra={
                "request_id": getattr(request.state, "request_id", None),
                "error_type": type(exc).__name__,
            },
        )
        detail = None if is_production else str(exc)

        # ServerErrorMiddleware sends this response outside the request-logging
        # middleware, so attach the correlation ID explicitly.
        response_headers = {
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        }
        request_id = getattr(request.state, "request_id", None)
        if request_id:
            response_headers["X-Request-ID"] = request_id

        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content=_error_payload(
                request,
                "INTERNAL_SERVER_ERROR",
                "An unexpected server error occurred.",
                details=detail,
            ),
            headers=response_headers,
        )
