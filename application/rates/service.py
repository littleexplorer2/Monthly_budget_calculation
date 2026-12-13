"""汇率查询、磁盘缓存与数据管理用例。"""

from __future__ import annotations

import calendar
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError, as_completed
import datetime as dt
import json
import logging
import math
from pathlib import Path
import re
import sys
import threading
import time

from fastapi.responses import JSONResponse

from application import config as app_config, contracts as app_contracts, metadata as app_metadata
from core import rates as rates_core, storage

logger = logging.getLogger("budget-web")
RATES_DATA_DIR = app_config.DATA_DIR / "rates"
_rates_disk_lock = threading.Lock()
NETWORK_CHECK_TIMEOUT = 24.0
_MONTH_RE = re.compile(r"([0-9]{4})-(0[1-9]|1[0-2])")


def _valid_pos_rate(val) -> bool:
    return not isinstance(val, bool) and isinstance(val, (int, float)) and 0 < float(val) <= sys.float_info.max


def _rates_month_file(year: int, month: int) -> Path:
    name = f"{year:04d}-{month:02d}.json"
    path = RATES_DATA_DIR / name
    if path.exists() or not RATES_DATA_DIR.exists():
        return path
    target = name.lower()
    return next((p for p in RATES_DATA_DIR.iterdir() if p.is_file() and p.name.lower() == target), path)


def _list_rate_months() -> list[str]:
    if not RATES_DATA_DIR.exists():
        return []
    today = dt.date.today()
    months = []
    for p in RATES_DATA_DIR.iterdir():
        if p.is_file() and p.suffix.lower() == ".json" and (m := _MONTH_RE.fullmatch(p.stem)):
            y, mo = int(m.group(1)), int(m.group(2))
            if 2000 <= y <= 2100 and (y, mo) <= (today.year, today.month):
                months.append(p.stem)
    return sorted(set(months))


def _load_rates_month_file(year: int, month: int) -> dict | None:
    path = _rates_month_file(year, month)
    if not path.exists():
        return None
    try:
        with _rates_disk_lock:
            return storage.read_json_file(path)
    except OSError as exc:
        logger.warning("读取汇率磁盘缓存失败 %s：%s", path, exc)
        return None


def _save_rates_month_file(year: int, month: int, series_map: dict, *, as_of: dt.date | None = None) -> None:
    try:
        RATES_DATA_DIR.mkdir(parents=True, exist_ok=True)
        path = _rates_month_file(year, month)
        today = as_of or dt.date.today()
        save_through = min(dt.date(year, month, calendar.monthrange(year, month)[1]), today)
        with _rates_disk_lock:
            data = storage.read_json_file(path) or {}
            meta = data.get("_meta") if isinstance(data.get("_meta"), dict) else {}
            refreshed = dict(meta["currency_refreshed_on"]) if isinstance(meta.get("currency_refreshed_on"), dict) else {}
            for curr, series in series_map.items():
                entries = {}
                for d, v in series.items():
                    day = d.date() if hasattr(d, "date") else dt.date.fromisoformat(str(d)[:10])
                    if math.isfinite(fv := float(v)) and fv > 0 and day <= save_through:
                        entries[day.isoformat()] = fv
                data[curr] = entries
                refreshed[curr] = today.isoformat()
            data["_meta"] = {"schema": 1, "rate_kind": "monthly_open_close_estimate", "currency_refreshed_on": refreshed}
            storage.atomic_write_text(path, json.dumps(data, ensure_ascii=False))
    except OSError as exc:
        logger.warning("写入汇率磁盘缓存失败：%s", exc)


def _disk_currency_cache_is_fresh(data: dict, currency: str, year: int, month: int, *, as_of: dt.date | None = None) -> bool:
    curr_data = data.get(currency) if isinstance(data, dict) else None
    if not isinstance(curr_data, dict) or not curr_data:
        return False
    meta = data.get("_meta")
    if isinstance(meta, dict) and (meta.get("schema") != 1 or meta.get("rate_kind") != "monthly_open_close_estimate"):
        return False
    today = as_of or dt.date.today()
    m_start = dt.date(year, month, 1)
    m_end = dt.date(year, month, calendar.monthrange(year, month)[1])
    is_past = (year, month) < (today.year, today.month)
    expected_end = m_end if is_past else min(today, m_end)
    if expected_end < m_start:
        return False
    if not all(_valid_pos_rate(curr_data.get(dt.date.fromordinal(o).isoformat())) for o in range(m_start.toordinal(), expected_end.toordinal() + 1)):
        return False
    if is_past:
        return True
    if (year, month) != (today.year, today.month):
        return False
    refreshed = meta.get("currency_refreshed_on") if isinstance(meta, dict) else None
    return isinstance(refreshed, dict) and refreshed.get(currency) == today.isoformat()


