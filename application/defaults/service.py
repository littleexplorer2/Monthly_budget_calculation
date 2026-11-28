"""Load, validate, and atomically save user defaults and their runtime snapshots."""

from __future__ import annotations

import copy
import hashlib
import json
import sys
import re
import threading

from application import contracts as app_contracts
from application.config import DATA_DIR
from core.standards import builtin_standards_snapshot, normalize_defaults_payload
from core.standards import resolve_standards as _resolve_standards
from core.storage import atomic_write_text, read_json_file

_builtin = builtin_standards_snapshot()
_BUILTIN_VARIABLE_BUDGET_STANDARDS = _builtin["variable"]
_BUILTIN_FIXED_BUDGET_STANDARDS = _builtin["fixed"]
_BUILTIN_EXTRA_BUDGET_STANDARDS = _builtin["extra"]
_BUILTIN_TRAVEL_BUDGET_STANDARDS = _builtin["travel"]
VARIABLE_BUDGET_STANDARDS = copy.deepcopy(_BUILTIN_VARIABLE_BUDGET_STANDARDS)
FIXED_BUDGET_STANDARDS = copy.deepcopy(_BUILTIN_FIXED_BUDGET_STANDARDS)
EXTRA_BUDGET_STANDARDS = copy.deepcopy(_BUILTIN_EXTRA_BUDGET_STANDARDS)
TRAVEL_BUDGET_STANDARDS = copy.deepcopy(_BUILTIN_TRAVEL_BUDGET_STANDARDS)
ALL_BUDGET_LOCATIONS = {**VARIABLE_BUDGET_STANDARDS, **TRAVEL_BUDGET_STANDARDS}
_DEFAULTS_FILE = DATA_DIR / "defaults.json"
_DEFAULTS_LOCK = threading.RLock()
_SAVED_LOCATION_NAMES: dict[str, str] = {}
_SAVED_CURRENCY_NAMES: dict[str, str] = {}
_DEFAULT_SUBSCRIPTIONS: list[dict] = []
_SUBSCRIPTIONS_CONFIGURED = False
_DEFAULTS_LOADED_FROM_FILE = False
_DEFAULTS_LOAD_ERROR: str | None = None


class DefaultsRevisionConflict(Exception):
    """Another tab changed the default standards after the caller read them."""


def _replace_mapping(target: dict, source: dict) -> None:
    target.clear()
    target.update(copy.deepcopy(source))


def _refresh_all_budget_locations() -> None:
    ALL_BUDGET_LOCATIONS.clear()
    ALL_BUDGET_LOCATIONS.update({**VARIABLE_BUDGET_STANDARDS, **TRAVEL_BUDGET_STANDARDS})


def _reset_runtime_to_builtin() -> None:
    """Reset only the in-memory defaults. The caller holds the defaults lock."""
    global _SUBSCRIPTIONS_CONFIGURED
    _replace_mapping(VARIABLE_BUDGET_STANDARDS, _BUILTIN_VARIABLE_BUDGET_STANDARDS)
    _replace_mapping(FIXED_BUDGET_STANDARDS, _BUILTIN_FIXED_BUDGET_STANDARDS)
    _replace_mapping(EXTRA_BUDGET_STANDARDS, _BUILTIN_EXTRA_BUDGET_STANDARDS)
    _replace_mapping(TRAVEL_BUDGET_STANDARDS, _BUILTIN_TRAVEL_BUDGET_STANDARDS)
    _SAVED_LOCATION_NAMES.clear()
    _SAVED_CURRENCY_NAMES.clear()
    _DEFAULT_SUBSCRIPTIONS.clear()
    _SUBSCRIPTIONS_CONFIGURED = False
    _refresh_all_budget_locations()


def saved_location_names() -> dict[str, str]:
    with _DEFAULTS_LOCK:
        return dict(_SAVED_LOCATION_NAMES)


def saved_currency_names() -> dict[str, str]:
    with _DEFAULTS_LOCK:
        return dict(_SAVED_CURRENCY_NAMES)


def defaults_are_customized() -> bool:
    """Return True when the user defaults file was validated and loaded.

    A corrupt defaults.json is insufficient to indicate custom settings.
    """
    with _DEFAULTS_LOCK:
        return _DEFAULTS_LOADED_FROM_FILE


def defaults_load_error() -> str | None:
    """Return the startup validation error for the defaults file for display in the Web app."""
    with _DEFAULTS_LOCK:
        return _DEFAULTS_LOAD_ERROR


