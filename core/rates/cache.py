"""Thread-safe process cache keyed by currency, date range, and rate kind."""

import datetime
import threading
import time

from .provider import get_historical_close_rates, get_historical_rates

_RATES_CACHE: dict = {}              # Monthly keys also include the rate cutoff date.
_RATES_CACHE_LOCK = threading.Lock()
_RATES_READY = threading.Condition(_RATES_CACHE_LOCK)
_RATES_CACHE_KEY_LOCKS: dict = {}    # Per-key locks prevent duplicate concurrent downloads.
_RATES_CACHE_REFRESHING: dict = {}   # Regular reads wait for forced refreshes counted per key.
RATES_CACHE_DEFAULT_TTL = 60 * 60    # One-hour default cache lifetime.


def _rates_cache_key(currency, start_date, end_date, rate_kind="monthly", *, as_of=None):
    key = (currency, str(start_date), str(end_date), rate_kind)
    if rate_kind == "monthly":
        cutoff = min(str(as_of or datetime.date.today())[:10], str(end_date)[:10])
        return (*key, cutoff)
    return key


def _get_rates_key_lock(key):
    with _RATES_CACHE_LOCK:
        return _RATES_CACHE_KEY_LOCKS.setdefault(key, threading.Lock())


def _cached_rate_is_fresh(cached, end_date, rate_kind, ttl, now=None):
    """Check the cache lifetime and require same-day data for the current month."""
    if not isinstance(cached, tuple) or len(cached) != 2:
        return False
    timestamp = cached[0]
    current_time = time.time() if now is None else now
    try:
        if current_time - float(timestamp) >= ttl:
            return False
    except (TypeError, ValueError):
        return False

    if rate_kind == "monthly":
        today = datetime.date.today()
        try:
            end_day = datetime.date.fromisoformat(str(end_date)[:10])
            fetched_day = datetime.datetime.fromtimestamp(float(timestamp)).date()
        except (OSError, OverflowError, TypeError, ValueError):
            return False
        if ((end_day.year, end_day.month) == (today.year, today.month)
                and fetched_day != today):
            return False
    return True


def _get_historical_rates_cached(currencies, start_date, end_date, *, fetcher, rate_kind,
                                 ttl=RATES_CACHE_DEFAULT_TTL, force=False,
                                 fetcher_kwargs=None):
    """Share the process cache while keeping monthly rates and trading-day Close separate."""
    currencies = tuple(dict.fromkeys(currencies))
    result = {}
    to_fetch = []
    as_of = (fetcher_kwargs or {}).get("as_of")
    force_keys = [_rates_cache_key(curr, start_date, end_date, rate_kind, as_of=as_of) for curr in currencies]
    if force:
        # Regular requests wait during a forced refresh. Keep the last valid value
        # so later regular requests can use it until it expires if the refresh fails.
        with _RATES_CACHE_LOCK:
            for key in force_keys:
                _RATES_CACHE_REFRESHING[key] = _RATES_CACHE_REFRESHING.get(key, 0) + 1
    for curr in currencies:
        key = _rates_cache_key(curr, start_date, end_date, rate_kind, as_of=as_of)
        if not force:
            with _RATES_READY:
                _RATES_READY.wait_for(lambda: key not in _RATES_CACHE_REFRESHING)
                cached = _RATES_CACHE.get(key)
            if _cached_rate_is_fresh(cached, end_date, rate_kind, ttl):
                result[curr] = cached[1]
                continue
        to_fetch.append((curr, key))

    try:
        for curr, key in to_fetch:
            with _get_rates_key_lock(key):
                if not force:
                    with _RATES_CACHE_LOCK:
                        cached = _RATES_CACHE.get(key)
                    if _cached_rate_is_fresh(cached, end_date, rate_kind, ttl):
                        result[curr] = cached[1]
                        continue
                series = fetcher(
                    [curr], start_date, end_date, **(fetcher_kwargs or {}),
                )[curr]
                with _RATES_CACHE_LOCK:
                    _RATES_CACHE[key] = (time.time(), series)
                result[curr] = series
    finally:
        if force:
            with _RATES_READY:
                for key in force_keys:
                    remaining = _RATES_CACHE_REFRESHING.get(key, 0) - 1
                    if remaining > 0:
                        _RATES_CACHE_REFRESHING[key] = remaining
                    else:
                        _RATES_CACHE_REFRESHING.pop(key, None)
                _RATES_READY.notify_all()
    return result


def get_historical_rates_cached(currencies, start_date, end_date, *, as_of,
                                ttl=RATES_CACHE_DEFAULT_TTL, force=False):
    """Fetch monthly exchange rates with process caching for the Web API.

    Return a mapping of currency codes to pandas Series. Concurrent requests for
    the same currency and date range share a download and reuse fresh data.
    force=True bypasses cached reads and refreshes the process cache.
    """
    return _get_historical_rates_cached(
        currencies, start_date, end_date,
        fetcher=get_historical_rates, rate_kind="monthly", ttl=ttl, force=force,
        fetcher_kwargs={"as_of": as_of},
    )


def get_historical_close_rates_cached(currencies, start_date, end_date,
                                      ttl=RATES_CACHE_DEFAULT_TTL, force=False):
    """Return trading-day Close with a separate process cache."""
    return _get_historical_rates_cached(
        currencies, start_date, end_date,
        fetcher=get_historical_close_rates, rate_kind="daily_close", ttl=ttl, force=force,
    )


def get_rates_from_cache(currencies, start_date, end_date, ttl=RATES_CACHE_DEFAULT_TTL, *, as_of=None):
    """Read exchange rates from the process cache.

    The Web layer checks this cache first, then the disk cache, then downloads.
    Return a possibly empty mapping of currency codes to pandas Series.
    """
    result = {}
    for curr in currencies:
        key = _rates_cache_key(curr, start_date, end_date, "monthly", as_of=as_of)
        with _RATES_READY:
            _RATES_READY.wait_for(lambda: key not in _RATES_CACHE_REFRESHING)
            cached = _RATES_CACHE.get(key)
        if _cached_rate_is_fresh(cached, end_date, "monthly", ttl):
            result[curr] = cached[1]
    return result


def purge_rates_cache(start_date, end_date, rate_kind=None):
    """Clear process cache entries for a date range, optionally filtered by rate kind."""
    start_str, end_str = str(start_date), str(end_date)
    with _RATES_CACHE_LOCK:
        stale = [
            key for key in _RATES_CACHE
            if key[1] == start_str and key[2] == end_str
            and (rate_kind is None or key[3] == rate_kind)
        ]
        for k in stale:
            _RATES_CACHE.pop(k, None)
