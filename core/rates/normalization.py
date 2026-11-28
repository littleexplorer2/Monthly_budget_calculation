"""Normalize monthly calendar-day rates and annual trading-day Close separately."""

import math

import pandas as pd

def fill_month_rate_series(series, start_date, end_date, *, as_of):
    """Fill calendar-day rates and estimate future days with month-to-date average.

    Weekends and holidays up to ``as_of`` use the nearest available rate. For the
    current month, dates after ``as_of`` use the average of all elapsed calendar
    days in that month instead of the latest single-day rate.
    """
    start = pd.Timestamp(start_date).normalize()
    end = pd.Timestamp(end_date).normalize()
    if as_of is None:
        raise ValueError("Monthly rate normalization requires an explicit as_of date")
    today = pd.Timestamp(as_of).normalize()
    cutoff = min(end, today)

    values = pd.Series(series, dtype="float64").copy()
    index = pd.to_datetime(values.index)
    if getattr(index, "tz", None) is not None:
        index = index.tz_localize(None)
    values.index = index.normalize()
    values = values.groupby(level=0).last().sort_index()
    values = values[(values.index >= start) & (values.index <= cutoff)].dropna()
    values = values[values.map(lambda value: math.isfinite(float(value)) and float(value) > 0)]
    if values.empty:
        return None

    known = values.reindex(pd.date_range(start, cutoff)).ffill().bfill()
    completed = known.reindex(pd.date_range(start, end))
    if cutoff < end:
        completed.loc[completed.index > cutoff] = float(known.mean())
    else:
        completed = completed.ffill().bfill()
    completed.name = getattr(series, "name", None) or "rate"
    return completed


def _prepare_rate_frame(data):
    """Normalize the column levels and date index of a single yfinance ticker."""
    if data is None or getattr(data, "empty", True):
        return None

    frame = data.copy()
    if isinstance(frame.columns, pd.MultiIndex):
        frame.columns = frame.columns.get_level_values(0)
    index = pd.to_datetime(frame.index)
    if getattr(index, "tz", None) is not None:
        index = index.tz_localize(None)
    frame.index = index.normalize()
    return frame


def _price_column(frame, name):
    """Extract one price column and preserve the date index even for one-row data."""
    values = frame[name]
    if isinstance(values, pd.DataFrame):
        values = values.iloc[:, 0]
    return pd.Series(values, index=frame.index, dtype="float64")


def _normalize_rate_frame(data, start_date, end_date, *, as_of):
    """Normalize yfinance data into daily rates for the monthly budget.

    Accept both yfinance column formats.
    - yfinance 1.x can return pandas MultiIndex columns such as ('Close', 'HKDCNY=X').
    - Older versions return flat columns such as 'Open', 'Close', and 'Adj Close'.
    Normalize both timezone-aware and timezone-naive indexes to timezone-naive dates.
    """
    frame = _prepare_rate_frame(data)
    if frame is None:
        return None

    # Prefer the mean of Open and Close for monthly rates.
    if "Open" in frame.columns and "Close" in frame.columns:
        daily_rates = (_price_column(frame, "Open") + _price_column(frame, "Close")) / 2
    elif "Close" in frame.columns:
        daily_rates = _price_column(frame, "Close")
    elif "Adj Close" in frame.columns:
        daily_rates = _price_column(frame, "Adj Close")
    else:
        return None

    # Align to the whole month and fill gaps for weekends, holidays, and future dates.
    return fill_month_rate_series(daily_rates, start_date, end_date, as_of=as_of)


def _normalize_close_rate_frame(data, start_date, end_date):
    """Extract actual trading-day Close for the annual budget's average closing rate.

    Keep only observed Close values on trading days.
    """
    frame = _prepare_rate_frame(data)
    if frame is None:
        return None
    # The annual API promises actual Close observations. An absent Close column
    # would make Adj Close a different input from the stated data contract.
    if "Close" not in frame.columns:
        return None
    values = pd.to_numeric(_price_column(frame, "Close"), errors="coerce")
    start = pd.Timestamp(start_date).normalize()
    end = pd.Timestamp(end_date).normalize()
    values = values[(values.index >= start) & (values.index <= end)]
    values = values.groupby(level=0).last().dropna().sort_index()
    values = values[values.map(lambda value: math.isfinite(float(value)) and float(value) > 0)]
    if values.empty:
        return None
    values.name = "close"
    return values


def valid_rate_series(rates_dict, currency):
    """Normalize and validate the calculation layer's rate series for one currency."""
    if not isinstance(rates_dict, dict) or currency not in rates_dict:
        raise ValueError(f"Exchange rate data is missing for {currency}")
    raw = rates_dict[currency]
    if not isinstance(raw, pd.Series) or raw.empty:
        raise ValueError(f"Exchange rate data for {currency} is empty or invalid")
    try:
        index = pd.to_datetime(raw.index)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Exchange rate data for {currency} contains invalid dates") from exc
    if getattr(index, "tz", None) is not None:
        index = index.tz_localize(None)
    values = pd.to_numeric(pd.Series(raw.to_numpy(), index=index.normalize()), errors="coerce")
    values = values.groupby(level=0).last().sort_index().dropna()
    values = values[values.map(lambda value: math.isfinite(float(value)) and float(value) > 0)]
    if values.empty:
        raise ValueError(f"No valid positive exchange rates are available for {currency}")
    return values


def annual_rate_stats(rates_dict, currencies):
    """Summarize trading-day closing rates, retaining the unrounded mean for calculations.

    Compute the annual mean directly from observed positive rates on trading days,
    with each observation weighted equally. The caller handles missing currencies and download errors.
    """
    if not isinstance(rates_dict, dict):
        raise ValueError("Annual exchange rates must be an object mapping currency codes to series")
    stats = {}
    for raw_currency in currencies:
        currency = str(raw_currency).strip().upper()
        if currency not in rates_dict:
            continue
        values = valid_rate_series(rates_dict, currency)
        stats[currency] = {
            "average": float(values.mean()),
            "observation_count": int(values.size),
            "first_date": values.index[0].strftime("%Y-%m-%d"),
            "last_date": values.index[-1].strftime("%Y-%m-%d"),
        }
    return stats
