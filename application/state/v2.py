"""Store v2 month and global entities and migrate legacy v1 state once.

Runtime data uses data/months/YYYY-MM.json and data/global.json.
migrate_v1_to_v2 reads app-state.json at startup when needed and archives its
original bytes. The runtime uses v2 as the sole persistence path.
"""

from __future__ import annotations

import copy
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import time
import uuid

from application import backups as app_backups
from application import config as app_config
from application import contracts as app_contracts
from application import defaults as app_defaults
from core import standards as core_standards
from core import storage

from . import service as legacy


SCHEMA_VERSION = 2
_MONTH_MUTABLE_FIELDS = ("itinerary", "options", "standards", "subscriptions", "result")
_GLOBAL_MUTABLE_FIELDS = (
    "annualBudgetsByYear", "annualResultsByYear", "assetPortfoliosById",
)
_V1_TOP_LEVEL_FIELDS = {
    "version", "updatedAt", "year", "month", "itineraryByMonth",
    "optionsByMonth", "overridesByMonth", "resultsByMonth",
    "subscriptionsByMonth", "annualBudgetsByYear", "annualResultsByYear",
    "assetPortfoliosById",
}
APP_STATE_FILE = legacy.APP_STATE_FILE
GLOBAL_STATE_FILE = app_config.GLOBAL_STATE_FILE
MONTHS_DIR = app_config.MONTHS_DIR
LEGACY_DATA_DIR = app_config.LEGACY_DATA_DIR


# Use microseconds for readable revisions and keep revisions distinct if the clock stalls or moves backward.
_revision_floor = 0


def _fresh_revision(*previous: int) -> int:
    global _revision_floor
    _revision_floor = max(time.time_ns() // 1000, _revision_floor + 1, max(previous, default=0) + 1)
    return _revision_floor


_empty_global_revision = _fresh_revision()


def _utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _json_text(value: dict) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2) + "\n"


def _sha256_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _month_key(raw, field: str = "month") -> str:
    return legacy._month_state_key(raw, field)


def _month_path(month: str) -> Path:
    return MONTHS_DIR / f"{_month_key(month)}.json"


def _normalize_name_map(raw, field: str) -> dict[str, str]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError(f"{field} must be an object")
    out: dict[str, str] = {}
    for raw_key, raw_name in raw.items():
        key = str(raw_key).strip()
        name = str(raw_name).strip()
        if not key or len(key) > 120:
            raise ValueError(f"{field} contains an invalid identifier")
        if not name or len(name) > 120:
            raise ValueError(f"{field}.{key} must have 1 to 120 characters")
        out[key] = name
    return out


def _normalize_custom_locations(raw) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError("standards.custom_locations must be an array")
    out: list[dict] = []
    seen: set[str] = set()
    for index, item in enumerate(raw):
        path = f"standards.custom_locations[{index}]"
        if not isinstance(item, dict):
            raise ValueError(f"{path} must be an object")
        key = str(item.get("key", "")).strip()
        name = str(item.get("name", "")).strip()
        category = str(item.get("category", "")).strip()
        currency = str(item.get("currency", "")).strip().upper()
        if not key or len(key) > 120 or key in seen:
            raise ValueError(f"{path}.key is empty, too long, or duplicated")
        if not name or len(name) > 120:
            raise ValueError(f"{path}.name must have 1 to 120 characters")
        if category not in ("variable", "travel"):
            raise ValueError(f"{path}.category must be variable or travel")
        if not re.fullmatch(r"[A-Z]{2,6}", currency):
            raise ValueError(f"{path}.currency is invalid")
        seen.add(key)
        out.append({"key": key, "name": name, "category": category, "currency": currency})
    return out


def _normalize_locations(raw, *, variable: dict, travel: dict,
                         location_names: dict, currency_names: dict) -> list[dict]:
    by_key: dict[str, dict] = {}
    if raw is not None:
        if not isinstance(raw, list):
            raise ValueError("standards._locations must be an array")
        for index, item in enumerate(raw):
            path = f"standards._locations[{index}]"
            if not isinstance(item, dict):
                raise ValueError(f"{path} must be an object")
            key = str(item.get("key", "")).strip()
            name = str(item.get("name", key)).strip()
            category = str(item.get("category", "")).strip()
            currency = str(item.get("currency", "")).strip().upper()
            if not key or key in by_key:
                raise ValueError(f"{path}.key is empty or duplicated")
            if category not in ("variable", "travel"):
                raise ValueError(f"{path}.category is invalid")
            if not re.fullmatch(r"[A-Z]{2,6}", currency):
                raise ValueError(f"{path}.currency is invalid")
            by_key[key] = {
                "key": key,
                "name": name or key,
                "category": category,
                "currency": currency,
                "currency_name": str(item.get("currency_name") or currency_names.get(currency) or currency),
            }
    for category, standards in (("variable", variable), ("travel", travel)):
        for key, currency_values in standards.items():
            currency = next(iter(currency_values))
            expected = {
                "key": key,
                "name": location_names.get(key, key),
                "category": category,
                "currency": currency,
                "currency_name": currency_names.get(currency, currency),
            }
            current = by_key.get(key)
            if current and (current["category"] != category or current["currency"] != currency):
                raise ValueError(f"standards._locations.{key} does not match the budget standards")
            by_key[key] = current or expected
    return list(by_key.values())


def normalize_month_standards(raw: dict | None) -> dict:
    """Validate the monthly snapshot of daily residence and travel standards.

    Monthly subscriptions provide fixed costs, and the extra budget is zero.
    Store only daily residence and travel standards in the monthly snapshot.
    """
    if not isinstance(raw, dict):
        raise ValueError("month.standards must be a complete object")
    allowed = {
        "_snapshot", "variable", "travel", "custom_locations", "custom_currencies",
        "_locations", "_location_names", "_currency_names", "location_names", "currency_names",
    }
    unknown = set(raw) - allowed
    if unknown:
        raise ValueError(f"month.standards contains unknown fields: {', '.join(sorted(unknown))}")
    location_names = _normalize_name_map(
        raw.get("_location_names") or raw.get("location_names"),
        "standards._location_names",
    )
    currency_names = _normalize_name_map(
        raw.get("_currency_names") or raw.get("currency_names"),
        "standards._currency_names",
    )
    normalized = core_standards.normalize_defaults_payload({
        "variable": raw.get("variable"),
        "travel": raw.get("travel") or {},
        "fixed": {"Mainland": {"CNY": 0}, "Overseas": {"CNY": 0}},
        "extra": {"CNY": 0, "HKD": 0, "USD": 0},
        "location_names": location_names,
        "currency_names": currency_names,
    }, default_extra={"CNY": 0, "HKD": 0, "USD": 0})
    custom_locations = _normalize_custom_locations(raw.get("custom_locations"))
    custom_currencies = _normalize_name_map(
        raw.get("custom_currencies"), "standards.custom_currencies",
    )
    locations = _normalize_locations(
        raw.get("_locations"),
        variable=normalized["variable"],
        travel=normalized["travel"],
        location_names=normalized["location_names"],
        currency_names=normalized["currency_names"],
    )
    return {
        "_snapshot": True,
        "variable": normalized["variable"],
        "travel": normalized["travel"],
        "custom_locations": custom_locations,
        "custom_currencies": custom_currencies,
        "_locations": locations,
        "_location_names": normalized["location_names"],
        "_currency_names": normalized["currency_names"],
    }


def default_month_standards(defaults: dict | None = None) -> dict:
    # Freeze built-in and user-saved labels together in each month snapshot.
    # The historical built-in labels are part of deterministic migration hashes.
    from application import metadata as app_metadata

    defaults = defaults or app_defaults.default_standards_snapshot()
    location_names = app_metadata.location_names(defaults["location_names"])
    currency_names = app_metadata.currency_names(defaults["currency_names"])
    locations = []
    for category in ("variable", "travel"):
        for key, values in defaults[category].items():
            currency = next(iter(values))
            locations.append({
                "key": key,
                "name": location_names.get(key, key),
                "category": category,
                "currency": currency,
                "currency_name": currency_names.get(currency, currency),
            })
    return normalize_month_standards({
        "_snapshot": True,
        "variable": defaults["variable"],
        "travel": defaults["travel"],
        "custom_locations": [],
        "custom_currencies": {},
        "_locations": locations,
        "_location_names": location_names,
        "_currency_names": currency_names,
    })


