"""Tests for the desktop web UI (``strix gui``): setup commands and server."""

from __future__ import annotations

import json
import sys
import types
import urllib.error
import urllib.request
from typing import TYPE_CHECKING

import pytest

from strix.config import apply_config_override, load_settings, loader
from strix.interface.gui import environment as gui_environment
from strix.interface.gui import presets as gui_presets
from strix.interface.gui import tray as gui_tray
from strix.interface.gui.cli import parse_gui_options
from strix.interface.tui.backend.controller import TuiController
from strix.interface.viewer.server import serve
from tests.test_tui_backend_controller import args
from tests.test_viewer import _bundle, _get_status, _make_run, _post, _session_cookie
from tests.test_viewer import _get as viewer_get


if TYPE_CHECKING:
    from pathlib import Path


_LLM_ENV_VARS = (
    "STRIX_LLM",
    "STRIX_EFFORT_LLMS",
    "LLM_API_KEY",
    "LLM_API_BASE",
    "OPENAI_API_KEY",
    "OPENAI_API_BASE",
    "OPENAI_BASE_URL",
    "LITELLM_BASE_URL",
    "OLLAMA_API_BASE",
)


@pytest.fixture(autouse=True)
def _isolated_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for key in _LLM_ENV_VARS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(loader, "_cached", None)
    monkeypatch.setattr(loader, "_override", None)
    apply_config_override(tmp_path / "config.json")


@pytest.mark.asyncio
async def test_setup_commands_add_remove_target_and_instruction() -> None:
    controller = TuiController(args())
    assert await controller.handle("setup.add_target", {"target": "https://example.com"}) == {
        "target": "https://example.com",
        "total": 1,
    }
    await controller.handle("setup.add_target", {"target": "https://example.com"})
    await controller.handle("setup.add_target", {"target": "https://api.example.com"})
    assert controller.snapshot()["targets"] == [
        "https://example.com",
        "https://api.example.com",
    ]
    result = await controller.handle("setup.remove_target", {"target": "https://api.example.com"})
    assert result == {"target": "https://api.example.com", "total": 1}
    with pytest.raises(ValueError, match="not in the list"):
        await controller.handle("setup.remove_target", {"target": "https://missing.example"})

    await controller.handle("setup.set_instruction", {"instruction": "  focus on auth  "})
    assert controller.snapshot()["instruction"] == "focus on auth"


@pytest.mark.asyncio
async def test_set_model_persists_only_the_model_and_keeps_the_connection(
    tmp_path: Path,
) -> None:
    config_path = tmp_path / "config.json"
    config_path.write_text(
        json.dumps(
            {
                "env": {
                    "STRIX_LLM": "openrouter/old-model",
                    "LLM_API_KEY": "sk-keep-me",
                    "LLM_API_BASE": "https://api.example.com",
                }
            }
        ),
        encoding="utf-8",
    )
    apply_config_override(config_path)
    controller = TuiController(args())

    assert await controller.handle("setup.set_model", {"model": "openai/new-model"}) == {
        "model": "openai/new-model"
    }
    saved = json.loads(config_path.read_text(encoding="utf-8"))["env"]
    assert saved == {
        "STRIX_LLM": "openai/new-model",
        "LLM_API_KEY": "sk-keep-me",
        "LLM_API_BASE": "https://api.example.com",
    }
    assert load_settings().llm.model == "openai/new-model"
    snapshot = controller.snapshot()
    assert snapshot["model"] == "openai/new-model"
    assert snapshot["model_options"][0] == "openai/new-model"

    with pytest.raises(ValueError, match="without spaces"):
        await controller.handle("setup.set_model", {"model": "bad model"})

    controller.setup_mode = False
    with pytest.raises(RuntimeError, match="after the scan starts"):
        await controller.handle("setup.set_model", {"model": "openai/late-model"})


@pytest.mark.asyncio
async def test_reset_setup_clears_the_start_screen_after_a_finished_scan() -> None:
    controller = TuiController(args())
    await controller.handle("setup.add_target", {"target": "https://example.com"})
    await controller.handle("setup.set_instruction", {"instruction": "check auth"})
    controller.setup_mode = False
    controller.scan_started = True
    controller.scan_state = "running"
    with pytest.raises(RuntimeError, match="still running"):
        controller.reset_setup()

    controller.scan_state = "completed"
    controller.reset_setup()
    snapshot = controller.snapshot()
    assert snapshot["setup_mode"] is True
    assert snapshot["scan_started"] is False
    assert snapshot["targets"] == []
    assert snapshot["instruction"] == ""


def test_gui_cli_options_parse() -> None:
    defaults = parse_gui_options([])
    assert defaults.host == "127.0.0.1"
    assert defaults.port == 0
    assert defaults.no_open is False
    options = parse_gui_options(["--host", "0.0.0.0", "--port", "8765", "--no-open"])
    assert options.host == "0.0.0.0"
    assert options.port == 8765
    assert options.no_open is True


