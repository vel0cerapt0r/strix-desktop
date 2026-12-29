"""Optional Windows tray icon for the desktop web UI.

Uses ``pystray`` (and Pillow, already required by reportlab when it is
installed).  When the package or the platform is missing, ``TrayIcon.start``
returns ``False`` and the desktop UI keeps working without a tray icon.
"""

from __future__ import annotations

import logging
import sys
import threading
from typing import TYPE_CHECKING


if TYPE_CHECKING:
    from collections.abc import Callable

logger = logging.getLogger(__name__)


def tray_available() -> bool:
    """Return True when the tray icon can be shown on this platform."""
    if sys.platform != "win32":
        return False
    try:
        import pystray  # noqa: F401, PLC0415
        from PIL import Image, ImageDraw  # noqa: F401, PLC0415
    except Exception:  # noqa: BLE001 - the tray is optional
        return False
    return True


def _build_image() -> object:
    from PIL import Image, ImageDraw  # noqa: PLC0415

    image = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.ellipse((2, 2, 62, 62), fill=(17, 24, 39, 255), outline=(34, 197, 94, 255), width=4)
    draw.text((32, 32), "S", fill=(255, 255, 255, 255), anchor="mm")
    return image


class TrayIcon:
    """Windows notification-area icon with open, stop-scan, and quit actions."""

    def __init__(
        self,
        *,
        title: str,
        open_window: Callable[[], None],
        stop_scan: Callable[[], None],
        quit_app: Callable[[], None],
        is_scan_running: Callable[[], bool] | None = None,
    ) -> None:
        self.title = title
        self._open_window = open_window
        self._stop_scan = stop_scan
        self._quit_app = quit_app
        self._is_scan_running = is_scan_running or (lambda: False)
        self._icon: object | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> bool:
        if not tray_available():
            logger.info("Tray icon is not available; continuing without it")
            return False
        try:
            import pystray  # noqa: PLC0415

            menu = pystray.Menu(
                pystray.MenuItem("Open Strix", self._on_open, default=True),
                pystray.MenuItem(
                    "Stop scan",
                    self._on_stop,
                    enabled=lambda _item: bool(self._is_scan_running()),
                ),
                pystray.MenuItem("Quit", self._on_quit),
            )
            self._icon = pystray.Icon("strix", _build_image(), self.title, menu)
            self._thread = threading.Thread(
                target=self._run,
                name="strix-tray",
                daemon=True,
            )
            self._thread.start()
        except Exception:
            logger.exception("Could not start the tray icon")
            self._icon = None
            return False
        return True

    def _run(self) -> None:
        icon = self._icon
        if icon is None:
            return
        try:
            icon.run()
        except Exception:
            logger.exception("Tray icon stopped with an error")

    def _on_open(self, _icon: object = None, _item: object = None) -> None:
        try:
            self._open_window()
        except Exception:
            logger.exception("Tray open action failed")

    def _on_stop(self, _icon: object = None, _item: object = None) -> None:
        try:
            self._stop_scan()
        except Exception:
            logger.exception("Tray stop-scan action failed")

    def _on_quit(self, _icon: object = None, _item: object = None) -> None:
        try:
            self._quit_app()
        except Exception:
            logger.exception("Tray quit action failed")

    def stop(self) -> None:
        icon = self._icon
        if icon is None:
            return
        self._icon = None
        try:
            icon.stop()
        except Exception:
            logger.exception("Could not stop the tray icon")


__all__ = ["TrayIcon", "tray_available"]
