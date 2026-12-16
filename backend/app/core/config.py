"""Environment-based application configuration using Pydantic Settings v2."""

from __future__ import annotations

from functools import lru_cache
from typing import Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

DEFAULT_DEV_DATABASE_URL = "postgresql+asyncpg://visionflow:visionflow@localhost:5432/visionflow"
DEFAULT_DEV_CORS_ORIGINS = "http://localhost:3000,http://127.0.0.1:3000"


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
        return "postgresql+psycopg2://" + url[len("postgres://") :]
    if url.startswith("postgresql+asyncpg://"):
        return "postgresql+psycopg2://" + url[len("postgresql+asyncpg://") :]
    if url.startswith("postgresql://"):
        return "postgresql+psycopg2://" + url[len("postgresql://") :]
    if url.startswith("sqlite+aiosqlite://"):
        return "sqlite://" + url[len("sqlite+aiosqlite://") :]
    return url


class Settings(BaseSettings):
    """Typed application settings sourced exclusively from environment variables."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    app_name: str = "VisionFlow Analytics API"
    app_version: str = "2.3.0"
    environment: Literal["development", "test", "staging", "production"] = "development"
    debug: bool = False
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"

    # Database connection (injected via DATABASE_URL in Docker/Render/CI)
    database_url: str = Field(default=DEFAULT_DEV_DATABASE_URL)
    db_pool_size: int = Field(default=5, ge=1, le=50)
    db_max_overflow: int = Field(default=10, ge=0, le=100)
    db_echo: bool = False

    # CORS configuration (comma-separated origins; wildcard rejected in production)
    cors_origins: str = DEFAULT_DEV_CORS_ORIGINS

    # API documentation toggle (disabled by default when ENVIRONMENT=production unless explicit)
    enable_docs: bool | None = None

    # Optional server-side pepper for session token HMAC-SHA256 hashing
    session_token_pepper: str = ""

    # Request guardrails
    max_event_batch_size: int = Field(default=100, ge=1, le=100)
    max_request_body_bytes: int = Field(default=512 * 1024, ge=1024, le=5 * 1024 * 1024)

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
        if self.database_url == DEFAULT_DEV_DATABASE_URL:
            raise ValueError(
                "DATABASE_URL must be explicitly configured in production and cannot use "
                "default local development credentials."
            )
        if not self.parsed_cors_origins:
            raise ValueError(
                "CORS_ORIGINS must include at least one explicit non-wildcard origin in production."
            )
        return self

    @property
    def async_database_url(self) -> str:
        return normalize_async_database_url(self.database_url)

    @property
    def sync_database_url(self) -> str:
        return normalize_sync_database_url(self.database_url)

    @property
    def parsed_cors_origins(self) -> list[str]:
        origins = [
            item.strip().rstrip("/") for item in self.cors_origins.split(",") if item.strip()
        ]
        if self.environment == "production":
            origins = [origin for origin in origins if origin != "*"]
        return origins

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
