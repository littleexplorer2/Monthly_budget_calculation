"""Yahoo Finance 行情适配器，惰性加载依赖并按调用方选择月度或年度规范化。"""

from __future__ import annotations

import codecs
import datetime
import hashlib
import locale
import logging
import os
from pathlib import Path
import ssl
import sys
import tempfile
import threading
import time
import urllib.request

from .normalization import _normalize_close_rate_frame, _normalize_rate_frame, constant_rate_series

logger = logging.getLogger("budget-web")
_IS_WINDOWS = os.name == "nt"
_CA_ENV_NAMES = ("SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE")
_PROXY_SCHEMES = ("http", "https", "all", "socks", "socks4", "socks4a", "socks5", "socks5h")
_YAHOO_PROXY_HOST = "query1.finance.yahoo.com"
_PROXY_LOCK = threading.Lock()
_MANAGED_PROXY: dict[str, str] | None = None


def _selected_ca_source() -> tuple[str | None, Path]:
    for env_name in _CA_ENV_NAMES:
        if (raw := os.environ.get(env_name)) and Path(raw).is_file():
            return env_name, Path(raw)
    if (cafile := ssl.get_default_verify_paths().cafile) and Path(cafile).is_file():
        return None, Path(cafile)
    import certifi
    return None, Path(certifi.where())


def _windows_ansi_encoding() -> str:
    return getter() if (getter := getattr(locale, "getencoding", None)) is not None else "mbcs"


def _ca_path_needs_ascii_copy(path: Path) -> bool:
    raw = str(path)
    if not _IS_WINDOWS or raw.isascii():
        return False
    try:
        proc_enc = codecs.lookup(locale.getpreferredencoding(False)).name
        win_enc = codecs.lookup(_windows_ansi_encoding()).name
        raw.encode(proc_enc, errors="strict")
        return proc_enc != win_enc
    except (LookupError, UnicodeEncodeError):
        return True


def _ascii_temp_roots() -> list[Path]:
    raws = [tempfile.gettempdir(), os.environ.get("TEMP"), os.environ.get("TMP")]
    raws.extend(str(Path(os.environ[e]) / "Temp") for e in ("LOCALAPPDATA", "SystemRoot") if os.environ.get(e))
    out: list[Path] = []
    for raw in raws:
        if raw and str(p := Path(raw)).isascii() and p.is_dir() and p not in out:
            out.append(p)
    return out


def _materialize_ascii_ca_bundle(source: Path, roots: list[Path] | None = None) -> Path:
    payload = source.read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    last_error: OSError | None = None
    for root in (roots if roots is not None else _ascii_temp_roots()):
        target, tmp = root / f"budget-web-ca-{digest[:20]}.pem", None
        try:
            if target.is_file() and target.read_bytes() == payload:
                return target
            with tempfile.NamedTemporaryFile(mode="wb", prefix="budget-web-ca-", suffix=".tmp", dir=root, delete=False) as fh:
                tmp = Path(fh.name)
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, target)
            return target
        except OSError as exc:
            last_error = exc
            if tmp is not None:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass
    raise OSError("找不到可写的 ASCII 临时目录来保存 TLS CA 副本") from last_error


def _configure_windows_ca_bundle() -> Path | None:
    if not _IS_WINDOWS:
        return None
    env_name, source = _selected_ca_source()
    if not _ca_path_needs_ascii_copy(source):
        return None
    try:
        target = _materialize_ascii_ca_bundle(source)
    except OSError as exc:
        logger.warning("无法为 Yahoo TLS 建立 ASCII CA 路径：%s", exc)
        return None
    os.environ[env_name or "SSL_CERT_FILE"] = str(target)
    return target


def _env_proxy_map() -> dict[str, str]:
    raw = urllib.request.getproxies_environment()
    return {k.lower(): v.strip() for k, v in raw.items() if isinstance(k, str) and isinstance(v, str) and v.strip()}


def _os_system_proxies() -> tuple[dict[str, str], bool]:
    if _IS_WINDOWS:
        getter = getattr(urllib.request, "getproxies_registry", None)
        bypass = getattr(urllib.request, "proxy_bypass_registry", None)
    elif sys.platform == "darwin":
        getter = getattr(urllib.request, "getproxies_macosx_sysconf", None)
        bypass = getattr(urllib.request, "proxy_bypass_macosx_sysconf", None)
    else:
        return {}, False
    try:
        raw = getter() if callable(getter) else {}
        is_bypassed = bool(bypass(_YAHOO_PROXY_HOST)) if callable(bypass) else False
    except Exception as exc:  # noqa: BLE001
        logger.debug("读取系统代理设置失败：%s", exc)
        return {}, False
    return (raw if isinstance(raw, dict) else {}), is_bypassed


