"""`strix gui [--host HOST] [--port PORT] [--no-open]` command."""

from __future__ import annotations

import argparse
from typing import TYPE_CHECKING

from strix.interface.gui.runtime import GuiRuntime


if TYPE_CHECKING:
    from argparse import Namespace


def parse_gui_options(argv: list[str] | None = None) -> Namespace:
    """Parse the options that belong to ``strix gui`` itself."""
    parser = argparse.ArgumentParser(
        prog="strix gui",
        description=(
            "Open the local Strix web UI: start a new scan (target, instruction, model), "
            "follow a live scan, steer it, and browse past runs, without a terminal UI."
        ),
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Host to bind to (default: 127.0.0.1; use 0.0.0.0 for all IPv4 interfaces).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=0,
        help="Port to serve on (default: an available ephemeral port).",
    )
    parser.add_argument(
        "--no-open",
        action="store_true",
        help="Do not open the browser automatically.",
    )
    return parser.parse_args(argv)


async def run_gui(args: Namespace) -> None:
    """Run the desktop web UI until the process is stopped."""
    options = args.gui
    runtime = GuiRuntime(
        args,
        host=options.host,
        port=options.port,
        open_browser=not options.no_open,
    )
    await runtime.run()


__all__ = ["parse_gui_options", "run_gui"]
