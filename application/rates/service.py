"""Exchange rate queries, disk caching, and cache management."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from concurrent.futures import as_completed
from fastapi.responses import JSONResponse
from pathlib import Path
import datetime as dt
import json
import math
import pandas as pd
import re
import sys
import threading
import time
from application import config as app_config
from application import contracts as app_contracts
from application import metadata as app_metadata
from core import rates as rates_core
from core import storage
import logging

logger = logging.getLogger("budget-web")


RATES_DATA_DIR = app_config.DATA_DIR / "rates"



_rates_disk_lock = threading.Lock()



def _rates_month_file(year: int, month: int) -> Path:
    """Find the monthly cache file, including extensions such as .JSON on case-sensitive macOS volumes."""
    name = f"{year:04d}-{month:02d}.json"
    path = RATES_DATA_DIR / name
    if path.exists() or not RATES_DATA_DIR.exists():
        return path
    target = name.lower()
    for p in RATES_DATA_DIR.iterdir():
        if p.is_file() and p.name.lower() == target:
            return p
    return path



def _list_rate_months() -> list[str]:
    """List cached rate months in ascending YYYY-MM order."""
    if not RATES_DATA_DIR.exists():
        return []
    months = []
    today = dt.date.today()
    for p in RATES_DATA_DIR.iterdir():
        match = re.fullmatch(r"(\d{4})-(\d{2})", p.stem)
        if not p.is_file() or p.suffix.lower() != ".json" or match is None:
            continue
        year, month = (int(part) for part in match.groups())
        if not (2000 <= year <= 2100 and 1 <= month <= 12):
            continue
        if (year, month) <= (today.year, today.month):
            months.append(p.stem)
    return sorted(set(months))



def _load_rates_month_file(year: int, month: int) -> dict | None:
    """Read a monthly cache mapping currencies and dates to rates. Return None for a missing or corrupt file."""
    path = _rates_month_file(year, month)
    if not path.exists():
        return None
    try:
        with _rates_disk_lock:
            data = storage.read_json_file(path)
        return data
    except OSError as exc:
        logger.warning("Could not read the exchange rate cache at %s (%s)", path, exc)
        return None



def _save_rates_month_file(year: int, month: int, series_map: dict[str, pd.Series],
                           *, as_of: dt.date | None = None) -> None:
    """Write a full month of exchange rates to disk atomically on Windows and macOS.

    Lock reading, merging, and replacement together to preserve concurrent
    updates for different currencies. A refresh replaces only the requested
    currencies and keeps the other entries.
    """
    try:
        RATES_DATA_DIR.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        logger.warning("Could not create the exchange rate cache directory (%s)", exc)
        return
    path = _rates_month_file(year, month)
    month_end = pd.Timestamp(year=year, month=month, day=1) + pd.offsets.MonthEnd(0)
    today = pd.Timestamp(as_of or dt.date.today())
    save_through = min(month_end, today)
    try:
        with _rates_disk_lock:
            data = storage.read_json_file(path) or {}
            meta = data.get("_meta") if isinstance(data.get("_meta"), dict) else {}
            refreshed = meta.get("currency_refreshed_on")
            refreshed = dict(refreshed) if isinstance(refreshed, dict) else {}
            for curr, series in series_map.items():
                data[curr] = {
                    d.strftime("%Y-%m-%d"): float(v)
                    for d, v in series.items()
                    if (pd.notna(v) and math.isfinite(float(v)) and float(v) > 0
                        and pd.Timestamp(d).normalize() <= save_through)
                }
                refreshed[curr] = today.date().isoformat()
            data["_meta"] = {
                "schema": 1,
                "rate_kind": "monthly_open_close_estimate",
                "currency_refreshed_on": refreshed,
            }
            storage.atomic_write_text(path, json.dumps(data, ensure_ascii=False))
    except OSError as exc:
        logger.warning("Could not write the exchange rate cache at %s (%s)", path, exc)



def _disk_currency_cache_is_fresh(data: dict, currency: str, year: int, month: int,
                                  *, as_of: dt.date | None = None) -> bool:
    """Check that one currency's cache is current and covers the required dates."""
    currency_data = data.get(currency) if isinstance(data, dict) else None
    if not isinstance(currency_data, dict) or not currency_data:
        return False

    today = as_of or dt.date.today()
    month_start = dt.date(year, month, 1)
    month_end = (
        dt.date(year + 1, 1, 1) - dt.timedelta(days=1)
        if month == 12 else dt.date(year, month + 1, 1) - dt.timedelta(days=1)
    )
    try:
        cached_dates = [dt.date.fromisoformat(str(day)) for day in currency_data]
    except (TypeError, ValueError):
        return False
    cached_dates = [day for day in cached_dates if month_start <= day <= month_end]
    if not cached_dates:
        return False
    first_cached = min(cached_dates)
    last_cached = max(cached_dates)
    if first_cached > month_start:
        return False
    meta = data.get("_meta") if isinstance(data, dict) else None
    if isinstance(meta, dict) and (
            meta.get("schema") != 1
            or meta.get("rate_kind") != "monthly_open_close_estimate"):
        return False
    expected_end = month_end if (year, month) < (today.year, today.month) else min(today, month_end)
    if expected_end < month_start:
        return False
    # Require valid positive rates for every day. Checking only the endpoints
    # lets fill_month_rate_series fill undetected gaps in legacy entries.
    expected_dates = {
        (month_start + dt.timedelta(days=offset)).isoformat()
        for offset in range((expected_end - month_start).days + 1)
    }
    if not expected_dates.issubset(currency_data):
        return False
    for day in expected_dates:
        value = currency_data.get(day)
        if (isinstance(value, bool) or not isinstance(value, (int, float))
                or not (0 < value <= sys.float_info.max)):
            return False
    if (year, month) < (today.year, today.month):
        # A legacy cache created partway through a month may still be missing month-end rates.
        # A complete legacy cache remains usable without _meta.
        return last_cached >= month_end
    if (year, month) != (today.year, today.month) or last_cached < min(today, month_end):
        return False
    refreshed = meta.get("currency_refreshed_on") if isinstance(meta, dict) else None
    return isinstance(refreshed, dict) and refreshed.get(currency) == today.isoformat()



