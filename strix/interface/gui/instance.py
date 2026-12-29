"""One running desktop server per user: detect it and open its window again."""

from __future__ import annotations

import contextlib
import json
import os
import urllib.request
from pathlib import Path

from strix.utils.secret_files import write_secret_text


_INSTANCE_PATH = Path.home() / ".strix" / "gui-instance.json"


def _alive(url: str) -> bool:
    base = url.split("/?", 1)[0]
    try:
        with urllib.request.urlopen(base + "/api/capabilities", timeout=1.5) as response:  # noqa: S310  # nosec B310
            return response.status == 200
    except Exception:  # noqa: BLE001 - any failure means the old server is gone
        return False


def running_instance() -> str | None:
    """Return the authorized URL of a live desktop server, or None."""
    try:
        data = json.loads(_INSTANCE_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    url = data.get("url") if isinstance(data, dict) else None
    if isinstance(url, str) and url and _alive(url):
        return url
    return None


def claim_instance(url: str) -> None:
    """Record this process as the running desktop server (private file: it holds the token)."""
    write_secret_text(_INSTANCE_PATH, json.dumps({"url": url, "pid": os.getpid()}))


def release_instance(url: str | None) -> None:
    """Remove the record, but only if it still belongs to this process."""
    if not url:
        return
    try:
        data = json.loads(_INSTANCE_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return
    if isinstance(data, dict) and data.get("url") == url:
        with contextlib.suppress(OSError):
            _INSTANCE_PATH.unlink()


__all__ = ["claim_instance", "release_instance", "running_instance"]
