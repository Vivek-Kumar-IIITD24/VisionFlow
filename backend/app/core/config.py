"""Environment-based application configuration using Pydantic Settings v2."""

from __future__ import annotations

import ipaddress
import re
from functools import lru_cache
from typing import Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

DEFAULT_DEV_DATABASE_URL = "postgresql+asyncpg://visionflow:visionflow@localhost:5432/visionflow"
DEFAULT_DEV_CORS_ORIGINS = "http://localhost:3000,http://127.0.0.1:3000"
MIN_PRODUCTION_PEPPER_CHARS = 32
_POSTGRES_SCHEMES = {
    "postgres",
    "postgresql",
    "postgresql+asyncpg",
    "postgresql+psycopg2",
}
_FORBIDDEN_PROD_DB_CREDENTIAL_PAIRS = {
    ("visionflow", "visionflow"),
    ("visionflow", "visionflow_local_dev"),
    ("postgres", "postgres"),
}


def _translate_asyncpg_query_params(url: str) -> str:
    """Translates libpq query params (e.g., sslmode) for SQLAlchemy asyncpg compatibility."""
    parsed = urlsplit(url)
    if not parsed.query:
        return url

    params = parse_qsl(parsed.query, keep_blank_values=True)
    keys = {k.lower() for k, _ in params}
    updated: list[tuple[str, str]] = []
    for key, val in params:
        if key.lower() == "sslmode":
            if "ssl" not in keys and val:
                updated.append(("ssl", val))
            continue
        updated.append((key, val))

    return urlunsplit(
        (
            parsed.scheme,
            parsed.netloc,
            parsed.path,
            urlencode(updated),
            parsed.fragment,
        )
    )


def _translate_psycopg2_query_params(url: str) -> str:
    """Translates asyncpg query params (e.g., ssl) back to libpq/psycopg2 sslmode syntax."""
    parsed = urlsplit(url)
    if not parsed.query:
        return url

    params = parse_qsl(parsed.query, keep_blank_values=True)
    keys = {k.lower() for k, _ in params}
    updated: list[tuple[str, str]] = []
    for key, val in params:
        if key.lower() == "ssl":
            if "sslmode" not in keys and val:
                updated.append(("sslmode", val))
            continue
        updated.append((key, val))

    return urlunsplit(
        (
            parsed.scheme,
            parsed.netloc,
            parsed.path,
            urlencode(updated),
            parsed.fragment,
        )
    )


def normalize_async_database_url(raw_url: str) -> str:
    """Normalizes hosting-provider PostgreSQL URLs to SQLAlchemy asyncpg syntax.

    Render and other managed PostgreSQL providers commonly inject `postgres://`
    or `postgresql://` connection strings (optionally with `?sslmode=require`).
    This helper converts those into `postgresql+asyncpg://` and maps `sslmode`
    to `ssl` while preserving `sqlite+aiosqlite://` for local tests.
    """
    url = raw_url.strip()
    if url.startswith("postgres://"):
        url = "postgresql+asyncpg://" + url[len("postgres://") :]
    elif url.startswith("postgresql://") and "+asyncpg" not in url:
        url = "postgresql+asyncpg://" + url[len("postgresql://") :]
    elif url.startswith("postgresql+psycopg2://"):
        url = "postgresql+asyncpg://" + url[len("postgresql+psycopg2://") :]

    if url.startswith("postgresql+asyncpg://"):
        return _translate_asyncpg_query_params(url)
    return url


def normalize_sync_database_url(raw_url: str) -> str:
    """Normalizes a database URL for synchronous Alembic migration commands."""
    url = raw_url.strip()
    if url.startswith("postgres://"):
        url = "postgresql+psycopg2://" + url[len("postgres://") :]
    elif url.startswith("postgresql+asyncpg://"):
        url = "postgresql+psycopg2://" + url[len("postgresql+asyncpg://") :]
    elif url.startswith("postgresql://"):
        url = "postgresql+psycopg2://" + url[len("postgresql://") :]
    elif url.startswith("sqlite+aiosqlite://"):
        return "sqlite://" + url[len("sqlite+aiosqlite://") :]

    if url.startswith("postgresql+psycopg2://"):
        return _translate_psycopg2_query_params(url)
    return url


def _is_loopback_or_local_host(hostname: str | None) -> bool:
    if not hostname:
        return True
    lowered = hostname.strip().lower().rstrip(".")
    if lowered in {"localhost", "localhost.localdomain"} or lowered.endswith(".localhost"):
        return True
    try:
        ip_obj = ipaddress.ip_address(lowered)
        return ip_obj.is_loopback or ip_obj.is_unspecified
    except ValueError:
        return False


def _validate_production_database_url(raw_url: str) -> None:
    """Validates DATABASE_URL in production without leaking secrets or complete DSNs."""
    try:
        parsed = urlsplit(raw_url)
    except ValueError as exc:
        raise ValueError("DATABASE_URL in production is malformed.") from exc

    scheme = parsed.scheme.lower()
    if scheme.startswith("sqlite"):
        raise ValueError("SQLite database URLs are forbidden in production.")
    if scheme not in _POSTGRES_SCHEMES:
        raise ValueError("DATABASE_URL in production must use a supported PostgreSQL scheme.")

    try:
        _ = parsed.port
    except ValueError as exc:
        raise ValueError("DATABASE_URL in production contains an invalid port.") from exc

    hostname = parsed.hostname
    if _is_loopback_or_local_host(hostname):
        raise ValueError(
            "DATABASE_URL in production cannot target localhost or loopback addresses."
        )

    db_name = parsed.path.lstrip("/")
    if not db_name:
        raise ValueError("DATABASE_URL in production must include a database name.")

    username = (parsed.username or "").strip().lower()
    password = parsed.password or ""
    if (username, password) in _FORBIDDEN_PROD_DB_CREDENTIAL_PAIRS:
        raise ValueError(
            "DATABASE_URL in production must not use default local development credentials."
        )


