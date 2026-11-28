"""Parse legacy v1 archives and normalize shared state fields.

The application.state.v2 module owns the runtime persistence pipeline.
This module parses v1 migration input and normalizes fields reused by v2 documents.
"""

from __future__ import annotations

import datetime as dt
import math
import sys
import re
import threading
from application import config as app_config
from application import contracts as app_contracts
from core.budget import normalize_annual_amounts


APP_STATE_FILE = app_config.DATA_DIR / "app-state.json"



_state_disk_lock = threading.RLock()



def _empty_app_state() -> dict:
    return {
        "version": 1,
        "updatedAt": None,
        "year": None,
        "month": None,
        "itineraryByMonth": {},
        "optionsByMonth": {},
        "overridesByMonth": {},
        "resultsByMonth": {},
        "subscriptionsByMonth": {},
        "annualBudgetsByYear": {},
        "annualResultsByYear": {},
        "assetPortfoliosById": {},
    }



def _compact_results_map(results: dict) -> dict:
    """Remove detailed rates to fit app-state.json and Safari localStorage limits."""
    out = {}
    if not isinstance(results, dict):
        raise ValueError("resultsByMonth must be an object")
    for raw_key, val in results.items():
        key = _month_state_key(raw_key, "resultsByMonth")
        if not isinstance(val, dict):
            raise ValueError(f"resultsByMonth.{key} must be an object")
        out[key] = {k: v for k, v in val.items() if k not in ("rates", "rates_dict")}
    return out



def _normalize_annual_budgets(raw: dict | None) -> dict:
    """Validate annual budget inputs. A missing v1 field becomes an empty object."""
    out: dict[str, dict[str, float]] = {}
    if raw is None:
        return out
    if not isinstance(raw, dict):
        raise ValueError("annualBudgetsByYear must be an object")
    for raw_year, raw_amounts in raw.items():
        year = str(raw_year)
        if not re.fullmatch(r"\d{4}", year) or not (2000 <= int(year) <= 2100):
            raise ValueError(f"annualBudgetsByYear has invalid year {raw_year!r}")
        if not isinstance(raw_amounts, dict):
            raise ValueError(f"annualBudgetsByYear.{year} must be an object mapping currencies to amounts")
        try:
            amounts = normalize_annual_amounts(raw_amounts, path=f"annualBudgetsByYear.{year}")
        except ValueError as exc:
            raise ValueError(f"Invalid annualBudgetsByYear.{year} ({exc})") from exc
        if amounts:
            out[year] = amounts
    return out