def normalize_itinerary(raw, month: str) -> dict:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("month.itinerary must be an object")
    expected_year, expected_month = map(int, month.split("-"))
    owners: dict[str, str] = {}
    out: dict[str, list[dict]] = {}
    for raw_location, raw_ranges in raw.items():
        location = str(raw_location).strip()
        if not location or len(location) > 120:
            raise ValueError("month.itinerary contains an invalid location")
        if not isinstance(raw_ranges, list):
            raise ValueError(f"month.itinerary.{location} must be an array")
        days: list[str] = []
        for index, raw_range in enumerate(raw_ranges):
            path = f"month.itinerary.{location}[{index}]"
            if not isinstance(raw_range, dict):
                raise ValueError(f"{path} must be an object")
            unknown = set(raw_range) - {"start", "end"}
            if unknown:
                raise ValueError(f"{path} contains unknown fields: {', '.join(sorted(unknown))}")
            start, end = raw_range.get("start"), raw_range.get("end")
            if not isinstance(start, str) or not isinstance(end, str):
                raise ValueError(f"{path} is missing a start or end date")
            try:
                parsed_start = dt.date.fromisoformat(start)
                parsed_end = dt.date.fromisoformat(end)
            except ValueError as exc:
                raise ValueError(f"{path} has an invalid date") from exc
            if parsed_start > parsed_end:
                raise ValueError(f"{path} starts after it ends")
            if ((parsed_start.year, parsed_start.month) != (expected_year, expected_month)
                    or (parsed_end.year, parsed_end.month) != (expected_year, expected_month)):
                raise ValueError(f"{path} falls outside {month}")
            days.extend(legacy._iter_days(start, end))
        unique_days = sorted(set(days))
        for day in unique_days:
            other = owners.get(day)
            if other is not None and other != location:
                raise ValueError(f"{day} is assigned to both {other} and {location}")
            owners[day] = location
        if unique_days:
            out[location] = legacy._ranges_from_days(unique_days)
    return out


def normalize_options(raw) -> dict:
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError("month.options must be an object")
    unknown = set(raw) - {"region", "includeTravel", "travelSelected", "savedAt"}
    if unknown:
        raise ValueError(f"month.options contains unknown fields: {', '.join(sorted(unknown))}")
    region = raw.get("region", "Mainland")
    if region not in ("Mainland", "Overseas"):
        raise ValueError("month.options.region must be Mainland or Overseas")
    include_travel = raw.get("includeTravel", False)
    if not isinstance(include_travel, bool):
        raise ValueError("month.options.includeTravel must be a Boolean")
    selected = raw.get("travelSelected")
    if selected is not None:
        if not isinstance(selected, list):
            raise ValueError("month.options.travelSelected must be an array or null")
        selected = list(dict.fromkeys(str(item).strip() for item in selected if str(item).strip()))
    out = {
        "region": region,
        "includeTravel": include_travel,
        "travelSelected": selected,
    }
    if isinstance(raw.get("savedAt"), str):
        out["savedAt"] = raw["savedAt"]
    return out


def normalize_subscriptions(raw, month: str) -> dict:
    normalized = legacy._normalize_subscriptions({month: raw or {"items": [], "retiredIds": []}})
    return normalized[month]


def normalize_result(raw, month: str):
    if raw is None:
        return None
    result = legacy._compact_results_map({month: raw})[month]
    input_revision = result.get("inputRevision")
    if input_revision is not None and (
            isinstance(input_revision, bool) or not isinstance(input_revision, int)
            or input_revision < 1):
        raise ValueError("month.result.inputRevision must be a positive integer")
    if "stale" in result and not isinstance(result["stale"], bool):
        raise ValueError("month.result.stale must be a Boolean")
    if "staleReason" in result and result["staleReason"] is not None \
            and not isinstance(result["staleReason"], str):
        raise ValueError("month.result.staleReason must be a string or null")
    return result


def normalize_month_document(raw: dict, *, expected_month: str | None = None) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("The month entity must be an object")
    unknown = set(raw) - {
        "schemaVersion", "month", "createdAt", "createdFrom", "revision", "updatedAt",
        "itinerary", "options", "standards", "subscriptions", "result",
    }
    if unknown:
        raise ValueError(f"The month entity contains unknown fields: {', '.join(sorted(unknown))}")
    schema = raw.get("schemaVersion")
    if schema != SCHEMA_VERSION:
        raise ValueError(f"The month entity schemaVersion must be {SCHEMA_VERSION}")
    month = _month_key(raw.get("month"), "month.month")
    if expected_month is not None and month != _month_key(expected_month):
        raise ValueError(f"Month identifier {month} does not match the file name {expected_month}")
    revision = raw.get("revision")
    if isinstance(revision, bool) or not isinstance(revision, int) or revision < 1:
        raise ValueError("The month entity revision must be a positive integer")
    updated_at = raw.get("updatedAt")
    if not isinstance(updated_at, str) or not updated_at:
        raise ValueError("The month entity updatedAt must be a nonempty string")
    created_at = raw.get("createdAt")
    if not isinstance(created_at, str) or not created_at:
        raise ValueError("The month entity createdAt must be a nonempty string")
    created_from = raw.get("createdFrom")
    if not isinstance(created_from, dict) or set(created_from) != {"kind", "defaultsRevision"}:
        raise ValueError("The month entity createdFrom must include kind and defaultsRevision")
    created_kind = created_from.get("kind")
    defaults_revision = created_from.get("defaultsRevision")
    if created_kind not in ("defaults", "migrated-v1"):
        raise ValueError("The month entity createdFrom.kind is invalid")
    if not isinstance(defaults_revision, str) or not re.fullmatch(r"[0-9a-f]{64}", defaults_revision):
        raise ValueError("The month entity createdFrom.defaultsRevision must be a 64-character SHA-256 digest")
    return {
        "schemaVersion": SCHEMA_VERSION,
        "month": month,
        "createdAt": created_at,
        "createdFrom": {
            "kind": created_kind,
            "defaultsRevision": defaults_revision,
        },
        "revision": revision,
        "updatedAt": updated_at,
        "itinerary": normalize_itinerary(raw.get("itinerary"), month),
        "options": normalize_options(raw.get("options")),
        "standards": normalize_month_standards(raw.get("standards")),
        "subscriptions": normalize_subscriptions(raw.get("subscriptions"), month),
        "result": normalize_result(raw.get("result"), month),
    }


def _empty_global() -> dict:
    return {
        "schemaVersion": SCHEMA_VERSION,
        "revision": _empty_global_revision,
        "updatedAt": None,
        "selectedMonth": None,
        "annualBudgetsByYear": {},
        "annualResultsByYear": {},
        "assetPortfoliosById": {},
    }


def normalize_global_document(raw: dict | None, *, assess_results: bool = True) -> dict:
    if raw is None:
        return _empty_global()
    if not isinstance(raw, dict):
        raise ValueError("global.json must contain a top-level object")
    unknown = set(raw) - {
        "schemaVersion", "revision", "updatedAt", "selectedMonth",
        "annualBudgetsByYear", "annualResultsByYear", "assetPortfoliosById",
    }
    if unknown:
        raise ValueError(f"global.json contains unknown fields: {', '.join(sorted(unknown))}")
    if raw.get("schemaVersion") != SCHEMA_VERSION:
        raise ValueError(f"The global.json schemaVersion must be {SCHEMA_VERSION}")
    revision = raw.get("revision")
    if isinstance(revision, bool) or not isinstance(revision, int) or revision < 0:
        raise ValueError("The global.json revision must be a non-negative integer")
    updated_at = raw.get("updatedAt")
    if updated_at is not None and not isinstance(updated_at, str):
        raise ValueError("The global.json updatedAt must be a string or null")
    selected = raw.get("selectedMonth")
    if selected is not None:
        selected = _month_key(selected, "global.selectedMonth")
    budgets = legacy._normalize_annual_budgets(raw.get("annualBudgetsByYear"))
    results = legacy._compact_annual_results(raw.get("annualResultsByYear"))
    for year, result in results.items():
        if not assess_results or result.get("stale"):
            continue
        amounts = budgets.get(year, {})
        calculated = {row["currency"]: row["amount"] for row in result["details"]}
        currencies = ("CNY", "HKD", "USD")
        if (any(calculated.get(code, 0) != amounts.get(code, 0) for code in currencies)
                or any(row["currency"] not in currencies and row["cny_amount"] for row in result["details"])):
            result.update(stale=True, staleReason="年度结果与当前三币种输入不一致，请重新计算")
    return {
        "schemaVersion": SCHEMA_VERSION,
        "revision": revision,
        "updatedAt": updated_at,
        "selectedMonth": selected,
        "annualBudgetsByYear": budgets,
        "annualResultsByYear": results,
        "assetPortfoliosById": legacy._normalize_asset_portfolios(raw.get("assetPortfoliosById")),
    }


