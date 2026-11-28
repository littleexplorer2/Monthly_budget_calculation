"""Command-line options and startup for the local Web service."""

from __future__ import annotations

import argparse
import logging
import socket
import sys
import threading
import webbrowser
from application import api as app_api
from application import config as app_config
from application import defaults as app_defaults
from application import lifecycle as app_lifecycle
from application import rates as app_rates
from application import state as app_state


def _ensure_console_utf8() -> None:
    """Configure UTF-8 console output, including user-supplied names and paths."""
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:  # noqa: BLE001 - the service can run with the existing console encoding.
                pass


def _assert_port_available(host: str, port: int) -> None:
    """Check the listener before reporting success or opening the browser."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as probe:
        try:
            probe.bind((host, port))
        except OSError as exc:
            raise RuntimeError(
                f"Could not listen on {host}:{port}. The port may already be in use. Stop the earlier server or use --port."
            ) from exc


def _assert_loopback_host(host: str) -> None:
    candidate = str(host).strip().lower()
    if candidate in app_config.LOOPBACK_HOSTS:
        return
    raise RuntimeError("Monthly Budget only listens on loopback addresses (127.0.0.1, ::1, or localhost)")



def main() -> None:
    _ensure_console_utf8()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    parser = argparse.ArgumentParser(description="Monthly Budget, a local multicurrency budget app")
    parser.add_argument("--host", default="127.0.0.1", help="Listen address (defaults to this computer only)")
    parser.add_argument("--port", type=int, default=8123, help="Listen port (default 8123)")
    parser.add_argument("--open", dest="open_browser", action="store_true", default=True,
                        help="Open the app in a browser after startup (enabled by default)")
    parser.add_argument("--no-open", dest="open_browser", action="store_false",
                        help="Skip opening a browser after startup")
    parser.add_argument("--no-autoshutdown", action="store_true",
                        help="Keep the server running after browser tabs close. Press Ctrl+C to stop it.")
    parser.add_argument("--autoshutdown-grace", type=float, default=2.0,
                        help="Seconds to wait for the last tab to reconnect after closing (default 2)")
    args = parser.parse_args()

    try:
        args.host = args.host.strip().lower()
        if args.host == "[::1]":
            args.host = "::1"
        _assert_loopback_host(args.host)
        if not 1 <= args.port <= 65535:
            raise RuntimeError("The port must be an integer from 1 to 65535")
        _assert_port_available(args.host, args.port)
    except RuntimeError as exc:
        parser.exit(3, f"Error: {exc}\n")

    app_lifecycle.configure(auto_shutdown=not args.no_autoshutdown, grace=args.autoshutdown_grace)
    host = f"[{args.host}]" if ":" in args.host else args.host
    url = f"http://{host}:{args.port}/"
    browser_timer = None

    def ready(migration):
        nonlocal browser_timer
        _print_startup(args, url, migration)
        if args.open_browser:
            browser_timer = threading.Timer(1.2, webbrowser.open, args=(url,))
            browser_timer.daemon = True
            browser_timer.start()

    import uvicorn
    app_api.app.state.on_ready = ready
    try:
        uvicorn.run(app_api.app, host=args.host, port=args.port, log_level="info")
    finally:
        del app_api.app.state.on_ready
        if browser_timer is not None:
            browser_timer.cancel()


def _print_startup(args, url, migration):
    print("=" * 60)
    print("Monthly Budget is running")
    print(f"Open {url}")
    if app_defaults.defaults_are_customized():
        print("Using saved budget standards from data/defaults.json")
    else:
        print("Using built-in budget standards from core/standards/builtin.py")
    if app_defaults.defaults_load_error():
        print(f"Warning: {app_defaults.defaults_load_error()}")
    months, month_errors = app_state.scan_months()
    global_state = app_state.load_global()
    itin_months = [
        month for month, document in months.items()
        if any(document.get("itinerary", {}).values())
    ]
    if migration.get("migrated"):
        print(f"Migrated state from v1 to v2 ({migration.get('months', 0)} months)")
        print(f"Migration report at {migration.get('report')}")
    print(f"Monthly data in data/months/ ({len(months)} months, {len(itin_months)} with itineraries)")
    if month_errors:
        print(f"Warning: Isolated {len(month_errors)} corrupt month files. Review the latest complete backup before restoring.")
        for filename, message in sorted(month_errors.items()):
            print(f"  - {filename}: {message}")
    print(f"Global state in data/global.json (revision {global_state['revision']})")
    print(f"Exchange rate cache in data/rates/ ({len(app_rates.list_rate_months())} months)")
    print(f"Shutdown backups in {app_config.BACKUP_DIR}. Only the latest complete backup is kept after transactions finish.")
    if not itin_months:
        print("To add an itinerary, confirm a new month on the Budget page.")
    if args.open_browser:
        print("Opening the browser")
    if app_lifecycle.settings()["enabled"]:
        if app_lifecycle.settings()["grace"] > app_lifecycle.SHUTDOWN_FLUSH_SECONDS:
            print(f"After the last tab closes, the server stops and releases the port in about {app_lifecycle.settings()['grace']:g} seconds.")
        else:
            print("After the last tab closes, the server saves data, stops, and releases the port.")
        print(f"If the browser misses the close event, the server stops after about {app_lifecycle.TAB_LEASE_SECONDS:g} seconds without a heartbeat.")
    else:
        print("Automatic shutdown is disabled (--no-autoshutdown).")
    print("Press Ctrl+C to stop the server.")
    print("=" * 60)
