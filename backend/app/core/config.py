"""Environment-based application configuration using Pydantic Settings v2."""

from functools import lru_cache
from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


def normalize_async_database_url(raw_url: str) -> str:
    """Normalizes hosting-provider PostgreSQL URLs to SQLAlchemy asyncpg syntax.

    Render and other managed PostgreSQL providers commonly inject `postgres://`
    or `postgresql://` connection strings. This helper converts those into
    `postgresql+asyncpg://` while preserving `sqlite+aiosqlite://` for tests.
    """
    url = raw_url.strip()
    if url.startswith("postgres://"):
        return "postgresql+asyncpg://" + url[len("postgres://") :]
    if url.startswith("postgresql://") and "+asyncpg" not in url:
        return "postgresql+asyncpg://" + url[len("postgresql://") :]
    if url.startswith("postgresql+psycopg2://"):
        return "postgresql+asyncpg://" + url[len("postgresql+psycopg2://") :]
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
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"

    # Database connection (injected via DATABASE_URL in Docker/Render/CI)
    database_url: str = Field(
        default="postgresql+asyncpg://visionflow:visionflow@localhost:5432/visionflow"
    )
    db_pool_size: int = Field(default=5, ge=1, le=50)
    db_max_overflow: int = Field(default=10, ge=0, le=100)
    db_echo: bool = False

    # CORS configuration (comma-separated origins; wildcard rejected in production)
    cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"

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
