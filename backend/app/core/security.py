"""Session-scoped Bearer token cryptography and ownership verification."""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import uuid

from fastapi import Depends, Header
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.exceptions import (
    BadRequestError,
    ForbiddenError,
    NotFoundError,
    UnauthorizedError,
)
from app.database.models.analysis_session import AnalysisSession
from app.database.session import get_db_session

_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]+")
_URL_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{32,256}$")


def generate_session_token() -> str:
    """Generates a 256-bit cryptographically random URL-safe session access token."""
    return secrets.token_urlsafe(32)


def hash_session_token(raw_token: str, pepper: str = "") -> str:
    """Derives a 64-char hex digest of a session token without storing the raw token."""
    token_bytes = raw_token.encode("utf-8")
    if pepper:
        return hmac.new(pepper.encode("utf-8"), token_bytes, hashlib.sha256).hexdigest()
    return hashlib.sha256(token_bytes).hexdigest()


def verify_session_token(raw_token: str, stored_hash: str, pepper: str = "") -> bool:
    """Verifies a presented session token against the stored hash in constant time."""
    if not raw_token or not stored_hash:
        return False
    candidate = hash_session_token(raw_token, pepper=pepper)
    return hmac.compare_digest(candidate, stored_hash)


def sanitize_display_label(value: str, max_length: int = 255) -> str:
    """Strips ASCII control characters and trims whitespace for safe storage/display."""
    cleaned = _CONTROL_CHARS_RE.sub(" ", value).strip()
    return cleaned[:max_length] if cleaned else "Untitled Source"


def parse_idempotency_key(raw_header: str | None) -> uuid.UUID | None:
    """Validates and parses the Idempotency-Key HTTP header as a UUID."""
    if raw_header is None:
        return None
    cleaned = raw_header.strip()
    if not cleaned:
        raise BadRequestError(
            "Idempotency-Key header must be a valid UUID.",
            code="INVALID_IDEMPOTENCY_KEY",
        )
    try:
        return uuid.UUID(cleaned)
    except ValueError as exc:
        raise BadRequestError(
            "Idempotency-Key header must be a valid UUID.",
            code="INVALID_IDEMPOTENCY_KEY",
        ) from exc


def extract_bearer_token(authorization: str | None) -> str:
    """Extracts the Bearer token from the Authorization header or raises 401."""
    if not authorization:
        raise UnauthorizedError("Missing Authorization header.")
    parts = authorization.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise UnauthorizedError("Authorization header must use Bearer scheme.")
    token = parts[1].strip()
    if len(token) < 16 or len(token) > 256:
        raise UnauthorizedError("Invalid session access token format.")
    return token


def validate_client_session_token(
    authorization: str | None,
    idempotency_key: uuid.UUID,
) -> str:
    """Validates a client-generated session creation Bearer token (>= 256-bit URL-safe)."""
    token = extract_bearer_token(authorization)
    if not _URL_SAFE_TOKEN_RE.match(token):
        raise UnauthorizedError(
            "Client session access token must be at least 32 URL-safe characters."
        )
    normalized_key = str(idempotency_key).lower()
    if token.lower() == normalized_key or token.lower() == idempotency_key.hex.lower():
        raise UnauthorizedError(
            "Client session access token must be independent of the Idempotency-Key."
        )
    return token


async def verify_session_ownership(
    session_id: uuid.UUID,
    raw_token: str,
    db: AsyncSession,
    settings: Settings,
) -> AnalysisSession:
    """Loads a session and verifies ownership using constant-time hash comparison.

    Raises 404 when the session does not exist and 403 when the token belongs to
    a different session (or is invalid for this session) so callers cannot enumerate
    or mutate other users' sessions.
    """
    result = await db.execute(select(AnalysisSession).where(AnalysisSession.id == session_id))
    session = result.scalar_one_or_none()
    if session is None:
        raise NotFoundError("Analysis session not found.")

    if not verify_session_token(
        raw_token,
        session.session_token_hash,
        pepper=settings.session_token_pepper,
    ):
        raise ForbiddenError("Session access token is not authorized for this session.")

    return session


async def get_bearer_token(
    authorization: str | None = Header(default=None, alias="Authorization"),
) -> str:
    """FastAPI dependency returning the validated Bearer token string."""
    return extract_bearer_token(authorization)


async def get_authorized_session(
    session_id: uuid.UUID,
    raw_token: str = Depends(get_bearer_token),
    db: AsyncSession = Depends(get_db_session),
    settings: Settings = Depends(get_settings),
) -> AnalysisSession:
    """FastAPI dependency enforcing session ownership on `/sessions/{session_id}/*` routes."""
    return await verify_session_ownership(session_id, raw_token, db, settings)