def _read_month_unlocked(month: str) -> dict | None:
    path = _month_path(month)
    raw = storage.read_json_file(path, strict=True)
    return None if raw is None else normalize_month_document(raw, expected_month=month)


def load_month(month: str) -> dict | None:
    with legacy._state_disk_lock:
        return _read_month_unlocked(_month_key(month))


def _read_global_unlocked(*, assess_results: bool = True) -> dict:
    return normalize_global_document(storage.read_json_file(GLOBAL_STATE_FILE, strict=True), assess_results=assess_results)


def load_global() -> dict:
    with legacy._state_disk_lock:
        return _read_global_unlocked()


def scan_months() -> tuple[dict[str, dict], dict[str, str]]:
    """Read available months and report corrupt ones individually."""
    with legacy._state_disk_lock:
        if not MONTHS_DIR.exists():
            return {}, {}
        out: dict[str, dict] = {}
        errors: dict[str, str] = {}
        for path in sorted(MONTHS_DIR.glob("*.json")):
            try:
                month = _month_key(path.stem, "Month file name")
                if month in out:
                    raise ValueError(f"Duplicate month file for {month}")
                raw = storage.read_json_file(path, strict=True)
                out[month] = normalize_month_document(raw, expected_month=month)
            except (OSError, ValueError) as exc:
                errors[path.name] = str(exc)
        return out, errors


def list_months() -> dict[str, dict]:
    months, errors = scan_months()
    if errors:
        detail = ", ".join(f"{name}: {message}" for name, message in sorted(errors.items()))
        raise ValueError(f"Month entity validation failed ({detail})")
    return months


def _month_item_from_default(item: dict) -> dict:
    include = bool(item.get("includeByDefault", True))
    return {
        "id": str(item["id"]),
        "name": str(item["name"]),
        "currency": str(item["currency"]),
        "cycle": str(item["cycle"]),
        "amount": float(item["amount"]),
        "included": include,
        "includeByDefault": include,
        "appliesTo": app_contracts.normalize_subscription_applies_to(
            item, f"default subscriptions.{item['id']}.appliesTo",
        ),
    }


def _subscriptions_for_new_month(month: str, existing: dict[str, dict],
                                 defaults: dict | None = None) -> dict:
    previous_key = max((key for key in existing if key < month), default=None)
    previous = existing[previous_key]["subscriptions"] if previous_key else None
    defaults = defaults or app_defaults.default_standards_snapshot()
    configured = bool(defaults["subscriptions_configured"])
    catalog = defaults["subscriptions"] if configured else None
    retired = set(str(item) for item in ((previous or {}).get("retiredIds") or []))
    previous_items = (previous or {}).get("items") or []
    inherited: list[dict] = []
    if catalog is not None:
        by_id = {str(item["id"]): item for item in catalog}
        inherited_ids: set[str] = set()
        for old in previous_items:
            item_id = str(old["id"])
            default = by_id.get(item_id)
            if (item_id in retired or not old.get("includeByDefault") or default is None
                    or not default.get("includeByDefault")):
                retired.add(item_id)
                continue
            next_item = _month_item_from_default(default)
            next_item["included"] = True
            next_item["includeByDefault"] = True
            next_item["appliesTo"] = copy.deepcopy(old["appliesTo"])
            inherited.append(next_item)
            inherited_ids.add(item_id)
        for default in catalog:
            item_id = str(default["id"])
            if default.get("includeByDefault") and item_id not in inherited_ids and item_id not in retired:
                inherited.append(_month_item_from_default(default))
    else:
        for old in previous_items:
            item_id = str(old["id"])
            if item_id in retired or not old.get("includeByDefault"):
                retired.add(item_id)
                continue
            next_item = copy.deepcopy(old)
            next_item["included"] = True
            next_item["includeByDefault"] = True
            inherited.append(next_item)
    return normalize_subscriptions({"items": inherited, "retiredIds": sorted(retired)}, month)


def ensure_month(month: str, *, expected_defaults_revision: str | None = None) -> tuple[dict, bool]:
    month = _month_key(month)
    year, month_number = map(int, month.split("-"))
    app_contracts.validate_year_month(year, month_number)
    with legacy._state_disk_lock:
        existing = _read_month_unlocked(month)
        if existing is not None:
            return existing, False
        months = list_months()
        with app_defaults.defaults_disk_lock:
            if app_defaults.defaults_load_error():
                raise ValueError(
                    "data/defaults.json is corrupt. New months need valid default settings. "
                    "Back up the file, then explicitly restore the defaults."
                )
            defaults = app_defaults.default_standards_snapshot()
            if (expected_defaults_revision is not None
                    and expected_defaults_revision != defaults["revision"]):
                raise app_defaults.DefaultsRevisionConflict(
                    "The default budget standards changed after you confirmed the new month. Refresh the default settings and try again."
                )
            created_at = dt.datetime.now(dt.timezone.utc).isoformat(timespec="microseconds")
            document = normalize_month_document({
                "schemaVersion": SCHEMA_VERSION,
                "month": month,
                "createdAt": created_at,
                "createdFrom": {
                    "kind": "defaults",
                    "defaultsRevision": defaults["revision"],
                },
                "revision": _fresh_revision(),
                "updatedAt": created_at,
                "itinerary": {},
                "options": {"region": "Mainland", "includeTravel": False, "travelSelected": None},
                "standards": default_month_standards(defaults),
                "subscriptions": _subscriptions_for_new_month(month, months, defaults),
                "result": None,
            }, expected_month=month)
        if not GLOBAL_STATE_FILE.exists():
            if APP_STATE_FILE.exists() or months:
                raise ValueError("Month storage is incomplete. Finish migration or restore a complete backup first.")
            storage.atomic_write_text(GLOBAL_STATE_FILE, _json_text(_empty_global()))
        storage.atomic_write_text(_month_path(month), _json_text(document))
        return document, True


def _write_candidate(data, fields, revision, minimum_revision):
    if isinstance(revision, bool) or not isinstance(revision, int) or revision < minimum_revision:
        raise ValueError("Saving requires a valid integer base_revision. Refresh the page and try again.")
    if not isinstance(data, dict):
        raise ValueError("Saving requires data to be a complete entity object")
    missing = set(fields) - data.keys()
    if missing:
        raise ValueError(f"Required fields are missing while saving: {', '.join(sorted(missing))}. Refresh the page and try again.")
    for field in fields:
        if field != "result" and not isinstance(data[field], dict):
            raise ValueError(f"{field} must be an object when saving")
    return dict(data)


