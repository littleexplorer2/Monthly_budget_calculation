"""按币种、时间范围和行情种类隔离的线程安全进程缓存。"""

import datetime
import threading
import time

from .provider import get_historical_close_rates, get_historical_rates

_RATES_CACHE: dict = {}
_RATES_CACHE_LOCK = threading.Lock()
_RATES_READY = threading.Condition(_RATES_CACHE_LOCK)
_RATES_CACHE_KEY_LOCKS: dict = {}
_RATES_CACHE_REFRESHING: dict = {}
RATES_CACHE_DEFAULT_TTL = 3600


def _rates_cache_key(currency, start_date, end_date, rate_kind="monthly", *, as_of=None):
    key = (currency, str(start_date), str(end_date), rate_kind)
    if rate_kind == "monthly":
        return (*key, min(str(as_of or datetime.date.today())[:10], str(end_date)[:10]))
    return key


def _get_rates_key_lock(key):
    with _RATES_CACHE_LOCK:
        return _RATES_CACHE_KEY_LOCKS.setdefault(key, threading.Lock())


def _cached_rate_is_fresh(cached, end_date, rate_kind, ttl, now=None):
    if not isinstance(cached, tuple) or len(cached) != 2:
        return False
    ts = cached[0]
    try:
        if (time.time() if now is None else now) - float(ts) >= ttl:
            return False
        if rate_kind == "monthly":
            today = datetime.date.today()
            end_day = datetime.date.fromisoformat(str(end_date)[:10])
            if (end_day.year, end_day.month) == (today.year, today.month) \
                    and datetime.datetime.fromtimestamp(float(ts)).date() != today:
                return False
    except (OSError, OverflowError, TypeError, ValueError):
        return False
    return True


def _get_historical_rates_cached(currencies, start_date, end_date, *, fetcher, rate_kind,
                                 ttl=RATES_CACHE_DEFAULT_TTL, force=False, fetcher_kwargs=None):
    currencies = tuple(dict.fromkeys(currencies))
    as_of = (fetcher_kwargs or {}).get("as_of")
    keys = [_rates_cache_key(c, start_date, end_date, rate_kind, as_of=as_of) for c in currencies]
    result, to_fetch = {}, []
    if force:
        with _RATES_CACHE_LOCK:
            for key in keys:
                _RATES_CACHE_REFRESHING[key] = _RATES_CACHE_REFRESHING.get(key, 0) + 1
    for curr, key in zip(currencies, keys):
        if not force:
            with _RATES_READY:
                _RATES_READY.wait_for(lambda k=key: k not in _RATES_CACHE_REFRESHING)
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
                series = fetcher([curr], start_date, end_date, **(fetcher_kwargs or {}))[curr]
                with _RATES_CACHE_LOCK:
                    _RATES_CACHE[key] = (time.time(), series)
                result[curr] = series
    finally:
        if force:
            with _RATES_READY:
                for key in keys:
                    left = _RATES_CACHE_REFRESHING.get(key, 0) - 1
                    if left > 0:
                        _RATES_CACHE_REFRESHING[key] = left
                    else:
                        _RATES_CACHE_REFRESHING.pop(key, None)
                _RATES_READY.notify_all()
    return result


def get_historical_rates_cached(currencies, start_date, end_date, *, as_of,
                                ttl=RATES_CACHE_DEFAULT_TTL, force=False):
    return _get_historical_rates_cached(
        currencies, start_date, end_date, fetcher=get_historical_rates,
        rate_kind="monthly", ttl=ttl, force=force, fetcher_kwargs={"as_of": as_of})


def get_historical_close_rates_cached(currencies, start_date, end_date,
                                      ttl=RATES_CACHE_DEFAULT_TTL, force=False):
    return _get_historical_rates_cached(
        currencies, start_date, end_date, fetcher=get_historical_close_rates,
        rate_kind="daily_close", ttl=ttl, force=force)


def get_rates_from_cache(currencies, start_date, end_date, ttl=RATES_CACHE_DEFAULT_TTL, *, as_of=None):
    result = {}
    for curr in currencies:
        key = _rates_cache_key(curr, start_date, end_date, "monthly", as_of=as_of)
        with _RATES_READY:
            _RATES_READY.wait_for(lambda k=key: k not in _RATES_CACHE_REFRESHING)
            cached = _RATES_CACHE.get(key)
        if _cached_rate_is_fresh(cached, end_date, "monthly", ttl):
            result[curr] = cached[1]
    return result


def purge_rates_cache(start_date, end_date, rate_kind=None):
    s, e = str(start_date), str(end_date)
    with _RATES_CACHE_LOCK:
        for k in [k for k in _RATES_CACHE if k[1] == s and k[2] == e and (rate_kind is None or k[3] == rate_kind)]:
            _RATES_CACHE.pop(k, None)
