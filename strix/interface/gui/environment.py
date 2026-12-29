"""Environment checks shown on the desktop start screen before a scan starts."""

from __future__ import annotations

import shutil
import time
from typing import Any

from strix.config import codex, load_settings
from strix.interface.utils import image_exists
from strix.runtime.docker_connection import connect_docker


_CACHE_TTL = 5.0
_cache: tuple[float, dict[str, Any]] | None = None


def _docker_status() -> tuple[bool, bool, bool | None]:
    """Return (cli_present, daemon_reachable, image_present)."""
    if shutil.which("docker") is None:
        return False, False, None
    try:
        client = connect_docker()
        client.ping()
    except Exception:  # noqa: BLE001 - an unreachable daemon is shown as an issue
        return True, False, None
    try:
        image = str(load_settings().runtime.image or "strix-sandbox:latest")
        return True, True, bool(image_exists(client, image))
    except Exception:  # noqa: BLE001 - a failed image lookup means "not present"
        return True, True, False


def _check_environment() -> dict[str, Any]:
    llm = load_settings().llm
    cli, daemon, image = _docker_status()
    issues: list[dict[str, Any]] = []

    if not cli:
        issues.append(
            {
                "id": "docker_cli",
                "label": "Docker CLI",
                "ok": False,
                "blocking": True,
                "detail": "The 'docker' command was not found.",
                "fix": "Install Docker Desktop and restart Strix.",
            }
        )
    elif not daemon:
        issues.append(
            {
                "id": "docker_daemon",
                "label": "Docker engine",
                "ok": False,
                "blocking": True,
                "detail": "Strix cannot connect to the Docker engine.",
                "fix": "Start Docker Desktop and wait until it is ready.",
            }
        )

    if not (llm.model or "").strip():
        issues.append(
            {
                "id": "model",
                "label": "Model",
                "ok": False,
                "blocking": True,
                "detail": "No model is configured.",
                "fix": "Enter a model name below.",
            }
        )
    elif not llm.api_key and not codex.subscription_model(llm.model):
        issues.append(
            {
                "id": "api_key",
                "label": "API key",
                "ok": False,
                "blocking": True,
                "detail": "No API key is saved for this model.",
                "fix": "Enter your provider API key below.",
            }
        )

    if daemon and image is False:
        issues.append(
            {
                "id": "image",
                "label": "Sandbox image",
                "ok": False,
                "blocking": False,
                "detail": f"Image '{load_settings().runtime.image}' is not downloaded yet.",
                "fix": "It will be downloaded automatically when the scan starts.",
            }
        )

    return {
        "docker": cli and daemon,
        "image_present": image,
        "issues": issues,
        "ok": not any(issue["blocking"] for issue in issues),
    }


def get_environment() -> dict[str, Any]:
    """Cached environment summary for the start screen poll."""
    global _cache  # noqa: PLW0603
    now = time.time()
    if _cache is None or now - _cache[0] > _CACHE_TTL:
        _cache = (now, _check_environment())
    return _cache[1]


__all__ = ["get_environment"]
