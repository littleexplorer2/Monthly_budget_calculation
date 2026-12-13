"""v1 归档解析与迁移辅助；v2 运行时入口位于 application.state.v2。"""

from __future__ import annotations

import datetime as dt
import math
import re
import sys
import threading

from application import config as app_config, contracts as app_contracts
from core.budget import normalize_annual_amounts

APP_STATE_FILE = app_config.DATA_DIR / "app-state.json"
_state_disk_lock = threading.RLock()
_MANAGED_CURRENCIES = {"CNY", "HKD", "USD"}
_CURR_RE, _YEAR_RE, _MONTH_RE = re.compile(r"[A-Z]{2,6}"), re.compile(r"\d{4}"), re.compile(r"(\d{4})-(\d{2})")
_STATE_ID_PATTERN = re.compile(r"[A-Za-z0-9._:-]{1,64}")
_LEGACY_FIXED_OVERRIDE_FIELDS = frozenset({"fixed", "extra"})


def _fail(cond: bool, msg: str) -> None:
    if cond:
        raise ValueError(msg)


def _check_keys(raw: dict, allowed: set[str], path: str, label: str = "字段") -> None:
    if unknown := set(raw) - allowed:
        raise ValueError(f"{path} 包含未知{label}：{', '.join(sorted(unknown))}")


def _req_dict(val, msg: str) -> dict:
    _fail(not isinstance(val, dict), msg)
    return val


def _req_list(val, path: str, *, max_len: int = 500) -> list:
    _fail(not isinstance(val, list), f"{path} 必须是数组")
    _fail(len(val) > max_len, f"{path} 最多保存 {max_len} 项")
    return val


def _req_int(val, msg: str, *, lo: int = 0, hi: int | None = None) -> int:
    _fail(isinstance(val, bool) or not isinstance(val, int) or val < lo or (hi is not None and val > hi), msg)
    return val


def _empty_app_state() -> dict:
    return {
        "version": 1, "updatedAt": None, "year": None, "month": None,
        **{k: {} for k in ("itineraryByMonth", "optionsByMonth", "overridesByMonth", "resultsByMonth",
                           "subscriptionsByMonth", "annualBudgetsByYear", "annualResultsByYear", "assetPortfoliosById")},
    }


def _year_key(raw_year, field: str) -> str:
    year = str(raw_year)
    _fail(not _YEAR_RE.fullmatch(year) or not (2000 <= int(year) <= 2100), f"{field} 年份无效：{raw_year!r}")
    return year


def _month_state_key(raw_month, field: str) -> str:
    month = str(raw_month)
    m = _MONTH_RE.fullmatch(month)
    _fail(not m or not (2000 <= int(m.group(1)) <= 2100) or not (1 <= int(m.group(2)) <= 12), f"{field} 月份无效：{raw_month!r}")
    return month


def _state_amount(value, path: str, *, positive: bool = False) -> float:
    _fail(isinstance(value, bool) or not isinstance(value, (int, float))
          or not (-sys.float_info.max <= value <= sys.float_info.max)
          or (float(value) <= 0 if positive else float(value) < 0),
          f"{path} 必须是{'正有限数字' if positive else '非负有限数字'}")
    return float(value) + 0.0


def _state_text(value, path: str, *, max_length: int = 120) -> str:
    _fail(not isinstance(value, str) or not (s := value.strip()) or len(s) > max_length, f"{path} 必须是 1-{max_length} 个字符的非空字符串")
    return s


def _state_item_id(value, path: str, seen: set[str] | None = None) -> str:
    _fail(not isinstance(value, str) or not _STATE_ID_PATTERN.fullmatch(value), f"{path} 必须是 1-64 位字母、数字或 . _ : -")
    if seen is not None:
        _fail(value in seen, f"{path} 重复：{value}")
        seen.add(value)
    return value


def _parse_year_date(value, expected_year: int, path: str, *, nullable_msg: str = "必须是日期字符串") -> dt.date | None:
    if value is None:
        return None
    _fail(not isinstance(value, str), f"{path} {nullable_msg}")
    try:
        parsed = dt.date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"{path} 日期无效") from exc
    _fail(parsed.year != expected_year, f"{path} 年份不一致")
    return parsed


def _compact_results_map(results: dict) -> dict:
    _req_dict(results, "resultsByMonth 必须是对象")
    return {
        (k := _month_state_key(rk, "resultsByMonth")): {
            fk: fv for fk, fv in _req_dict(val, f"resultsByMonth.{k} 必须是对象").items() if fk not in ("rates", "rates_dict")
        }
        for rk, val in results.items()
    }