def _series_from_disk(data: dict, start: str, end: str, *, as_of: dt.date) -> pd.Series:
    """Build full-month rate series from disk and fill missing dates with the nearest available rates."""
    index = pd.date_range(start, end)
    series = pd.Series(
        [data.get(d.strftime("%Y-%m-%d")) for d in index],
        index=index,
        dtype="float64",
    )
    completed = rates_core.fill_month_rate_series(series, start, end, as_of=as_of)
    if completed is None:
        raise app_contracts.RateFetchError(f"The disk cache contains no valid exchange rates from {start} through {end}")
    return completed



def _fetch_rates_parallel(currencies: list[str], start: str, end: str,
                          max_workers: int = 4, refresh: bool = False,
                          as_of: dt.date | None = None) -> dict[str, pd.Series]:
    """Fetch exchange rates for multiple currencies for the full month.

    With refresh=False, use the process cache, then disk, then download and cache missing currencies.
    With refresh=True, download from Yahoo Finance and update both caches.
    If a required currency fails, return an error instead of an incomplete budget.
    """
    if not currencies:
        return {}
    current_day = as_of or dt.date.today()
    year, month = int(start[:4]), int(start[5:7])

    rates = {}
    if "CNY" in currencies:
        rates.update(rates_core.get_historical_rates(["CNY"], start, end, as_of=current_day))
    missing = [currency for currency in currencies if currency != "CNY"]
    if not missing:
        return rates

    if not refresh:
        rates.update(rates_core.get_rates_from_cache(missing, start, end, as_of=current_day))
        missing = [currency for currency in missing if currency not in rates]
        if not missing:
            return rates

        # Build the full-month series from disk cache entries.
        disk_data = _load_rates_month_file(year, month)
        if disk_data:
            for curr in missing:
                if (curr in disk_data and disk_data[curr]
                        and _disk_currency_cache_is_fresh(disk_data, curr, year, month, as_of=current_day)):
                    try:
                        rates[curr] = _series_from_disk(
                            disk_data[curr], start, end, as_of=current_day,
                        )
                    except (app_contracts.RateFetchError, TypeError, ValueError) as exc:
                        # Treat a corrupt cache entry as a miss and download rates again.
                        # This lets a recoverable local cache failure avoid an HTTP 400.
                        logger.warning("Skipping corrupt cache data for %s in %s (%s)", curr, start[:7], exc)
            missing = [c for c in missing if c not in rates]

    # Download missing currencies, or fetch all requested currencies on refresh, then update both caches.
    if missing:
        workers = max(1, min(max_workers, len(missing)))
        downloaded: dict[str, pd.Series] = {}
        errors: list[str] = []

        def _download_one(curr: str) -> pd.Series:
            return rates_core.get_historical_rates_cached(
                [curr], start, end, as_of=current_day, force=refresh,
            )[curr]

        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="rates") as pool:
            futures = {pool.submit(_download_one, c): c for c in missing}
            for fut in as_completed(futures):
                curr = futures[fut]
                try:
                    downloaded[curr] = fut.result()
                except Exception as exc:  # noqa: BLE001 - collect errors for all requested currencies.
                    errors.append(f"{curr}: {exc}")
        if errors:
            raise app_contracts.RateFetchError(", ".join(errors))
        rates.update(downloaded)
        _save_rates_month_file(year, month, downloaded, as_of=current_day)

    return rates