def _compact_annual_results(raw: dict | None) -> dict:
    """Validate annual results and retain a compact summary and details."""
    out = {}
    if raw is None:
        return out
    if not isinstance(raw, dict):
        raise ValueError("annualResultsByYear must be an object")
    for raw_year, result in raw.items():
        year = str(raw_year)
        if not re.fullmatch(r"\d{4}", year) or not (2000 <= int(year) <= 2100):
            raise ValueError(f"annualResultsByYear has invalid year {raw_year!r}")
        if not isinstance(result, dict):
            raise ValueError(f"annualResultsByYear.{year} must be a result object")
        compact = {
            key: value for key, value in result.items()
            if key not in ("rates", "rates_dict", "series")
        }
        if not compact:
            raise ValueError(f"annualResultsByYear.{year} cannot be empty")
        result_year = compact.get("year")
        if result_year is not None and (
                isinstance(result_year, bool) or not isinstance(result_year, int)
                or result_year != int(year)):
            raise ValueError(f"annualResultsByYear.{year}.year must match the outer year")
        if "price_field" in compact and compact["price_field"] != "Close":
            raise ValueError(f"annualResultsByYear.{year}.price_field must be Close")
        if ("non_trading_days" in compact
                and compact["non_trading_days"] != "excluded"):
            raise ValueError(
                f"annualResultsByYear.{year}.non_trading_days must be excluded"
            )

        parsed_dates: dict[str, dt.date | None] = {}
        for field in ("start_date", "requested_through", "observed_through"):
            value = compact.get(field)
            if value is None:
                parsed_dates[field] = None
                continue
            if not isinstance(value, str):
                raise ValueError(f"annualResultsByYear.{year}.{field} must be a date string")
            try:
                parsed = dt.date.fromisoformat(value)
            except ValueError as exc:
                raise ValueError(
                    f"annualResultsByYear.{year}.{field} has an invalid date"
                ) from exc
            if parsed.year != int(year):
                raise ValueError(f"annualResultsByYear.{year}.{field} must be in the selected year")
            parsed_dates[field] = parsed
        start_date = parsed_dates["start_date"]
        requested_through = parsed_dates["requested_through"]
        observed_through = parsed_dates["observed_through"]
        if start_date is not None and start_date != dt.date(int(year), 1, 1):
            raise ValueError(f"annualResultsByYear.{year}.start_date must be January 1 of that year")
        if start_date and requested_through and requested_through < start_date:
            raise ValueError(f"annualResultsByYear.{year} has an invalid date range order")
        if observed_through and start_date and observed_through < start_date:
            raise ValueError(f"annualResultsByYear.{year}.observed_through is earlier than the start date")
        if observed_through and requested_through and observed_through > requested_through:
            raise ValueError(f"annualResultsByYear.{year}.observed_through is outside the requested range")
        summary = compact.get("summary")
        details = compact.get("details")
        if not isinstance(summary, dict):
            raise ValueError(f"annualResultsByYear.{year}.summary must be an object")
        total = summary.get("全年预算合计(人民币)")
        if (isinstance(total, bool) or not isinstance(total, (int, float))
                or not (-sys.float_info.max <= total <= sys.float_info.max) or float(total) < 0):
            raise ValueError(
                f"The annual budget total in annualResultsByYear.{year}.summary must be a non-negative finite number"
            )
        if not isinstance(details, list):
            raise ValueError(f"annualResultsByYear.{year}.details must be an array")
        seen_currencies: set[str] = set()
        detail_total = 0.0
        for index, row in enumerate(details):
            path = f"annualResultsByYear.{year}.details[{index}]"
            if not isinstance(row, dict):
                raise ValueError(f"{path} must be an object")
            currency = row.get("currency")
            if not isinstance(currency, str) or not re.fullmatch(r"[A-Z]{2,6}", currency):
                raise ValueError(f"{path}.currency is invalid")
            if currency in seen_currencies:
                raise ValueError(f"{path}.currency duplicates {currency}")
            seen_currencies.add(currency)
            for field in ("amount", "cny_amount"):
                value = row.get(field)
                if (isinstance(value, bool) or not isinstance(value, (int, float))
                        or not (-sys.float_info.max <= value <= sys.float_info.max) or float(value) < 0):
                    raise ValueError(f"{path}.{field} must be a non-negative finite number")
            rate = row.get("average_rate")
            if rate is None:
                if float(row["amount"]) != 0:
                    raise ValueError(f"{path}.average_rate is missing")
                expected_cny = 0.0
            elif (isinstance(rate, bool) or not isinstance(rate, (int, float))
                  or not (-sys.float_info.max <= rate <= sys.float_info.max) or float(rate) <= 0):
                raise ValueError(f"{path}.average_rate must be a positive finite number")
            else:
                expected_cny = round(float(row["amount"]) * float(rate), 2)
            if not math.isclose(
                    float(row["cny_amount"]), expected_cny,
                    rel_tol=0.0, abs_tol=1e-9):
                raise ValueError(f"{path}.cny_amount must equal the amount times the average annual exchange rate")
            detail_total += float(row["cny_amount"])
            if not math.isfinite(detail_total):
                raise ValueError(
                    f"The CNY total in annualResultsByYear.{year}.details exceeds the finite numeric range"
                )

            observation_count = row.get("observation_count")
            if observation_count is not None and (
                    isinstance(observation_count, bool)
                    or not isinstance(observation_count, int)
                    or observation_count < 0):
                raise ValueError(f"{path}.observation_count must be a non-negative integer")
            row_dates = {}
            for field in ("first_date", "last_date"):
                value = row.get(field)
                if value is None:
                    row_dates[field] = None
                    continue
                if not isinstance(value, str):
                    raise ValueError(f"{path}.{field} must be a date string or null")
                try:
                    parsed = dt.date.fromisoformat(value)
                except ValueError as exc:
                    raise ValueError(f"{path}.{field} has an invalid date") from exc
                if parsed.year != int(year):
                    raise ValueError(f"{path}.{field} must be in the selected year")
                row_dates[field] = parsed
            if row_dates["first_date"] and row_dates["last_date"]:
                if row_dates["first_date"] > row_dates["last_date"]:
                    raise ValueError(f"{path} has an invalid exchange rate date range order")
                if start_date and row_dates["first_date"] < start_date:
                    raise ValueError(f"{path}.first_date is outside the annual range")
                if requested_through and row_dates["last_date"] > requested_through:
                    raise ValueError(f"{path}.last_date is outside the requested range")
        expected_total = round(detail_total, 2)
        if not math.isclose(float(total), expected_total, rel_tol=0.0, abs_tol=1e-9):
            raise ValueError(
                f"The annual budget total in annualResultsByYear.{year}.summary does not match the sum of its details"
            )
        if "errors" in compact and not isinstance(compact["errors"], dict):
            raise ValueError(f"annualResultsByYear.{year}.errors must be an object")
        out[year] = compact
    return out