def _normalize_annual_budgets(raw: dict | None) -> dict:
    if raw is None:
        return {}
    _req_dict(raw, "annualBudgetsByYear 必须是对象")
    out = {}
    for ry, ra in raw.items():
        y = _year_key(ry, "annualBudgetsByYear")
        _req_dict(ra, f"annualBudgetsByYear.{y} 必须是币种金额对象")
        try:
            amts = normalize_annual_amounts(ra, path=f"annualBudgetsByYear.{y}")
        except ValueError as exc:
            raise ValueError(f"annualBudgetsByYear.{y}：{exc}") from exc
        if amts:
            out[y] = amts
    return out


def _compact_annual_results(raw: dict | None) -> dict:
    if raw is None:
        return {}
    _req_dict(raw, "annualResultsByYear 必须是对象")
    out = {}
    for ry, result in raw.items():
        y = _year_key(ry, "annualResultsByYear")
        yi, pfx = int(y), f"annualResultsByYear.{y}"
        _req_dict(result, f"{pfx} 必须是结果对象")
        c = {k: v for k, v in result.items() if k not in ("rates", "rates_dict", "series")}
        _fail(not c, f"{pfx} 不能是空结果")
        if c.get("year") is not None:
            _fail(isinstance(c["year"], bool) or c["year"] != yi, f"{pfx}.year 必须与外层年份一致")
        _fail("price_field" in c and c["price_field"] != "Close", f"{pfx}.price_field 必须是 Close")
        _fail("non_trading_days" in c and c["non_trading_days"] != "excluded", f"{pfx}.non_trading_days 必须是 excluded")
        sd = _parse_year_date(c.get("start_date"), yi, f"{pfx}.start_date")
        rd = _parse_year_date(c.get("requested_through"), yi, f"{pfx}.requested_through")
        od = _parse_year_date(c.get("observed_through"), yi, f"{pfx}.observed_through")
        _fail(sd is not None and sd != dt.date(yi, 1, 1), f"{pfx}.start_date 必须是当年 01-01")
        _fail(bool(sd and rd and rd < sd), f"{pfx} 日期范围顺序无效")
        _fail(bool(od and sd and od < sd), f"{pfx}.observed_through 早于开始日期")
        _fail(bool(od and rd and od > rd), f"{pfx}.observed_through 超出请求范围")
        summary = _req_dict(c.get("summary"), f"{pfx}.summary 必须是对象")
        total = _state_amount(summary.get("全年预算合计(人民币)"), f"{pfx}.summary.全年预算合计(人民币)")
        details = c.get("details")
        _fail(not isinstance(details, list), f"{pfx}.details 必须是数组")
        seen_c, d_total = set(), 0.0
        for idx, row in enumerate(details):
            rp = f"{pfx}.details[{idx}]"
            _req_dict(row, f"{rp} 必须是对象")
            curr = row.get("currency")
            _fail(not isinstance(curr, str) or not _CURR_RE.fullmatch(curr) or curr in seen_c, f"{rp}.currency 无效或重复")
            seen_c.add(curr)
            amt = _state_amount(row.get("amount"), f"{rp}.amount")
            cny = _state_amount(row.get("cny_amount"), f"{rp}.cny_amount")
            rate = row.get("average_rate")
            if rate is None:
                _fail(amt != 0, f"{rp}.average_rate 缺失")
                exp_cny = 0.0
            else:
                exp_cny = round(amt * _state_amount(rate, f"{rp}.average_rate", positive=True), 2)
            _fail(not math.isclose(cny, exp_cny, rel_tol=0.0, abs_tol=1e-9), f"{rp}.cny_amount 与金额乘年平均汇率不一致")
            d_total += cny
            _fail(not math.isfinite(d_total), f"{pfx}.details 人民币金额合计超出有限数范围")
            if row.get("observation_count") is not None:
                _req_int(row["observation_count"], f"{rp}.observation_count 必须是非负整数", lo=0)
            fd = _parse_year_date(row.get("first_date"), yi, f"{rp}.first_date", nullable_msg="必须是日期字符串或 null")
            ld = _parse_year_date(row.get("last_date"), yi, f"{rp}.last_date", nullable_msg="必须是日期字符串或 null")
            if fd and ld:
                _fail(fd > ld or bool(sd and fd < sd) or bool(rd and ld > rd), f"{rp} 行情日期范围无效或超出范围")
        _fail(not math.isclose(total, round(d_total, 2), rel_tol=0.0, abs_tol=1e-9), f"{pfx}.summary.全年预算合计(人民币) 与明细合计不一致")
        _fail("errors" in c and not isinstance(c["errors"], dict), f"{pfx}.errors 必须是对象")
        out[y] = c
    return out


