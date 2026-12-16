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

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.core.config import Settings

_EVENTS_BATCH_PATH_RE = re.compile(r"^/api/v1/sessions/[^/]+/events/batch$")
_SESSION_COMPLETE_PATH_RE = re.compile(r"^/api/v1/sessions/[^/]+/complete$")


def _normalize_ip(raw_value: str) -> str | None:
    candidate = raw_value.strip()
    if not candidate:
        return None
    # Strip optional IPv6 brackets or port suffix if present
    if candidate.startswith("[") and "]" in candidate:
        candidate = candidate[1 : candidate.index("]")]
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return None


def _is_trusted_proxy_peer(peer_ip: str | None) -> bool:
    if not peer_ip:
        return False
    try:
        ip_obj = ipaddress.ip_address(peer_ip)
    except ValueError:
        return False
    # Accept loopback, RFC1918 private networks, link-local, and CGNAT (100.64.0.0/10)
    return not ip_obj.is_global


def resolve_client_ip(
    scope: Scope,
    *,
    trust_proxy_headers: bool,
    trusted_proxy_hops: int = 1,
) -> str:
    """Extracts the rate-limit client IP without blindly trusting X-Forwarded-For.

    When `trust_proxy_headers` is False (default), `X-Forwarded-For` is ignored and
    only the direct socket peer (`scope['client']`) is used. When True and the socket
    peer is a non-public proxy network, the rightmost `trusted_proxy_hops` IP from
    `X-Forwarded-For` is selected so spoofed leftmost entries are ignored.
    """
    client = scope.get("client")
    raw_peer = client[0] if isinstance(client, tuple | list) and client else ""
    peer_ip = _normalize_ip(raw_peer) if isinstance(raw_peer, str) else None

    if not trust_proxy_headers or not _is_trusted_proxy_peer(peer_ip):
        return peer_ip or "unknown"

    headers = Headers(scope=scope)
    xff = headers.get("x-forwarded-for")
    if xff:
        hops = [part.strip() for part in xff.split(",") if part.strip()]
        if hops:
            target_idx = max(0, len(hops) - max(1, trusted_proxy_hops))
            forwarded_ip = _normalize_ip(hops[target_idx])
            if forwarded_ip:
                return forwarded_ip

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
            trust_proxy_headers=self.settings.trust_proxy_headers,
            trusted_proxy_hops=self.settings.trusted_proxy_hops,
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
