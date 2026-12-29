"""Saved scan presets for the desktop start screen."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any


_PRESETS_PATH = Path.home() / ".strix" / "gui-presets.json"
_NAME_MAX = 80


def _read() -> list[dict[str, Any]]:
    try:
        data = json.loads(_PRESETS_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    if not isinstance(data, list):
        return []
    return [
        entry for entry in data if isinstance(entry, dict) and isinstance(entry.get("name"), str)
    ]


def _write(presets: list[dict[str, Any]]) -> None:
    _PRESETS_PATH.parent.mkdir(parents=True, exist_ok=True)
    _PRESETS_PATH.write_text(json.dumps(presets, indent=2), encoding="utf-8")


def list_presets() -> list[dict[str, Any]]:
    """All saved presets, normalized to plain strings."""
    result: list[dict[str, Any]] = []
    for entry in _read():
        targets = entry.get("targets")
        result.append(
            {
                "name": entry["name"],
                "targets": [t for t in targets if isinstance(t, str)]
                if isinstance(targets, list)
                else [],
                "instruction": str(entry.get("instruction") or ""),
                "model": str(entry.get("model") or ""),
            }
        )
    return result


def save_preset(name: str, targets: list[str], instruction: str, model: str) -> dict[str, Any]:
    """Create or replace a preset by name."""
    clean_name = name.strip()
    if not clean_name:
        raise ValueError("Preset name is required")
    if len(clean_name) > _NAME_MAX:
        raise ValueError(f"Preset name is too long (max {_NAME_MAX} characters)")
    preset = {
        "name": clean_name,
        "targets": [
            target.strip() for target in targets if isinstance(target, str) and target.strip()
        ],
        "instruction": instruction.strip(),
        "model": model.strip(),
    }
    presets = [entry for entry in _read() if entry.get("name") != clean_name]
    presets.append(preset)
    presets.sort(key=lambda entry: entry["name"].lower())
    _write(presets)
    return preset


def delete_preset(name: str) -> bool:
    """Remove a preset by name; return True when it existed."""
    presets = _read()
    kept = [entry for entry in presets if entry.get("name") != name]
    if len(kept) == len(presets):
        return False
    _write(kept)
    return True


__all__ = ["delete_preset", "list_presets", "save_preset"]
