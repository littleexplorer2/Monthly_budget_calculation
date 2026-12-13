"""月度日历汇率与年度真实交易日 Close 的独立规范化规则。"""

from __future__ import annotations

import datetime as dt
import math

_EPOCH_ORD = 719163
_NS_PER_DAY = 86_400_000_000_000
_NAT = -9223372036854775808
_PD = None
_NP = None


def _pd():
    global _PD
    if _PD is None:
        import pandas as pd
        _PD = pd
    return _PD


def _np():
    global _NP
    if _NP is None:
        import numpy as np
        _NP = np
    return _NP


def _to_epoch_day(value) -> int:
    if isinstance(value, str):
        s = value.strip()
        if len(s) >= 10 and s[4] == "-" and s[7] == "-":
            try:
                return dt.date.fromisoformat(s[:10]).toordinal() - _EPOCH_ORD
            except ValueError:
                pass
        return dt.date.fromisoformat(str(_pd().Timestamp(s).date())).toordinal() - _EPOCH_ORD
    if isinstance(value, dt.datetime):
        return value.date().toordinal() - _EPOCH_ORD
    if isinstance(value, dt.date):
        return value.toordinal() - _EPOCH_ORD
    return int(_pd().Timestamp(value).normalize().to_numpy().astype("datetime64[D]").view("int64"))


def _date_iso(epoch_day: int) -> str:
    return dt.date.fromordinal(epoch_day + _EPOCH_ORD).isoformat()


def _series_to_day_arrays(raw, *, error_prefix: str = "汇率", return_sum: bool = False):
    """提取严格递增的 (epoch_days, positive_finite_float64[, sum]) 数组。"""
    pd, np = _pd(), _np()
    if not isinstance(raw, pd.Series) or raw.empty:
        raise ValueError(f"{error_prefix}为空或格式无效")

    idx = raw.index
    if isinstance(idx, pd.DatetimeIndex):
        if idx.tz is not None:
            idx = idx.tz_localize(None)
        arr = idx._data._ndarray if hasattr(idx, "_data") and hasattr(idx._data, "_ndarray") else idx.to_numpy()
        days = arr.view(np.int64) // _NS_PER_DAY if arr.dtype == "datetime64[ns]" else arr.astype("datetime64[D]", copy=False).view(np.int64)
        strict_inc = bool(idx.is_monotonic_increasing and idx.is_unique) and (days.size == 0 or days[0] != _NAT)
    else:
        try:
            parsed = pd.to_datetime(idx)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{error_prefix}日期无效") from exc
        if getattr(parsed, "tz", None) is not None:
            parsed = parsed.tz_localize(None)
        days = parsed.to_numpy(dtype="datetime64[D]").view(np.int64)
        strict_inc = False

    raw_arr = raw._values if isinstance(raw._values, np.ndarray) else raw.to_numpy()
    if raw_arr.dtype == np.float64:
        vals = raw_arr
    elif np.issubdtype(raw_arr.dtype, np.number) and raw_arr.dtype != np.bool_:
        vals = raw_arr.astype(np.float64, copy=False)
    else:
        vals = pd.to_numeric(raw, errors="coerce").to_numpy(dtype=np.float64)

    if not strict_inc and days.size > 0 and (days[0] == _NAT or (days.size > 1 and not bool((days[1:] > days[:-1]).all()))):
        valid_day = days != _NAT
        if not valid_day.all():
            days, vals = days[valid_day], vals[valid_day]
        if days.size > 1 and not bool((days[1:] > days[:-1]).all()):
            items = sorted({int(d): float(v) for d, v in zip(days.tolist(), vals.tolist())}.items())
            days = np.fromiter((k for k, _ in items), dtype=np.int64, count=len(items))
            vals = np.fromiter((v for _, v in items), dtype=np.float64, count=len(items))

    vsum = float(vals.sum()) if vals.size else 0.0
    if vals.size and not (float(vals.min()) > 0.0 and math.isfinite(vsum)):
        mask = np.isfinite(vals) & (vals > 0.0)
        days, vals = days[mask], vals[mask]
        vsum = float(vals.sum()) if vals.size else 0.0
    return (days, vals, vsum) if return_sum else (days, vals)


def extract_rate_arrays(rates_dict, currency, *, return_sum: bool = False):
    """为纯计算层返回 (epoch_days_ndarray, float64_values_ndarray[, sum])。"""
    if not isinstance(rates_dict, dict) or currency not in rates_dict:
        raise ValueError(f"缺少币种 {currency} 的汇率数据")
    try:
        res = _series_to_day_arrays(rates_dict[currency], error_prefix=f"币种 {currency} 的汇率数据", return_sum=return_sum)
    except ValueError as exc:
        if "日期无效" in str(exc):
            raise ValueError(f"币种 {currency} 的汇率日期无效") from exc
        raise
    if res[0].size == 0:
        raise ValueError(f"币种 {currency} 没有可用的正数汇率")
    return res