def _normalize_subscriptions(raw: dict | None) -> dict:
    if raw is None:
        return {}
    _req_dict(raw, "subscriptionsByMonth 必须是对象")
    out = {}
    for rm, snap in raw.items():
        m = _month_state_key(rm, "subscriptionsByMonth")
        p = f"subscriptionsByMonth.{m}"
        if snap == {}:
            out[m] = {}
            continue
        _req_dict(snap, f"{p} 必须是对象")
        _check_keys(snap, {"items", "retiredIds"}, p)
        raw_items = _req_list(snap.get("items"), f"{p}.items")
        raw_ret = _req_list(snap.get("retiredIds", []), f"{p}.retiredIds")
        seen_ret: set[str] = set()
        ret_ids = [_state_item_id(rid, f"{p}.retiredIds[{i}]", seen_ret) for i, rid in enumerate(raw_ret)]
        items, seen_ids = [], set()
        for idx, ri in enumerate(raw_items):
            ip = f"{p}.items[{idx}]"
            _req_dict(ri, f"{ip} 必须是对象")
            _check_keys(ri, {"id", "name", "currency", "cycle", "amount", "included", "includeByDefault", "appliesTo"}, ip)
            iid = _state_item_id(ri.get("id"), f"{ip}.id", seen_ids)
            curr, cycle, inc, inc_def = ri.get("currency"), ri.get("cycle"), ri.get("included"), ri.get("includeByDefault")
            _fail(not isinstance(curr, str) or curr not in _MANAGED_CURRENCIES, f"{ip}.currency 仅支持 CNY / HKD / USD")
            _fail(not isinstance(cycle, str) or cycle not in ("monthly", "yearly"), f"{ip}.cycle 必须是 monthly 或 yearly")
            _fail(not isinstance(inc, bool), f"{ip}.included 必须是布尔值")
            _fail(not isinstance(inc_def, bool), f"{ip}.includeByDefault 必须是布尔值")
            items.append({
                "id": iid, "name": _state_text(ri.get("name"), f"{ip}.name"), "currency": curr, "cycle": cycle,
                "amount": _state_amount(ri.get("amount"), f"{ip}.amount"), "included": inc, "includeByDefault": inc_def,
                "appliesTo": app_contracts.normalize_subscription_applies_to(ri, f"{ip}.appliesTo"),
            })
        if overlap := seen_ids & seen_ret:
            raise ValueError(f"{p}.retiredIds 不能包含仍在 items 中的项目：{sorted(overlap)[0]}")
        out[m] = {"items": items, "retiredIds": ret_ids}
    return out


def _normalize_asset_calculation_base(raw, path: str) -> dict:
    if isinstance(raw, dict):
        _check_keys(raw, _MANAGED_CURRENCIES, path, "币种")
        base = {c: _state_amount(raw.get(c, 0), f"{path}.{c}") for c in ("CNY", "HKD", "USD")}
        _fail(not any(v > 0 for v in base.values()), f"{path} 至少一种币种必须大于 0")
        return base
    return {"CNY": _state_amount(raw, path, positive=True), "HKD": 0.0, "USD": 0.0}


def _normalize_asset_portfolios(raw: dict | None) -> dict:
    if raw is None:
        return {}
    _req_dict(raw, "assetPortfoliosById 必须是对象")
    out = {}
    for rpid, rp in raw.items():
        pid = str(rpid)
        _fail(pid != "current", f"assetPortfoliosById 组合标识无效：{pid!r}")
        p = f"assetPortfoliosById.{pid}"
        if rp == {}:
            out[pid] = {}
            continue
        _req_dict(rp, f"{p} 必须是对象")
        _check_keys(rp, {"calculationBase", "rates", "items"}, p)
        base = _normalize_asset_calculation_base(rp.get("calculationBase"), f"{p}.calculationBase")
        rr = _req_dict(rp.get("rates"), f"{p}.rates 必须是对象")
        _check_keys(rr, _MANAGED_CURRENCIES, f"{p}.rates", "币种")
        cny_r = rr.get("CNY", 1)
        _fail(isinstance(cny_r, bool) or not isinstance(cny_r, (int, float)) or cny_r != 1.0, f"{p}.rates.CNY 必须是 1")
        rates = {"CNY": 1.0, **{c: (None if rr.get(c) is None else _state_amount(rr.get(c), f"{p}.rates.{c}", positive=True)) for c in ("HKD", "USD")}}
        raw_items = _req_list(rp.get("items"), f"{p}.items")
        items, seen = [], set()
        for idx, ri in enumerate(raw_items):
            ip = f"{p}.items[{idx}]"
            _req_dict(ri, f"{ip} 必须是对象")
            _check_keys(ri, {"id", "kind", "location", "name", "purpose", "currency", "amount"}, ip)
            iid = _state_item_id(ri.get("id"), f"{ip}.id", seen)
            k, purp, curr = ri.get("kind"), ri.get("purpose"), ri.get("currency")
            _fail(not isinstance(k, str) or k not in ("cash", "term", "investment"), f"{ip}.kind 必须是 cash、term 或 investment")
            _fail(not isinstance(purp, str) or purp not in ("spending", "reserve", "other"), f"{ip}.purpose 必须是 spending、reserve 或 other")
            _fail(not isinstance(curr, str) or curr not in _MANAGED_CURRENCIES, f"{ip}.currency 仅支持 CNY / HKD / USD")
            items.append({
                "id": iid, "kind": k, "location": _state_text(ri.get("location"), f"{ip}.location"),
                "name": _state_text(ri.get("name"), f"{ip}.name"), "purpose": purp,
                "currency": curr, "amount": _state_amount(ri.get("amount"), f"{ip}.amount"),
            })
        out[pid] = {"calculationBase": base, "rates": rates, "items": items}
    return out


