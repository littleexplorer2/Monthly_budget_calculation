"""Yahoo Finance 行情适配器，按调用方选择月度或年度规范化。"""

import codecs
import datetime
import hashlib
import locale
import logging
import os
from pathlib import Path
import ssl
import tempfile
import time

import certifi
import pandas as pd


logger = logging.getLogger("budget-web")
_IS_WINDOWS = os.name == "nt"
_CA_ENV_NAMES = ("SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE")


def _file_digest(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _selected_ca_source() -> tuple[str | None, Path]:
    """按 curl_cffi 的优先级查找当前 CA 文件。"""
    for env_name in _CA_ENV_NAMES:
        raw = os.environ.get(env_name)
        if raw and Path(raw).is_file():
            return env_name, Path(raw)
    defaults = ssl.get_default_verify_paths()
    if defaults.cafile and Path(defaults.cafile).is_file():
        return None, Path(defaults.cafile)
    return None, Path(certifi.where())


def _windows_ansi_encoding() -> str:
    # locale.getencoding() 不受 Python UTF-8 mode 影响；Python 3.10 没有
    # 该接口时，mbcs 仍代表 Windows 当前 ANSI code page。
    getter = getattr(locale, "getencoding", None)
    return getter() if getter is not None else "mbcs"


def _ca_path_needs_ascii_copy(path: Path) -> bool:
    """curl_cffi 在 Windows UTF-8 mode 下会把 CA 路径编码成错误字节。"""
    raw = str(path)
    if not _IS_WINDOWS or raw.isascii():
        return False
    try:
        process_encoding = codecs.lookup(locale.getpreferredencoding(False)).name
        windows_encoding = codecs.lookup(_windows_ansi_encoding()).name
        raw.encode(process_encoding, errors="strict")
    except (LookupError, UnicodeEncodeError):
        return True
    return process_encoding != windows_encoding


def _ascii_temp_roots() -> list[Path]:
    candidates = [tempfile.gettempdir()]
    candidates.extend(os.environ.get(name) for name in ("TEMP", "TMP"))
    if os.environ.get("LOCALAPPDATA"):
        candidates.append(str(Path(os.environ["LOCALAPPDATA"]) / "Temp"))
    if os.environ.get("SystemRoot"):
        candidates.append(str(Path(os.environ["SystemRoot"]) / "Temp"))
    out: list[Path] = []
    for raw in candidates:
        if not raw:
            continue
        path = Path(raw)
        if str(path).isascii() and path.is_dir() and path not in out:
            out.append(path)
    return out


def _materialize_ascii_ca_bundle(source: Path, roots: list[Path] | None = None) -> Path:
    """把同一 CA 内容原子发布到可供 Windows libcurl 打开的 ASCII 路径。"""
    payload = source.read_bytes()
    digest = _file_digest(payload)
    last_error: OSError | None = None
    for root in roots if roots is not None else _ascii_temp_roots():
        target = root / f"budget-web-ca-{digest[:20]}.pem"
        temporary: Path | None = None
        try:
            if target.is_file() and target.read_bytes() == payload:
                return target
            with tempfile.NamedTemporaryFile(
                    mode="wb", prefix="budget-web-ca-", suffix=".tmp",
                    dir=root, delete=False) as handle:
                temporary = Path(handle.name)
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, target)
            return target
        except OSError as exc:
            last_error = exc
            if temporary is not None:
                try:
                    temporary.unlink(missing_ok=True)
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
    # 必须在导入 yfinance/curl_cffi 前设置；副本内容与原 CA 完全一致，
    # 仅规避 Windows libcurl 对 Unicode 文件路径的处理缺陷，不关闭 TLS 校验。
    os.environ[env_name or "SSL_CERT_FILE"] = str(target)
    return target


_YAHOO_CA_BUNDLE = _configure_windows_ca_bundle()

import yfinance as yf  # noqa: E402 - CA 路径必须先配置

from .normalization import _normalize_close_rate_frame, _normalize_rate_frame


def _download_ticker_rates(ticker, start_date, end_date, normalizer, *, normalizer_kwargs=None):
    """下载单个 Yahoo ticker，并通过指定的月度/年度规范化器返回序列。"""
    end_dt = pd.to_datetime(end_date) + datetime.timedelta(days=1)  # Yahoo 的 end 为右开区间
    end_str = end_dt.strftime("%Y-%m-%d")
    last_error = None
    failures = []
    fetchers = [
        ("download", lambda: yf.download(
            ticker, start=start_date, end=end_str, progress=False, interval="1d",
            auto_adjust=False, timeout=10,
        )),
        ("history", lambda: yf.Ticker(ticker).history(
            start=start_date, end=end_str, interval="1d", auto_adjust=False,
            timeout=10,
        )),
    ]
    for attempt, (label, fetch) in enumerate(fetchers, start=1):
        try:
            series = normalizer(
                fetch(), start_date, end_date, **(normalizer_kwargs or {}),
            )
            if series is not None:
                return series
            last_error = ValueError(f"下载后汇率数据集为空，无法获取汇率：{ticker}")
            failures.append(f"{label}: 数据集为空")
        except Exception as exc:  # noqa: BLE001 - 失败后还要尝试 Ticker.history 备援
            last_error = exc
            detail = str(exc).strip() or exc.__class__.__name__
            failures.append(f"{label}: {exc.__class__.__name__}: {detail[:240]}")
        if attempt < len(fetchers):
            time.sleep(attempt)
    failure_detail = "；".join(failures) or "未知错误"
    raise ValueError(f"无法下载汇率数据集：{ticker}（{failure_detail}）") from last_error


def _download_currency_rates(currency, start_date, end_date, normalizer, *, cny_calendar=True,
                             normalizer_kwargs=None):
    """下载单个币种并交给指定规范化器；月度/年度共用同一备援链。"""
    if currency == "CNY":
        # 月度算法需要完整日历轴；全年 Close 统计只需一个恒等汇率观测，
        # 避免把 CNY/CNY 的日历日伪装成 Yahoo 实际交易日收盘样本。
        index = pd.date_range(start_date, end_date) if cny_calendar else pd.DatetimeIndex([
            pd.Timestamp(end_date).normalize(),
        ])
        return pd.Series(1.0, index=index, name="rate")

    ticker = f"{currency}CNY=X"
    return _download_ticker_rates(
        ticker, start_date, end_date, normalizer,
        normalizer_kwargs=normalizer_kwargs,
    )


def get_historical_rates(currencies, start_date, end_date, *, as_of):
    return {
        curr: _download_currency_rates(
            curr, start_date, end_date, _normalize_rate_frame,
            normalizer_kwargs={"as_of": as_of},
        )
        for curr in currencies
    }


def get_historical_close_rates(currencies, start_date, end_date):
    return {
        curr: _download_currency_rates(
            curr, start_date, end_date, _normalize_close_rate_frame, cny_calendar=False,
        )
        for curr in currencies
    }
