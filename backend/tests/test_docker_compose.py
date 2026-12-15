"""Configuration regression tests for Docker Compose service independence."""

from __future__ import annotations

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def _extract_service_block(compose_text: str, service_name: str) -> str:
    """Extracts an individual top-level service block from docker-compose.yml using stdlib."""
    lines = compose_text.splitlines()
    in_services = False
    capturing = False
    block: list[str] = []

    for line in lines:
        stripped = line.strip()
        if not in_services:
            if stripped == "services:":
                in_services = True
            continue

        # Stop when leaving the top-level services: section
        if line and not line.startswith(" ") and not line.startswith("#"):
            break

        if line.startswith("  ") and not line.startswith("   ") and stripped.endswith(":"):
            current = stripped[:-1]
            if capturing:
                break
            if current == service_name:
                capturing = True
                continue

        if capturing:
            block.append(line)

    return "\n".join(block)


def test_frontend_service_does_not_depend_on_backend_or_postgres_health() -> None:
    """VisionFlow frontend is offline-capable and must start without backend/DB health."""
    compose_path = REPO_ROOT / "docker-compose.yml"
    assert compose_path.is_file(), "docker-compose.yml must exist at repository root"
    content = compose_path.read_text(encoding="utf-8")

    frontend_block = _extract_service_block(content, "frontend")
    assert frontend_block, "frontend service must be defined in docker-compose.yml"
    assert "depends_on:" not in frontend_block
    assert "service_healthy" not in frontend_block

    backend_block = _extract_service_block(content, "backend")
    assert backend_block, "backend service must be defined in docker-compose.yml"
    assert "depends_on:" in backend_block
    assert "postgres:" in backend_block
    assert "service_healthy" in backend_block
    assert "migrate:" in backend_block
    assert "service_completed_successfully" in backend_block