def _normalize_overrides(raw: dict | None) -> dict:
    if raw is None:
        return {}
    _req_dict(raw, "app-state.overridesByMonth 必须是对象")
    return {
        (m := _month_state_key(rm, "overridesByMonth")): {
            k: v for k, v in _req_dict(s, f"overridesByMonth.{m} 必须是对象").items() if k not in _LEGACY_FIXED_OVERRIDE_FIELDS
        }
        for rm, s in raw.items()
    }


def _normalize_app_state(raw: dict | None) -> dict:
    st = _empty_app_state()
    if raw is None:
        return st
    _req_dict(raw, "app-state 根节点必须是对象")
    if isinstance(raw.get("version"), int) and not isinstance(raw.get("version"), bool):
        st["version"] = raw["version"]
    if isinstance(raw.get("updatedAt"), str):
        st["updatedAt"] = raw["updatedAt"]
    for f, lo, hi in (("year", 2000, 2100), ("month", 1, 12)):
        if raw.get(f) is not None:
            st[f] = _req_int(raw[f], f"app-state.{f} 必须是 {lo}-{hi} 的整数或 null", lo=lo, hi=hi)
    for f in ("itineraryByMonth", "optionsByMonth", "overridesByMonth", "resultsByMonth",
              "subscriptionsByMonth", "annualBudgetsByYear", "annualResultsByYear", "assetPortfoliosById"):
        _fail(f in raw and raw[f] is not None and not isinstance(raw[f], dict), f"app-state.{f} 必须是对象")
    if isinstance(raw.get("optionsByMonth"), dict):
        st["optionsByMonth"] = {(m := _month_state_key(rm, "optionsByMonth")): dict(_req_dict(mo, f"optionsByMonth.{m} 必须是对象")) for rm, mo in raw["optionsByMonth"].items()}
    st["overridesByMonth"] = _normalize_overrides(raw.get("overridesByMonth"))
    st["resultsByMonth"] = _compact_results_map(raw.get("resultsByMonth") or {})
    st["subscriptionsByMonth"] = _normalize_subscriptions(raw.get("subscriptionsByMonth"))
    st["annualBudgetsByYear"] = _normalize_annual_budgets(raw.get("annualBudgetsByYear"))
    st["annualResultsByYear"] = _compact_annual_results(raw.get("annualResultsByYear"))
    st["assetPortfoliosById"] = _normalize_asset_portfolios(raw.get("assetPortfoliosById"))
    return st


def _is_default_options(opt) -> bool:
    return not isinstance(opt, dict) or (
        opt.get("region") != "Overseas" and not opt.get("includeTravel")
        and not (isinstance(opt.get("travelSelected"), list) and opt["travelSelected"]) and not opt.get("savedAt")
    )


def _fill_options_from_results(options: dict, results: dict) -> dict:
    out = dict(options or {})
    for m, res in (results or {}).items():
        if not isinstance(res, dict) or (out.get(m) and not _is_default_options(out[m])):
            continue
        reg = res.get("region") or (res.get("summary") if isinstance(res.get("summary"), dict) else {}).get("居住区域")
        nxt = dict(out[m]) if isinstance(out.get(m), dict) else {"region": "Mainland", "includeTravel": False, "travelSelected": None}
        if reg in ("Mainland", "Overseas"):
            nxt["region"] = reg
        if res.get("includeTravel") is not None:
            nxt["includeTravel"] = bool(res["includeTravel"])
        out[m] = nxt
    return out