@pytest.mark.asyncio
async def test_desktop_server_exposes_setup_and_switches_to_the_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _bundle(tmp_path, monkeypatch)
    active: dict[str, Path | None] = {"run_dir": None}
    calls: list[tuple[str, dict[str, object]]] = []

    def setup_command(command: str, payload: dict[str, object]) -> dict[str, object]:
        calls.append((command, payload))
        if command == "setup.add_target" and payload.get("target") == "bad":
            raise ValueError("bad target")
        if command == "setup.start" and payload.get("blocked"):
            raise RuntimeError("Scan is already starting or running")
        return {"echo": command}

    httpd, url, token = serve(
        base_dir=tmp_path / "strix_runs",
        open_browser=False,
        get_run_dir=lambda: active["run_dir"],
        setup_state=lambda: {
            "setup_mode": active["run_dir"] is None,
            "has_run": active["run_dir"] is not None,
        },
        setup_command=setup_command,
        history_unlocked=True,
    )
    try:
        status, _, body = viewer_get(url + "/api/capabilities")
        assert status == 200
        assert json.loads(body) == {"can_steer": False, "can_setup": True}

        # The start screen needs the session capability, like run data.
        assert _get_status(url + "/api/setup") == 403
        cookie = _session_cookie(url, token)
        status, _, body = viewer_get(url + "/api/setup", cookie=cookie)
        assert status == 200
        assert json.loads(body)["setup_mode"] is True

        # Before any scan starts, run data is absent rather than an error state.
        req = urllib.request.Request(url + "/api/run", headers={"Cookie": cookie})  # noqa: S310
        with pytest.raises(urllib.error.HTTPError) as exc_info:
            urllib.request.urlopen(req)  # noqa: S310  # nosec B310
        assert exc_info.value.code == 404
        assert json.loads(exc_info.value.read()) == {"error": "no_run"}

        assert _post(url, "/api/setup/target", {"target": "x"}, cookie=None)[0] == 403
        assert (
            _post(
                url,
                "/api/setup/target",
                {"target": "https://example.com"},
                cookie=cookie,
            )[0]
            == 200
        )
        assert _post(url, "/api/setup/target", {"target": "bad"}, cookie=cookie)[0] == 400
        assert _post(url, "/api/setup/start", {"blocked": True}, cookie=cookie)[0] == 409
        assert _post(url, "/api/setup/unknown", {}, cookie=cookie)[0] == 404
        assert _post(url, "/api/setup/model", {"model": "openai/m"}, cookie=cookie)[0] == 200
        assert _post(url, "/api/setup/new", {}, cookie=cookie)[0] == 200
        assert [name for name, _ in calls] == [
            "setup.add_target",
            "setup.add_target",
            "setup.start",
            "setup.set_model",
            "setup.new",
        ]

        # A scan starts: the same server now serves the live run and history
        # is open to the local session without email verification.
        run_dir = _make_run(tmp_path, "desktop-run", status="running", end_time=None)
        active["run_dir"] = run_dir
        status, _, body = viewer_get(url + "/api/run", cookie=cookie)
        assert status == 200
        assert json.loads(body)["run_name"] == "desktop-run"
        status, _, body = viewer_get(url + "/api/runs", cookie=cookie)
        assert status == 200
        assert json.loads(body)["locked"] is False
        assert [entry["name"] for entry in json.loads(body)["runs"]] == ["desktop-run"]
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_desktop_server_needs_run_dir_or_provider() -> None:
    with pytest.raises(ValueError, match="run_dir or get_run_dir"):
        serve(open_browser=False)


@pytest.mark.asyncio
async def test_set_credentials_persists_key_and_base() -> None:
    controller = TuiController(args())
    result = await controller.handle(
        "setup.set_credentials", {"api_key": "sk-test", "api_base": "https://api.example.com"}
    )
    assert result == {"saved": True}
    assert load_settings().llm.api_key == "sk-test"
    assert load_settings().llm.api_base == "https://api.example.com"
    snapshot = controller.snapshot()
    assert snapshot["has_api_key"] is True
    assert snapshot["api_base"] == "https://api.example.com"
    with pytest.raises(TypeError, match="must be strings"):
        await controller.handle("setup.set_credentials", {"api_key": 5})


def test_presets_round_trip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gui_presets, "_PRESETS_PATH", tmp_path / "presets.json")
    saved = gui_presets.save_preset(" weekly ", [" https://a ", ""], " check auth ", "openai/m")
    assert saved == {
        "name": "weekly",
        "targets": ["https://a"],
        "instruction": "check auth",
        "model": "openai/m",
    }
    assert gui_presets.list_presets() == [saved]
    with pytest.raises(ValueError, match="name is required"):
        gui_presets.save_preset("  ", [], "", "")
    assert gui_presets.delete_preset("weekly") is True
    assert gui_presets.delete_preset("weekly") is False
    assert gui_presets.list_presets() == []