def _series_from_disk(data: dict, start: str, end: str, *, as_of: dt.date):
    import numpy as np
    import pandas as pd

    s_day, e_day = dt.date.fromisoformat(start), dt.date.fromisoformat(end)
    known = (min(e_day, as_of) - s_day).days + 1
    total = (e_day - s_day).days + 1
    if known > 0:
        vals = [data.get(dt.date.fromordinal(s_day.toordinal() + i).isoformat()) for i in range(known)]
        if all(_valid_pos_rate(v) for v in vals):
            out = np.empty(total, dtype=np.float64)
            out[:known] = [float(v) for v in vals]
            if known < total:
                out[known:] = float(out[:known].sum() / known)
            idx = pd.DatetimeIndex(np.arange(s_day.toordinal() - 719163, e_day.toordinal() - 719162, dtype=np.int64).view("datetime64[D]"))
            return pd.Series(out, index=idx, name="rate", copy=False)
    idx = pd.date_range(start, end)
    completed = rates_core.fill_month_rate_series(pd.Series([data.get(d.strftime("%Y-%m-%d")) for d in idx], index=idx, dtype="float64"), start, end, as_of=as_of)
    if completed is None:
        raise app_contracts.RateFetchError(f"磁盘汇率缓存没有 {start} 至 {end} 的有效数据")
    return completed


def _fetch_currencies_in_pool(currencies: list[str], fetcher, *, max_workers: int, prefix: str) -> tuple[dict, dict[str, str]]:
    if not currencies:
        return {}, {}
    rates, errors = {}, {}
    with ThreadPoolExecutor(max_workers=max(1, min(max_workers, len(currencies))), thread_name_prefix=prefix) as pool:
        futs = {pool.submit(fetcher, c): c for c in currencies}
        for fut in as_completed(futs):
            c = futs[fut]
            try:
                rates[c] = fut.result()
            except Exception as exc:  # noqa: BLE001
                errors[c] = str(exc)
    return rates, errors


def _fetch_rates_parallel(currencies: list[str], start: str, end: str,
                          max_workers: int = 4, refresh: bool = False,
                          as_of: dt.date | None = None) -> dict:
    if not currencies:
        return {}
    today = as_of or dt.date.today()
    year, month = int(start[:4]), int(start[5:7])
    rates = rates_core.get_historical_rates(["CNY"], start, end, as_of=today) if "CNY" in currencies else {}
    missing = [c for c in currencies if c != "CNY"]
    if not missing:
        return rates
    if not refresh:
        rates.update(rates_core.get_rates_from_cache(missing, start, end, as_of=today))
        missing = [c for c in missing if c not in rates]
        if missing and (disk := _load_rates_month_file(year, month)):
            for c in missing:
                if disk.get(c) and _disk_currency_cache_is_fresh(disk, c, year, month, as_of=today):
                    try:
                        rates[c] = _series_from_disk(disk[c], start, end, as_of=today)
                    except (app_contracts.RateFetchError, TypeError, ValueError) as exc:
                        logger.warning("忽略损坏的汇率缓存 %s %s：%s", c, start[:7], exc)
            missing = [c for c in missing if c not in rates]
    if missing:
        downloaded, errors = _fetch_currencies_in_pool(
            missing, lambda cur: rates_core.get_historical_rates_cached([cur], start, end, as_of=today, force=refresh)[cur],
            max_workers=max_workers, prefix="rates",
        )
        if errors:
            raise app_contracts.RateFetchError("；".join(f"{c}: {msg}" for c, msg in errors.items()))
        rates.update(downloaded)
        _save_rates_month_file(year, month, downloaded, as_of=today)
    return rates


def _fetch_budget_rates(currencies: list[str], year: int, month: int, today: dt.date | None = None) -> tuple[dict, dict]:
    app_contracts.validate_year_month(year, month)
    start, end = app_contracts.month_bounds(year, month)
    req_month, cur_day = f"{year:04d}-{month:02d}", today or dt.date.today()
    try:
        return _fetch_rates_parallel(currencies, start, end, as_of=cur_day), {"kind": "current_month", "requested_month": req_month, "fallback": False}
    except app_contracts.RateFetchError as cur_err:
        if (year, month) != (cur_day.year, cur_day.month) or cur_day.day != 1:
            raise
        rates_core.purge_rates_cache(start, end, rate_kind="monthly")
        py, pm = (year - 1, 12) if month == 1 else (year, month - 1)
        p_start, p_end = app_contracts.month_bounds(py, pm)
        src_month = f"{py:04d}-{pm:02d}"
        try:
            prev_rates = _fetch_rates_parallel(currencies, p_start, p_end, as_of=cur_day)
            fallback_rates, averages = {}, {}
            for c in currencies:
                _, vals = rates_core.extract_rate_arrays(prev_rates, c)
                avg = float(vals.sum() / vals.size)
                fallback_rates[c] = rates_core.constant_rate_series(avg, start, end, name=getattr(prev_rates[c], "name", None) or "rate")
                averages[c] = avg
        except (app_contracts.RateFetchError, ValueError) as prev_err:
            raise app_contracts.RateFetchError(f"{cur_err}；{src_month} 月平均汇率回退失败：{prev_err}") from prev_err
        return fallback_rates, {"kind": "previous_month_average", "requested_month": req_month, "source_month": src_month, "fallback": True, "averages": averages}


