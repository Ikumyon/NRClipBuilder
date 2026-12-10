import sys
import argparse
import logging
from pathlib import Path
from tempfile import TemporaryDirectory

from . import __version__


def main():
    parser = argparse.ArgumentParser(description="NRClipBuilder")
    parser.add_argument("--version", action="version", version=f"NRClipBuilder {__version__}")
    parser.add_argument("--verify-startup", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("paths", nargs="*")
    args = parser.parse_args()
    from . import _native
    monitor_startup, supervised_result = _native.supervise_startup()
    if supervised_result is not None:
        return supervised_result
    _native.initialize()
    if args.verify_startup:
        with TemporaryDirectory(prefix="nrclip-startup-") as directory:
            return run_application(args.paths, monitor_startup, directory)
    return run_application(args.paths, monitor_startup)


def run_application(paths, monitor_startup, verification_directory=None):
    from . import _native
    from PySide6.QtCore import QTimer
    from PySide6.QtWebEngineCore import QWebEnginePage
    from PySide6.QtWidgets import QApplication

    from .ui.window import MainWindow
    from .ui.icons import application_icon

    app = QApplication(sys.argv)
    app.setApplicationName("NRClipBuilder")
    app.setApplicationVersion(__version__)
    app.setOrganizationName("NRClipBuilder")
    app.setWindowIcon(application_icon())
    if sys.platform == "linux" and getattr(sys, "frozen", False):
        from .desktop_entry import DESKTOP_ID, register_desktop_entry
        from .ui.localisation import resource

        app.setDesktopFileName(DESKTOP_ID)
        try:
            register_desktop_entry(Path(sys.executable), Path(str(resource("assets/nrclipbuilder.png"))))
        except OSError as error:
            logging.getLogger(__name__).warning("Could not register the application launcher: %s", error)
    service = None
    if verification_directory is not None:
        from .services import ApplicationService
        from .storage import SessionRepository

        service = ApplicationService(repository=SessionRepository(verification_directory))
    window = MainWindow(service)
    window.setWindowIcon(app.windowIcon())
    startup_complete = False

    def startup_ready():
        nonlocal startup_complete
        if startup_complete:
            return
        _native.startup_ready()
        startup_complete = True
        if verification_directory is not None:
            app.exit(0)

    def map_event(event):
        if event["type"] == "ready":
            # Let the first frames paint before declaring graphics startup healthy.
            QTimer.singleShot(1000, startup_ready)

    def renderer_terminated(status, _exit_code):
        if not startup_complete and status != QWebEnginePage.RenderProcessTerminationStatus.NormalTerminationStatus:
            app.exit(_native.GRAPHICS_STARTUP_FAILURE)

    if monitor_startup or verification_directory is not None:
        window.map.event.connect(map_event)
        window.map.map_page.renderProcessTerminated.connect(renderer_terminated)
        if window.map.map_ready:
            QTimer.singleShot(1000, startup_ready)
    if verification_directory is not None:
        QTimer.singleShot(30000, lambda: app.exit(_native.GRAPHICS_STARTUP_FAILURE))
    if paths:
        window.service.ready.connect(lambda: window.service.open_paths(paths))
    window.show()
    result = app.exec()
    window.service.jobs.pool.waitForDone(40000)
    return result