def default_standards_snapshot() -> dict:
    """Return the active budget standards and metadata from the same locked snapshot."""
    with _DEFAULTS_LOCK:
        snapshot = {
            "variable": copy.deepcopy(VARIABLE_BUDGET_STANDARDS),
            "fixed": copy.deepcopy(FIXED_BUDGET_STANDARDS),
            "extra": copy.deepcopy(EXTRA_BUDGET_STANDARDS),
            "travel": copy.deepcopy(TRAVEL_BUDGET_STANDARDS),
            "subscriptions": copy.deepcopy(_DEFAULT_SUBSCRIPTIONS),
            "subscriptions_configured": _SUBSCRIPTIONS_CONFIGURED,
            "location_names": dict(_SAVED_LOCATION_NAMES),
            "currency_names": dict(_SAVED_CURRENCY_NAMES),
            "customized": _DEFAULTS_LOADED_FROM_FILE,
            "load_error": _DEFAULTS_LOAD_ERROR,
        }
        revision_payload = {
            key: snapshot[key]
            for key in ("variable", "fixed", "extra", "travel", "subscriptions",
                        "subscriptions_configured",
                        "location_names", "currency_names")
        }
        snapshot["revision"] = hashlib.sha256(json.dumps(
            revision_payload,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")).hexdigest()
        return snapshot


def _read_defaults_file() -> dict | None:
    if not _DEFAULTS_FILE.exists():
        return None
    with _DEFAULTS_LOCK:
        return read_json_file(_DEFAULTS_FILE, strict=True)


def _write_defaults_file(data: dict) -> None:
    text = json.dumps(data, ensure_ascii=False, indent=2)
    with _DEFAULTS_LOCK:
        atomic_write_text(_DEFAULTS_FILE, text)


def _normalize_subscription_defaults(raw) -> list[dict]:
    """Validate the default subscription catalog, which the application owns."""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError("Default subscription items must be an array")
    normalized = []
    seen_ids = set()
    for index, item in enumerate(raw):
        path = f"default subscriptions[{index}]"
        if not isinstance(item, dict):
            raise ValueError(f"{path} must be an object")
        item_id = str(item.get("id", "")).strip()
        if not item_id or len(item_id) > 64 or not re.fullmatch(r"[A-Za-z0-9._:-]+", item_id):
            raise ValueError(f"{path}.id must be 1 to 64 letters, digits, or characters from ._:-")
        if item_id in seen_ids:
            raise ValueError(f"Duplicate default subscription ID {item_id}")
        seen_ids.add(item_id)
        name = str(item.get("name", "")).strip()
        if not name or len(name) > 120:
            raise ValueError(f"{path}.name must have 1 to 120 characters")
        currency = str(item.get("currency", "")).strip().upper()
        if currency not in ("CNY", "HKD", "USD"):
            raise ValueError(f"{path}.currency must be CNY, HKD, or USD")
        cycle = str(item.get("cycle", "")).strip().lower()
        if cycle not in ("monthly", "yearly"):
            raise ValueError(f"{path}.cycle must be monthly or yearly")
        amount = item.get("amount")
        if isinstance(amount, bool) or not isinstance(amount, (int, float)) \
                or not (-sys.float_info.max <= amount <= sys.float_info.max) or amount < 0:
            raise ValueError(f"{path}.amount must be a non-negative finite number")
        include_by_default = item.get("includeByDefault", True)
        if not isinstance(include_by_default, bool):
            raise ValueError(f"{path}.includeByDefault must be a Boolean")
        applies_to = app_contracts.normalize_subscription_applies_to(
            item, f"{path}.appliesTo",
        )
        normalized.append({
            "id": item_id,
            "name": name,
            "currency": currency,
            "cycle": cycle,
            "amount": float(amount),
            "includeByDefault": include_by_default,
            "appliesTo": applies_to,
        })
    return normalized


def _normalize_complete_defaults_payload(payload: dict) -> dict:
    normalized = normalize_defaults_payload(
        payload, default_extra=EXTRA_BUDGET_STANDARDS,
    )
    normalized["subscriptions"] = _normalize_subscription_defaults(
        payload.get("subscriptions") if isinstance(payload, dict) else None,
    )
    return normalized


def normalize_defaults_document(payload: dict) -> dict:
    """Read legacy defaults using built-in values and preserve whether the subscription catalog was configured."""
    normalized = normalize_defaults_payload(payload, default_extra=_BUILTIN_EXTRA_BUDGET_STANDARDS)
    if "subscriptions" in payload:
        normalized["subscriptions"] = _normalize_subscription_defaults(payload["subscriptions"])
    return normalized


def _apply_defaults_dict(data: dict, *, subscriptions_configured: bool | None = None) -> None:
    global _SUBSCRIPTIONS_CONFIGURED
    _replace_mapping(VARIABLE_BUDGET_STANDARDS, data["variable"])
    _replace_mapping(FIXED_BUDGET_STANDARDS, data["fixed"])
    _replace_mapping(EXTRA_BUDGET_STANDARDS, data["extra"])
    _replace_mapping(TRAVEL_BUDGET_STANDARDS, data["travel"])
    _SAVED_LOCATION_NAMES.clear()
    _SAVED_LOCATION_NAMES.update(data.get("location_names") or {})
    _SAVED_CURRENCY_NAMES.clear()
    _SAVED_CURRENCY_NAMES.update(data.get("currency_names") or {})
    _DEFAULT_SUBSCRIPTIONS.clear()
    _DEFAULT_SUBSCRIPTIONS.extend(copy.deepcopy(data.get("subscriptions") or []))
    _SUBSCRIPTIONS_CONFIGURED = (
        "subscriptions" in data if subscriptions_configured is None else bool(subscriptions_configured)
    )
    _refresh_all_budget_locations()


def save_default_standards(payload: dict, expected_revision: str | None = None) -> dict:
    """Validate and save the snapshot to data/defaults.json, then apply it to the running app."""
    global _DEFAULTS_LOADED_FROM_FILE, _DEFAULTS_LOAD_ERROR
    with _DEFAULTS_LOCK:
        if _DEFAULTS_LOAD_ERROR and _DEFAULTS_FILE.exists():
            raise ValueError(
                "data/defaults.json is corrupt. Saving would overwrite the original file. "
                "Copy it first, then explicitly restore the built-in defaults."
            )
        current_revision = default_standards_snapshot()["revision"]
        if expected_revision is not None and expected_revision != current_revision:
            raise DefaultsRevisionConflict(
                "Another tab changed the server's default budget standards. Refresh the page and edit them again."
            )
        normalized = _normalize_complete_defaults_payload(payload)
        _write_defaults_file(normalized)
        _apply_defaults_dict(normalized, subscriptions_configured=True)
        _DEFAULTS_LOADED_FROM_FILE = True
        _DEFAULTS_LOAD_ERROR = None
        return normalized


def restore_builtin_defaults(expected_revision: str | None = None) -> None:
    """Remove the saved standards file to restore the built-in standards."""
    global _DEFAULTS_LOADED_FROM_FILE, _DEFAULTS_LOAD_ERROR, _SUBSCRIPTIONS_CONFIGURED
    with _DEFAULTS_LOCK:
        current_revision = default_standards_snapshot()["revision"]
        if expected_revision is not None and expected_revision != current_revision:
            raise DefaultsRevisionConflict(
                "Another tab changed the server's default budget standards. Refresh the page before restoring the built-in defaults."
            )
        if _DEFAULTS_FILE.exists():
            try:
                _DEFAULTS_FILE.unlink()
            except OSError as exc:
                raise ValueError(f"Could not delete the default budget standards file ({exc})") from exc
        _reset_runtime_to_builtin()
        _DEFAULTS_LOADED_FROM_FILE = False
        _DEFAULTS_LOAD_ERROR = None


def load_saved_defaults() -> bool:
    """Load and validate data/defaults.json. If it is corrupt, keep the built-in defaults and record the error."""
    global _DEFAULTS_LOADED_FROM_FILE, _DEFAULTS_LOAD_ERROR
    with _DEFAULTS_LOCK:
        # A restore can trigger this load too. Clear the old runtime settings first
        # so a missing or corrupt file cannot leave earlier customizations active.
        _reset_runtime_to_builtin()
        try:
            data = _read_defaults_file()
        except ValueError as exc:
            _DEFAULTS_LOADED_FROM_FILE = False
            _DEFAULTS_LOAD_ERROR = str(exc)
            return False
        if data is None:
            _DEFAULTS_LOADED_FROM_FILE = False
            _DEFAULTS_LOAD_ERROR = None
            return False
        try:
            normalized = normalize_defaults_document(data)
        except ValueError as exc:
            _DEFAULTS_LOADED_FROM_FILE = False
            _DEFAULTS_LOAD_ERROR = f"Could not validate the default budget standards ({exc})"
            return False
        _apply_defaults_dict(normalized)
        _DEFAULTS_LOADED_FROM_FILE = True
        _DEFAULTS_LOAD_ERROR = None
        return True



def resolve_standards(overrides=None):
    """Resolve overrides against a single revision of the defaults."""
    return _resolve_standards(overrides, defaults_snapshot=default_standards_snapshot())


# Read defaults on import. A validation failure keeps the built-in defaults and records the error.
load_saved_defaults()