_MANAGED_CURRENCIES = {"CNY", "HKD", "USD"}
_STATE_ID_PATTERN = re.compile(r"[A-Za-z0-9._:-]{1,64}")
_LEGACY_FIXED_OVERRIDE_FIELDS = frozenset({"fixed", "extra"})


def _month_state_key(raw_month, field: str) -> str:
    month = str(raw_month)
    match = re.fullmatch(r"(\d{4})-(\d{2})", month)
    if not match or not (2000 <= int(match.group(1)) <= 2100) or not (1 <= int(match.group(2)) <= 12):
        raise ValueError(f"{field} has an invalid month ({raw_month!r})")
    return month


def _state_amount(value, path: str, *, positive: bool = False) -> float:
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not (-sys.float_info.max <= value <= sys.float_info.max)
            or (float(value) <= 0 if positive else float(value) < 0)):
        qualifier = "a positive finite number" if positive else "a non-negative finite number"
        raise ValueError(f"{path} must be {qualifier}")
    return float(value)


def _state_text(value, path: str, *, max_length: int = 120) -> str:
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > max_length:
        raise ValueError(f"{path} must be a nonempty string with 1 to {max_length} characters")
    return value.strip()


def _state_item_id(value, path: str) -> str:
    if not isinstance(value, str) or not _STATE_ID_PATTERN.fullmatch(value):
        raise ValueError(f"{path} must be 1 to 64 letters, digits, or characters from . _ : -")
    return value