def _fetch_annual_close_rates(currencies: list[str], start: str, end: str,
                              max_workers: int = 4, refresh: bool = False) -> tuple[dict, dict[str, str]]:
    return _fetch_currencies_in_pool(
        currencies, lambda cur: rates_core.get_historical_close_rates_cached([cur], start, end, force=refresh)[cur],
        max_workers=max_workers, prefix="annual-close",
    )


def _annual_observed_through(stats: dict[str, dict]) -> str | None:
    foreign = [r["last_date"] for c, r in stats.items() if c != "CNY" and r.get("last_date")]
    dates = foreign or [r["last_date"] for r in stats.values() if r.get("last_date")]
    return min(dates) if dates else None


def _close_rates_payload(start, end, rates, order, errors):
    stats = rates_core.annual_rate_stats(rates, order)
    return {
        "start_date": start, "requested_through": end, "observed_through": _annual_observed_through(stats),
        "source": "Yahoo Finance", "price_field": "Close", "non_trading_days": "excluded",
        "stats": stats, "errors": errors or {}, "complete": not bool(errors),
    }


def api_network_check():
    today = dt.date.today()
    start, end = (today - dt.timedelta(days=6)).isoformat(), (today - dt.timedelta(days=1)).isoformat()
    t0 = time.monotonic()
    pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="netcheck")
    try:
        fut = pool.submit(rates_core.get_historical_rates, ["HKD"], start, end, as_of=today)
        try:
            series = fut.result(timeout=NETWORK_CHECK_TIMEOUT)["HKD"]
        except FutureTimeoutError:
            fut.cancel()
            msg = f"Yahoo Finance 响应超过 {NETWORK_CHECK_TIMEOUT:g} 秒"
            logger.warning("Yahoo Finance 连通性检测超时：%s", msg)
            return JSONResponse(status_code=200, content={
                "ok": False, "reason": "timeout", "error": msg,
                "hint": "Yahoo Finance 响应超时，本次连通性检测未完成；实际汇率请求仍会按正常流程重试。",
            })
        if series is None or series.dropna().empty:
            raise app_contracts.RateFetchError("探测窗口内无汇率数据")
        return {"ok": True, "latency_ms": int((time.monotonic() - t0) * 1000), "source": "Yahoo Finance"}
    except Exception as exc:  # noqa: BLE001
        logger.warning("Yahoo Finance 连通性检测失败：%s", exc)
        return JSONResponse(status_code=200, content={
            "ok": False, "reason": "source_unavailable", "error": str(exc)[:300],
            "hint": "暂时无法从 Yahoo Finance 获取汇率数据；请稍后重试，若持续失败再检查网络或代理设置。",
        })
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


def api_data_rates_list():
    return {"months": _list_rate_months()}


def api_data_rates_delete(body: app_contracts.MonthListIn):
    parsed = []
    for m in body.months:
        if (match := _MONTH_RE.fullmatch(m)) is None:
            raise ValueError(f"月份格式无效：{m!r}（应为 YYYY-MM）")
        y, mo = int(match.group(1)), int(match.group(2))
        app_contracts.validate_supported_year(y)
        parsed.append((y, mo, m))
    removed = []
    for y, mo, m in parsed:
        path = _rates_month_file(y, mo)
        if path.exists():
            try:
                with _rates_disk_lock:
                    path.unlink()
                removed.append(m)
            except OSError as exc:
                raise app_contracts.RateFetchError(f"删除汇率缓存失败 {path}：{exc}")
        rates_core.purge_rates_cache(*app_contracts.month_bounds(y, mo), rate_kind="monthly")
    return {"removed": removed, "months": _list_rate_months()}


def api_annual_rates(year: int, currencies: str | None = None, refresh: bool = False):
    start, end = app_contracts.annual_bounds(year)
    curr_list = app_metadata.parse_currencies(currencies)
    rates, errors = _fetch_annual_close_rates(curr_list, start, end, refresh=refresh)
    return {"year": year, **_close_rates_payload(start, end, rates, curr_list, errors)}


def api_asset_rates(currencies: str | None = "HKD,USD", refresh: bool = False):
    start, end = app_contracts.trailing_year_bounds()
    curr_list = app_metadata.parse_currencies(currencies)
    rates, errors = _fetch_annual_close_rates(curr_list, start, end, refresh=refresh)
    return {"kind": "trailing_365_day_close_average", "window_days": 365, **_close_rates_payload(start, end, rates, curr_list, errors)}