def _previous_month(year: int, month: int) -> tuple[int, int]:
    """Return the calendar month immediately before ``year``/``month``."""
    if month == 1:
        return year - 1, 12
    return year, month - 1


def _fetch_budget_rates(currencies: list[str], year: int, month: int,
                        today: dt.date | None = None,
                        ) -> tuple[dict[str, pd.Series], dict]:
    """Fetch monthly rates for one budget calculation.

    Yahoo may legitimately have no observation for the new month on its first
    calendar day.  Only for the actual current month on day 1, a completely
    unavailable current-month request falls back to the previous calendar
    month's arithmetic mean.  The mean is expanded to the requested month's
    calendar axis so the pure budget formulas keep receiving explicit daily
    inputs and do not acquire any clock, network, or cache dependency.
    """
    app_contracts.validate_year_month(year, month)
    start, end = app_contracts.month_bounds(year, month)
    requested_month = f"{year:04d}-{month:02d}"
    current_day = today or dt.date.today()
    try:
        rates = _fetch_rates_parallel(currencies, start, end, as_of=current_day)
        return rates, {
            "kind": "current_month",
            "requested_month": requested_month,
            "fallback": False,
        }
    except app_contracts.RateFetchError as current_error:
        if ((year, month) != (current_day.year, current_day.month)
                or current_day.day != 1):
            raise

        previous_year, previous_month = _previous_month(year, month)
        previous_start, previous_end = app_contracts.month_bounds(
            previous_year, previous_month,
        )
        source_month = f"{previous_year:04d}-{previous_month:02d}"
        try:
            previous_rates = _fetch_rates_parallel(
                currencies, previous_start, previous_end, as_of=current_day,
            )
            target_index = pd.date_range(start, end)
            fallback_rates: dict[str, pd.Series] = {}
            averages: dict[str, float] = {}
            for currency in currencies:
                values = rates_core.valid_rate_series(previous_rates, currency)
                average = float(values.mean())
                fallback_rates[currency] = pd.Series(
                    average,
                    index=target_index,
                    name=getattr(previous_rates[currency], "name", None) or "rate",
                    dtype="float64",
                )
                averages[currency] = average
        except (app_contracts.RateFetchError, ValueError) as previous_error:
            raise app_contracts.RateFetchError(
                f"{current_error}. Fallback to the average exchange rates for {source_month} failed ({previous_error})."
            ) from previous_error

        return fallback_rates, {
            "kind": "previous_month_average",
            "requested_month": requested_month,
            "source_month": source_month,
            "fallback": True,
            "averages": averages,
        }



def _fetch_annual_close_rates(currencies: list[str], start: str, end: str,
                              max_workers: int = 4, refresh: bool = False,
                              ) -> tuple[dict[str, pd.Series], dict[str, str]]:
    """Fetch actual trading-day Close in parallel using the annual rate cache."""
    if not currencies:
        return {}, {}
    rates: dict[str, pd.Series] = {}
    errors: dict[str, str] = {}
    workers = max(1, min(max_workers, len(currencies)))

    def _download_one(currency: str) -> pd.Series:
        return rates_core.get_historical_close_rates_cached(
            [currency], start, end, force=refresh,
        )[currency]

    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="annual-close") as pool:
        futures = {pool.submit(_download_one, currency): currency for currency in currencies}
        for future in as_completed(futures):
            currency = futures[future]
            try:
                rates[currency] = future.result()
            except Exception as exc:  # noqa: BLE001 - preserve partial results and per-currency errors.
                errors[currency] = str(exc)
    return rates, errors



def _annual_observed_through(stats: dict[str, dict]) -> str | None:
    """Return the conservative cutoff date covered by all actual foreign-currency data.

    CNY is an identity rate. When foreign rates are requested, use their trading-day
    observations to determine the cutoff date.
    """
    foreign_dates = [
        row["last_date"] for currency, row in stats.items()
        if currency != "CNY" and row.get("last_date")
    ]
    if foreign_dates:
        return min(foreign_dates)
    identity_dates = [row["last_date"] for row in stats.values() if row.get("last_date")]
    return min(identity_dates) if identity_dates else None



def _close_rates_payload(start, end, rates, order, errors):
    stats = rates_core.annual_rate_stats(rates, order)
    return {
        "start_date": start,
        "requested_through": end,
        "observed_through": _annual_observed_through(stats),
        "source": "Yahoo Finance",
        "price_field": "Close",
        "non_trading_days": "excluded",
        "stats": stats,
        "errors": errors or {},
        "complete": not bool(errors),
    }