def _normalize_subscriptions(raw: dict | None) -> dict:
    """Validate monthly subscriptions, treating an empty object as a deletion marker."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("subscriptionsByMonth must be an object")
    out = {}
    for raw_month, raw_snapshot in raw.items():
        month = _month_state_key(raw_month, "subscriptionsByMonth")
        path = f"subscriptionsByMonth.{month}"
        if raw_snapshot == {}:
            out[month] = {}
            continue
        if not isinstance(raw_snapshot, dict):
            raise ValueError(f"{path} must be an object")
        unknown = set(raw_snapshot) - {"items", "retiredIds"}
        if unknown:
            raise ValueError(f"{path} contains unknown fields: {', '.join(sorted(unknown))}")
        raw_items = raw_snapshot.get("items")
        if not isinstance(raw_items, list):
            raise ValueError(f"{path}.items must be an array")
        if len(raw_items) > 500:
            raise ValueError(f"{path}.items can contain up to 500 entries")
        raw_retired_ids = raw_snapshot.get("retiredIds", [])
        if not isinstance(raw_retired_ids, list):
            raise ValueError(f"{path}.retiredIds must be an array")
        if len(raw_retired_ids) > 500:
            raise ValueError(f"{path}.retiredIds can contain up to 500 entries")
        retired_ids = []
        seen_retired_ids = set()
        for index, raw_id in enumerate(raw_retired_ids):
            item_id = _state_item_id(raw_id, f"{path}.retiredIds[{index}]")
            if item_id in seen_retired_ids:
                raise ValueError(f"{path}.retiredIds[{index}] duplicates {item_id}")
            seen_retired_ids.add(item_id)
            retired_ids.append(item_id)
        items = []
        seen_ids = set()
        for index, raw_item in enumerate(raw_items):
            item_path = f"{path}.items[{index}]"
            if not isinstance(raw_item, dict):
                raise ValueError(f"{item_path} must be an object")
            unknown = set(raw_item) - {
                "id", "name", "currency", "cycle", "amount",
                "included", "includeByDefault", "appliesTo",
            }
            if unknown:
                raise ValueError(f"{item_path} contains unknown fields: {', '.join(sorted(unknown))}")
            item_id = _state_item_id(raw_item.get("id"), f"{item_path}.id")
            if item_id in seen_ids:
                raise ValueError(f"{item_path}.id duplicates {item_id}")
            seen_ids.add(item_id)
            currency = raw_item.get("currency")
            if not isinstance(currency, str) or currency not in _MANAGED_CURRENCIES:
                raise ValueError(f"{item_path}.currency must be CNY, HKD, or USD")
            cycle = raw_item.get("cycle")
            if cycle not in ("monthly", "yearly"):
                raise ValueError(f"{item_path}.cycle must be monthly or yearly")
            included = raw_item.get("included")
            include_by_default = raw_item.get("includeByDefault")
            if not isinstance(included, bool):
                raise ValueError(f"{item_path}.included must be a Boolean")
            if not isinstance(include_by_default, bool):
                raise ValueError(f"{item_path}.includeByDefault must be a Boolean")
            applies_to = app_contracts.normalize_subscription_applies_to(
                raw_item, f"{item_path}.appliesTo",
            )
            items.append({
                "id": item_id,
                "name": _state_text(raw_item.get("name"), f"{item_path}.name"),
                "currency": currency,
                "cycle": cycle,
                "amount": _state_amount(raw_item.get("amount"), f"{item_path}.amount"),
                "included": included,
                "includeByDefault": include_by_default,
                "appliesTo": applies_to,
            })
        overlap = seen_ids & seen_retired_ids
        if overlap:
            raise ValueError(
                f"{path}.retiredIds cannot contain an ID still present in items ({sorted(overlap)[0]})"
            )
        out[month] = {"items": items, "retiredIds": retired_ids}
    return out


def _normalize_asset_calculation_base(raw, path: str) -> dict:
    """Normalize a legacy CNY-only baseline to a CNY, HKD, and USD object."""
    if isinstance(raw, dict):
        unknown = set(raw) - _MANAGED_CURRENCIES
        if unknown:
            raise ValueError(f"{path} contains unknown currencies: {', '.join(sorted(unknown))}")
        base = {
            currency: _state_amount(raw.get(currency, 0), f"{path}.{currency}")
            for currency in ("CNY", "HKD", "USD")
        }
        if not any(value > 0 for value in base.values()):
            raise ValueError(f"{path} must be greater than zero for at least one currency")
        return base
    legacy_cny = _state_amount(raw, path, positive=True)
    return {"CNY": legacy_cny, "HKD": 0.0, "USD": 0.0}


def _normalize_asset_portfolios(raw: dict | None) -> dict:
    """Validate asset portfolios and keep legacy scalar baselines readable as CNY."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("assetPortfoliosById must be an object")
    out = {}
    for raw_portfolio_id, raw_portfolio in raw.items():
        portfolio_id = str(raw_portfolio_id)
        if portfolio_id != "current":
            raise ValueError(f"assetPortfoliosById has invalid portfolio ID {portfolio_id!r}")
        path = f"assetPortfoliosById.{portfolio_id}"
        if raw_portfolio == {}:
            out[portfolio_id] = {}
            continue
        if not isinstance(raw_portfolio, dict):
            raise ValueError(f"{path} must be an object")
        unknown = set(raw_portfolio) - {"calculationBase", "rates", "items"}
        if unknown:
            raise ValueError(f"{path} contains unknown fields: {', '.join(sorted(unknown))}")
        calculation_base = _normalize_asset_calculation_base(
            raw_portfolio.get("calculationBase"), f"{path}.calculationBase",
        )
        raw_rates = raw_portfolio.get("rates")
        if not isinstance(raw_rates, dict):
            raise ValueError(f"{path}.rates must be an object")
        unknown_rates = set(raw_rates) - _MANAGED_CURRENCIES
        if unknown_rates:
            raise ValueError(f"{path}.rates contains unknown currencies: {', '.join(sorted(unknown_rates))}")
        cny_rate = raw_rates.get("CNY", 1)
        if (isinstance(cny_rate, bool) or not isinstance(cny_rate, (int, float))
                or cny_rate != 1.0):
            raise ValueError(f"{path}.rates.CNY must be 1")
        rates = {"CNY": 1.0}
        for currency in ("HKD", "USD"):
            value = raw_rates.get(currency)
            rates[currency] = None if value is None else _state_amount(
                value, f"{path}.rates.{currency}", positive=True,
            )
        raw_items = raw_portfolio.get("items")
        if not isinstance(raw_items, list):
            raise ValueError(f"{path}.items must be an array")
        if len(raw_items) > 500:
            raise ValueError(f"{path}.items can contain up to 500 entries")
        items = []
        seen_ids = set()
        for index, raw_item in enumerate(raw_items):
            item_path = f"{path}.items[{index}]"
            if not isinstance(raw_item, dict):
                raise ValueError(f"{item_path} must be an object")
            unknown = set(raw_item) - {
                "id", "kind", "location", "name", "purpose", "currency", "amount",
            }
            if unknown:
                raise ValueError(f"{item_path} contains unknown fields: {', '.join(sorted(unknown))}")
            item_id = _state_item_id(raw_item.get("id"), f"{item_path}.id")
            if item_id in seen_ids:
                raise ValueError(f"{item_path}.id duplicates {item_id}")
            seen_ids.add(item_id)
            kind = raw_item.get("kind")
            if kind not in ("cash", "term", "investment"):
                raise ValueError(f"{item_path}.kind must be cash, term, or investment")
            purpose = raw_item.get("purpose")
            if purpose not in ("spending", "reserve", "other"):
                raise ValueError(f"{item_path}.purpose must be spending, reserve, or other")
            currency = raw_item.get("currency")
            if not isinstance(currency, str) or currency not in _MANAGED_CURRENCIES:
                raise ValueError(f"{item_path}.currency must be CNY, HKD, or USD")
            items.append({
                "id": item_id,
                "kind": kind,
                "location": _state_text(raw_item.get("location"), f"{item_path}.location"),
                "name": _state_text(raw_item.get("name"), f"{item_path}.name"),
                "purpose": purpose,
                "currency": currency,
                "amount": _state_amount(raw_item.get("amount"), f"{item_path}.amount"),
            })
        out[portfolio_id] = {
            "calculationBase": calculation_base,
            "rates": rates,
            "items": items,
        }
    return out


