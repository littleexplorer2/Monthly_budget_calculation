"""用户默认标准的读取、修订校验、原子保存及运行时快照。"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import threading

from application import contracts as app_contracts
from application.config import DATA_DIR
from core.standards import (
    builtin_standards_snapshot,
    normalize_defaults_payload,
    resolve_standards as _resolve_standards,
    validate_amount,
)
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
_ID_RE = re.compile(r"[A-Za-z0-9._:-]{1,64}")


class DefaultsRevisionConflict(Exception):
    """保存默认标准时，调用方读取的版本已被另一标签页更新。"""


def _clone(obj):
    if isinstance(obj, dict):
        return {k: _clone(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_clone(v) for v in obj]
    return obj


def _replace(target: dict, source: dict) -> None:
    target.clear()
    target.update(_clone(source))


def _refresh_all_budget_locations() -> None:
    ALL_BUDGET_LOCATIONS.clear()
    ALL_BUDGET_LOCATIONS.update({**VARIABLE_BUDGET_STANDARDS, **TRAVEL_BUDGET_STANDARDS})


def _apply_defaults_dict(data: dict, *, subscriptions_configured: bool | None = None) -> None:
    global _SUBSCRIPTIONS_CONFIGURED
    for dst, key in (
        (VARIABLE_BUDGET_STANDARDS, "variable"),
        (FIXED_BUDGET_STANDARDS, "fixed"),
        (EXTRA_BUDGET_STANDARDS, "extra"),
        (TRAVEL_BUDGET_STANDARDS, "travel"),
    ):
        _replace(dst, data[key])
    _SAVED_LOCATION_NAMES.clear()
    _SAVED_LOCATION_NAMES.update(data.get("location_names") or {})
    _SAVED_CURRENCY_NAMES.clear()
    _SAVED_CURRENCY_NAMES.update(data.get("currency_names") or {})
    _DEFAULT_SUBSCRIPTIONS[:] = _clone(data.get("subscriptions") or [])
    _SUBSCRIPTIONS_CONFIGURED = (
        ("subscriptions" in data) if subscriptions_configured is None else bool(subscriptions_configured)
    )
    _refresh_all_budget_locations()


def _reset_runtime_to_builtin() -> None:
    _apply_defaults_dict(
        {
            "variable": _BUILTIN_VARIABLE_BUDGET_STANDARDS,
            "fixed": _BUILTIN_FIXED_BUDGET_STANDARDS,
            "extra": _BUILTIN_EXTRA_BUDGET_STANDARDS,
            "travel": _BUILTIN_TRAVEL_BUDGET_STANDARDS,
        },
        subscriptions_configured=False,
    )


def saved_location_names() -> dict[str, str]:
    with _DEFAULTS_LOCK:
        return dict(_SAVED_LOCATION_NAMES)


def saved_currency_names() -> dict[str, str]:
    with _DEFAULTS_LOCK:
        return dict(_SAVED_CURRENCY_NAMES)


def defaults_are_customized() -> bool:
    with _DEFAULTS_LOCK:
        return _DEFAULTS_LOADED_FROM_FILE


def defaults_load_error() -> str | None:
    with _DEFAULTS_LOCK:
        return _DEFAULTS_LOAD_ERROR


def default_standards_snapshot() -> dict:
    with _DEFAULTS_LOCK:
        rev_payload = {
            "variable": _clone(VARIABLE_BUDGET_STANDARDS),
            "fixed": _clone(FIXED_BUDGET_STANDARDS),
            "extra": _clone(EXTRA_BUDGET_STANDARDS),
            "travel": _clone(TRAVEL_BUDGET_STANDARDS),
            "subscriptions": _clone(_DEFAULT_SUBSCRIPTIONS),
            "subscriptions_configured": _SUBSCRIPTIONS_CONFIGURED,
            "location_names": dict(_SAVED_LOCATION_NAMES),
            "currency_names": dict(_SAVED_CURRENCY_NAMES),
        }
        revision = hashlib.sha256(
            json.dumps(rev_payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        return {
            **rev_payload,
            "customized": _DEFAULTS_LOADED_FROM_FILE,
            "load_error": _DEFAULTS_LOAD_ERROR,
            "revision": revision,
        }


def _normalize_subscription_defaults(raw) -> list[dict]:
    if not isinstance(raw, list):
        raise ValueError("默认订阅项目必须是数组")
    if len(raw) > 500:
        raise ValueError("默认订阅项目最多保存 500 项")
    out, seen = [], set()
    for idx, item in enumerate(raw):
        p = f"默认订阅[{idx}]"
        if not isinstance(item, dict):
            raise ValueError(f"{p} 必须是对象")
        raw_id = item.get("id")
        if not isinstance(raw_id, str) or not _ID_RE.fullmatch(iid := raw_id.strip()):
            raise ValueError(f"{p}.id 必须是 1-64 位字母、数字或 ._:-")
        if iid in seen:
            raise ValueError(f"默认订阅项目 id 重复：{iid}")
        seen.add(iid)
        raw_name = item.get("name")
        if not isinstance(raw_name, str) or not (name := raw_name.strip()) or len(name) > 120:
            raise ValueError(f"{p}.name 必须是 1-120 个字符")
        raw_curr = item.get("currency")
        if not isinstance(raw_curr, str) or (curr := raw_curr.strip().upper()) not in ("CNY", "HKD", "USD"):
            raise ValueError(f"{p}.currency 只支持 CNY、HKD、USD")
        raw_cyc = item.get("cycle")
        if not isinstance(raw_cyc, str) or (cyc := raw_cyc.strip().lower()) not in ("monthly", "yearly"):
            raise ValueError(f"{p}.cycle 只支持 monthly 或 yearly")
        try:
            amount = validate_amount(item.get("amount"), f"{p}.amount")
        except ValueError as exc:
            raise ValueError(f"{p}.amount 必须是非负有限数字") from exc
        inc = item.get("includeByDefault", True)
        if not isinstance(inc, bool):
            raise ValueError(f"{p}.includeByDefault 必须是布尔值")
        out.append({
            "id": iid,
            "name": name,
            "currency": curr,
            "cycle": cyc,
            "amount": amount,
            "includeByDefault": inc,
            "appliesTo": app_contracts.normalize_subscription_applies_to(item, f"{p}.appliesTo"),
        })
    return out


def normalize_defaults_document(payload: dict) -> dict:
    norm = normalize_defaults_payload(payload, default_extra=_BUILTIN_EXTRA_BUDGET_STANDARDS)
    if "subscriptions" in payload:
        norm["subscriptions"] = _normalize_subscription_defaults(payload["subscriptions"])
    return norm


def save_default_standards(payload: dict, expected_revision: str | None = None) -> dict:
    global _DEFAULTS_LOADED_FROM_FILE, _DEFAULTS_LOAD_ERROR
    with _DEFAULTS_LOCK:
        if _DEFAULTS_LOAD_ERROR and _DEFAULTS_FILE.exists():
            raise ValueError("data/defaults.json 已损坏；为避免覆盖原始证据，保存已拒绝。请先复制该文件并显式恢复出厂默认值")
        if expected_revision is not None and expected_revision != default_standards_snapshot()["revision"]:
            raise DefaultsRevisionConflict("服务器默认标准已被另一个标签页修改；请刷新页面后重新编辑")
        norm = normalize_defaults_payload(payload, default_extra=_BUILTIN_EXTRA_BUDGET_STANDARDS)
        norm["subscriptions"] = _normalize_subscription_defaults(payload.get("subscriptions", []))
        atomic_write_text(_DEFAULTS_FILE, json.dumps(norm, ensure_ascii=False, indent=2))
        _apply_defaults_dict(norm, subscriptions_configured=True)
        _DEFAULTS_LOADED_FROM_FILE = True
        _DEFAULTS_LOAD_ERROR = None
        return norm


def restore_builtin_defaults(expected_revision: str | None = None) -> None:
    global _DEFAULTS_LOADED_FROM_FILE, _DEFAULTS_LOAD_ERROR
    with _DEFAULTS_LOCK:
        if expected_revision is not None and expected_revision != default_standards_snapshot()["revision"]:
            raise DefaultsRevisionConflict("服务器默认标准已被另一个标签页修改；请刷新页面后再恢复出厂默认")
        if _DEFAULTS_FILE.exists():
            try:
                _DEFAULTS_FILE.unlink()
            except OSError as exc:
                raise ValueError(f"删除默认标准文件失败：{exc}") from exc
        _reset_runtime_to_builtin()
        _DEFAULTS_LOADED_FROM_FILE = False
        _DEFAULTS_LOAD_ERROR = None


def load_saved_defaults() -> bool:
    global _DEFAULTS_LOADED_FROM_FILE, _DEFAULTS_LOAD_ERROR
    with _DEFAULTS_LOCK:
        _reset_runtime_to_builtin()
        _DEFAULTS_LOADED_FROM_FILE = False
        try:
            data = read_json_file(_DEFAULTS_FILE, strict=True) if _DEFAULTS_FILE.exists() else None
        except ValueError as exc:
            _DEFAULTS_LOAD_ERROR = str(exc)
            return False
        if data is None:
            _DEFAULTS_LOAD_ERROR = None
            return False
        try:
            norm = normalize_defaults_document(data)
        except ValueError as exc:
            _DEFAULTS_LOAD_ERROR = f"默认预算标准校验失败：{exc}"
            return False
        _apply_defaults_dict(norm)
        _DEFAULTS_LOADED_FROM_FILE = True
        _DEFAULTS_LOAD_ERROR = None
        return True


def resolve_standards(overrides=None):
    return _resolve_standards(overrides, defaults_snapshot=default_standards_snapshot())


load_saved_defaults()
