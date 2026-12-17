"""In-memory sliding-window rate limiting and proxy-safe client IP resolution.

Architecture & Operational Limits:
- Implemented purely with Python stdlib (`asyncio.Lock`, `collections.OrderedDict`,
  `collections.deque`, `time.monotonic`) so no external Redis or paid infrastructure
  is required for single-instance Render deployments.
- State is per-process in memory: limits reset on container restarts/redeploys and
  are NOT shared across multiple horizontal replicas. Before scaling beyond one
  backend instance, enforce distributed rate limiting at the CDN/WAF edge or via a
  shared Redis store.
"""

from __future__ import annotations

import asyncio
import ipaddress
import math
import re
import time
from collections import OrderedDict, deque

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.core.config import Settings

_EVENTS_BATCH_PATH_RE = re.compile(r"^/api/v1/sessions/[^/]+/events/batch$")
_SESSION_COMPLETE_PATH_RE = re.compile(r"^/api/v1/sessions/[^/]+/complete$")


def _parse_single_ip(raw_value: str | None) -> str | None:
    """Accepts exactly one syntactically valid IPv4 or IPv6 address."""
    candidate = (raw_value or "").strip()
    if not candidate or "," in candidate:
        return None

    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return None


def resolve_client_ip(
    scope: Scope,
    *,
    trust_cf_connecting_ip: bool,
) -> str:
    """Resolves the rate-limit identity from the socket or trusted Render ingress header.

    CF-Connecting-IP is used only when explicitly enabled for public Render ingress.
    X-Forwarded-For is deliberately ignored because callers can supply entries in it.

    IMPORTANT: Render private-network traffic bypasses Cloudflare. Do not enable this
    setting when untrusted private-network callers can reach this service, because
    those callers can supply their own CF-Connecting-IP header.
    """
    client = scope.get("client")
    raw_peer = client[0] if isinstance(client, tuple | list) and client else ""
    peer_ip = _parse_single_ip(raw_peer if isinstance(raw_peer, str) else "")

    if trust_cf_connecting_ip:
        raw_headers = scope.get("headers", [])
        cf_values = [
            value.decode("latin-1").strip()
            for name, value in raw_headers
            if name.lower() == b"cf-connecting-ip"
        ]

        # Fail closed for missing, duplicated, malformed, or comma-separated values.
        if len(cf_values) == 1:
            cf_ip = _parse_single_ip(cf_values[0])
            if cf_ip:
                return cf_ip

    return peer_ip or "unknown"


def classify_rate_limit_policy(
    method: str,
    path: str,
    settings: Settings,
) -> tuple[str, int] | None:
    """Returns `(bucket_name, max_requests_per_minute)` or None when exempt."""
    normalized_method = method.upper()
    normalized_path = path.rstrip("/") or "/"

    if normalized_method in {"GET", "HEAD", "OPTIONS"}:
        return None
    if normalized_path.startswith("/health/"):
        return None
    if not normalized_path.startswith("/api/v1/"):
        return None

    if normalized_method == "POST" and normalized_path == "/api/v1/sessions":
        return ("session_create", settings.rate_limit_session_create_per_min)
    if normalized_method == "POST" and _EVENTS_BATCH_PATH_RE.match(normalized_path):
        return ("event_batch", settings.rate_limit_event_batch_per_min)
    if normalized_method == "POST" and normalized_path == "/api/v1/comparison-runs":
        return ("write", settings.rate_limit_write_per_min)
    if normalized_method == "POST" and _SESSION_COMPLETE_PATH_RE.match(normalized_path):
        return ("write", settings.rate_limit_write_per_min)
    if normalized_method in {"POST", "PUT", "PATCH", "DELETE"}:
        return ("write", settings.rate_limit_write_per_min)
    return None


class SlidingWindowRateLimiter:
    """Bounded per-instance in-memory sliding-window rate limiter."""

    def __init__(self, *, window_seconds: float = 60.0, max_buckets: int = 10_000) -> None:
        self.window_seconds = window_seconds
        self.max_buckets = max_buckets
        self._buckets: OrderedDict[tuple[str, str], deque[float]] = OrderedDict()
        self._lock = asyncio.Lock()

    async def check(self, key: tuple[str, str], limit: int) -> tuple[bool, int]:
        """Records a request if below limit; returns `(allowed, retry_after_seconds)`."""
        now = time.monotonic()
        cutoff = now - self.window_seconds

        async with self._lock:
            bucket = self._buckets.get(key)
            if bucket is None:
                if len(self._buckets) >= self.max_buckets:
                    self._evict_stale_or_oldest(cutoff)
                bucket = deque()
                self._buckets[key] = bucket
            else:
                self._buckets.move_to_end(key)

            while bucket and bucket[0] <= cutoff:
                bucket.popleft()

            if len(bucket) >= limit:
                oldest = bucket[0]
                retry_after = max(1, math.ceil(self.window_seconds - (now - oldest)))
                return False, retry_after

            bucket.append(now)
            return True, 0

    def _evict_stale_or_oldest(self, cutoff: float) -> None:
        stale_keys = [
            bucket_key
            for bucket_key, timestamps in self._buckets.items()
            if not timestamps or timestamps[-1] <= cutoff
        ]
        for stale_key in stale_keys:
            self._buckets.pop(stale_key, None)
        while len(self._buckets) >= self.max_buckets:
            self._buckets.popitem(last=False)


class RateLimitMiddleware:
    """Pure ASGI middleware applying route-aware rate limits to anonymous write endpoints."""

    def __init__(
        self,
        app: ASGIApp,
        limiter: SlidingWindowRateLimiter,
        settings: Settings,
    ) -> None:
        self.app = app
        self.limiter = limiter
        self.settings = settings

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not self.settings.rate_limit_enabled:
            await self.app(scope, receive, send)
            return

        method = str(scope.get("method", "GET"))
        path = str(scope.get("path", "/"))
        policy = classify_rate_limit_policy(method, path, self.settings)
        if policy is None:
            await self.app(scope, receive, send)
            return

        bucket_name, limit = policy
        client_ip = resolve_client_ip(
            scope,
            trust_cf_connecting_ip=self.settings.trust_cf_connecting_ip,
        )
        allowed, retry_after = await self.limiter.check((bucket_name, client_ip), limit)
        if allowed:
            await self.app(scope, receive, send)
            return

        state = scope.get("state")
        request_id = state.get("request_id") if isinstance(state, dict) else None
        response = JSONResponse(
            status_code=429,
            headers={"Retry-After": str(retry_after)},
            content={
                "error": {
                    "code": "RATE_LIMIT_EXCEEDED",
                    "message": "Rate limit exceeded for this endpoint. Please retry shortly.",
                    "request_id": request_id,
                }
            },
        )
        await response(scope, receive, send)