def _normalize_overrides(raw: dict | None) -> dict:
    """Read legacy month snapshots and discard obsolete fixed and extra budget overrides."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("app-state.overridesByMonth must be an object")
    out = {}
    for raw_month, snapshot in raw.items():
        month = _month_state_key(raw_month, "overridesByMonth")
        if not isinstance(snapshot, dict):
            raise ValueError(f"overridesByMonth.{month} must be an object")
        clean = dict(snapshot)
        for field in _LEGACY_FIXED_OVERRIDE_FIELDS:
            clean.pop(field, None)
        out[month] = clean
    return out



def _normalize_app_state(raw: dict | None) -> dict:
    state = _empty_app_state()
    if raw is None:
        return state
    if not isinstance(raw, dict):
        raise ValueError("app-state must contain a top-level object")
    if isinstance(raw.get("version"), int) and not isinstance(raw.get("version"), bool):
        state["version"] = raw["version"]
    if isinstance(raw.get("updatedAt"), str):
        state["updatedAt"] = raw["updatedAt"]
    year, month = raw.get("year"), raw.get("month")
    if year is not None:
        if isinstance(year, bool) or not isinstance(year, int) or not (2000 <= year <= 2100):
            raise ValueError("app-state.year must be an integer from 2000 to 2100 or null")
        state["year"] = year
    if month is not None:
        if isinstance(month, bool) or not isinstance(month, int) or not (1 <= month <= 12):
            raise ValueError("app-state.month must be an integer from 1 to 12 or null")
        state["month"] = month
    for field in (
            "itineraryByMonth", "optionsByMonth", "overridesByMonth",
            "resultsByMonth", "subscriptionsByMonth", "annualBudgetsByYear",
            "annualResultsByYear", "assetPortfoliosById"):
        if field in raw and raw[field] is not None and not isinstance(raw[field], dict):
            raise ValueError(f"app-state.{field} must be an object")
    val = raw.get("optionsByMonth")
    if isinstance(val, dict):
        options = {}
        for raw_month, month_options in val.items():
            month = _month_state_key(raw_month, "optionsByMonth")
            if not isinstance(month_options, dict):
                raise ValueError(f"optionsByMonth.{month} must be an object")
            options[month] = dict(month_options)
        state["optionsByMonth"] = options
    state["overridesByMonth"] = _normalize_overrides(raw.get("overridesByMonth"))
    state["resultsByMonth"] = _compact_results_map(raw.get("resultsByMonth") or {})
    state["subscriptionsByMonth"] = _normalize_subscriptions(raw.get("subscriptionsByMonth"))
    state["annualBudgetsByYear"] = _normalize_annual_budgets(raw.get("annualBudgetsByYear"))
    state["annualResultsByYear"] = _compact_annual_results(raw.get("annualResultsByYear"))
    state["assetPortfoliosById"] = _normalize_asset_portfolios(raw.get("assetPortfoliosById"))
    return state



def _iter_days(start: str, end: str) -> list[str]:
    """Enumerate an inclusive calendar range independently of time zones and daylight saving."""
    try:
        cur = dt.date.fromisoformat(str(start).strip())
        last = dt.date.fromisoformat(str(end).strip())
    except (TypeError, ValueError):
        return []
    if cur > last:
        return []
    days = []
    while cur <= last:
        days.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return days



def _ranges_from_days(days: list[str]) -> list[dict]:
    uniq = sorted(set(days))
    if not uniq:
        return []
    ranges = []
    start = prev = uniq[0]
    for day in uniq[1:]:
        try:
            consecutive = dt.date.fromisoformat(day) == dt.date.fromisoformat(prev) + dt.timedelta(days=1)
        except ValueError:
            consecutive = False
        if consecutive:
            prev = day
            continue
        ranges.append({"start": start, "end": prev})
        start = prev = day
    ranges.append({"start": start, "end": prev})
    return ranges



def _is_default_options(opt) -> bool:
    if not isinstance(opt, dict):
        return True
    region = "Overseas" if opt.get("region") == "Overseas" else "Mainland"
    travel = bool(opt.get("includeTravel"))
    sel = opt.get("travelSelected")
    has_sel = isinstance(sel, list) and len(sel) > 0
    return region == "Mainland" and not travel and not has_sel and not opt.get("savedAt")



def _fill_options_from_results(options: dict, results: dict) -> dict:
    out = dict(options or {})
    for month, res in (results or {}).items():
        if not isinstance(res, dict):
            continue
        summary = res.get("summary") if isinstance(res.get("summary"), dict) else {}
        region = res.get("region") or summary.get("居住区域")
        include = res.get("includeTravel")
        cur = out.get(month)
        if cur and not _is_default_options(cur):
            continue
        next_opt = dict(cur) if isinstance(cur, dict) else {
            "region": "Mainland", "includeTravel": False, "travelSelected": None,
        }
        if region in ("Mainland", "Overseas"):
            next_opt["region"] = region
        if include is not None:
            next_opt["includeTravel"] = bool(include)
        out[month] = next_opt
    return out
