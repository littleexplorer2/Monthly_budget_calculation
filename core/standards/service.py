"""纯标准校验与覆盖合并；每次调用显式接收默认标准快照。"""

from __future__ import annotations

import re
import sys

_CURR_RE = re.compile(r"[A-Z]{2,6}")
_EXTRA_CURRENCIES = ("CNY", "USD", "HKD")


def _fail(cond: bool, msg: str) -> None:
    if cond:
        raise ValueError(msg)


def validate_amount(value, path: str) -> float:
    """校验预算标准金额为非负有限数字，并将 -0.0 规范为 +0.0。"""
    _fail(isinstance(value, bool) or not isinstance(value, (int, float)), f"预算标准 {path} 必须是数字，当前为 {value!r}")
    _fail(not 0 <= value <= sys.float_info.max, f"预算标准 {path} 必须是非负有限数字，当前为 {value!r}")
    return float(value) + 0.0


def _check_currency(curr, msg: str) -> str:
    _fail(not isinstance(curr, str) or not _CURR_RE.fullmatch(curr), msg)
    return curr


def _norm_entry(category: str, val, path: str):
    if category == "variable":
        return validate_amount(val, path)
    _fail(not isinstance(val, dict) or "daily" not in val or "once" not in val, f"{path} 需同时提供 daily 与 once")
    return {
        "daily": validate_amount(val["daily"], f"{path}.daily"),
        "once": validate_amount(val["once"], f"{path}.once"),
    }


def _name_map(raw, label: str) -> dict[str, str]:
    raw = {} if raw is None else raw
    _fail(not isinstance(raw, dict), f"{label} 必须是对象")
    out = {}
    for key, name in raw.items():
        _fail(not isinstance(key, str) or not isinstance(name, str), f"{label} 的键和名称必须是字符串")
        k, n = key.strip(), name.strip()
        if not k or not n:
            continue
        _fail(len(k) > 120 or len(n) > 120, f"{label}.{k} 长度不能超过 120 个字符")
        out[k] = n
    return out


def _norm_location_group(raw, category: str, label: str, *, required: bool = False) -> dict:
    raw = {} if (raw is None and not required) else raw
    _fail(
        not isinstance(raw, dict) or (required and not raw),
        f"{label}至少需要一个定居地点" if required else f"{label}必须是对象",
    )
    out = {}
    for loc, std in raw.items():
        _fail(not isinstance(loc, str), f"{label}地点标识必须是字符串")
        key = loc.strip()
        _fail(not key or len(key) > 120, f"{label}地点名称不能为空且不能超过 120 个字符")
        _fail(key in out, f"{label}地点重复：{key}")
        fmt = "金额" if category == "variable" else "{daily, once}"
        _fail(not isinstance(std, dict) or len(std) != 1, f"{label}.{key} 必须是「单一币种: {fmt}」对象")
        curr = _check_currency(next(iter(std)), f"{label}.{key} 币种代码无效：{next(iter(std))}")
        out[key] = {curr: _norm_entry(category, std[curr], f"{label}.{key}.{curr}")}
    return out


def normalize_defaults_payload(payload: dict, *, default_extra: dict) -> dict:
    """校验并规范化「保存为默认」的完整标准快照。"""
    _fail(not isinstance(payload, dict), "默认标准必须是对象")
    variable = _norm_location_group(payload.get("variable"), "variable", "可变预算", required=True)

    fixed_in = payload.get("fixed")
    _fail(not isinstance(fixed_in, dict), "固定预算必须是对象")
    fixed = {}
    for region in ("Mainland", "Overseas"):
        reg_in = fixed_in.get(region)
        _fail(not isinstance(reg_in, dict) or not reg_in, f"固定预算缺少区域 {region} 的币种金额")
        fixed[region] = {
            _check_currency(c, f"固定预算.{region} 币种代码无效：{c}"): validate_amount(a, f"固定预算.{region}.{c}")
            for c, a in reg_in.items()
        }

    extra_in = payload.get("extra") or {}
    _fail(not isinstance(extra_in, dict), "额外预算必须是对象")
    if unknown := set(extra_in) - set(_EXTRA_CURRENCIES):
        raise ValueError(f"额外预算包含未知币种：{', '.join(sorted(map(str, unknown)))}")
    extra = {c: validate_amount(extra_in.get(c, default_extra.get(c, 0)), f"额外预算.{c}") for c in _EXTRA_CURRENCIES}

    travel = _norm_location_group(payload.get("travel") or {}, "travel", "旅居预算")
    if overlap := sorted(set(variable) & set(travel)):
        raise ValueError(f"定居与旅居地点不能使用同一标识：{', '.join(overlap)}")

    return {
        "variable": variable,
        "fixed": fixed,
        "extra": extra,
        "travel": travel,
        "location_names": _name_map(payload.get("location_names"), "location_names"),
        "currency_names": _name_map(payload.get("currency_names"), "currency_names"),
    }