def constant_rate_series(value: float, start_date, end_date, *, name: str = "rate", single_end: bool = False):
    pd, np = _pd(), _np()
    end_d = _to_epoch_day(end_date)
    if single_end:
        arr_d = np.array([end_d], dtype="datetime64[D]")
    else:
        arr_d = np.arange(_to_epoch_day(start_date), end_d + 1, dtype=np.int64).view("datetime64[D]")
    return pd.Series(np.full(arr_d.size, float(value), dtype=np.float64), index=pd.DatetimeIndex(arr_d), name=name, copy=False)


def fill_month_rate_series(series, start_date, end_date, *, as_of):
    """按月度规则补齐日历日：截至 as_of 用邻近日，之后用当月已过日历日均值。"""
    if as_of is None:
        raise ValueError("月度汇率规范化必须显式提供 as_of")
    start_d, end_d, today_d = _to_epoch_day(start_date), _to_epoch_day(end_date), _to_epoch_day(as_of)
    cutoff_d = min(end_d, today_d)
    if cutoff_d < start_d:
        return None
    pd, np = _pd(), _np()
    src = series if isinstance(series, pd.Series) else pd.Series(series, dtype="float64")
    if src.empty:
        return None
    days, vals = _series_to_day_arrays(src)
    mask = (days >= start_d) & (days <= cutoff_d)
    days, vals = days[mask], vals[mask]
    if days.size == 0:
        return None

    known_len, total_len = cutoff_d - start_d + 1, end_d - start_d + 1
    out = np.empty(total_len, dtype=np.float64)
    if days.size == known_len:
        out[:known_len] = vals
    else:
        offsets, vlist = (days - start_d).tolist(), vals.tolist()
        out[:offsets[0]] = vlist[0]
        for i, off in enumerate(offsets):
            nxt = offsets[i + 1] if i + 1 < len(offsets) else known_len
            out[off:nxt] = vlist[i]
    if cutoff_d < end_d:
        out[known_len:] = float(out[:known_len].sum() / known_len)
    index = pd.DatetimeIndex(np.arange(start_d, end_d + 1, dtype=np.int64).view("datetime64[D]"))
    return pd.Series(out, index=index, name=getattr(series, "name", None) or "rate", copy=False)


def _prepare_rate_frame(data):
    if data is None or getattr(data, "empty", True):
        return None
    pd = _pd()
    frame = data.copy()
    if isinstance(frame.columns, pd.MultiIndex):
        frame.columns = frame.columns.get_level_values(0)
    index = pd.to_datetime(frame.index)
    if getattr(index, "tz", None) is not None:
        index = index.tz_localize(None)
    frame.index = index.normalize()
    return frame


def _price_column(frame, name):
    pd = _pd()
    col = frame[name]
    if isinstance(col, pd.DataFrame):
        col = col.iloc[:, 0]
    return pd.Series(col, index=frame.index, dtype="float64")


def _normalize_rate_frame(data, start_date, end_date, *, as_of):
    frame = _prepare_rate_frame(data)
    if frame is None:
        return None
    if "Open" in frame.columns and "Close" in frame.columns:
        daily = (_price_column(frame, "Open") + _price_column(frame, "Close")) / 2
    elif "Close" in frame.columns:
        daily = _price_column(frame, "Close")
    elif "Adj Close" in frame.columns:
        daily = _price_column(frame, "Adj Close")
    else:
        return None
    return fill_month_rate_series(daily, start_date, end_date, as_of=as_of)


def _normalize_close_rate_frame(data, start_date, end_date):
    frame = _prepare_rate_frame(data)
    if frame is None or "Close" not in frame.columns:
        return None
    days, vals = _series_to_day_arrays(_price_column(frame, "Close"))
    mask = (days >= _to_epoch_day(start_date)) & (days <= _to_epoch_day(end_date))
    days, vals = days[mask], vals[mask]
    if days.size == 0:
        return None
    pd = _pd()
    return pd.Series(vals, index=pd.DatetimeIndex(days.astype("datetime64[D]")), name="close", copy=False)


def valid_rate_series(rates_dict, currency):
    """规范并校验计算层收到的单币种汇率序列。"""
    days, vals = extract_rate_arrays(rates_dict, currency)
    pd = _pd()
    return pd.Series(vals, index=pd.DatetimeIndex(days.astype("datetime64[D]")), copy=False)


def annual_rate_stats(rates_dict, currencies):
    """汇总实际交易日收盘汇率，保留未舍入均值供全年预算计算。"""
    if not isinstance(rates_dict, dict):
        raise ValueError("全年汇率必须是「币种: 序列」对象")
    stats = {}
    for raw_currency in currencies:
        currency = str(raw_currency).strip().upper()
        if currency not in rates_dict:
            continue
        days, vals, vsum = extract_rate_arrays(rates_dict, currency, return_sum=True)
        stats[currency] = {
            "average": vsum / vals.size,
            "observation_count": int(vals.size),
            "first_date": _date_iso(int(days[0])),
            "last_date": _date_iso(int(days[-1])),
        }
    return stats
