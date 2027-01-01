"""默认预算标准及展示元数据用例。"""

from __future__ import annotations

import re
from application import contracts as app_contracts
from application import defaults as app_defaults

LOCATION_NAMES = {
    "Shenzhen": "深圳", "Hong_Kong": "香港", "Chengdu": "成都",
    "Shanghai": "内地", "Taipei": "台湾", "Bangkok": "泰国", "Macau": "澳门", "Extra": "额外预算",
}
REGION_NAMES = {"Mainland": "内地", "Overseas": "境外"}
CURRENCY_NAMES = {"CNY": "人民币", "HKD": "港币", "USD": "美元", "TWD": "新台币", "THB": "泰铢", "MOP": "澳门元"}
CURRENCY_PRIORITY = ("CNY", "HKD", "USD")
_CURR_RE = re.compile(r"[A-Z]{2,6}")


def _currency_sort_key(currency: str) -> tuple[int, str]:
    code = str(currency).strip().upper()
    return (CURRENCY_PRIORITY.index(code) if code in CURRENCY_PRIORITY else len(CURRENCY_PRIORITY), code)


def _sort_currencies(currencies) -> list[str]:
    return sorted({str(c).strip().upper() for c in currencies}, key=_currency_sort_key)


def _all_currencies(defaults_snapshot: dict | None = None) -> list[str]:
    snap = defaults_snapshot or app_defaults.default_standards_snapshot()
    curr = set(snap["extra"])
    for group in (snap["variable"], snap["fixed"], snap["travel"]):
        for inner in group.values():
            curr.update(inner)
    return _sort_currencies(curr)


def _location_names(saved_names: dict | None = None) -> dict[str, str]:
    return {**LOCATION_NAMES, **(app_defaults.saved_location_names() if saved_names is None else saved_names)}


def _currency_names(saved_names: dict | None = None) -> dict[str, str]:
    return {**CURRENCY_NAMES, **(app_defaults.saved_currency_names() if saved_names is None else saved_names)}


def _meta_payload() -> dict:
    d = app_defaults.default_standards_snapshot()
    loc_names, curr_names = _location_names(d["location_names"]), _currency_names(d["currency_names"])
    locations = [
        {"key": loc, "name": loc_names.get(loc, loc), "category": "variable",
         "currency": (c := next(iter(std))), "currency_name": curr_names.get(c, c), "default": std[c]}
        for loc, std in d["variable"].items()
    ] + [
        {"key": loc, "name": loc_names.get(loc, loc), "category": "travel",
         "currency": (c := next(iter(std))), "currency_name": curr_names.get(c, c),
         "daily": std[c]["daily"], "once": std[c]["once"]}
        for loc, std in d["travel"].items()
    ]
    regions = [
        {"key": r, "name": REGION_NAMES.get(r, r), "currencies": {c: curr_names.get(c, c) for c in _sort_currencies(std)}}
        for r, std in d["fixed"].items()
    ]
    return {
        "default_standards": {k: d[k] for k in ("variable", "fixed", "travel", "extra")},
        "default_subscriptions": d["subscriptions"],
        "default_subscriptions_configured": d["subscriptions_configured"],
        "locations": locations, "regions": regions, "currencies": _all_currencies(d),
        "currency_priority": list(CURRENCY_PRIORITY), "currency_names": curr_names,
        "location_names": loc_names, "defaults_customized": d["customized"],
        "defaults_revision": d["revision"], "warnings": [d["load_error"]] if d["load_error"] else [],
    }


def api_meta(): return _meta_payload()


def api_save_defaults(body: app_contracts.DefaultsPayload):
    payload = body.model_dump() if hasattr(body, "model_dump") else body.dict()
    app_defaults.save_default_standards(payload, expected_revision=payload.pop("base_revision"))
    return _meta_payload()


def api_reset_defaults(body: app_contracts.DefaultsResetIn):
    app_defaults.restore_builtin_defaults(expected_revision=body.base_revision)
    return _meta_payload()


def _parse_currencies(currencies: str | None) -> list[str]:
    if currencies is None:
        return _all_currencies()
    parts = [c.strip().upper() for c in currencies.split(",") if c.strip()]
    if bad := [c for c in parts if not _CURR_RE.fullmatch(c)]:
        raise ValueError(f"币种代码无效：{', '.join(bad)}（应为 2-6 位字母，如 EUR）")
    return _sort_currencies(parts)