def _parse_custom_locations(raw, defaults_snapshot: dict) -> dict:
    if not raw:
        return {}
    _fail(not isinstance(raw, list), "custom_locations 必须是列表")
    customs = {}
    for item in raw:
        _fail(not isinstance(item, dict), "自定义地点格式错误")
        key = str(item.get("key", "")).strip()
        name = str(item.get("name", "")).strip()
        cat = str(item.get("category", "")).strip()
        curr = str(item.get("currency", "")).strip().upper()
        _fail(not key or not name, f"自定义地点缺少名称：{item}")
        _fail(cat not in ("variable", "travel"), f"自定义地点类别无效：{cat}（应为 variable/travel）")
        _check_currency(curr, f"币种代码无效：{curr}（应为 2-6 位字母，如 EUR）")
        if key in defaults_snapshot["variable"] or key in defaults_snapshot["travel"]:
            continue
        _fail(key in customs, f"自定义地点重复：{key}")
        customs[key] = {"name": name, "category": cat, "currency": curr}
    return customs


def _merge_locations(category: str, override, customs: dict, defaults_snapshot: dict) -> dict:
    label = "可变预算" if category == "variable" else "旅居预算"
    override = {} if override is None else override
    _fail(not isinstance(override, dict), f"{label}覆盖必须是字典")
    merged = {}
    for loc, cstd in defaults_snapshot[category].items():
        curr, val = next(iter(cstd.items()))
        if loc in override:
            _fail(not isinstance(override[loc], dict) or curr not in override[loc], f"{label}覆盖 '{loc}' 缺少币种 {curr} 的金额")
            val = override[loc][curr]
        merged[loc] = {curr: _norm_entry(category, val, f"{label}.{loc}.{curr}")}
    for loc, meta in customs.items():
        if meta["category"] != category:
            continue
        curr = meta["currency"]
        kind = "定居" if category == "variable" else "旅居"
        suffix = "每日" if category == "variable" else ""
        _fail(
            loc not in override or not isinstance(override[loc], dict) or curr not in override[loc],
            f"新增{kind}地点 '{loc}' 缺少{suffix}预算金额",
        )
        merged[loc] = {curr: _norm_entry(category, override[loc][curr], f"{label}.{loc}.{curr}")}
    for loc in override:
        _fail(loc not in merged, f"未知的{label}地点：{loc}（可先在页面「新建预算标准」中添加）")
    return merged


def _merge_fixed_standards(override, defaults_snapshot: dict) -> dict:
    override = {} if override is None else override
    _fail(not isinstance(override, dict), "固定预算覆盖必须是字典")
    merged = {}
    for region, cstd in defaults_snapshot["fixed"].items():
        ov = override.get(region) if isinstance(override.get(region), dict) else {}
        out = {c: validate_amount(ov.get(c, a), f"固定预算.{region}.{c}") for c, a in cstd.items()}
        for c, v in ov.items():
            if c not in out:
                _check_currency(c, f"固定预算币种代码无效：{c}（应为 2-6 位字母）")
                out[c] = validate_amount(v, f"固定预算.{region}.{c}")
        merged[region] = out
    for region in override:
        _fail(region not in merged, f"未知的固定预算区域：{region}")
    return merged


def _merge_extra_standards(override, defaults_snapshot: dict) -> dict:
    override = override or {}
    _fail(not isinstance(override, dict), "额外预算覆盖必须是字典")
    merged = {c: validate_amount(override.get(c, a), f"额外预算.{c}") for c, a in defaults_snapshot["extra"].items()}
    for c in override:
        _fail(c not in merged, f"未知的额外预算币种：{c}（仅支持 CNY / HKD / USD）")
    return merged


def resolve_standards(overrides=None, *, defaults_snapshot: dict):
    """将覆盖标准合并到默认标准，返回 (variable, fixed, travel, location_registry, extra)。"""
    overrides = overrides or {}
    if overrides.get("_snapshot"):
        snap = normalize_defaults_payload(
            {
                "variable": overrides.get("variable"),
                "fixed": overrides.get("fixed"),
                "travel": overrides.get("travel"),
                "extra": overrides.get("extra"),
                "location_names": overrides.get("_location_names") or {},
                "currency_names": overrides.get("_currency_names") or {},
            },
            default_extra=defaults_snapshot["extra"],
        )
        reg = {
            **{loc: {"type": "variable", "currency": next(iter(v))} for loc, v in snap["variable"].items()},
            **{loc: {"type": "travel", "currency": next(iter(v))} for loc, v in snap["travel"].items()},
        }
        return snap["variable"], snap["fixed"], snap["travel"], reg, snap["extra"]

    customs = _parse_custom_locations(overrides.get("custom_locations"), defaults_snapshot)
    variable = _merge_locations("variable", overrides.get("variable"), customs, defaults_snapshot)
    fixed = _merge_fixed_standards(overrides.get("fixed"), defaults_snapshot)
    travel = _merge_locations("travel", overrides.get("travel"), customs, defaults_snapshot)
    extra = _merge_extra_standards(overrides.get("extra"), defaults_snapshot)
    reg = {
        **{loc: {"type": "variable", "currency": next(iter(v))} for loc, v in defaults_snapshot["variable"].items()},
        **{loc: {"type": "travel", "currency": next(iter(v))} for loc, v in defaults_snapshot["travel"].items()},
        **{k: {"type": m["category"], "currency": m["currency"]} for k, m in customs.items()},
    }
    return variable, fixed, travel, reg, extra
