"""Yahoo Finance adapter for monthly and annual rate normalization."""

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
    """Find the active CA file using curl_cffi's precedence rules."""
    for env_name in _CA_ENV_NAMES:
        raw = os.environ.get(env_name)
        if raw and Path(raw).is_file():
            return env_name, Path(raw)
    defaults = ssl.get_default_verify_paths()
    if defaults.cafile and Path(defaults.cafile).is_file():
        return None, Path(defaults.cafile)
    return None, Path(certifi.where())


def _windows_ansi_encoding() -> str:
    # locale.getencoding() is independent of Python's UTF-8 mode. On Python 3.10,
    # mbcs still represents the active Windows ANSI code page.
    getter = getattr(locale, "getencoding", None)
    return getter() if getter is not None else "mbcs"


def _ca_path_needs_ascii_copy(path: Path) -> bool:
    """Check for CA path encoding problems in curl_cffi on Windows in UTF-8 mode."""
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
    """Publish a copy of the CA file atomically at an ASCII path Windows libcurl can open."""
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
    raise OSError("No writable ASCII temporary directory is available for the TLS CA copy") from last_error


def _configure_windows_ca_bundle() -> Path | None:
    if not _IS_WINDOWS:
        return None
    env_name, source = _selected_ca_source()
    if not _ca_path_needs_ascii_copy(source):
        return None
    try:
        target = _materialize_ascii_ca_bundle(source)
    except OSError as exc:
        logger.warning("Could not create an ASCII CA path for Yahoo TLS (%s)", exc)
        return None
    # Configure this before importing yfinance or curl_cffi. The copied CA file
    # keeps the original trust content available to libcurl at an ASCII path.
    os.environ[env_name or "SSL_CERT_FILE"] = str(target)
    return target


_YAHOO_CA_BUNDLE = _configure_windows_ca_bundle()

import yfinance as yf  # noqa: E402 - configure the CA path before importing yfinance.

from .normalization import _normalize_close_rate_frame, _normalize_rate_frame


def _download_ticker_rates(ticker, start_date, end_date, normalizer, *, normalizer_kwargs=None):
    """Download one Yahoo ticker and return the result of the requested rate normalizer."""
    end_dt = pd.to_datetime(end_date) + datetime.timedelta(days=1)  # Yahoo's end date is exclusive.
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
            last_error = ValueError(f"The exchange rate download returned an empty dataset for {ticker}")
            failures.append(f"{label} returned an empty dataset")
        except Exception as exc:  # noqa: BLE001 - try the Ticker.history fallback next.
            last_error = exc
            detail = str(exc).strip() or exc.__class__.__name__
            failures.append(f"{label}: {exc.__class__.__name__}: {detail[:240]}")
        if attempt < len(fetchers):
            time.sleep(attempt)
    failure_detail = ", ".join(failures) or "unknown error"
    raise ValueError(f"Could not download exchange rate data for {ticker} ({failure_detail})") from last_error


def _download_currency_rates(currency, start_date, end_date, normalizer, *, cny_calendar=True,
                             normalizer_kwargs=None):
    """Download one currency and apply its normalizer using the shared fallback sequence."""
    if currency == "CNY":
        # Monthly calculations need every calendar date. Annual calculations use a single
        # identity rate for CNY so the count reflects the absence of Yahoo trading-day data.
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