def save_month(month: str, data: dict, *, base_revision: int) -> dict:
    month = _month_key(month)
    with legacy._state_disk_lock:
        current = _read_month_unlocked(month)
        if current is None:
            raise app_contracts.StateConflictError(
                f"Month {month} does not exist. Confirm the new month first."
            )
        # A PUT may have saved the same data at a newer revision before the last tab
        # closes without receiving the response. Normalize against the saved metadata
        # and accept identical retries. Different content still requires the matching revision.
        candidate = _write_candidate(data, _MONTH_MUTABLE_FIELDS, base_revision, 1)
        candidate.update({
            "schemaVersion": SCHEMA_VERSION,
            "month": month,
            "createdAt": current["createdAt"],
            "createdFrom": copy.deepcopy(current["createdFrom"]),
            "revision": current["revision"],
            "updatedAt": current["updatedAt"],
        })
        normalized = normalize_month_document(candidate, expected_month=month)
        result = normalized["result"]
        status_fields = {"stale", "staleAt", "staleReason"}
        original = current["result"]
        same_details = original is not None and result is not None and (
            {k: v for k, v in result.items() if k not in status_fields}
            == {k: v for k, v in original.items() if k not in status_fields}
        )
        if base_revision < current["revision"] and same_details and original.get("stale") is True:
            normalized["result"] = original
        valid_replayed_revision = (
            isinstance(base_revision, int) and not isinstance(base_revision, bool)
            and 1 <= base_revision <= current["revision"]
        )
        if valid_replayed_revision and all(
                normalized[field] == current[field] for field in _MONTH_MUTABLE_FIELDS):
            return current
        if current["revision"] != base_revision:
            raise app_contracts.StateConflictError(
                f"Month {month} changed from revision {base_revision} to {current['revision']}. The older state was not saved."
            )
        result = normalized["result"]
        if result is not None and result != current["result"]:
            # Let clients mark an existing result stale. Only the calculate endpoint can update details.
            if not same_details or result.get("stale") is not True:
                raise ValueError("Use Update Budget to change the monthly result. Refresh the page and try again.")
        normalized["revision"] = current["revision"] + 1
        normalized["updatedAt"] = _utc_now()
        if result and any(normalized[field] != current[field] for field in _MONTH_MUTABLE_FIELDS if field != "result"):
            result["stale"] = True
            result["staleReason"] = "Monthly inputs changed. Recalculate the budget."
        document = normalized
        storage.atomic_write_text(_month_path(month), _json_text(document))
        return document


def save_month_result(month: str, result: dict, *, base_revision: int) -> dict:
    month = _month_key(month)
    if not isinstance(result, dict):
        raise ValueError("The monthly calculation result must be an object")
    with legacy._state_disk_lock:
        current = _read_month_unlocked(month)
        if current is None or current["revision"] != base_revision:
            actual = None if current is None else current["revision"]
            raise app_contracts.StateConflictError(
                f"Month {month} changed during calculation (expected revision {base_revision}, current revision {actual}). The result was not saved."
            )
        candidate = copy.deepcopy(current)
        candidate["revision"] += 1
        candidate["updatedAt"] = _utc_now()
        candidate["result"] = copy.deepcopy(result)
        candidate["result"].update({
            "inputRevision": base_revision,
            "stale": False,
            "staleReason": None,
        })
        document = normalize_month_document(candidate, expected_month=month)
        storage.atomic_write_text(_month_path(month), _json_text(document))
        return document


def delete_month(month: str, *, base_revision: int) -> None:
    month = _month_key(month)
    with legacy._state_disk_lock:
        current = _read_month_unlocked(month)
        if current is None:
            return
        if current["revision"] != base_revision:
            raise app_contracts.StateConflictError(
                f"Month {month} changed before deletion. The month was kept."
            )
        _month_path(month).unlink()
        _fresh_revision(current["revision"])


def save_global(data: dict, *, base_revision: int) -> dict:
    with legacy._state_disk_lock:
        current = _read_global_unlocked()
        candidate = _write_candidate(data, _GLOBAL_MUTABLE_FIELDS, base_revision, 0)
        candidate.update({
            "schemaVersion": SCHEMA_VERSION,
            "revision": current["revision"],
            "updatedAt": current["updatedAt"],
            # Selection is independent of revision checks. Keep the latest saved selection.
            "selectedMonth": current["selectedMonth"],
        })
        normalized = normalize_global_document(candidate)
        valid_replayed_revision = (
            isinstance(base_revision, int) and not isinstance(base_revision, bool)
            and 0 <= base_revision <= current["revision"]
        )
        if valid_replayed_revision and all(
                normalized[field] == current[field] for field in _GLOBAL_MUTABLE_FIELDS):
            return current
        if current["revision"] != base_revision:
            raise app_contracts.StateConflictError(
                f"Global data changed from revision {base_revision} to {current['revision']}. The older state was not saved."
            )
        normalized["revision"] = current["revision"] + 1
        normalized["updatedAt"] = _utc_now()
        document = normalize_global_document(normalized)
        storage.atomic_write_text(GLOBAL_STATE_FILE, _json_text(document))
        return document


def save_selection(month: str | None) -> dict:
    selected = None if month is None else _month_key(month)
    with legacy._state_disk_lock:
        current = _read_global_unlocked()
        current["selectedMonth"] = selected
        current["updatedAt"] = _utc_now()
        document = normalize_global_document(current)
        storage.atomic_write_text(GLOBAL_STATE_FILE, _json_text(document))
        return document


def _strict_v1_itineraries(raw_v1: dict) -> dict[str, dict]:
    raw_map = raw_v1.get("itineraryByMonth")
    if raw_map is None:
        return {}
    if not isinstance(raw_map, dict):
        raise ValueError("app-state.itineraryByMonth must be an object")
    strict: dict[str, dict] = {}
    for raw_month, itinerary in raw_map.items():
        month = _month_key(raw_month, "itineraryByMonth")
        strict[month] = normalize_itinerary(itinerary, month)
    return strict


def _build_migration_documents(raw_v1: dict) -> tuple[dict[str, dict], dict, list[dict]]:
    if not isinstance(raw_v1, dict):
        raise ValueError("app-state must contain a top-level object")
    unknown_top_level = set(raw_v1) - _V1_TOP_LEVEL_FIELDS
    if unknown_top_level:
        raise ValueError(
            "app-state contains unknown fields that cannot be migrated: "
            + ", ".join(sorted(unknown_top_level))
        )
    if "version" in raw_v1:
        version = raw_v1["version"]
        if isinstance(version, bool) or not isinstance(version, int) or version != 1:
            raise ValueError("app-state.version must be absent or the integer 1")
    old = legacy._normalize_app_state(raw_v1)
    old["itineraryByMonth"] = _strict_v1_itineraries(raw_v1)
    old["optionsByMonth"] = legacy._fill_options_from_results(
        old.get("optionsByMonth") or {}, old.get("resultsByMonth") or {},
    )
    keys: set[str] = set()
    for field in ("itineraryByMonth", "optionsByMonth", "overridesByMonth",
                  "resultsByMonth", "subscriptionsByMonth"):
        keys.update(old.get(field) or {})
    migrated_at = old.get("updatedAt") or "1970-01-01T00:00:00Z"
    migration_defaults = app_defaults.default_standards_snapshot()
    default_standards = default_month_standards(migration_defaults)
    months: dict[str, dict] = {}
    summaries: list[dict] = []
    source_maps = {
        field: (raw_v1.get(field) if isinstance(raw_v1.get(field), dict) else {})
        for field in ("itineraryByMonth", "optionsByMonth", "overridesByMonth",
                      "resultsByMonth", "subscriptionsByMonth")
    }
    for month in sorted(keys):
        standards = (old.get("overridesByMonth") or {}).get(month)
        raw_standards = source_maps["overridesByMonth"].get(month)
        retired_fields = sorted(
            field for field in ("fixed", "extra")
            if isinstance(raw_standards, dict) and field in raw_standards
        )
        standards_source = "migration-defaults"
        if standards:
            # Merge legacy overrides with migration defaults before freezing a full month snapshot.
            if standards.get("_snapshot"):
                standards_source = "v1-snapshot"
                standards = normalize_month_standards(standards)
            else:
                standards_source = "v1-overlay-frozen-with-migration-defaults"
                merged = copy.deepcopy(default_standards)
                for category in ("variable", "travel"):
                    for key, values in (standards.get(category) or {}).items():
                        merged[category][key] = copy.deepcopy(values)
                merged["custom_locations"] = copy.deepcopy(standards.get("custom_locations") or [])
                merged["custom_currencies"] = copy.deepcopy(standards.get("custom_currencies") or {})
                standards = normalize_month_standards(merged)
        else:
            standards = copy.deepcopy(default_standards)
        document = normalize_month_document({
            "schemaVersion": SCHEMA_VERSION,
            "month": month,
            "createdAt": migrated_at,
            "createdFrom": {
                "kind": "migrated-v1",
                "defaultsRevision": migration_defaults["revision"],
            },
            "revision": 1,
            "updatedAt": migrated_at,
            "itinerary": (old.get("itineraryByMonth") or {}).get(month) or {},
            "options": (old.get("optionsByMonth") or {}).get(month) or {},
            "standards": standards,
            "subscriptions": (old.get("subscriptionsByMonth") or {}).get(month)
                or {"items": [], "retiredIds": []},
            "result": (old.get("resultsByMonth") or {}).get(month),
        }, expected_month=month)
        months[month] = document
        summaries.append({
            "month": month,
            "sourceFields": [
                field for field, values in source_maps.items() if month in values
            ],
            "standardsSource": standards_source,
            "optionsSource": (
                "v1-options" if month in source_maps["optionsByMonth"]
                else ("v1-result-fallback" if month in source_maps["resultsByMonth"] else "defaults")
            ),
            "retiredLegacyFields": retired_fields,
            "output": {
                "itineraryLocations": len(document["itinerary"]),
                "subscriptionItems": len(document["subscriptions"]["items"]),
                "hasResult": document["result"] is not None,
                "revision": document["revision"],
            },
        })
    selected = None
    if old.get("year") is not None and old.get("month") is not None:
        selected = f"{old['year']:04d}-{old['month']:02d}"
    global_document = normalize_global_document({
        "schemaVersion": SCHEMA_VERSION,
        "revision": 1,
        "updatedAt": migrated_at,
        "selectedMonth": selected,
        "annualBudgetsByYear": old.get("annualBudgetsByYear") or {},
        "annualResultsByYear": old.get("annualResultsByYear") or {},
        "assetPortfoliosById": old.get("assetPortfoliosById") or {},
    }, assess_results=False)
    return months, global_document, summaries


