"""命令行启动参数与本机服务启动。"""

from __future__ import annotations

import argparse
import logging
import socket
import sys
import threading
import webbrowser

from application import (
    api as app_api,
    config as app_config,
    defaults as app_defaults,
    lifecycle as app_lifecycle,
    rates as app_rates,
    state as app_state,
)


def _assert_port_available(host: str, port: int) -> None:
    with socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind((host, port))
        except OSError as exc:
            raise RuntimeError(f"无法监听 {host}:{port}；端口可能已被占用，请关闭旧服务或使用 --port。") from exc


def _assert_loopback_host(host: str) -> None:
    if str(host).strip().lower() not in app_config.LOOPBACK_HOSTS:
        raise RuntimeError("本工具只允许监听回环地址（127.0.0.1、::1 或 localhost）")


def _ensure_console_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:  # noqa: BLE001
                pass


def main() -> None:
    _ensure_console_utf8()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    parser = argparse.ArgumentParser(description="多币种旅行预算计算器 Web 版")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8123)
    parser.add_argument("--open", dest="open_browser", action="store_true", default=True)
    parser.add_argument("--no-open", dest="open_browser", action="store_false")
    parser.add_argument("--no-autoshutdown", action="store_true")
    parser.add_argument("--autoshutdown-grace", type=float, default=2.0)
    args = parser.parse_args()
    try:
        args.host = "::1" if args.host.strip().lower() == "[::1]" else args.host.strip().lower()
        _assert_loopback_host(args.host)
        if not 1 <= args.port <= 65535:
            raise RuntimeError("端口必须为 1 至 65535 的整数")
        _assert_port_available(args.host, args.port)
    except RuntimeError as exc:
        parser.exit(3, f"错误：{exc}\n")

    app_lifecycle.configure(auto_shutdown=not args.no_autoshutdown, grace=args.autoshutdown_grace)
    url = f"http://{'[' + args.host + ']' if ':' in args.host else args.host}:{args.port}/"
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
    months, month_errors = app_state.scan_months()
    global_state = app_state.load_global()
    itin_months = [m for m, doc in months.items() if any(doc.get("itinerary", {}).values())]
    ls = app_lifecycle.settings()
    print("=" * 60)
    print(f"多币种旅行预算计算器 Web 版已启动\n地址：{url}")
    print("默认预算标准：" + ("data/defaults.json（用户保存）" if app_defaults.defaults_are_customized() else "core/standards/builtin.py 出厂值"))
    if err := app_defaults.defaults_load_error():
        print(f"警告：{err}")
    if migration.get("migrated"):
        print(f"状态迁移：已完成 v1 → v2（{migration.get('months', 0)} 个月份）\n迁移报告：{migration.get('report')}")
    print(f"月份实体：data/months/（{len(months)} 个月，{len(itin_months)} 个有行程）")
    if month_errors:
        print(f"警告：{len(month_errors)} 个月份文件损坏，已隔离；请从最新完整备份核对恢复：")
        for fn, msg in sorted(month_errors.items()):
            print(f"  - {fn}: {msg}")
    print(f"全局数据：data/global.json（修订 {global_state['revision']}）")
    print(f"汇率缓存：data/rates/（{len(app_rates.list_rate_months())} 个月）")
    print(f"退出备份：{app_config.BACKUP_DIR}（稳定状态只保留最新完整版本，不参与预算计算）")
    if not itin_months:
        print("提示：行程仍为空；可在预算页确认新增月份后录入行程。")
    if args.open_browser:
        print("即将自动打开浏览器")
    if ls["enabled"]:
        print(f"自动关闭：关闭页面后{'约 ' + format(ls['grace'], 'g') + ' 秒' if ls['grace'] > app_lifecycle.SHUTDOWN_FLUSH_SECONDS else '保存数据、'}停止服务并释放端口")
        print(f"自动关闭兜底：浏览器漏发关闭事件时，失联约 {app_lifecycle.TAB_LEASE_SECONDS:g} 秒后停止服务")
    else:
        print("自动关闭：已禁用（--no-autoshutdown），请手动 Ctrl+C 停止服务")
    print("按 Ctrl+C 停止服务\n" + "=" * 60)
