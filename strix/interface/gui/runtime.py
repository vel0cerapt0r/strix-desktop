"""Run Strix behind the local web UI: setup, scan, and viewer in one process.

This reuses the terminal UI's runtime (scan orchestration, live view, approval
handling) and the TUI controller (setup commands). Instead of launching the Go
TUI sidecar, it starts the viewer HTTP server in desktop mode: the start
screen reads ``/api/setup`` and posts ``setup.*`` commands, and once the scan
starts the same server serves the live run.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import platform
import shutil
import signal
import subprocess
import sys
import webbrowser
from pathlib import Path
from typing import TYPE_CHECKING, Any

from rich.console import Console

from strix.config import load_settings
from strix.core.agents import AgentCoordinator
from strix.core.paths import runs_base_dir
from strix.interface.gui import presets as gui_presets
from strix.interface.gui.environment import get_environment
from strix.interface.gui.instance import claim_instance, release_instance, running_instance
from strix.interface.gui.tray import TrayIcon
from strix.interface.tui.backend.live_view import TuiLiveView
from strix.interface.tui.runtime import GoTuiRuntime
from strix.interface.update_check import (
    get_available_update,
    get_upgrade_command,
    get_version,
    is_binary_install,
)
from strix.interface.viewer.server import authorized_url, bundle_is_built, resolve_run_dir, serve
from strix.interface.viewer.transcript import read_run_summary
from strix.report.state import set_global_report_state


if TYPE_CHECKING:
    import argparse

logger = logging.getLogger(__name__)

# A start command runs model preflight and run preparation; allow for a slow
# provider handshake without hanging the browser request forever.
_COMMAND_TIMEOUT = 180.0
_STOP_TIMEOUT = 20.0
_LOG_PATH = Path.home() / ".strix" / "gui.log"


class GuiRuntime(GoTuiRuntime):
    """Serve the viewer SPA with a start screen; drive it over HTTP."""

    def __init__(
        self,
        args: argparse.Namespace,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
        open_browser: bool = True,
    ) -> None:
        super().__init__(args)
        self.host = host
        self.port = port
        self.open_browser = open_browser
        self._httpd: Any = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop_event = asyncio.Event()
        self._url: str | None = None
        self._queue: dict[str, Any] | None = None
        self._log_handler: logging.FileHandler | None = None
        self._tray: TrayIcon | None = None

    # ------------------------------------------------------------------
    # Data handed to the viewer server
    # ------------------------------------------------------------------

    def _current_run_dir(self) -> Path | None:
        report_state = self.report_state
        if report_state is None:
            return None
        run_dir = report_state.get_run_dir()
        return run_dir if run_dir.is_dir() else None

    def _setup_state(self) -> dict[str, Any]:
        snapshot = self.controller.snapshot()
        run_dir = self._current_run_dir()
        task = self.scan_task
        return {
            **snapshot,
            "has_run": run_dir is not None,
            "active_run_id": run_dir.name if run_dir is not None else None,
            "scan_running": task is not None and not task.done(),
            "queue": dict(self._queue) if self._queue is not None else None,
            "environment": get_environment(),
        }

    def _update_info(self) -> dict[str, Any] | None:
        try:
            latest = get_available_update(respect_skip=False)
        except Exception:  # noqa: BLE001 - an update notice is optional
            return None
        if not latest:
            return None
        return {"current": get_version(), "latest": latest, "command": get_upgrade_command()}

    def _diagnostics(self) -> str:
        lines = [
            f"Strix {get_version()}",
            f"Python {platform.python_version()}",
            f"Platform {platform.platform()}",
            f"Working dir {Path.cwd()}",
            f"Update {self._update_info()}",
            f"Environment {get_environment()}",
            f"Queue {self._queue}",
            "",
            "--- log tail ---",
        ]
        try:
            lines.append(_LOG_PATH.read_text(encoding="utf-8", errors="replace")[-20000:])
        except OSError:
            lines.append("(no log file)")
        return "\n".join(lines)

    # ------------------------------------------------------------------
    # Setup commands
    # ------------------------------------------------------------------

    def _run_on_loop(self, coro: Any) -> dict[str, Any]:
        loop = self._loop
        if loop is None or loop.is_closed():
            coro.close()
            raise RuntimeError("Server is not ready")
        future = asyncio.run_coroutine_threadsafe(coro, loop)
        try:
            return future.result(timeout=_COMMAND_TIMEOUT)
        except TimeoutError as exc:
            # Stop the pending command instead of letting it act later.
            future.cancel()
            raise RuntimeError(
                f"The command did not finish within {int(_COMMAND_TIMEOUT)} seconds"
            ) from exc

    def _setup_command(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
        # Runs on the HTTP handler thread; Docker work may block here without
        # stalling the scan loop.
        if command in {"setup.start", "setup.confirm_mount"}:
            self._ensure_docker_ready()
        if command == "setup.pick_folder":
            return self._pick_folder()
        return self._run_on_loop(self._setup_command_async(command, payload))

    async def _setup_command_async(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
        handlers = {
            "setup.new": self._new_scan,
            "setup.set_credentials": self._set_credentials,
            "setup.stop": self._stop_scan,
            "setup.repeat": self._repeat_scan,
            "setup.save_preset": self._save_preset,
            "setup.apply_preset": self._apply_preset,
            "setup.delete_preset": self._delete_preset,
            "setup.queue": self._enqueue,
        }
        handler = handlers.get(command)
        if handler is not None:
            return await handler(payload)
        result = await self.controller.handle(command, payload)
        if command == "setup.set_model":
            # The previous verification belongs to the old model.
            self.refresh_model_preflight()
        return result

    async def _set_credentials(self, payload: dict[str, Any]) -> dict[str, Any]:
        result = await self.controller.handle("setup.set_credentials", payload)
        self.refresh_model_preflight()
        return result

    async def _new_scan(self) -> dict[str, Any]:
        """Return to the start screen after a finished scan."""
        scan_task = self.scan_task
        if scan_task is not None and not scan_task.done():
            raise RuntimeError("A scan is still running")
        if self.controller.pending_workspace_mount is not None:
            raise RuntimeError("Confirm the working-directory mount first")
        self.controller.reset_setup()
        self.scan_task = None
        self.scan_error = None
        self.report_state = None
        set_global_report_state(None)
        self.live_view = TuiLiveView()
        self.coordinator = AgentCoordinator()
        self.controller.live_view = self.live_view
        self.controller.coordinator = self.coordinator
        self.controller.report_state = None
        self.controller.scan_loop = asyncio.get_running_loop()
        self.model_verified = False
        self._verified_model = None
        self._last_sync_fingerprint = ""
        self._error_noted_agents.clear()
        # Drop the finished run's state from the CLI args, so the next
        # prepare_run mints a new run name instead of reusing it.
        self.args.run_name = None
        self.args.target = None
        self.args.target_list = []
        self.args.targets_info = []
        self.args.local_sources = []
        self.args.instruction = None
        self.args.user_instruction = None
        self.args.workspace_mount = None
        self.args.workspace_subdir = None
        self.args.diff_scope = {"active": False}
        self.refresh_model_preflight()
        self.controller.notify_changed()
        return {"reset": True}

    async def _stop_scan(self) -> dict[str, Any]:
        task = self.scan_task
        if task is None or task.done():
            raise RuntimeError("No scan is running")
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            try:
                # A scan that ignores cancellation must not block the stop request.
                await asyncio.wait_for(task, timeout=_STOP_TIMEOUT)
            except TimeoutError:
                logger.warning("Scan task did not stop within %s seconds", int(_STOP_TIMEOUT))
        if self.report_state is not None:
            with contextlib.suppress(Exception):
                self.report_state.cleanup(status="stopped")
        self.controller.scan_state = "stopped"
        self.controller.notify_changed()
        return {"stopped": True}

    async def _repeat_scan(self, payload: dict[str, Any]) -> dict[str, Any]:
        name = payload.get("run")
        if not isinstance(name, str) or not name.strip():
            raise ValueError("Run name is required")
        run_dir = resolve_run_dir(runs_base_dir(), name.strip(), None)
        if run_dir is None:
            raise ValueError("Unknown run")
        record = read_run_summary(run_dir)
        targets = [
            entry["original"]
            for entry in record.get("targets_info") or []
            if isinstance(entry, dict)
            and isinstance(entry.get("original"), str)
            and entry["original"]
        ]
        instruction = str(record.get("instruction") or "")
        await self._new_scan()
        for target in targets:
            await self.controller.handle("setup.add_target", {"target": target})
        if instruction:
            await self.controller.handle("setup.set_instruction", {"instruction": instruction})
        return {"targets": targets, "instruction": instruction}

    async def _save_preset(self, payload: dict[str, Any]) -> dict[str, Any]:
        name = payload.get("name")
        instruction = payload.get("instruction", "")
        model = payload.get("model", "")
        targets = payload.get("targets", [])
        if not isinstance(name, str):
            raise TypeError("Preset name is required")
        if not isinstance(instruction, str) or not isinstance(model, str):
            raise TypeError("instruction and model must be strings")
        if not isinstance(targets, list) or not all(isinstance(t, str) for t in targets):
            raise TypeError("targets must be a list of strings")
        return gui_presets.save_preset(name, targets, instruction, model)

    async def _delete_preset(self, payload: dict[str, Any]) -> dict[str, Any]:
        name = payload.get("name")
        if not isinstance(name, str) or not name.strip():
            raise ValueError("Preset name is required")
        return {"deleted": gui_presets.delete_preset(name.strip())}

    async def _apply_preset(self, payload: dict[str, Any]) -> dict[str, Any]:
        name = payload.get("name")
        if not isinstance(name, str) or not name.strip():
            raise ValueError("Preset name is required")
        preset = next(
            (p for p in gui_presets.list_presets() if p["name"] == name.strip()),
            None,
        )
        if preset is None:
            raise ValueError("Unknown preset")
        await self._new_scan()
        for target in preset["targets"]:
            await self.controller.handle("setup.add_target", {"target": target})
        if preset["instruction"]:
            await self.controller.handle(
                "setup.set_instruction", {"instruction": preset["instruction"]}
            )
        if preset["model"]:
            current = (load_settings().llm.model or "").strip()
            if preset["model"] != current:
                await self.controller.handle("setup.set_model", {"model": preset["model"]})
                self.refresh_model_preflight()
        return {"preset": preset}

    async def _enqueue(self, payload: dict[str, Any]) -> dict[str, Any]:
        targets = payload.get("targets", [])
        instruction = payload.get("instruction", "")
        model = payload.get("model", "")
        if not isinstance(targets, list) or not all(isinstance(t, str) for t in targets):
            raise TypeError("targets must be a list of strings")
        if not isinstance(instruction, str) or not isinstance(model, str):
            raise TypeError("instruction and model must be strings")
        clean_targets = [target.strip() for target in targets if target.strip()]
        clean_instruction = instruction.strip()
        clean_model = model.strip()
        if not clean_targets:
            raise ValueError("Queued scans need a target")
        if not clean_model:
            raise ValueError("Enter a model name.")
        task = self.scan_task
        if task is None or task.done():
            raise RuntimeError("No scan is running; start the scan now.")
        self._queue = {
            "targets": clean_targets,
            "instruction": clean_instruction,
            "model": clean_model,
        }
        self.controller.notify_changed()
        return {"queued": True, "targets": clean_targets, "instruction": clean_instruction}

    async def _queue_worker(self) -> None:
        while True:
            await asyncio.sleep(1.0)
            job = self._queue
            if job is None:
                continue
            task = self.scan_task
            if task is not None and not task.done():
                continue
            if self.controller.setup_mode or self.controller.pending_workspace_mount is not None:
                continue
            self._queue = None
            try:
                await asyncio.to_thread(self._ensure_docker_ready)
                await self._new_scan()
                for target in job["targets"]:
                    await self.controller.handle("setup.add_target", {"target": target})
                if job["instruction"]:
                    await self.controller.handle(
                        "setup.set_instruction", {"instruction": job["instruction"]}
                    )
                current = (load_settings().llm.model or "").strip()
                if job["model"] and job["model"] != current:
                    await self.controller.handle("setup.set_model", {"model": job["model"]})
                self.refresh_model_preflight()
                await self.controller.handle("setup.start", {"mount_working_dir": False})
            except Exception as exc:
                logger.exception("Queued scan failed to start")
                self.controller.add_message(f"Queued scan failed to start: {exc}", "error")

    def _pick_folder(self) -> dict[str, Any]:
        """Open the OS folder picker; return the chosen path or an empty string."""
        if sys.platform == "win32":
            script = (
                "Add-Type -AssemblyName System.Windows.Forms; "
                "$d = New-Object System.Windows.Forms.FolderBrowserDialog; "
                "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }"
            )
            command = ["powershell", "-NoProfile", "-STA", "-Command", script]
        elif sys.platform == "darwin":
            command = [
                "osascript",
                "-e",
                'POSIX path of (choose folder with prompt "Choose a folder")',
            ]
        else:
            command = ["zenity", "--file-selection", "--directory"]
        try:
            result = subprocess.run(  # noqa: S603
                command,
                capture_output=True,
                text=True,
                timeout=300,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return {"path": ""}
        path = result.stdout.strip() if result.returncode == 0 else ""
        if sys.platform == "darwin":
            path = path.rstrip("/")
        return {"path": path}

    # ------------------------------------------------------------------
    # Docker readiness
    # ------------------------------------------------------------------

    def _ensure_docker_ready(self) -> None:
        if shutil.which("docker") is None:
            raise RuntimeError(
                "Docker CLI was not found. Install Docker Desktop and restart Strix."
            )
        from strix.interface.utils import image_exists  # noqa: PLC0415
        from strix.runtime.docker_connection import connect_docker  # noqa: PLC0415

        try:
            client = connect_docker()
            client.ping()
        except Exception as exc:
            raise RuntimeError(
                "Cannot connect to Docker. Start Docker Desktop and try again."
            ) from exc
        image = str(load_settings().runtime.image or "strix-sandbox:latest")
        try:
            if image_exists(client, image):
                return
            logger.info("Pulling Docker image %s", image)
            for _ in client.api.pull(image, stream=True, decode=True):
                pass
        except Exception as exc:
            raise RuntimeError(f"Could not pull Docker image {image}: {exc}") from exc

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    def _install_stop_handlers(self) -> None:
        loop = asyncio.get_running_loop()
        installed = False
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, self._stop_event.set)
                installed = True
            except (NotImplementedError, RuntimeError, ValueError, OSError):
                continue
        if installed:
            return

        def handler(_signum: int, _frame: Any) -> None:
            loop.call_soon_threadsafe(self._stop_event.set)

        for sig in (signal.SIGINT, signal.SIGTERM):
            with contextlib.suppress(ValueError, OSError):
                signal.signal(sig, handler)

    def _shutdown(self) -> None:
        loop = self._loop
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(self._stop_event.set)

    def _is_scan_running(self) -> bool:
        task = self.scan_task
        return task is not None and not task.done()

    def _open_window(self) -> None:
        url = self._url
        if url:
            webbrowser.open(url)

    def _stop_scan_from_tray(self) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        future = asyncio.run_coroutine_threadsafe(self._stop_scan_from_ui(), loop)

        def _done(done: Any) -> None:
            with contextlib.suppress(Exception):
                done.result()

        future.add_done_callback(_done)

    async def _stop_scan_from_ui(self) -> None:
        with contextlib.suppress(RuntimeError):
            await self._stop_scan()

    def _start_tray(self) -> None:
        if sys.platform != "win32" or self._tray is not None:
            return
        tray = TrayIcon(
            title="Strix",
            open_window=self._open_window,
            stop_scan=self._stop_scan_from_tray,
            quit_app=self._shutdown,
            is_scan_running=self._is_scan_running,
        )
        if tray.start():
            self._tray = tray

    def _stop_tray(self) -> None:
        tray = self._tray
        if tray is not None:
            self._tray = None
            tray.stop()

    def _hide_console(self) -> None:
        """Hide the console window of the Windows binary; the UI is in the browser."""
        if sys.platform != "win32" or not is_binary_install():
            return
        if os.environ.get("STRIX_GUI_SHOW_CONSOLE"):
            return
        with contextlib.suppress(Exception):
            import ctypes  # noqa: PLC0415

            window = ctypes.windll.kernel32.GetConsoleWindow()
            if window:
                ctypes.windll.user32.ShowWindow(window, 0)

    def _attach_log_file(self) -> None:
        with contextlib.suppress(OSError):
            _LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
            handler = logging.FileHandler(_LOG_PATH, encoding="utf-8")
            handler.setLevel(logging.INFO)
            handler.setFormatter(
                logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
            )
            logging.getLogger().addHandler(handler)
            self._log_handler = handler

    def _detach_log_file(self) -> None:
        handler = self._log_handler
        if handler is not None:
            with contextlib.suppress(Exception):
                logging.getLogger().removeHandler(handler)
                handler.close()
            self._log_handler = None

    async def run(self) -> None:
        if not bundle_is_built():
            raise RuntimeError(
                "Viewer UI is not built. Build it with: "
                "cd strix/interface/viewer/frontend && npm ci && npm run build"
            )
        existing = running_instance()
        if existing is not None:
            Console().print(f"Strix is already running: {existing}")
            if self.open_browser:
                with contextlib.suppress(Exception):
                    webbrowser.open(existing)
            return
        self._hide_console()
        self._attach_log_file()
        self._loop = asyncio.get_running_loop()
        self.controller.set_runtime(scan_loop=self._loop)
        prepare_task = self._start_preparation()
        sync_task = asyncio.create_task(self.sync_state())
        queue_task = asyncio.create_task(self._queue_worker())
        try:
            httpd, url, token = serve(
                base_dir=runs_base_dir(),
                host=self.host,
                port=self.port,
                open_browser=self.open_browser,
                steer_handler=self.controller.viewer_steer,
                approval_state=self.controller.viewer_approval_state,
                approval_decide=self.controller.viewer_approval_decide,
                get_run_dir=self._current_run_dir,
                setup_state=self._setup_state,
                setup_command=self._setup_command,
                history_unlocked=True,
                shutdown=self._shutdown,
                presets=lambda: {"presets": gui_presets.list_presets()},
                diagnostics=self._diagnostics,
                update_info=self._update_info,
            )
            self._httpd = httpd
            self._url = authorized_url(url, token)
            claim_instance(self._url)
            self.controller.viewer_url = self._url
            self.controller.viewer_status = "running"
            self.controller.notify_changed()
            logger.info("Strix web UI: %s", self._url)
            Console().print(f"Strix web UI: {self._url}", soft_wrap=True)
            self._install_stop_handlers()
            self._start_tray()
            await self._stop_event.wait()
        finally:
            self._stop_tray()
            if self._httpd is not None:
                with contextlib.suppress(Exception):
                    self._httpd.shutdown()
                    self._httpd.server_close()
                self._httpd = None
            tasks = [task for task in (prepare_task, sync_task, queue_task) if task is not None]
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            release_instance(self._url)
            self._detach_log_file()
            await self.quit()


__all__ = ["GuiRuntime"]