# Bound the time spent waiting in the connectivity check. Internal yfinance
# cookie, crumb, and fallback threads may keep running. Regular rate requests
# still use the normal pipeline and report their own errors.
NETWORK_CHECK_TIMEOUT = 24.0



def api_network_check():
    """Check whether Yahoo Finance can currently supply exchange rates for the Web app.

    Probe one active currency, HKD, in a six-calendar-day window. The response
    preserves the reason so an empty response, timeout, or rate limit remains
    distinguishable from local connectivity problems.
    """
    today = dt.date.today()
    start = (today - dt.timedelta(days=6)).isoformat()
    end = (today - dt.timedelta(days=1)).isoformat()
    t0 = time.monotonic()
    pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="netcheck")
    try:
        # Bypass both caches so a cached response cannot mask an offline data source.
        fut = pool.submit(
            rates_core.get_historical_rates,
            ["HKD"], start, end, as_of=today,
        )
        try:
            rates = fut.result(timeout=NETWORK_CHECK_TIMEOUT)
        except FutureTimeoutError:
            fut.cancel()
            message = f"Yahoo Finance took longer than {NETWORK_CHECK_TIMEOUT:g} seconds"
            logger.warning("Yahoo Finance connectivity check timed out (%s)", message)
            return JSONResponse(status_code=200, content={
                "ok": False,
                "reason": "timeout",
                "error": message,
                "hint": "Yahoo Finance timed out before the connectivity check could finish. Regular exchange rate requests will still retry.",
            })
        series = rates["HKD"]
        if series is None or series.dropna().empty:
            raise app_contracts.RateFetchError("No exchange rates were available in the probe window")
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {"ok": True, "latency_ms": latency_ms, "source": "Yahoo Finance"}
    except Exception as exc:  # noqa: BLE001 - report any probe failure as unreachable.
        logger.warning("Yahoo Finance connectivity check failed (%s)", exc)
        return JSONResponse(status_code=200, content={
            "ok": False,
            "reason": "source_unavailable",
            "error": str(exc)[:300],
            "hint": "Yahoo Finance exchange rates are temporarily unavailable. Try again later. If this persists, check your network or proxy settings.",
        })
    finally:
        # Return at the deadline even if the worker is still running.
        pool.shutdown(wait=False, cancel_futures=True)



def api_data_rates_list():
    """Return the months with exchange rates cached on disk for Data Management."""
    return {"months": _list_rate_months()}



def api_data_rates_delete(body: app_contracts.MonthListIn):
    """Delete selected monthly disk entries and invalidate their process cache entries.

    Validate every month before deleting any entry to avoid partial deletion on invalid input.
    """
    # Validate the full list.
    parsed: list[tuple[int, int]] = []
    for m in body.months:
        match = re.fullmatch(r"([0-9]{4})-(0[1-9]|1[0-2])", m)
        if match is None:
            raise ValueError(f"Invalid month format {m!r}. Use YYYY-MM.")
        year, month = (int(part) for part in match.groups())
        app_contracts.validate_supported_year(year)
        parsed.append((year, month))

    # Delete the validated entries.
    removed: list[str] = []
    for (year, month), m in zip(parsed, body.months):
        path = _rates_month_file(year, month)
        if path.exists():
            try:
                with _rates_disk_lock:
                    path.unlink()
                removed.append(m)
            except OSError as exc:
                raise app_contracts.RateFetchError(f"Could not delete the exchange rate cache file at {path} ({exc})")
        start, end = app_contracts.month_bounds(year, month)
        rates_core.purge_rates_cache(start, end, rate_kind="monthly")
    return {"removed": removed, "months": _list_rate_months()}



def api_annual_rates(year: int,
                     currencies: str | None = None,
                     refresh: bool = False):
    """Summarize actual trading-day Close from January 1 through the cutoff date."""
    start, end = app_contracts.annual_bounds(year)
    curr_list = app_metadata.parse_currencies(currencies)
    rates, errors = _fetch_annual_close_rates(curr_list, start, end, refresh=refresh)
    return {"year": year, **_close_rates_payload(start, end, rates, curr_list, errors)}


def api_asset_rates(currencies: str | None = "HKD,USD",
                    refresh: bool = False):
    """Return asset reference rates as mean trading-day Close over the last 365 days."""
    start, end = app_contracts.trailing_year_bounds()
    curr_list = app_metadata.parse_currencies(currencies)
    rates, errors = _fetch_annual_close_rates(curr_list, start, end, refresh=refresh)
    return {"kind": "trailing_365_day_close_average", "window_days": 365,
            **_close_rates_payload(start, end, rates, curr_list, errors)}