def test_environment_check_reports_missing_docker(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gui_environment, "_cache", None)
    monkeypatch.setattr(gui_environment, "_docker_status", lambda: (False, False, None))
    env = gui_environment.get_environment()
    assert env["ok"] is False
    assert any(issue["id"] == "docker_cli" and issue["blocking"] for issue in env["issues"])


def test_desktop_server_extras(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _bundle(tmp_path, monkeypatch)
    shutdown_calls: list[int] = []
    httpd, url, token = serve(
        base_dir=tmp_path / "strix_runs",
        open_browser=False,
        get_run_dir=lambda: None,
        setup_command=lambda command, _payload: {"ok": command},
        history_unlocked=True,
        shutdown=lambda: shutdown_calls.append(1),
        presets=lambda: {"presets": gui_presets.list_presets()},
        diagnostics=lambda: "diag-text",
        update_info=lambda: {"current": "1.0", "latest": "1.1", "command": "upgrade"},
    )
    try:
        cookie = _session_cookie(url, token)
        status, _, body = viewer_get(url + "/api/update")
        assert status == 200
        assert json.loads(body)["update"]["latest"] == "1.1"
        assert _get_status(url + "/api/presets") == 403
        status, _, body = viewer_get(url + "/api/presets", cookie=cookie)
        assert status == 200
        assert json.loads(body) == {"presets": []}
        req = urllib.request.Request(url + "/api/diagnostics", headers={"Cookie": cookie})  # noqa: S310 - local test server
        with urllib.request.urlopen(req) as resp:  # noqa: S310 - local test server  # nosec B310
            assert resp.read() == b"diag-text"
            assert "strix-diagnostics.txt" in resp.headers.get("Content-Disposition", "")
        run_dir = _make_run(tmp_path, "dl-run", status="completed", end_time="2026-01-01T00:00:00Z")
        (run_dir / "penetration_test_report.md").write_text("# Report", encoding="utf-8")
        req = urllib.request.Request(  # noqa: S310 - local test server
            url + "/api/report/download?run=dl-run&format=md", headers={"Cookie": cookie}
        )
        with urllib.request.urlopen(req) as resp:  # noqa: S310 - local test server  # nosec B310
            assert resp.read() == b"# Report"
            assert "strix-report-dl-run.md" in resp.headers.get("Content-Disposition", "")
        assert _post(url, "/api/setup/queue", {"targets": ["x"]}, cookie=cookie)[0] == 200
        assert _post(url, "/api/shutdown", {}, cookie=None)[0] == 403
        assert _post(url, "/api/shutdown", {}, cookie=cookie)[0] == 200
        assert shutdown_calls == [1]
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_tray_icon_start_is_optional(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gui_tray.sys, "platform", "linux")
    icon = gui_tray.TrayIcon(
        title="Strix",
        open_window=lambda: None,
        stop_scan=lambda: None,
        quit_app=lambda: None,
    )
    assert icon.start() is False
    icon.stop()


def test_tray_icon_menu_actions(monkeypatch: pytest.MonkeyPatch) -> None:
    events: list[str] = []
    running = [False]

    class FakeMenuItem:
        def __init__(
            self,
            text: str,
            action: object,
            default: bool = False,
            enabled: object = True,
        ) -> None:
            self.text = text
            self.action = action
            self.default = default
            self.enabled = enabled

    class FakeMenu:
        def __init__(self, *items: FakeMenuItem) -> None:
            self.items = {item.text: item for item in items}

    class FakeIcon:
        instance: FakeIcon | None = None

        def __init__(self, name: str, image: object, title: str, menu: FakeMenu) -> None:
            self.name = name
            self.image = image
            self.title = title
            self.menu = menu
            self.stopped = False
            FakeIcon.instance = self

        def run(self) -> None:
            return None

        def stop(self) -> None:
            self.stopped = True

    fake = types.ModuleType("pystray")
    fake.MenuItem = FakeMenuItem
    fake.Menu = FakeMenu
    fake.Icon = FakeIcon
    monkeypatch.setitem(sys.modules, "pystray", fake)
    monkeypatch.setattr(gui_tray.sys, "platform", "win32")
    icon = gui_tray.TrayIcon(
        title="Strix",
        open_window=lambda: events.append("open"),
        stop_scan=lambda: events.append("stop"),
        quit_app=lambda: events.append("quit"),
        is_scan_running=lambda: running[0],
    )
    assert icon.start() is True
    fake_icon = FakeIcon.instance
    assert fake_icon is not None
    menu = fake_icon.menu.items
    assert menu["Open Strix"].default is True
    assert menu["Stop scan"].enabled(None) is False
    running[0] = True
    assert menu["Stop scan"].enabled(None) is True
    menu["Open Strix"].action()
    menu["Stop scan"].action()
    menu["Quit"].action()
    assert events == ["open", "stop", "quit"]
    icon.stop()
    assert fake_icon.stopped is True