def _document_hash(document: dict) -> str:
    canonical = json.dumps(document, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return _sha256_bytes(canonical.encode("utf-8"))


def _migration_pending_path(source_hash: str) -> Path:
    return LEGACY_DATA_DIR / f"migration-v1-to-v2-{source_hash[:16]}.pending.json"


def _write_migration_pending(*, source_hash: str, months: dict[str, dict],
                             global_document: dict, month_summaries: list[dict],
                             backup: Path | None,
                             post_checkpoint: Path | None) -> Path:
    """Record transaction evidence before publishing v2 and allow adding later checkpoints."""
    LEGACY_DATA_DIR.mkdir(parents=True, exist_ok=True)
    path = _migration_pending_path(source_hash)
    document = {
        "schemaVersion": 1,
        "migration": "app-state-v1-to-month-entities-v2",
        "sourceHash": source_hash,
        "archive": f"app-state.v1-{source_hash[:16]}.json",
        "preMigrationBackup": str(backup) if backup is not None else None,
        "postMigrationCheckpoint": (
            str(post_checkpoint) if post_checkpoint is not None else None
        ),
        "globalSha256": _document_hash(global_document),
        "monthSha256": {
            month: _document_hash(document) for month, document in sorted(months.items())
        },
        "monthSummaries": month_summaries,
    }
    if path.exists():
        existing = storage.read_json_file(path, strict=True)
        invariant_fields = {
            "schemaVersion", "migration", "sourceHash", "archive",
            "globalSha256", "monthSha256", "monthSummaries",
        }
        if any(existing.get(field) != document.get(field) for field in invariant_fields):
            raise ValueError(f"Pending migration evidence conflicts with {path}")
        for field in ("preMigrationBackup", "postMigrationCheckpoint"):
            old_value = existing.get(field)
            new_value = document.get(field)
            if old_value and new_value and old_value != new_value:
                if field != "postMigrationCheckpoint" or app_backups.checkpoint_is_verified(Path(old_value)):
                    raise ValueError(f"Pending migration evidence for {field} conflicts with {path}")
            document[field] = new_value or old_value
        if existing != document:
            storage.atomic_write_text(path, _json_text(document))
        return path
    storage.atomic_write_text(path, _json_text(document))
    return path


def _ensure_post_migration_checkpoint(*, source_hash: str, months: dict[str, dict],
                                      global_document: dict,
                                      month_summaries: list[dict],
                                      backup: Path | None) -> Path:
    """Reuse a v2 checkpoint recorded before interruption to keep pending evidence consistent."""
    pending_path = _write_migration_pending(
        source_hash=source_hash, months=months, global_document=global_document,
        month_summaries=month_summaries, backup=backup, post_checkpoint=None,
    )
    pending = storage.read_json_file(pending_path, strict=True)
    checkpoint_value = pending.get("postMigrationCheckpoint")
    if isinstance(checkpoint_value, str) and app_backups.checkpoint_is_verified(Path(checkpoint_value)):
        return Path(checkpoint_value)
    checkpoint = create_backup(
        reason="post-v1-to-v2-migration",
        retention="defer",
    )
    if checkpoint is None:
        raise ValueError("No authoritative state is available to back up after v2 migration")
    _write_migration_pending(
        source_hash=source_hash, months=months, global_document=global_document,
        month_summaries=month_summaries, backup=backup,
        post_checkpoint=checkpoint,
    )
    return checkpoint


def _pending_pre_migration_backup(source_hash: str) -> Path | None:
    path = _migration_pending_path(source_hash)
    if not path.exists():
        return None
    pending = storage.read_json_file(path, strict=True)
    value = pending.get("preMigrationBackup")
    if value is None:
        return None
    if not isinstance(value, str) or not Path(value).is_dir():
        raise ValueError(f"The pre-migration backup recorded in pending evidence is missing at {path}")
    return Path(value)


def _archive_legacy(source_bytes: bytes, source_hash: str) -> Path:
    LEGACY_DATA_DIR.mkdir(parents=True, exist_ok=True)
    target = LEGACY_DATA_DIR / f"app-state.v1-{source_hash[:16]}.json"
    if APP_STATE_FILE.exists() and APP_STATE_FILE.read_bytes() != source_bytes:
        raise ValueError("The v1 source changed during migration. The source was kept in place.")
    if target.exists():
        if target.read_bytes() != source_bytes:
            raise ValueError(f"Legacy archive conflict at {target}")
    else:
        if not APP_STATE_FILE.exists():
            raise ValueError("The v1 source and archive are both missing, so the original bytes cannot be verified")
        # Atomically move the source to preserve all bytes, including BOM and line endings.
        os.replace(APP_STATE_FILE, target)
    if target.read_bytes() != source_bytes:
        raise ValueError(f"The legacy archive at {target} failed its byte-level verification")
    if APP_STATE_FILE.exists():
        APP_STATE_FILE.unlink()
    return target


def _write_migration_report(*, source_hash: str, archive: Path,
                            months: dict[str, dict], global_document: dict,
                            month_summaries: list[dict], backup: Path | None,
                            post_checkpoint: Path | None) -> Path:
    LEGACY_DATA_DIR.mkdir(parents=True, exist_ok=True)
    report_path = LEGACY_DATA_DIR / f"migration-v1-to-v2-{source_hash[:16]}.json"
    report = {
        "schemaVersion": 1,
        "migration": "app-state-v1-to-month-entities-v2",
        "completedAt": _utc_now(),
        "source": {"path": "data/app-state.json", "sha256": source_hash},
        "archive": archive.name,
        "preMigrationBackup": str(backup) if backup is not None else None,
        "postMigrationCheckpoint": (
            str(post_checkpoint) if post_checkpoint is not None else None
        ),
        "global": {"path": "data/global.json", "sha256": _document_hash(global_document)},
        "months": [
            {
                **next(item for item in month_summaries if item["month"] == month),
                "path": f"data/months/{month}.json",
                "sha256": _document_hash(document),
            }
            for month, document in sorted(months.items())
        ],
        "unmigrated": [],
        "runtimeLegacyRead": False,
        "dualWrite": False,
    }
    if report_path.exists():
        existing = storage.read_json_file(report_path, strict=True)
        if existing and existing.get("source", {}).get("sha256") == source_hash:
            return report_path
        raise ValueError(f"Migration report conflict at {report_path}")
    storage.atomic_write_text(report_path, _json_text(report))
    return report_path


def _finalize_migration_evidence(*, source_bytes: bytes, source_hash: str,
                                 months: dict[str, dict], global_document: dict,
                                 month_summaries: list[dict], backup: Path | None,
                                 post_checkpoint: Path) -> tuple[Path, Path]:
    pending = _write_migration_pending(
        source_hash=source_hash, months=months, global_document=global_document,
        month_summaries=month_summaries, backup=backup,
        post_checkpoint=post_checkpoint,
    )
    archive = _archive_legacy(source_bytes, source_hash)
    report = _write_migration_report(
        source_hash=source_hash, archive=archive, months=months,
        global_document=global_document, month_summaries=month_summaries,
        backup=backup, post_checkpoint=post_checkpoint,
    )
    pending.unlink(missing_ok=True)
    return archive, report


def _resume_pending_migration_report(*, months: dict[str, dict],
                                     global_document: dict) -> dict | None:
    """Complete a missing report from pending evidence after the source was archived."""
    if not LEGACY_DATA_DIR.is_dir():
        return None
    pending_paths = sorted(LEGACY_DATA_DIR.glob("migration-v1-to-v2-*.pending.json"))
    if not pending_paths:
        return None
    if len(pending_paths) != 1:
        raise ValueError("Multiple pending migration records were found. Resolve them before continuing.")
    pending_path = pending_paths[0]
    pending = storage.read_json_file(pending_path, strict=True)
    source_hash = pending.get("sourceHash")
    if not isinstance(source_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", source_hash):
        raise ValueError(f"The pending migration record at {pending_path} has an invalid sourceHash")
    expected_archive = f"app-state.v1-{source_hash[:16]}.json"
    if pending.get("archive") != expected_archive:
        raise ValueError(f"The pending migration record at {pending_path} has an invalid archive path")
    archive = LEGACY_DATA_DIR / expected_archive
    if not archive.is_file() or _sha256_bytes(archive.read_bytes()) != source_hash:
        raise ValueError("The pending migration record lacks a matching original v1 archive")
    expected_month_hashes = pending.get("monthSha256")
    actual_month_hashes = {
        month: _document_hash(document) for month, document in sorted(months.items())
    }
    if expected_month_hashes != actual_month_hashes \
            or pending.get("globalSha256") != _document_hash(global_document):
        raise ValueError("The current v2 state does not match pending evidence. Resolve the difference before completing the report.")
    summaries = pending.get("monthSummaries")
    if not isinstance(summaries, list) or len(summaries) != len(months):
        raise ValueError("The pending migration record is missing month-by-month source summaries")

    post_checkpoint_value = pending.get("postMigrationCheckpoint")
    if not isinstance(post_checkpoint_value, str) or not post_checkpoint_value:
        raise ValueError("The pending migration record is missing the post-migration checkpoint")
    backup_value = pending.get("preMigrationBackup")
    backup = Path(backup_value) if isinstance(backup_value, str) and backup_value else None
    post_checkpoint = _ensure_post_migration_checkpoint(
        source_hash=source_hash, months=months, global_document=global_document,
        month_summaries=summaries, backup=backup,
    )
    report = _write_migration_report(
        source_hash=source_hash, archive=archive, months=months,
        global_document=global_document, month_summaries=summaries,
        backup=backup, post_checkpoint=post_checkpoint,
    )
    backup_retention = app_backups.enforce_backup_retention(
        latest_snapshot=post_checkpoint,
    )
    pending_path.unlink(missing_ok=True)
    return {
        "migrated": False, "status": "report-completed",
        "report": str(report), "checkpoint": str(post_checkpoint),
        "backupRetention": backup_retention,
    }


def normalize_snapshot_document(relative: str, raw: dict) -> dict:
    """Validate backup publication, cleanup, and restore with the runtime document contracts."""
    if relative == "data/global.json":
        return normalize_global_document(raw)
    if relative == "data/defaults.json":
        return app_defaults.normalize_defaults_document(raw)
    if relative.startswith("data/months/"):
        return normalize_month_document(raw, expected_month=Path(relative).stem)
    raise ValueError(f"Unsupported v2 document {relative}")


def create_backup(*, reason: str, retention: str = "latest", legacy_v1_only: bool = False):
    return app_backups.create_data_backup(
        reason=reason, retention=retention, legacy_v1_only=legacy_v1_only,
        state_lock=legacy._state_disk_lock, defaults_lock=app_defaults.defaults_disk_lock,
        normalize_document=normalize_snapshot_document,
    )


def validate_v2_store() -> tuple[dict[str, dict], dict]:
    with legacy._state_disk_lock:
        months = list_months()
        global_document = _read_global_unlocked(assess_results=False)
    if not GLOBAL_STATE_FILE.exists():
        raise ValueError("The v2 store is missing its data/global.json completion marker")
    return months, global_document


def migrate_v1_to_v2() -> dict:
    """Run the one-time v1-to-v2 migration safely on retry. Ordinary APIs use v2."""

    with legacy._state_disk_lock:
        if GLOBAL_STATE_FILE.exists():
            global_document = _read_global_unlocked(assess_results=False)
            months, month_errors = scan_months()
            if not APP_STATE_FILE.exists():
                resumed = _resume_pending_migration_report(
                    months=months, global_document=global_document,
                )
                if resumed is not None:
                    return resumed
                return {
                    "migrated": False,
                    "status": "v2-ready",
                    "months": len(months),
                    "monthErrors": month_errors,
                }
            if month_errors:
                raise ValueError("v2 month files are corrupt and the v1 archive is incomplete. Resolve the corrupt files before finishing migration.")
            if app_defaults.defaults_load_error():
                raise ValueError(
                    "data/defaults.json is corrupt. The remaining v1 and the published v2 state cannot be verified as equivalent."
                )
            source_bytes = APP_STATE_FILE.read_bytes()
            source_hash = _sha256_bytes(source_bytes)
            raw_v1 = storage.read_json_file(APP_STATE_FILE, strict=True)
            expected_months, expected_global, month_summaries = _build_migration_documents(raw_v1)
            months_match = set(months) == set(expected_months) and all(
                _document_hash(months[key]) == _document_hash(expected_months[key])
                for key in expected_months
            )
            global_matches = _document_hash(global_document) == _document_hash(expected_global)
            if not months_match or not global_matches:
                raise ValueError(
                    "The remaining v1 and the published v2 state differ. The v1 source was kept in place. "
                    "Preserve both and recover using the migration report or a manual comparison."
                )
            backup = _pending_pre_migration_backup(source_hash)
            if backup is None:
                backup = create_backup(
                    reason="resume-v1-to-v2-migration",
                    legacy_v1_only=True,
                    retention="defer",
                )
            post_checkpoint = _ensure_post_migration_checkpoint(
                source_hash=source_hash, months=months,
                global_document=global_document,
                month_summaries=month_summaries, backup=backup,
            )
            _, report = _finalize_migration_evidence(
                source_bytes=source_bytes, source_hash=source_hash,
                months=months, global_document=global_document,
                month_summaries=month_summaries, backup=backup,
                post_checkpoint=post_checkpoint,
            )
            backup_retention = app_backups.enforce_backup_retention(
                latest_snapshot=post_checkpoint,
            )
            return {
                "migrated": False, "status": "archive-completed",
                "report": str(report), "checkpoint": str(post_checkpoint),
                "backupRetention": backup_retention,
            }

        if not APP_STATE_FILE.exists():
            if MONTHS_DIR.exists() and any(MONTHS_DIR.glob("*.json")):
                raise ValueError("The months directory lacks global.json and the v1 source. Copy the entire data directory, "
                                 "then restore data from a verified complete backup. The existing month files were kept.")
            return {"migrated": False, "status": "empty"}

        if app_defaults.defaults_load_error():
            raise ValueError(
                "data/defaults.json is corrupt. Migration stopped without replacing user defaults with the built-in settings."
            )

        source_bytes = APP_STATE_FILE.read_bytes()
        source_hash = _sha256_bytes(source_bytes)
        raw_v1 = storage.read_json_file(APP_STATE_FILE, strict=True)
        months, global_document, month_summaries = _build_migration_documents(raw_v1)
        backup = _pending_pre_migration_backup(source_hash)

        # After an interrupted month publication, require an exact match with the reconstructed data.
        if MONTHS_DIR.exists():
            existing = list_months()
            if set(existing) != set(months) or any(
                    _document_hash(existing[key]) != _document_hash(months[key]) for key in months):
                raise ValueError("The incomplete migration's month files differ from the v1 source. The files were kept in place.")
            # A previous run may have published months/ before global.json. The v1 source
            # remains available, so back it up and publish only the reconstructed global document.
            if backup is None:
                backup = create_backup(
                    reason="resume-v1-to-v2-migration",
                    retention="defer",
                )
            _write_migration_pending(
                source_hash=source_hash, months=months,
                global_document=global_document, month_summaries=month_summaries,
                backup=backup, post_checkpoint=None,
            )
            storage.atomic_write_text(GLOBAL_STATE_FILE, _json_text(global_document))
            normalize_global_document(storage.read_json_file(GLOBAL_STATE_FILE, strict=True))
        else:
            if backup is None:
                backup = create_backup(
                    reason="pre-v1-to-v2-migration",
                    retention="defer",
                )
            _write_migration_pending(
                source_hash=source_hash, months=months,
                global_document=global_document, month_summaries=month_summaries,
                backup=backup, post_checkpoint=None,
            )
            staging = app_config.DATA_DIR / f".v2-migration-{uuid.uuid4().hex}"
            staging_months = staging / "months"
            staging_months.mkdir(parents=True, exist_ok=False)
            try:
                for month, document in months.items():
                    storage.atomic_write_text(staging_months / f"{month}.json", _json_text(document))
                    reread = storage.read_json_file(staging_months / f"{month}.json", strict=True)
                    normalize_month_document(reread, expected_month=month)
                storage.atomic_write_text(staging / "global.json", _json_text(global_document))
                normalize_global_document(storage.read_json_file(staging / "global.json", strict=True))
                os.replace(staging_months, MONTHS_DIR)
                # Publish global.json last as the v2 storage commit marker.
                os.replace(staging / "global.json", GLOBAL_STATE_FILE)
            finally:
                if staging.exists():
                    shutil.rmtree(staging)
        verified_months, verified_global = validate_v2_store()
        if set(verified_months) != set(months):
            raise ValueError("The v2 month set failed validation after migration publication")
        post_checkpoint = _ensure_post_migration_checkpoint(
            source_hash=source_hash, months=verified_months,
            global_document=verified_global,
            month_summaries=month_summaries, backup=backup,
        )
        _, report = _finalize_migration_evidence(
            source_bytes=source_bytes, source_hash=source_hash,
            months=verified_months, global_document=verified_global,
            month_summaries=month_summaries, backup=backup,
            post_checkpoint=post_checkpoint,
        )
        backup_retention = app_backups.enforce_backup_retention(
            latest_snapshot=post_checkpoint,
        )
        return {
            "migrated": True, "status": "completed", "months": len(months),
            "report": str(report), "checkpoint": str(post_checkpoint),
            "backupRetention": backup_retention,
        }


def clear_all(*, user_confirmed: bool, global_revision: int,
              month_revisions: dict[str, int]) -> dict:
    global _empty_global_revision
    if user_confirmed is not True:
        raise ValueError("Explicit user confirmation is required before clearing all data")
    with legacy._state_disk_lock:
        current_global = _read_global_unlocked()
        current_months = list_months()
        normalized_revisions = {_month_key(key): value for key, value in month_revisions.items()}
        if current_global["revision"] != global_revision:
            raise app_contracts.StateConflictError("Global data changed before the clear request. The data was kept.")
        actual = {month: document["revision"] for month, document in current_months.items()}
        if actual != normalized_revisions:
            raise app_contracts.StateConflictError("Monthly data changed before the clear request. The data was kept.")
        month_files = {f"{month}.json" for month in actual}
        if MONTHS_DIR.is_dir() and any(path.name not in month_files for path in MONTHS_DIR.iterdir()):
            raise ValueError("The months directory contains extra files. Move them elsewhere and keep them before clearing the budget.")
        if not MONTHS_DIR.exists() and not GLOBAL_STATE_FILE.exists():
            return {"cleared": True, "backup": None, "globalRevision": current_global["revision"]}
        backup = create_backup(reason="pre-user-clear-all")
        if actual and backup is None:
            raise ValueError("Months lack a complete backup. Check global.json before clearing the budget.")
        tombstone = app_config.DATA_DIR / f".cleared-{uuid.uuid4().hex}"
        tombstone.mkdir(parents=False, exist_ok=False)
        moved_months = False
        moved_global = False
        try:
            if MONTHS_DIR.exists():
                os.replace(MONTHS_DIR, tombstone / "months")
                moved_months = True
            if GLOBAL_STATE_FILE.exists():
                os.replace(GLOBAL_STATE_FILE, tombstone / "global.json")
                moved_global = True
        except Exception:
            if moved_global:
                os.replace(tombstone / "global.json", GLOBAL_STATE_FILE)
            if moved_months:
                os.replace(tombstone / "months", MONTHS_DIR)
            shutil.rmtree(tombstone, ignore_errors=True)
            raise
        shutil.rmtree(tombstone)
        _empty_global_revision = _fresh_revision(current_global["revision"], *actual.values())
        return {"cleared": True, "backup": str(backup) if backup else None, "globalRevision": _empty_global_revision}


def list_backups() -> dict:
    """List restorable snapshots and the current raw-byte token under the authoritative state locks."""

    with legacy._state_disk_lock, app_defaults.defaults_disk_lock:
        return app_backups.list_data_backups()


def restore_backup(*, backup_id: str, base_token: str, user_confirmed: bool) -> dict:
    """Validate and publish an explicitly selected complete v2 snapshot."""
    if user_confirmed is not True:
        raise ValueError("Explicit user confirmation is required before restoring a backup")
    if not isinstance(base_token, str) or not re.fullmatch(r"[0-9a-f]{64}", base_token):
        raise ValueError("The restore request has an invalid current data token")

    defaults_file = app_config.DATA_DIR / "defaults.json"
    with legacy._state_disk_lock, app_defaults.defaults_disk_lock:
        if app_backups.current_data_token() != base_token:
            raise app_contracts.StateConflictError("User data changed after the backup list opened. Refresh the backup list and try again.")

        snapshot = app_backups.load_restore_snapshot(
            backup_id, normalize_document=normalize_snapshot_document,
        )
        documents = snapshot["documents"]
        restored_months = {
            Path(path).stem: document for path, document in documents.items()
            if path.startswith("data/months/")
        }
        restored_global = documents["data/global.json"]
        restored_defaults = documents.get("data/defaults.json")

        # Tabs for deleted months may still be open. Assign fresh revisions on restore.
        try:
            current_global_revision = _read_global_unlocked()["revision"]
        except (OSError, ValueError):
            current_global_revision = 0
        current_months, _ = scan_months()
        restored_at = _utc_now()
        for month, document in restored_months.items():
            current_revision = current_months.get(month, {}).get("revision", 0)
            document["revision"] = _fresh_revision(document["revision"], current_revision)
            document["updatedAt"] = restored_at
            if document["result"] is not None:
                document["result"]["stale"] = True
                document["result"]["staleReason"] = "Restored from backup. Recalculate to confirm current exchange rates."
                document["result"]["inputRevision"] = document["revision"]
            restored_months[month] = normalize_month_document(document, expected_month=month)
        restored_global["revision"] = _fresh_revision(restored_global["revision"], current_global_revision)
        for result in restored_global["annualResultsByYear"].values():
            result.update(stale=True, staleReason="Restored from backup. Recalculate to confirm current exchange rates.")
        restored_global["updatedAt"] = restored_at
        if restored_global["selectedMonth"] not in restored_months:
            restored_global["selectedMonth"] = None
        restored_global = normalize_global_document(restored_global)

        pre_restore_backup = None
        backup_validation_error = None
        try:
            pre_restore_backup = create_backup(
                reason=f"pre-restore-{backup_id}",
                retention="defer",
            )
        except ValueError as exc:
            # A restore can recover corrupt JSON. Preserve its exact bytes in
            # data/legacy/recovery-* after publishing the restored data.
            backup_validation_error = str(exc)

        token = uuid.uuid4().hex
        staging = app_config.DATA_DIR / f".restore-{token}"
        staging_months = staging / "months"
        tombstone = app_config.DATA_DIR / f".restore-old-{token}"
        staging_months.mkdir(parents=True, exist_ok=False)
        tombstone.mkdir(parents=False, exist_ok=False)
        old_paths = (
            (MONTHS_DIR, tombstone / "months"),
            (GLOBAL_STATE_FILE, tombstone / "global.json"),
            (defaults_file, tombstone / "defaults.json"),
            (APP_STATE_FILE, tombstone / "app-state.json"),
        )
        moved_old: list[tuple[Path, Path]] = []
        published_months = False
        published_global = False
        published_defaults = False
        post_restore_backup = None
        try:
            for month, document in sorted(restored_months.items()):
                storage.atomic_write_text(staging_months / f"{month}.json", _json_text(document))
            storage.atomic_write_text(staging / "global.json", _json_text(restored_global))
            if restored_defaults is not None:
                storage.atomic_write_text(staging / "defaults.json", _json_text(restored_defaults))

            for source, destination in old_paths:
                if source.exists():
                    os.replace(source, destination)
                    moved_old.append((source, destination))

            os.replace(staging_months, MONTHS_DIR)
            published_months = True
            if restored_defaults is not None:
                os.replace(staging / "defaults.json", defaults_file)
                published_defaults = True
            # Publish global.json last as the restore commit marker.
            os.replace(staging / "global.json", GLOBAL_STATE_FILE)
            published_global = True
            validate_v2_store()
            if restored_defaults is None:
                app_defaults.restore_builtin_defaults()
            elif not app_defaults.load_saved_defaults():
                raise ValueError(app_defaults.defaults_load_error() or "Could not load the restored default settings")
            post_restore_backup = create_backup(
                reason=f"post-restore-{backup_id}",
                retention="defer",
            )
            if post_restore_backup is None:
                raise ValueError("Could not create a complete snapshot of the restored data")
        except Exception:
            # Remove this attempt's staged files before moving the original files back from tombstone.
            if published_months and MONTHS_DIR.exists():
                shutil.rmtree(MONTHS_DIR)
            if published_global and GLOBAL_STATE_FILE.exists():
                GLOBAL_STATE_FILE.unlink()
            if published_defaults and defaults_file.exists():
                defaults_file.unlink()
            for original, saved_old in reversed(moved_old):
                if saved_old.exists():
                    os.replace(saved_old, original)
            if defaults_file.exists():
                app_defaults.load_saved_defaults()
            else:
                app_defaults.restore_builtin_defaults()
            shutil.rmtree(staging, ignore_errors=True)
            shutil.rmtree(tombstone, ignore_errors=True)
            raise

        shutil.rmtree(staging, ignore_errors=True)
        recovery_archive = None
        old_months = tombstone / "months"
        expected_names = {f"{month}.json" for month in current_months}
        preserve_raw_old = (backup_validation_error is not None or (tombstone / "app-state.json").exists()
                            or (old_months.is_dir() and any(p.name not in expected_names for p in old_months.iterdir())))
        if not preserve_raw_old:
            shutil.rmtree(tombstone)
        else:
            LEGACY_DATA_DIR.mkdir(parents=True, exist_ok=True)
            recovery_archive = LEGACY_DATA_DIR / f"recovery-before-restore-{token}"
            os.replace(tombstone, recovery_archive)
        backup_retention = app_backups.enforce_backup_retention(
            latest_snapshot=post_restore_backup,
            verified_restore={backup_id: snapshot["verification"]},
        )
        return {
            "restored": True,
            "backupId": backup_id,
            "months": len(restored_months),
            "preRestoreBackup": str(pre_restore_backup) if pre_restore_backup else None,
            "postRestoreBackup": str(post_restore_backup),
            "backupRetention": backup_retention,
            "recoveryArchive": str(recovery_archive) if recovery_archive else None,
            "currentToken": app_backups.current_data_token(),
        }


def save_final_bundle(bundle: dict, *, allow_partial_conflicts: bool = True) -> dict:
    """Save pending v2 entity changes on tab close while retaining other tabs' updates."""
    if not isinstance(bundle, dict) or bundle.get("schemaVersion") != SCHEMA_VERSION:
        raise ValueError("The tab close state must be a schemaVersion=2 entity batch")
    conflicts: list[str] = []
    saved: list[str] = []
    global_write = bundle.get("global")
    if isinstance(global_write, dict):
        try:
            save_global(global_write.get("data") or {}, base_revision=global_write.get("base_revision"))
            saved.append("global")
        except app_contracts.StateConflictError:
            conflicts.append("global")
    for item in bundle.get("months") or []:
        if not isinstance(item, dict):
            raise ValueError("The months field in the tab close state must be an object")
        month = _month_key(item.get("month"))
        try:
            save_month(month, item.get("data") or {}, base_revision=item.get("base_revision"))
            saved.append(month)
        except app_contracts.StateConflictError:
            conflicts.append(month)
    if conflicts and not allow_partial_conflicts:
        raise app_contracts.StateConflictError(f"Tab close state conflicts: {', '.join(conflicts)}")
    return {"saved": saved, "conflicts": conflicts}


def api_get_months():
    months, errors = scan_months()
    return {"schemaVersion": SCHEMA_VERSION, "months": months, "errors": errors}


def api_get_month(month: str):
    document = load_month(month)
    if document is None:
        raise app_contracts.ResourceNotFoundError(f"Month {_month_key(month)} does not exist")
    return document


def api_ensure_month(month: str, body: app_contracts.MonthEnsureIn):
    document, created = ensure_month(
        month, expected_defaults_revision=body.defaults_revision,
    )
    return {"created": created, "month": document}


def api_put_month(month: str, body: app_contracts.MonthStateWriteIn):
    payload = body.model_dump() if hasattr(body, "model_dump") else body.dict()
    return save_month(month, payload["data"], base_revision=payload["base_revision"])


def api_delete_month(month: str, body: app_contracts.MonthDeleteIn):
    delete_month(month, base_revision=body.base_revision)
    return {"deleted": True, "month": _month_key(month)}


def api_get_global():
    return load_global()


def api_put_global(body: app_contracts.GlobalStateWriteIn):
    payload = body.model_dump() if hasattr(body, "model_dump") else body.dict()
    return save_global(payload["data"], base_revision=payload["base_revision"])


def api_put_selection(body: app_contracts.MonthSelectionIn):
    return save_selection(body.month)


def api_clear_all(body: app_contracts.StateClearIn):
    payload = body.model_dump() if hasattr(body, "model_dump") else body.dict()
    return clear_all(**payload)


def api_list_backups():
    return list_backups()


def api_restore_backup(body: app_contracts.BackupRestoreIn):
    payload = body.model_dump() if hasattr(body, "model_dump") else body.dict()
    return restore_backup(**payload)


__all__ = [
    "SCHEMA_VERSION", "APP_STATE_FILE", "GLOBAL_STATE_FILE", "MONTHS_DIR", "LEGACY_DATA_DIR",
    "normalize_month_standards", "default_month_standards", "normalize_itinerary",
    "normalize_options", "normalize_subscriptions", "normalize_result",
    "normalize_month_document", "normalize_global_document", "load_month", "load_global",
    "scan_months", "list_months", "ensure_month", "save_month", "save_month_result", "delete_month",
    "save_global", "save_selection", "migrate_v1_to_v2", "validate_v2_store",
    "clear_all", "list_backups", "restore_backup", "save_final_bundle", "api_get_months", "api_get_month",
    "api_ensure_month", "api_put_month", "api_delete_month", "api_get_global",
    "api_put_global", "api_put_selection", "api_clear_all", "api_list_backups",
    "api_restore_backup",
]
