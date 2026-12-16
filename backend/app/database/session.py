"""Async SQLAlchemy 2.x engine and session factory management."""

from __future__ import annotations

from collections.abc import AsyncGenerator
from typing import Any

from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import StaticPool

from app.core.config import Settings, get_settings


class DatabaseManager:
    """Owns the async SQLAlchemy engine and session factory with clean lifecycle."""

    def __init__(self, settings: Settings | None = None) -> None:
        self._settings = settings or get_settings()
        self._engine: AsyncEngine | None = None
        self._session_factory: async_sessionmaker[AsyncSession] | None = None

    @property
    def engine(self) -> AsyncEngine:
        if self._engine is None:
            url = self._settings.async_database_url
            kwargs: dict[str, Any] = {
                "echo": self._settings.db_echo,
                "future": True,
            }
            if url.startswith("sqlite+aiosqlite"):
                kwargs["connect_args"] = {"check_same_thread": False, "timeout": 15}
                if ":memory:" in url:
                    kwargs["poolclass"] = StaticPool
            else:
                kwargs["pool_size"] = self._settings.db_pool_size
                kwargs["max_overflow"] = self._settings.db_max_overflow
                kwargs["pool_pre_ping"] = True

            self._engine = create_async_engine(url, **kwargs)

            if url.startswith("sqlite+aiosqlite"):
                is_memory = ":memory:" in url

                @event.listens_for(self._engine.sync_engine, "connect")
                def _enable_sqlite_fks(dbapi_connection: Any, _connection_record: Any) -> None:
                    cursor = dbapi_connection.cursor()
                    cursor.execute("PRAGMA foreign_keys=ON")
                    if not is_memory:
                        cursor.execute("PRAGMA journal_mode=WAL")
                        cursor.execute("PRAGMA busy_timeout=15000")
                    cursor.close()

        return self._engine

    @property
    def session_factory(self) -> async_sessionmaker[AsyncSession]:
        if self._session_factory is None:
            self._session_factory = async_sessionmaker(
                bind=self.engine,
                class_=AsyncSession,
                expire_on_commit=False,
                autoflush=False,
            )
        return self._session_factory

    async def check_readiness(self) -> bool:
        """Verifies live database connectivity with a lightweight SELECT 1 query."""
        async with self.engine.connect() as conn:
            result = await conn.execute(text("SELECT 1"))
            return result.scalar() == 1

    async def dispose(self) -> None:
        """Closes pooled connections gracefully on shutdown."""
        if self._engine is not None:
            await self._engine.dispose()
            self._engine = None
            self._session_factory = None


db_manager = DatabaseManager()


async def get_db_session() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI dependency yielding an async database session."""
    async with db_manager.session_factory() as session:
        yield session
