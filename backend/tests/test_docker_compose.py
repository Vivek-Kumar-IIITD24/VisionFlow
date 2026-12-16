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
    assert "healthcheck:" in frontend_block

    backend_block = _extract_service_block(content, "backend")
    assert backend_block, "backend service must be defined in docker-compose.yml"
    assert "depends_on:" in backend_block
    assert "postgres:" in backend_block
    assert "service_healthy" in backend_block
    assert "migrate:" in backend_block
    assert "service_completed_successfully" in backend_block


def test_vercel_and_render_deployment_manifests_match_architecture() -> None:
    """Verifies Vercel SPA config and Render blueprint match production deployment design."""
    import json

    vercel_data = json.loads((REPO_ROOT / "vercel.json").read_text(encoding="utf-8"))
    assert vercel_data["framework"] == "vite"
    assert vercel_data["buildCommand"] == "npm run build"
    assert vercel_data["outputDirectory"] == "dist"
    rewrites = vercel_data["rewrites"]
    assert any("ort-wasm" in rule["source"] for rule in rewrites)

    render_text = (REPO_ROOT / "render.yaml").read_text(encoding="utf-8")
    assert "dockerfilePath: ./backend/Dockerfile" in render_text
    assert "healthCheckPath: /health/ready" in render_text
    assert "preDeployCommand: alembic upgrade head" in render_text
    assert 'value: "false"' in render_text
    assert "value: production" in render_text
    assert "key: CORS_ORIGINS" in render_text


def test_docker_env_example_exists_and_matches_compose_variables() -> None:
    """Ensures .env.docker.example is present at repo root and covers all Compose variables."""
    env_example_path = REPO_ROOT / ".env.docker.example"
    assert env_example_path.is_file(), ".env.docker.example must exist at repository root"
    env_text = env_example_path.read_text(encoding="utf-8")

    defined_keys = {
        line.split("=", 1)[0].strip()
        for line in env_text.splitlines()
        if line.strip() and not line.strip().startswith("#") and "=" in line
    }
    expected_compose_keys = {
        "POSTGRES_USER",
        "POSTGRES_PASSWORD",
        "POSTGRES_DB",
        "ENVIRONMENT",
        "LOG_LEVEL",
        "CORS_ORIGINS",
        "ENABLE_DOCS",
        "SESSION_TOKEN_PEPPER",
        "VITE_API_BASE_URL",
    }
    missing = expected_compose_keys - defined_keys
    assert not missing, f".env.docker.example missing Compose keys: {sorted(missing)}"

    gitignore_text = (REPO_ROOT / ".gitignore").read_text(encoding="utf-8")
    assert "!.env.docker.example" in gitignore_text
    assert ".env\n" in gitignore_text or ".env\r\n" in gitignore_text