def _validate_production_origin(raw_origin: str) -> str:
    """Validates a single production CORS origin strictly (HTTPS, host-only, no wildcards)."""
    origin = raw_origin.strip()
    if not origin:
        raise ValueError("Empty CORS origin entry is invalid in production.")
    if "*" in origin:
        raise ValueError("Wildcard CORS origins are forbidden in production.")

    try:
        parsed = urlsplit(origin)
    except ValueError as exc:
        raise ValueError("CORS_ORIGINS contains a malformed origin in production.") from exc

    if parsed.scheme.lower() != "https":
        raise ValueError("All production CORS_ORIGINS entries must use HTTPS.")

    if parsed.username or parsed.password or "@" in parsed.netloc:
        raise ValueError("CORS_ORIGINS entries must not include credentials.")

    if parsed.path or parsed.query or parsed.fragment:
        raise ValueError(
            "CORS_ORIGINS entries must be pure origins without paths, query strings, or fragments."
        )

    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("CORS_ORIGINS contains an invalid port number.") from exc

    hostname = parsed.hostname
    if not hostname or _is_loopback_or_local_host(hostname):
        raise ValueError("CORS_ORIGINS in production cannot reference localhost or loopback hosts.")

    if port is not None:
        return f"https://{hostname}:{port}"
    return f"https://{hostname}"


class Settings(BaseSettings):
    """Typed application settings sourced exclusively from environment variables."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
        hide_input_in_errors=True,
    )

    app_name: str = "VisionFlow Analytics API"
    app_version: str = "2.3.0"
    environment: Literal["development", "test", "staging", "production"] = "development"
    debug: bool = False
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"

    # Database connection (injected via DATABASE_URL in Docker/Render/CI)
    database_url: str = Field(default=DEFAULT_DEV_DATABASE_URL, repr=False)
    db_pool_size: int = Field(default=5, ge=1, le=50)
    db_max_overflow: int = Field(default=10, ge=0, le=100)
    db_echo: bool = False

    # Empty raw default ensures production fails safely if CORS_ORIGINS is omitted;
    # non-production environments fall back to DEFAULT_DEV_CORS_ORIGINS automatically.
    cors_origins: str = ""

    # API documentation toggle (disabled by default when ENVIRONMENT=production unless explicit)
    enable_docs: bool | None = None

    # Server-side HMAC pepper for session token hashing (mandatory >= 32 chars in production).
    # Rotating this value changes derived token hashes and invalidates active anonymous sessions.
    session_token_pepper: str = Field(default="", repr=False)

    # Request guardrails
    max_event_batch_size: int = Field(default=100, ge=1, le=100)
    max_request_body_bytes: int = Field(default=512 * 1024, ge=1024, le=5 * 1024 * 1024)

    # Single-instance in-memory API rate limiting and Render public-ingress IP trust.
    # Enable CF-Connecting-IP only when requests reach this service through public Render ingress.
    rate_limit_enabled: bool = True
    trust_cf_connecting_ip: bool = False
    rate_limit_session_create_per_min: int = Field(default=30, ge=1, le=10_000)
    rate_limit_event_batch_per_min: int = Field(default=120, ge=1, le=10_000)
    rate_limit_write_per_min: int = Field(default=120, ge=1, le=10_000)

    @field_validator("database_url")
    @classmethod
    def _validate_database_url(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("DATABASE_URL must not be empty.")
        return cleaned

    @model_validator(mode="after")
    def _validate_production_safety(self) -> Settings:
        if self.environment != "production":
            return self
        if self.debug:
            raise ValueError("DEBUG must be disabled (false) in production.")
        if self.db_echo:
            raise ValueError("DB_ECHO must be disabled (false) in production.")
        _validate_production_database_url(self.database_url)
        compact_pepper = re.sub(r"\s+", "", self.session_token_pepper)
        if len(compact_pepper) < MIN_PRODUCTION_PEPPER_CHARS:
            raise ValueError(
                "SESSION_TOKEN_PEPPER must contain at least "
                f"{MIN_PRODUCTION_PEPPER_CHARS} non-whitespace characters in production."
            )
        raw_items = [item.strip() for item in self.cors_origins.split(",") if item.strip()]
        if not raw_items:
            raise ValueError(
                "CORS_ORIGINS must explicitly configure at least one HTTPS origin in production."
            )
        for item in raw_items:
            _validate_production_origin(item)
        return self

    @property
    def async_database_url(self) -> str:
        return normalize_async_database_url(self.database_url)

    @property
    def sync_database_url(self) -> str:
        return normalize_sync_database_url(self.database_url)

    @property
    def parsed_cors_origins(self) -> list[str]:
        raw = self.cors_origins.strip()
        if self.environment == "production":
            return [_validate_production_origin(item) for item in raw.split(",") if item.strip()]
        effective = raw if raw else DEFAULT_DEV_CORS_ORIGINS
        return [item.strip().rstrip("/") for item in effective.split(",") if item.strip()]

    @property
    def docs_enabled(self) -> bool:
        if self.enable_docs is not None:
            return self.enable_docs
        return self.environment != "production"

    @property
    def is_production(self) -> bool:
        return self.environment == "production"


@lru_cache
def get_settings() -> Settings:
    """Returns cached Settings instance."""
    return Settings()
