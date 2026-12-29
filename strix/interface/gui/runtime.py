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
import signal
from typing import TYPE_CHECKING, Any

from rich.console import Console

from strix.core.agents import AgentCoordinator
from strix.core.paths import runs_base_dir
from strix.interface.tui.backend.live_view import TuiLiveView
from strix.interface.tui.runtime import GoTuiRuntime
from strix.interface.viewer.server import authorized_url, bundle_is_built, serve
from strix.report.state import set_global_report_state


if TYPE_CHECKING:
    import argparse
    from pathlib import Path

logger = logging.getLogger(__name__)

# A start command runs model preflight and run preparation; allow for a slow
# provider handshake without hanging the browser request forever.
_COMMAND_TIMEOUT = 180.0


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
        return {
            **snapshot,
            "has_run": run_dir is not None,
            "run_name": run_dir.name if run_dir is not None else None,
        }

    def _run_on_loop(self, coro: Any, *, timeout: float = _COMMAND_TIMEOUT) -> dict[str, Any]:
        loop = self._loop
        if loop is None or loop.is_closed():
            raise RuntimeError("Server is not ready")
        future = asyncio.run_coroutine_threadsafe(coro, loop)
        return future.result(timeout=timeout)

    def _setup_command(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._run_on_loop(self._setup_command_async(command, payload))

    async def _setup_command_async(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
        if command == "setup.new":
            return await self._new_scan()
        result = await self.controller.handle(command, payload)
        if command == "setup.set_model":
            # The previous verification belongs to the old model.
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

    async def run(self) -> None:
        if not bundle_is_built():
            raise RuntimeError(
                "Viewer UI is not built. Build it with: "
                "cd strix/interface/viewer/frontend && npm ci && npm run build"
            )
        self._loop = asyncio.get_running_loop()
        self.controller.set_runtime(scan_loop=self._loop)
        prepare_task = self._start_preparation()
        sync_task = asyncio.create_task(self.sync_state())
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
            )
            self._httpd = httpd
            self._url = authorized_url(url, token)
            self.controller.viewer_url = self._url
            self.controller.viewer_status = "running"
            self.controller.notify_changed()
            logger.info("Strix web UI: %s", self._url)
            Console().print(f"Strix web UI: {self._url}", soft_wrap=True)
            self._install_stop_handlers()
            await self._stop_event.wait()
        finally:
            if self._httpd is not None:
                with contextlib.suppress(Exception):
                    self._httpd.shutdown()
                    self._httpd.server_close()
                self._httpd = None
            tasks = [task for task in (prepare_task, sync_task) if task is not None]
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await self.quit()


__all__ = ["GuiRuntime"]