def _normalize_system_proxies(raw: dict) -> dict[str, str]:
    normalized = {k.lower(): v.strip() for k, v in raw.items() if isinstance(k, str) and isinstance(v, str) and v.strip()}
    out: dict[str, str] = {}
    for scheme in ("http", "https"):
        if val := normalized.get(scheme):
            out[scheme] = val if "://" in val else f"http://{val}"
    if out:
        return out
    for key in ("all", "socks5h", "socks5", "socks4a", "socks4", "socks"):
        if val := normalized.get(key):
            if "://" not in val:
                val = f"{'http' if key == 'all' else 'socks5h'}://{val}"
            elif key == "socks" and (val.startswith("socks://") or val.startswith("http://")):
                val = "socks5h://" + val.split("://", 1)[1]
            return {"http": val, "https": val}
    return {}


def _resolve_system_proxies() -> dict[str, str] | None:
    env_map = _env_proxy_map()
    if any(k in env_map for k in _PROXY_SCHEMES):
        return None
    if "no" in env_map and urllib.request.proxy_bypass_environment(_YAHOO_PROXY_HOST, env_map):
        return {}
    raw, bypassed = _os_system_proxies()
    return {} if bypassed else _normalize_system_proxies(raw)


def _configure_yahoo_proxy(yf_mod=None) -> dict[str, str] | None:
    global _MANAGED_PROXY
    target = yf_mod if yf_mod is not None else yf._mod
    network = getattr(getattr(target, "config", None), "network", None)
    if network is None:
        return None
    proxies = _resolve_system_proxies()
    with _PROXY_LOCK:
        current = getattr(network, "proxy", None)
        if proxies:
            if current is None or current == {} or current == _MANAGED_PROXY:
                network.proxy = dict(proxies)
                _MANAGED_PROXY = dict(proxies)
                return dict(proxies)
            return None
        if _MANAGED_PROXY is not None and current == _MANAGED_PROXY:
            network.proxy = {}
            _MANAGED_PROXY = None
        return None


class _LazyYFinance:
    _mod = None

    def _load(self):
        if self._mod is None:
            _configure_windows_ca_bundle()
            import yfinance as _yf
            _configure_yahoo_proxy(_yf)
            self._mod = _yf
        return self._mod

    def __getattr__(self, name: str):
        return getattr(self._load(), name)


yf = _LazyYFinance()


def _download_ticker_rates(ticker, start_date, end_date, normalizer, *, normalizer_kwargs=None):
    _configure_yahoo_proxy()
    end_str = (datetime.date.fromisoformat(str(end_date)[:10]) + datetime.timedelta(days=1)).isoformat()
    last_error, failures = None, []
    fetchers = (
        ("download", lambda: yf.download(ticker, start=start_date, end=end_str, progress=False, interval="1d", auto_adjust=False, timeout=10)),
        ("history", lambda: yf.Ticker(ticker).history(start=start_date, end=end_str, interval="1d", auto_adjust=False, timeout=10)),
    )
    for attempt, (label, fetch) in enumerate(fetchers, start=1):
        try:
            if (series := normalizer(fetch(), start_date, end_date, **(normalizer_kwargs or {}))) is not None:
                return series
            last_error = ValueError(f"下载后汇率数据集为空，无法获取汇率：{ticker}")
            failures.append(f"{label}: 数据集为空")
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            failures.append(f"{label}: {exc.__class__.__name__}: {(str(exc).strip() or exc.__class__.__name__)[:240]}")
        if attempt < len(fetchers):
            time.sleep(attempt)
    raise ValueError(f"无法下载汇率数据集：{ticker}（{'；'.join(failures) or '未知错误'}）") from last_error


def _download_currency_rates(currency, start_date, end_date, normalizer, *, cny_calendar=True, normalizer_kwargs=None):
    if currency == "CNY":
        return constant_rate_series(1.0, start_date, end_date, single_end=not cny_calendar)
    return _download_ticker_rates(f"{currency}CNY=X", start_date, end_date, normalizer, normalizer_kwargs=normalizer_kwargs)


def get_historical_rates(currencies, start_date, end_date, *, as_of):
    return {c: _download_currency_rates(c, start_date, end_date, _normalize_rate_frame, normalizer_kwargs={"as_of": as_of}) for c in currencies}


def get_historical_close_rates(currencies, start_date, end_date):
    return {c: _download_currency_rates(c, start_date, end_date, _normalize_close_rate_frame, cny_calendar=False) for c in currencies}
