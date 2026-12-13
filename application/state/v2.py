"""v2 月份实体、全局实体与一次性 v1 迁移。"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import marshal
import os
from pathlib import Path
import re
import shutil
import time
import uuid

from application import backups as app_backups, config as app_config, contracts as app_contracts, defaults as app_defaults
from core import standards as core_standards, storage
from . import service as legacy

SCHEMA_VERSION = 2
_MONTH_MUTABLE_FIELDS = ("itinerary", "options", "standards", "subscriptions", "result")
_GLOBAL_MUTABLE_FIELDS = ("annualBudgetsByYear", "annualResultsByYear", "assetPortfoliosById")
_V1_TOP_LEVEL_FIELDS = {
    "version", "updatedAt", "year", "month", "itineraryByMonth", "optionsByMonth", "overridesByMonth",
    "resultsByMonth", "subscriptionsByMonth", "annualBudgetsByYear", "annualResultsByYear", "assetPortfoliosById",
}
_HEX64 = re.compile(r"[0-9a-f]{64}")
_CURR_RE = re.compile(r"[A-Z]{2,6}")
APP_STATE_FILE = legacy.APP_STATE_FILE
GLOBAL_STATE_FILE = app_config.GLOBAL_STATE_FILE
MONTHS_DIR = app_config.MONTHS_DIR
LEGACY_DATA_DIR = app_config.LEGACY_DATA_DIR
_revision_floor = 0
_STAT_CACHE: dict[tuple[Path, str | None, bool], tuple[tuple[int, int, int, int], bytes]] = {}
_SCAN_CACHE: dict[Path, tuple[tuple[tuple[str, int, int, int, int], ...], bytes]] = {}
_fail, _req_dict, _req_int = legacy._fail, legacy._req_dict, legacy._req_int


def _clone(obj):
    if isinstance(obj, dict):
        return {k: _clone(v) for k, v in obj.items()}
    return [_clone(v) for v in obj] if isinstance(obj, list) else obj


def _fresh_revision(*previous: int) -> int:
    global _revision_floor
    _revision_floor = max(time.time_ns() // 1000, _revision_floor + 1, max(previous, default=0) + 1)
    return _revision_floor


_empty_global_revision = _fresh_revision()
_utc_now = lambda: dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
_json_text = lambda v: json.dumps(v, ensure_ascii=False, indent=2) + "\n"
_sha256_bytes = lambda b: hashlib.sha256(b).hexdigest()
_month_key = lambda raw, field="month": legacy._month_state_key(raw, field)
_month_path = lambda m: MONTHS_DIR / f"{_month_key(m)}.json"
_document_hash = lambda d: _sha256_bytes(json.dumps(d, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8"))
_dump = lambda b: b.model_dump() if hasattr(b, "model_dump") else b.dict()


def _normalize_name_map(raw, field: str) -> dict[str, str]:
    if raw is None:
        return {}
    _req_dict(raw, f"{field} 必须是对象")
    out = {}
    for rk, rn in raw.items():
        k, n = str(rk).strip(), str(rn).strip()
        _fail(not k or len(k) > 120, f"{field} 包含无效标识")
        _fail(not n or len(n) > 120, f"{field}.{k} 必须是 1-120 个字符")
        out[k] = n
    return out


def _parse_location_item(it, path: str, seen: set[str], *, require_name: bool) -> dict:
    _req_dict(it, f"{path} 必须是对象")
    k = str(it.get("key", "")).strip()
    cat = str(it.get("category", "")).strip()
    curr = str(it.get("currency", "")).strip().upper()
    _fail(not k or (require_name and len(k) > 120) or k in seen, f"{path}.key 为空、过长或重复")
    _fail(cat not in ("variable", "travel"), f"{path}.category 只支持 variable 或 travel")
    _fail(not _CURR_RE.fullmatch(curr), f"{path}.currency 无效")
    name = str(it.get("name", "" if require_name else k)).strip()
    if require_name:
        _fail(not name or len(name) > 120, f"{path}.name 必须是 1-120 个字符")
    seen.add(k)
    return {"key": k, "name": name or k, "category": cat, "currency": curr}


def _normalize_custom_locations(raw) -> list[dict]:
    if raw is None:
        return []
    _fail(not isinstance(raw, list), "standards.custom_locations 必须是数组")
    seen: set[str] = set()
    return [_parse_location_item(it, f"standards.custom_locations[{i}]", seen, require_name=True) for i, it in enumerate(raw)]


def _normalize_locations(raw, *, variable: dict, travel: dict, location_names: dict, currency_names: dict) -> list[dict]:
    by_key: dict[str, dict] = {}
    if raw is not None:
        _fail(not isinstance(raw, list), "standards._locations 必须是数组")
        seen: set[str] = set()
        for i, it in enumerate(raw):
            item = _parse_location_item(it, f"standards._locations[{i}]", seen, require_name=False)
            item["currency_name"] = str(it.get("currency_name") or currency_names.get(item["currency"]) or item["currency"])
            by_key[item["key"]] = item
    for cat, stds in (("variable", variable), ("travel", travel)):
        for k, cv in stds.items():
            curr = next(iter(cv))
            cur = by_key.get(k)
            _fail(bool(cur and (cur["category"] != cat or cur["currency"] != curr)), f"standards._locations.{k} 与预算标准不一致")
            by_key[k] = cur or {
                "key": k, "name": location_names.get(k, k), "category": cat,
                "currency": curr, "currency_name": currency_names.get(curr, curr),
            }
    return list(by_key.values())


def normalize_month_standards(raw: dict | None) -> dict:
    _req_dict(raw, "month.standards 必须是完整对象")
    legacy._check_keys(raw, {
        "_snapshot", "variable", "travel", "custom_locations", "custom_currencies",
        "_locations", "_location_names", "_currency_names", "location_names", "currency_names",
    }, "month.standards")
    ln = _normalize_name_map(raw.get("_location_names") or raw.get("location_names"), "standards._location_names")
    cn = _normalize_name_map(raw.get("_currency_names") or raw.get("currency_names"), "standards._currency_names")
    norm = core_standards.normalize_defaults_payload({
        "variable": raw.get("variable"), "travel": raw.get("travel") or {},
        "fixed": {"Mainland": {"CNY": 0}, "Overseas": {"CNY": 0}},
        "extra": {"CNY": 0, "HKD": 0, "USD": 0},
        "location_names": ln, "currency_names": cn,
    }, default_extra={"CNY": 0, "HKD": 0, "USD": 0})
    return {
        "_snapshot": True, "variable": norm["variable"], "travel": norm["travel"],
        "custom_locations": _normalize_custom_locations(raw.get("custom_locations")),
        "custom_currencies": _normalize_name_map(raw.get("custom_currencies"), "standards.custom_currencies"),
        "_locations": _normalize_locations(
            raw.get("_locations"), variable=norm["variable"], travel=norm["travel"],
            location_names=norm["location_names"], currency_names=norm["currency_names"],
        ),
        "_location_names": norm["location_names"], "_currency_names": norm["currency_names"],
    }


def default_month_standards(defaults: dict | None = None) -> dict:
    from application import metadata as app_metadata
    d = defaults or app_defaults.default_standards_snapshot()
    ln = app_metadata.location_names(d["location_names"])
    cn = app_metadata.currency_names(d["currency_names"])
    locs = [
        {"key": k, "name": ln.get(k, k), "category": cat, "currency": (c := next(iter(v))), "currency_name": cn.get(c, c)}
        for cat in ("variable", "travel") for k, v in d[cat].items()
    ]
    return normalize_month_standards({
        "_snapshot": True, "variable": d["variable"], "travel": d["travel"],
        "custom_locations": [], "custom_currencies": {}, "_locations": locs,
        "_location_names": ln, "_currency_names": cn,
    })


def normalize_itinerary(raw, month: str) -> dict:
    if raw is None:
        return {}
    _req_dict(raw, "month.itinerary 必须是对象")
    exp_ym, owners, out = tuple(map(int, month.split("-"))), {}, {}
    for rl, rrs in raw.items():
        loc = str(rl).strip()
        _fail(not loc or len(loc) > 120, "month.itinerary 包含无效地点")
        _fail(not isinstance(rrs, list), f"month.itinerary.{loc} 必须是数组")
        ords: set[int] = set()
        for i, rr in enumerate(rrs):
            p = f"month.itinerary.{loc}[{i}]"
            _req_dict(rr, f"{p} 必须是对象")
            legacy._check_keys(rr, {"start", "end"}, p)
            s, e = rr.get("start"), rr.get("end")
            _fail(not isinstance(s, str) or not isinstance(e, str), f"{p} 缺少 start/end 日期")
            try:
                ps, pe = dt.date.fromisoformat(s), dt.date.fromisoformat(e)
            except ValueError as exc:
                raise ValueError(f"{p} 日期无效") from exc
            _fail(ps > pe, f"{p} 开始日期晚于结束日期")
            _fail((ps.year, ps.month) != exp_ym or (pe.year, pe.month) != exp_ym, f"{p} 超出月份 {month}")
            ords.update(range(ps.toordinal(), pe.toordinal() + 1))
        if not ords:
            continue
        s_ords = sorted(ords)
        for o in s_ords:
            _fail(owners.get(o) not in (None, loc), f"日期 {dt.date.fromordinal(o).isoformat()} 同时分配给地点 {owners.get(o)} 与 {loc}")
            owners[o] = loc
        rngs, rs, rp = [], s_ords[0], s_ords[0]
        for o in s_ords[1:]:
            if o == rp + 1:
                rp = o
            else:
                rngs.append({"start": dt.date.fromordinal(rs).isoformat(), "end": dt.date.fromordinal(rp).isoformat()})
                rs = rp = o
        rngs.append({"start": dt.date.fromordinal(rs).isoformat(), "end": dt.date.fromordinal(rp).isoformat()})
        out[loc] = rngs
    return out


def normalize_options(raw) -> dict:
    raw = {} if raw is None else _req_dict(raw, "month.options 必须是对象")
    legacy._check_keys(raw, {"region", "includeTravel", "travelSelected", "savedAt"}, "month.options")
    reg, inc, sel = raw.get("region", "Mainland"), raw.get("includeTravel", False), raw.get("travelSelected")
    _fail(reg not in ("Mainland", "Overseas"), "month.options.region 只支持 Mainland 或 Overseas")
    _fail(not isinstance(inc, bool), "month.options.includeTravel 必须是布尔值")
    if sel is not None:
        _fail(not isinstance(sel, list), "month.options.travelSelected 必须是数组或 null")
        sel = list(dict.fromkeys(s for x in sel if (s := str(x).strip())))
    out = {"region": reg, "includeTravel": inc, "travelSelected": sel}
    if isinstance(raw.get("savedAt"), str):
        out["savedAt"] = raw["savedAt"]
    return out


def normalize_subscriptions(raw, month: str) -> dict:
    return legacy._normalize_subscriptions({month: raw})[month] or {"items": [], "retiredIds": []}


def normalize_result(raw, month: str):
    if raw is None:
        return None
    res = legacy._compact_results_map({month: raw})[month]
    if res.get("inputRevision") is not None:
        _req_int(res["inputRevision"], "month.result.inputRevision 必须是正整数", lo=1)
    _fail("stale" in res and not isinstance(res["stale"], bool), "month.result.stale 必须是布尔值")
    _fail("staleReason" in res and res["staleReason"] is not None and not isinstance(res["staleReason"], str), "month.result.staleReason 必须是字符串或 null")
    return res


def normalize_month_document(raw: dict, *, expected_month: str | None = None) -> dict:
    _req_dict(raw, "月份实体必须是对象")
    legacy._check_keys(raw, {"schemaVersion", "month", "createdAt", "createdFrom", "revision", "updatedAt", *_MONTH_MUTABLE_FIELDS}, "月份实体")
    _fail(raw.get("schemaVersion") != SCHEMA_VERSION, f"月份实体 schemaVersion 必须是 {SCHEMA_VERSION}")
    month = _month_key(raw.get("month"), "month.month")
    _fail(expected_month is not None and month != _month_key(expected_month), f"月份实体标识 {month} 与文件名 {expected_month} 不一致")
    rev = _req_int(raw.get("revision"), "月份实体 revision 必须是正整数", lo=1)
    ua, ca, cf = raw.get("updatedAt"), raw.get("createdAt"), raw.get("createdFrom")
    _fail(not isinstance(ua, str) or not ua, "月份实体 updatedAt 必须是非空字符串")
    _fail(not isinstance(ca, str) or not ca, "月份实体 createdAt 必须是非空字符串")
    _fail(not isinstance(cf, dict) or set(cf) != {"kind", "defaultsRevision"}, "月份实体 createdFrom 必须包含 kind 与 defaultsRevision")
    _fail(cf["kind"] not in ("defaults", "migrated-v1"), "月份实体 createdFrom.kind 无效")
    _fail(not isinstance(cf["defaultsRevision"], str) or not _HEX64.fullmatch(cf["defaultsRevision"]), "月份实体 createdFrom.defaultsRevision 必须是 64 位 SHA-256")
    return {
        "schemaVersion": SCHEMA_VERSION, "month": month, "createdAt": ca,
        "createdFrom": {"kind": cf["kind"], "defaultsRevision": cf["defaultsRevision"]},
        "revision": rev, "updatedAt": ua,
        "itinerary": normalize_itinerary(raw.get("itinerary"), month),
        "options": normalize_options(raw.get("options")),
        "standards": normalize_month_standards(raw.get("standards")),
        "subscriptions": normalize_subscriptions(raw.get("subscriptions", {}), month),
        "result": normalize_result(raw.get("result"), month),
    }


def _empty_global() -> dict:
    return {
        "schemaVersion": SCHEMA_VERSION, "revision": _empty_global_revision, "updatedAt": None,
        "selectedMonth": None, "annualBudgetsByYear": {}, "annualResultsByYear": {}, "assetPortfoliosById": {},
    }


def normalize_global_document(raw: dict | None, *, assess_results: bool = True) -> dict:
    if raw is None:
        return _empty_global()
    _req_dict(raw, "global.json 顶层必须是对象")
    legacy._check_keys(raw, {"schemaVersion", "revision", "updatedAt", "selectedMonth", *_GLOBAL_MUTABLE_FIELDS}, "global.json")
    _fail(raw.get("schemaVersion") != SCHEMA_VERSION, f"global.json schemaVersion 必须是 {SCHEMA_VERSION}")
    rev = _req_int(raw.get("revision"), "global.json revision 必须是非负整数", lo=0)
    ua, sel = raw.get("updatedAt"), raw.get("selectedMonth")
    _fail(ua is not None and not isinstance(ua, str), "global.json updatedAt 必须是字符串或 null")
    sel = None if sel is None else _month_key(sel, "global.selectedMonth")
    budgets = legacy._normalize_annual_budgets(raw.get("annualBudgetsByYear"))
    results = legacy._compact_annual_results(raw.get("annualResultsByYear"))
    if assess_results:
        for y, res in results.items():
            if res.get("stale"):
                continue
            amts = budgets.get(y, {})
            calc = {r["currency"]: r["amount"] for r in res["details"]}
            if (any(calc.get(c, 0) != amts.get(c, 0) for c in ("CNY", "HKD", "USD"))
                    or any(r["currency"] not in ("CNY", "HKD", "USD") and r["cny_amount"] for r in res["details"])):
                res.update(stale=True, staleReason="年度结果与当前三币种输入不一致，请重新计算")
    return {
        "schemaVersion": SCHEMA_VERSION, "revision": rev, "updatedAt": ua, "selectedMonth": sel,
        "annualBudgetsByYear": budgets, "annualResultsByYear": results,
        "assetPortfoliosById": legacy._normalize_asset_portfolios(raw.get("assetPortfoliosById")),
    }


def _cached_read_doc(path: Path, normalizer, *, cache_tag: tuple[str | None, bool], stat_info: os.stat_result | None = None):
    try:
        st = stat_info or path.stat()
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise ValueError(f"JSON 文件无法读取或已损坏：{path}（{exc}）") from exc
    sig = (st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
    ckey = (path, *cache_tag)
    if (hit := _STAT_CACHE.get(ckey)) is not None and hit[0] == sig:
        return marshal.loads(hit[1])
    doc = normalizer(storage.read_json_file(path, strict=True))
    if len(_STAT_CACHE) > 256:
        _STAT_CACHE.clear()
    _STAT_CACHE[ckey] = (sig, marshal.dumps(doc))
    return doc


def _read_month_unlocked(month: str) -> dict | None:
    return _cached_read_doc(_month_path(month), lambda r: normalize_month_document(r, expected_month=month), cache_tag=(month, True))


def load_month(month: str) -> dict | None:
    with legacy._state_disk_lock:
        return _read_month_unlocked(_month_key(month))


def _read_global_unlocked(*, assess_results: bool = True) -> dict:
    doc = _cached_read_doc(GLOBAL_STATE_FILE, lambda r: normalize_global_document(r, assess_results=assess_results), cache_tag=(None, assess_results))
    return _empty_global() if doc is None else doc


def load_global() -> dict:
    with legacy._state_disk_lock:
        return _read_global_unlocked()


def scan_months() -> tuple[dict[str, dict], dict[str, str]]:
    with legacy._state_disk_lock:
        if not MONTHS_DIR.exists():
            return {}, {}
        entries = sorted((e for e in os.scandir(MONTHS_DIR) if e.name.endswith(".json")), key=lambda e: e.name)
        stats, sig_parts = [], []
        for entry in entries:
            try:
                st = entry.stat()
                stats.append((entry, st, None))
                sig_parts.append((entry.name, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns))
            except OSError as exc:
                stats.append((entry, None, exc))
                sig_parts.append((entry.name, -1, -1, -1, -1))
        dir_sig = tuple(sig_parts)
        if (hit := _SCAN_CACHE.get(MONTHS_DIR)) is not None and hit[0] == dir_sig:
            return marshal.loads(hit[1])
        out, errors = {}, {}
        for entry, st, err in stats:
            if err is not None:
                errors[entry.name] = str(err)
                continue
            path = Path(entry.path)
            try:
                month = _month_key(path.stem, "月份文件名")
                _fail(month in out, f"月份文件重复：{month}")
                out[month] = _cached_read_doc(path, lambda r, m=month: normalize_month_document(r, expected_month=m), cache_tag=(month, True), stat_info=st)
            except (OSError, ValueError) as exc:
                errors[entry.name] = str(exc)
        if len(_SCAN_CACHE) > 32:
            _SCAN_CACHE.clear()
        _SCAN_CACHE[MONTHS_DIR] = (dir_sig, marshal.dumps((out, errors)))
        return out, errors


def list_months() -> dict[str, dict]:
    months, errors = scan_months()
    if errors:
        raise ValueError("月份实体校验失败：" + "；".join(f"{n}: {m}" for n, m in sorted(errors.items())))
    return months


def _month_item_from_default(item: dict) -> dict:
    inc = bool(item.get("includeByDefault", True))
    return {
        "id": str(item["id"]), "name": str(item["name"]), "currency": str(item["currency"]),
        "cycle": str(item["cycle"]), "amount": float(item["amount"]),
        "included": inc, "includeByDefault": inc,
        "appliesTo": app_contracts.normalize_subscription_applies_to(item, f"默认订阅.{item['id']}.appliesTo"),
    }


def _subscriptions_for_new_month(month: str, existing: dict[str, dict], defaults: dict | None = None) -> dict:
    prev_key = max((k for k in existing if k < month), default=None)
    prev = existing[prev_key]["subscriptions"] if prev_key else None
    defaults = defaults or app_defaults.default_standards_snapshot()
    catalog = defaults["subscriptions"] if defaults["subscriptions_configured"] else None
    retired = {str(x) for x in ((prev or {}).get("retiredIds") or [])}
    inherited: list[dict] = []
    if catalog is not None:
        by_id, inh_ids = {str(x["id"]): x for x in catalog}, set()
        for old in (prev or {}).get("items") or []:
            iid, d = str(old["id"]), by_id.get(str(old["id"]))
            if iid in retired or not old.get("includeByDefault") or not d or not d.get("includeByDefault"):
                retired.add(iid)
            else:
                inherited.append(_month_item_from_default(d))
                inh_ids.add(iid)
        for d in catalog:
            if d.get("includeByDefault") and str(d["id"]) not in inh_ids and str(d["id"]) not in retired:
                inherited.append(_month_item_from_default(d))
    else:
        for old in (prev or {}).get("items") or []:
            if str(old["id"]) in retired or not old.get("includeByDefault"):
                retired.add(str(old["id"]))
            else:
                inherited.append({**_clone(old), "included": True, "includeByDefault": True})
    return normalize_subscriptions({"items": inherited, "retiredIds": sorted(retired)}, month)


def ensure_month(month: str, *, expected_defaults_revision: str | None = None) -> tuple[dict, bool]:
    month = _month_key(month)
    app_contracts.validate_year_month(*map(int, month.split("-")))
    with legacy._state_disk_lock:
        if (existing := _read_month_unlocked(month)) is not None:
            return existing, False
        months = list_months()
        with app_defaults.defaults_disk_lock:
            _fail(bool(app_defaults.defaults_load_error()), "data/defaults.json 已损坏；拒绝用出厂值静默建立新月份。请先备份并显式恢复默认配置")
            defaults = app_defaults.default_standards_snapshot()
            if expected_defaults_revision is not None and expected_defaults_revision != defaults["revision"]:
                raise app_defaults.DefaultsRevisionConflict("默认预算标准已在确认新增月份后发生变化；请刷新默认配置后重试")
            ca = dt.datetime.now(dt.timezone.utc).isoformat(timespec="microseconds")
            doc = normalize_month_document({
                "schemaVersion": SCHEMA_VERSION, "month": month, "createdAt": ca,
                "createdFrom": {"kind": "defaults", "defaultsRevision": defaults["revision"]},
                "revision": _fresh_revision(), "updatedAt": ca, "itinerary": {},
                "options": {"region": "Mainland", "includeTravel": False, "travelSelected": None},
                "standards": default_month_standards(defaults),
                "subscriptions": _subscriptions_for_new_month(month, months, defaults), "result": None,
            }, expected_month=month)
        if not GLOBAL_STATE_FILE.exists():
            _fail(APP_STATE_FILE.exists() or bool(months), "发现未完成的月份存储，请先完成迁移或从完整备份恢复")
            storage.atomic_write_text(GLOBAL_STATE_FILE, _json_text(_empty_global()))
        storage.atomic_write_text(_month_path(month), _json_text(doc))
        return doc, True


def _write_candidate(data, fields, rev, min_rev):
    _req_int(rev, "保存需要有效的整数 base_revision，请刷新后重试", lo=min_rev)
    _req_dict(data, "保存 data 必须是完整实体对象")
    if missing := set(fields) - data.keys():
        raise ValueError(f"保存缺少字段：{', '.join(sorted(missing))}，请刷新后重试")
    for f in fields:
        _fail(f != "result" and not isinstance(data[f], dict), f"保存字段 {f} 必须是对象")
    return dict(data)


def save_month(month: str, data: dict, *, base_revision: int) -> dict:
    month = _month_key(month)
    with legacy._state_disk_lock:
        if (current := _read_month_unlocked(month)) is None:
            raise app_contracts.StateConflictError(f"月份 {month} 尚未建立；请先确认新增月份")
        cand = {
            **_write_candidate(data, _MONTH_MUTABLE_FIELDS, base_revision, 1),
            "schemaVersion": SCHEMA_VERSION, "month": month, "createdAt": current["createdAt"],
            "createdFrom": _clone(current["createdFrom"]), "revision": current["revision"], "updatedAt": current["updatedAt"],
        }
        norm = normalize_month_document(cand, expected_month=month)
        res, orig, sk = norm["result"], current["result"], {"stale", "staleAt", "staleReason"}
        same_det = orig is not None and res is not None and {k: v for k, v in res.items() if k not in sk} == {k: v for k, v in orig.items() if k not in sk}
        if base_revision < current["revision"] and same_det and orig.get("stale") is True:
            norm["result"] = orig
        if 1 <= base_revision <= current["revision"] and all(norm[f] == current[f] for f in _MONTH_MUTABLE_FIELDS):
            return current
        if current["revision"] != base_revision:
            raise app_contracts.StateConflictError(f"月份 {month} 已从修订 {base_revision} 更新为 {current['revision']}；本次旧实体未覆盖")
        res = norm["result"]
        _fail(res is not None and res != current["result"] and (not same_det or res.get("stale") is not True), "月度结果须通过更新预算计算，请刷新后重试")
        norm.update(revision=current["revision"] + 1, updatedAt=_utc_now())
        if res and any(norm[f] != current[f] for f in _MONTH_MUTABLE_FIELDS if f != "result"):
            res.update(stale=True, staleReason="月份输入已更新，请重新计算")
        storage.atomic_write_text(_month_path(month), _json_text(norm))
        return norm


def reset_month_subscriptions(month: str, *, base_revision: int) -> dict:
    month = _month_key(month)
    with legacy._state_disk_lock:
        if (current := _read_month_unlocked(month)) is None:
            raise app_contracts.ResourceNotFoundError(f"月份 {month} 不存在，请先确认新增月份")
        if current["revision"] != base_revision:
            raise app_contracts.StateConflictError(f"月份 {month} 已在另一标签页更新，请核对后再恢复默认订阅")
        with app_defaults.defaults_disk_lock:
            defaults = app_defaults.default_standards_snapshot()
            _fail(bool(defaults["load_error"]), "默认配置已损坏，请先恢复或修复默认配置")
            _fail(not defaults["subscriptions_configured"], "尚未保存默认订阅目录，请先在「默认预算标准」保存配置")
            snap = current["subscriptions"]
            retired = set(snap["retiredIds"])
            cancelled = {it["id"] for it in snap["items"] if not it["includeByDefault"]}
            items = []
            for d in defaults["subscriptions"]:
                if d["includeByDefault"] and d["id"] not in retired:
                    it = _month_item_from_default(d)
                    if it["id"] in cancelled:
                        it["includeByDefault"] = False
                        cancelled.remove(it["id"])
                    items.append(it)
            return save_month(month, {**current, "subscriptions": {"items": items, "retiredIds": sorted(retired | cancelled)}}, base_revision=base_revision)


def save_month_result(month: str, result: dict, *, base_revision: int) -> dict:
    month = _month_key(month)
    _req_dict(result, "月份计算结果必须是对象")
    with legacy._state_disk_lock:
        cur = _read_month_unlocked(month)
        if cur is None or cur["revision"] != base_revision:
            raise app_contracts.StateConflictError(f"月份 {month} 的计算输入已变化（期望修订 {base_revision}，当前 {None if cur is None else cur['revision']}）；结果未保存")
        doc = normalize_month_document({
            **_clone(cur), "revision": cur["revision"] + 1, "updatedAt": _utc_now(),
            "result": {**_clone(result), "inputRevision": base_revision, "stale": False, "staleReason": None},
        }, expected_month=month)
        storage.atomic_write_text(_month_path(month), _json_text(doc))
        return doc


def delete_month(month: str, *, base_revision: int) -> None:
    month = _month_key(month)
    with legacy._state_disk_lock:
        if (cur := _read_month_unlocked(month)) is None:
            return
        if cur["revision"] != base_revision:
            raise app_contracts.StateConflictError(f"月份 {month} 已更新，删除请求未执行")
        _month_path(month).unlink()
        _fresh_revision(cur["revision"])


def save_global(data: dict, *, base_revision: int) -> dict:
    with legacy._state_disk_lock:
        cur = _read_global_unlocked()
        norm = normalize_global_document({
            **_write_candidate(data, _GLOBAL_MUTABLE_FIELDS, base_revision, 0),
            "schemaVersion": SCHEMA_VERSION, "revision": cur["revision"],
            "updatedAt": cur["updatedAt"], "selectedMonth": cur["selectedMonth"],
        })
        if 0 <= base_revision <= cur["revision"] and all(norm[f] == cur[f] for f in _GLOBAL_MUTABLE_FIELDS):
            return cur
        if cur["revision"] != base_revision:
            raise app_contracts.StateConflictError(f"全局数据已从修订 {base_revision} 更新为 {cur['revision']}；本次旧实体未覆盖")
        norm.update(revision=cur["revision"] + 1, updatedAt=_utc_now())
        storage.atomic_write_text(GLOBAL_STATE_FILE, _json_text(norm))
        return norm


def save_selection(month: str | None) -> dict:
    sel = None if month is None else _month_key(month)
    with legacy._state_disk_lock:
        cur = _read_global_unlocked()
        cur.update(selectedMonth=sel, updatedAt=_utc_now())
        doc = normalize_global_document(cur)
        storage.atomic_write_text(GLOBAL_STATE_FILE, _json_text(doc))
        return doc


def _build_migration_documents(raw_v1: dict) -> tuple[dict[str, dict], dict, list[dict]]:
    _req_dict(raw_v1, "app-state 根节点必须是对象")
    if unknown := set(raw_v1) - _V1_TOP_LEVEL_FIELDS:
        raise ValueError("app-state 包含无法迁移的未知字段：" + ", ".join(sorted(unknown)))
    _fail("version" in raw_v1 and (isinstance(raw_v1["version"], bool) or raw_v1["version"] != 1), "app-state.version 仅支持缺省或整数 1")
    old = legacy._normalize_app_state(raw_v1)
    if (ri := raw_v1.get("itineraryByMonth")) is not None:
        _req_dict(ri, "app-state.itineraryByMonth 必须是对象")
    old["itineraryByMonth"] = {(m := _month_key(rm, "itineraryByMonth")): normalize_itinerary(it, m) for rm, it in (ri or {}).items()}
    old["optionsByMonth"] = legacy._fill_options_from_results(old["optionsByMonth"], old["resultsByMonth"])
    mfields = ("itineraryByMonth", "optionsByMonth", "overridesByMonth", "resultsByMonth", "subscriptionsByMonth")
    mig_at = old.get("updatedAt") or "1970-01-01T00:00:00Z"
    mig_def = app_defaults.default_standards_snapshot()
    def_stds = default_month_standards(mig_def)
    src_maps = {f: (raw_v1.get(f) if isinstance(raw_v1.get(f), dict) else {}) for f in mfields}
    months, summaries = {}, []
    for month in sorted(set().union(*(old[f] for f in mfields))):
        stds, raw_stds = old["overridesByMonth"].get(month), src_maps["overridesByMonth"].get(month)
        if stds and stds.get("_snapshot"):
            skind, stds = "v1-snapshot", normalize_month_standards(stds)
        elif stds:
            skind, merged = "v1-overlay-frozen-with-migration-defaults", _clone(def_stds)
            for cat in ("variable", "travel"):
                for k, v in (stds.get(cat) or {}).items():
                    merged[cat][k] = _clone(v)
            merged.update(custom_locations=_clone(stds.get("custom_locations") or []), custom_currencies=_clone(stds.get("custom_currencies") or {}))
            stds = normalize_month_standards(merged)
        else:
            skind, stds = "migration-defaults", _clone(def_stds)
        doc = normalize_month_document({
            "schemaVersion": SCHEMA_VERSION, "month": month, "createdAt": mig_at, "revision": 1, "updatedAt": mig_at,
            "createdFrom": {"kind": "migrated-v1", "defaultsRevision": mig_def["revision"]},
            "itinerary": old["itineraryByMonth"].get(month) or {},
            "options": old["optionsByMonth"].get(month) or {}, "standards": stds,
            "subscriptions": old["subscriptionsByMonth"].get(month) or {"items": [], "retiredIds": []},
            "result": old["resultsByMonth"].get(month),
        }, expected_month=month)
        months[month] = doc
        summaries.append({
            "month": month, "sourceFields": [f for f, v in src_maps.items() if month in v], "standardsSource": skind,
            "optionsSource": "v1-options" if month in src_maps["optionsByMonth"] else ("v1-result-fallback" if month in src_maps["resultsByMonth"] else "defaults"),
            "retiredLegacyFields": sorted(f for f in ("fixed", "extra") if isinstance(raw_stds, dict) and f in raw_stds),
            "output": {"itineraryLocations": len(doc["itinerary"]), "subscriptionItems": len(doc["subscriptions"]["items"]), "hasResult": doc["result"] is not None, "revision": 1},
        })
    sel = f"{old['year']:04d}-{old['month']:02d}" if old.get("year") is not None and old.get("month") is not None else None
    gdoc = normalize_global_document({
        "schemaVersion": SCHEMA_VERSION, "revision": 1, "updatedAt": mig_at, "selectedMonth": sel,
        **{k: old[k] for k in _GLOBAL_MUTABLE_FIELDS},
    }, assess_results=False)
    return months, gdoc, summaries


def _migration_pending_path(sh: str) -> Path:
    return LEGACY_DATA_DIR / f"migration-v1-to-v2-{sh[:16]}.pending.json"


def _write_migration_pending(*, source_hash, months, global_document, month_summaries, backup, post_checkpoint) -> Path:
    LEGACY_DATA_DIR.mkdir(parents=True, exist_ok=True)
    path = _migration_pending_path(source_hash)
    doc = {
        "schemaVersion": 1, "migration": "app-state-v1-to-month-entities-v2", "sourceHash": source_hash,
        "archive": f"app-state.v1-{source_hash[:16]}.json",
        "preMigrationBackup": str(backup) if backup else None,
        "postMigrationCheckpoint": str(post_checkpoint) if post_checkpoint else None,
        "globalSha256": _document_hash(global_document),
        "monthSha256": {m: _document_hash(d) for m, d in sorted(months.items())},
        "monthSummaries": month_summaries,
    }
    if path.exists():
        ex = storage.read_json_file(path, strict=True)
        _fail(any(ex.get(f) != doc.get(f) for f in ("schemaVersion", "migration", "sourceHash", "archive", "globalSha256", "monthSha256", "monthSummaries")), f"迁移待完成证据冲突：{path}")
        for f in ("preMigrationBackup", "postMigrationCheckpoint"):
            ov, nv = ex.get(f), doc.get(f)
            _fail(bool(ov and nv and ov != nv and (f != "postMigrationCheckpoint" or app_backups.checkpoint_is_verified(Path(ov)))), f"迁移待完成证据 {f} 冲突：{path}")
            doc[f] = nv or ov
        if ex != doc:
            storage.atomic_write_text(path, _json_text(doc))
        return path
    storage.atomic_write_text(path, _json_text(doc))
    return path


def _ensure_post_cp(ctx: dict) -> Path:
    pp = _write_migration_pending(**ctx, post_checkpoint=None)
    cp = storage.read_json_file(pp, strict=True).get("postMigrationCheckpoint")
    if isinstance(cp, str) and app_backups.checkpoint_is_verified(Path(cp)):
        return Path(cp)
    checkpoint = create_backup(reason="post-v1-to-v2-migration", retention="defer")
    _fail(checkpoint is None, "v2 迁移后缺少可备份的权威状态")
    _write_migration_pending(**ctx, post_checkpoint=checkpoint)
    return checkpoint


def _pending_pre_backup(sh: str) -> Path | None:
    path = _migration_pending_path(sh)
    if not path.exists() or (val := storage.read_json_file(path, strict=True).get("preMigrationBackup")) is None:
        return None
    _fail(not isinstance(val, str) or not Path(val).is_dir(), f"迁移待完成证据的迁移前备份不存在：{path}")
    return Path(val)


def _archive_legacy(src_bytes: bytes, sh: str) -> Path:
    LEGACY_DATA_DIR.mkdir(parents=True, exist_ok=True)
    target = LEGACY_DATA_DIR / f"app-state.v1-{sh[:16]}.json"
    _fail(APP_STATE_FILE.exists() and APP_STATE_FILE.read_bytes() != src_bytes, "v1 源文件在迁移期间发生变化；拒绝归档或删除")
    if target.exists():
        _fail(target.read_bytes() != src_bytes, f"旧状态归档冲突：{target}")
    else:
        _fail(not APP_STATE_FILE.exists(), "v1 源文件与旧状态归档均不存在；无法证明原始字节已保留")
        os.replace(APP_STATE_FILE, target)
    _fail(target.read_bytes() != src_bytes, f"旧状态归档字节校验失败：{target}")
    if APP_STATE_FILE.exists():
        APP_STATE_FILE.unlink()
    return target


def _write_migration_report(ctx: dict, archive: Path, post_cp: Path) -> Path:
    LEGACY_DATA_DIR.mkdir(parents=True, exist_ok=True)
    rp = LEGACY_DATA_DIR / f"migration-v1-to-v2-{ctx['source_hash'][:16]}.json"
    by_m = {it["month"]: it for it in ctx["month_summaries"]}
    report = {
        "schemaVersion": 1, "migration": "app-state-v1-to-month-entities-v2", "completedAt": _utc_now(),
        "source": {"path": "data/app-state.json", "sha256": ctx["source_hash"]}, "archive": archive.name,
        "preMigrationBackup": str(ctx["backup"]) if ctx["backup"] else None, "postMigrationCheckpoint": str(post_cp),
        "global": {"path": "data/global.json", "sha256": _document_hash(ctx["global_document"])},
        "months": [{**by_m[m], "path": f"data/months/{m}.json", "sha256": _document_hash(d)} for m, d in sorted(ctx["months"].items())],
        "unmigrated": [], "runtimeLegacyRead": False, "dualWrite": False,
    }
    if rp.exists():
        ex = storage.read_json_file(rp, strict=True)
        _fail(not (ex and ex.get("source", {}).get("sha256") == ctx["source_hash"]), f"迁移报告冲突：{rp}")
        return rp
    storage.atomic_write_text(rp, _json_text(report))
    return rp


def _finalize_migration(src_bytes: bytes, ctx: dict, post_cp: Path) -> Path:
    pending = _write_migration_pending(**ctx, post_checkpoint=post_cp)
    report = _write_migration_report(ctx, _archive_legacy(src_bytes, ctx["source_hash"]), post_cp)
    pending.unlink(missing_ok=True)
    return report


def _resume_pending_report(months: dict[str, dict], gdoc: dict) -> dict | None:
    if not LEGACY_DATA_DIR.is_dir() or not (pps := sorted(LEGACY_DATA_DIR.glob("migration-v1-to-v2-*.pending.json"))):
        return None
    _fail(len(pps) != 1, "发现多个待完成迁移证据；拒绝自动选择")
    pp, pend = pps[0], storage.read_json_file(pps[0], strict=True)
    sh = pend.get("sourceHash")
    _fail(not isinstance(sh, str) or not _HEX64.fullmatch(sh), f"迁移待完成证据 sourceHash 无效：{pp}")
    exp_arch = f"app-state.v1-{sh[:16]}.json"
    _fail(pend.get("archive") != exp_arch, f"迁移待完成证据 archive 无效：{pp}")
    arch = LEGACY_DATA_DIR / exp_arch
    _fail(not arch.is_file() or _sha256_bytes(arch.read_bytes()) != sh, "迁移待完成证据缺少匹配的原始 v1 归档")
    _fail(pend.get("monthSha256") != {m: _document_hash(d) for m, d in sorted(months.items())} or pend.get("globalSha256") != _document_hash(gdoc), "当前 v2 与迁移待完成证据不一致；拒绝补写报告")
    summaries = pend.get("monthSummaries")
    _fail(not isinstance(summaries, list) or len(summaries) != len(months), "迁移待完成证据缺少逐月来源摘要")
    _fail(not isinstance(pend.get("postMigrationCheckpoint"), str) or not pend["postMigrationCheckpoint"], "迁移待完成证据缺少迁移后检查点")
    bv = pend.get("preMigrationBackup")
    ctx = {"source_hash": sh, "months": months, "global_document": gdoc, "month_summaries": summaries, "backup": Path(bv) if isinstance(bv, str) and bv else None}
    post_cp = _ensure_post_cp(ctx)
    report = _write_migration_report(ctx, arch, post_cp)
    retention = app_backups.enforce_backup_retention(latest_snapshot=post_cp)
    pp.unlink(missing_ok=True)
    return {"migrated": False, "status": "report-completed", "report": str(report), "checkpoint": str(post_cp), "backupRetention": retention}


def normalize_snapshot_document(relative: str, raw: dict) -> dict:
    if relative == "data/global.json":
        return normalize_global_document(raw)
    if relative == "data/defaults.json":
        return app_defaults.normalize_defaults_document(raw)
    if relative.startswith("data/months/"):
        return normalize_month_document(raw, expected_month=Path(relative).stem)
    raise ValueError(f"不支持的 v2 文档：{relative}")


def create_backup(*, reason: str, retention: str = "latest", legacy_v1_only: bool = False):
    return app_backups.create_data_backup(
        reason=reason, retention=retention, legacy_v1_only=legacy_v1_only,
        state_lock=legacy._state_disk_lock, defaults_lock=app_defaults.defaults_disk_lock,
        normalize_document=normalize_snapshot_document,
    )


def validate_v2_store() -> tuple[dict[str, dict], dict]:
    with legacy._state_disk_lock:
        months, gdoc = list_months(), _read_global_unlocked(assess_results=False)
    _fail(not GLOBAL_STATE_FILE.exists(), "v2 存储缺少 data/global.json 完成标记")
    return months, gdoc


def _stage_v2_tree(staging: Path, months: dict[str, dict], gdoc: dict, defaults_doc: dict | None = None, *, verify: bool = False) -> Path:
    st_m = staging / "months"
    st_m.mkdir(parents=True, exist_ok=False)
    for m, doc in sorted(months.items()):
        p = st_m / f"{m}.json"
        storage.atomic_write_text(p, _json_text(doc))
        if verify:
            normalize_month_document(storage.read_json_file(p, strict=True), expected_month=m)
    gp = staging / "global.json"
    storage.atomic_write_text(gp, _json_text(gdoc))
    if verify:
        normalize_global_document(storage.read_json_file(gp, strict=True))
    if defaults_doc is not None:
        storage.atomic_write_text(staging / "defaults.json", _json_text(defaults_doc))
    return st_m


def _rollback_moves(moved: list[tuple[Path, Path]]) -> None:
    for orig, saved in reversed(moved):
        if saved.exists():
            os.replace(saved, orig)


def migrate_v1_to_v2() -> dict:
    with legacy._state_disk_lock:
        if GLOBAL_STATE_FILE.exists():
            gdoc, (months, errs) = _read_global_unlocked(assess_results=False), scan_months()
            if not APP_STATE_FILE.exists():
                return _resume_pending_report(months, gdoc) or {"migrated": False, "status": "v2-ready", "months": len(months), "monthErrors": errs}
            _fail(bool(errs), "v2 月份文件损坏且 v1 尚未归档；拒绝结束迁移")
            _fail(bool(app_defaults.defaults_load_error()), "data/defaults.json 已损坏；无法证明残留 v1 与已发布 v2 同源")
            sb = APP_STATE_FILE.read_bytes()
            sh = _sha256_bytes(sb)
            em, eg, sums = _build_migration_documents(storage.read_json_file(APP_STATE_FILE, strict=True))
            _fail(set(months) != set(em) or any(_document_hash(months[k]) != _document_hash(em[k]) for k in em) or _document_hash(gdoc) != _document_hash(eg),
                  "残留 v1 与已发布 v2 不一致；拒绝归档 v1。请保留双方并从迁移报告或人工核对恢复")
            ctx = {"source_hash": sh, "months": months, "global_document": gdoc, "month_summaries": sums,
                   "backup": _pending_pre_backup(sh) or create_backup(reason="resume-v1-to-v2-migration", legacy_v1_only=True, retention="defer")}
            post_cp = _ensure_post_cp(ctx)
            return {"migrated": False, "status": "archive-completed", "report": str(_finalize_migration(sb, ctx, post_cp)),
                    "checkpoint": str(post_cp), "backupRetention": app_backups.enforce_backup_retention(latest_snapshot=post_cp)}
        if not APP_STATE_FILE.exists():
            _fail(MONTHS_DIR.exists() and any(MONTHS_DIR.glob("*.json")), "月份目录缺少 global.json 和 v1 源文件。请先复制整个 data 目录，再从已核验的完整备份还原 data；已有月份保持原样")
            return {"migrated": False, "status": "empty"}
        _fail(bool(app_defaults.defaults_load_error()), "data/defaults.json 已损坏；v1 → v2 迁移已中止，未用出厂值替代用户默认配置")
        sb = APP_STATE_FILE.read_bytes()
        sh = _sha256_bytes(sb)
        months, gdoc, sums = _build_migration_documents(storage.read_json_file(APP_STATE_FILE, strict=True))
        backup = _pending_pre_backup(sh)
        if MONTHS_DIR.exists():
            ex = list_months()
            _fail(set(ex) != set(months) or any(_document_hash(ex[k]) != _document_hash(months[k]) for k in months), "发现与 v1 源文件不一致的未完成月份迁移；拒绝覆盖")
            backup = backup or create_backup(reason="resume-v1-to-v2-migration", retention="defer")
            _write_migration_pending(source_hash=sh, months=months, global_document=gdoc, month_summaries=sums, backup=backup, post_checkpoint=None)
            storage.atomic_write_text(GLOBAL_STATE_FILE, _json_text(gdoc))
            normalize_global_document(storage.read_json_file(GLOBAL_STATE_FILE, strict=True))
        else:
            backup = backup or create_backup(reason="pre-v1-to-v2-migration", retention="defer")
            _write_migration_pending(source_hash=sh, months=months, global_document=gdoc, month_summaries=sums, backup=backup, post_checkpoint=None)
            staging = app_config.DATA_DIR / f".v2-migration-{uuid.uuid4().hex}"
            try:
                st_m = _stage_v2_tree(staging, months, gdoc, verify=True)
                os.replace(st_m, MONTHS_DIR)
                os.replace(staging / "global.json", GLOBAL_STATE_FILE)
            finally:
                if staging.exists():
                    shutil.rmtree(staging)
        vm, vg = validate_v2_store()
        _fail(set(vm) != set(months), "v2 迁移发布后月份集合校验失败")
        ctx = {"source_hash": sh, "months": vm, "global_document": vg, "month_summaries": sums, "backup": backup}
        post_cp = _ensure_post_cp(ctx)
        return {"migrated": True, "status": "completed", "months": len(months), "report": str(_finalize_migration(sb, ctx, post_cp)),
                "checkpoint": str(post_cp), "backupRetention": app_backups.enforce_backup_retention(latest_snapshot=post_cp)}


def clear_all(*, user_confirmed: bool, global_revision: int, month_revisions: dict[str, int]) -> dict:
    global _empty_global_revision
    _fail(user_confirmed is not True, "清空全部数据前必须取得用户明确确认")
    with legacy._state_disk_lock:
        cur_g, cur_m = _read_global_unlocked(), list_months()
        if cur_g["revision"] != global_revision:
            raise app_contracts.StateConflictError("全局数据已更新，清空请求未执行")
        actual = {m: d["revision"] for m, d in cur_m.items()}
        if actual != {_month_key(k): v for k, v in month_revisions.items()}:
            raise app_contracts.StateConflictError("月份数据已更新，清空请求未执行")
        _fail(MONTHS_DIR.is_dir() and any(p.name not in {f"{m}.json" for m in actual} for p in MONTHS_DIR.iterdir()), "月份目录包含额外文件。请先将这些文件移出并保留，再清空预算")
        if not MONTHS_DIR.exists() and not GLOBAL_STATE_FILE.exists():
            return {"cleared": True, "backup": None, "globalRevision": cur_g["revision"]}
        backup = create_backup(reason="pre-user-clear-all")
        _fail(bool(actual) and backup is None, "月份缺少完整备份，请先核对 global.json，再清空预算")
        tomb = app_config.DATA_DIR / f".cleared-{uuid.uuid4().hex}"
        tomb.mkdir(parents=False, exist_ok=False)
        moved: list[tuple[Path, Path]] = []
        try:
            for src, name in ((MONTHS_DIR, "months"), (GLOBAL_STATE_FILE, "global.json")):
                if src.exists():
                    os.replace(src, tomb / name)
                    moved.append((src, tomb / name))
        except Exception:
            _rollback_moves(moved)
            shutil.rmtree(tomb, ignore_errors=True)
            raise
        shutil.rmtree(tomb)
        _empty_global_revision = _fresh_revision(cur_g["revision"], *actual.values())
        return {"cleared": True, "backup": str(backup) if backup else None, "globalRevision": _empty_global_revision}


def list_backups() -> dict:
    with legacy._state_disk_lock, app_defaults.defaults_disk_lock:
        return app_backups.list_data_backups()


def restore_backup(*, backup_id: str, base_token: str, user_confirmed: bool) -> dict:
    _fail(user_confirmed is not True, "恢复备份前必须取得用户明确确认")
    _fail(not isinstance(base_token, str) or not _HEX64.fullmatch(base_token), "恢复请求的当前数据令牌无效")
    defaults_file = app_config.DATA_DIR / "defaults.json"
    with legacy._state_disk_lock, app_defaults.defaults_disk_lock:
        if app_backups.current_data_token() != base_token:
            raise app_contracts.StateConflictError("权威数据已在备份列表打开后发生变化；请刷新列表后重试")
        snap = app_backups.load_restore_snapshot(backup_id, normalize_document=normalize_snapshot_document)
        docs = snap["documents"]
        rm = {Path(p).stem: d for p, d in docs.items() if p.startswith("data/months/")}
        rg, rd = docs["data/global.json"], docs.get("data/defaults.json")
        try:
            cur_g_rev = _read_global_unlocked()["revision"]
        except (OSError, ValueError):
            cur_g_rev = 0
        cur_m, _ = scan_months()
        now = _utc_now()
        for m, doc in rm.items():
            doc.update(revision=_fresh_revision(doc["revision"], cur_m.get(m, {}).get("revision", 0)), updatedAt=now)
            if doc["result"] is not None:
                doc["result"].update(stale=True, staleReason="数据已从备份恢复，请重新计算以确认当前行情", inputRevision=doc["revision"])
            rm[m] = normalize_month_document(doc, expected_month=m)
        rg.update(revision=_fresh_revision(rg["revision"], cur_g_rev), updatedAt=now,
                  selectedMonth=rg["selectedMonth"] if rg["selectedMonth"] in rm else None)
        for res in rg["annualResultsByYear"].values():
            res.update(stale=True, staleReason="数据已从备份恢复，请重新计算以确认当前行情")
        rg = normalize_global_document(rg)
        pre_backup, b_err = None, None
        try:
            pre_backup = create_backup(reason=f"pre-restore-{backup_id}", retention="defer")
        except ValueError as exc:
            b_err = str(exc)
        tok = uuid.uuid4().hex
        staging, tomb = app_config.DATA_DIR / f".restore-{tok}", app_config.DATA_DIR / f".restore-old-{tok}"
        tomb.mkdir(parents=False, exist_ok=False)
        moved_old, pub = [], set()
        try:
            st_m = _stage_v2_tree(staging, rm, rg, rd)
            for src, dst in ((MONTHS_DIR, tomb / "months"), (GLOBAL_STATE_FILE, tomb / "global.json"),
                             (defaults_file, tomb / "defaults.json"), (APP_STATE_FILE, tomb / "app-state.json")):
                if src.exists():
                    os.replace(src, dst)
                    moved_old.append((src, dst))
            os.replace(st_m, MONTHS_DIR)
            pub.add("m")
            if rd is not None:
                os.replace(staging / "defaults.json", defaults_file)
                pub.add("d")
            os.replace(staging / "global.json", GLOBAL_STATE_FILE)
            pub.add("g")
            validate_v2_store()
            if rd is None:
                app_defaults.restore_builtin_defaults()
            elif not app_defaults.load_saved_defaults():
                raise ValueError(app_defaults.defaults_load_error() or "恢复后的默认配置无法加载")
            post_backup = create_backup(reason=f"post-restore-{backup_id}", retention="defer")
            _fail(post_backup is None, "恢复后的权威状态未能建立完整快照")
        except Exception:
            if "m" in pub and MONTHS_DIR.exists():
                shutil.rmtree(MONTHS_DIR)
            if "g" in pub and GLOBAL_STATE_FILE.exists():
                GLOBAL_STATE_FILE.unlink()
            if "d" in pub and defaults_file.exists():
                defaults_file.unlink()
            _rollback_moves(moved_old)
            app_defaults.load_saved_defaults() if defaults_file.exists() else app_defaults.restore_builtin_defaults()
            shutil.rmtree(staging, ignore_errors=True)
            shutil.rmtree(tomb, ignore_errors=True)
            raise
        shutil.rmtree(staging, ignore_errors=True)
        old_m = tomb / "months"
        preserve = b_err is not None or (tomb / "app-state.json").exists() or (old_m.is_dir() and any(p.name not in {f"{m}.json" for m in cur_m} for p in old_m.iterdir()))
        rec_arch = None
        if not preserve:
            shutil.rmtree(tomb)
        else:
            LEGACY_DATA_DIR.mkdir(parents=True, exist_ok=True)
            rec_arch = LEGACY_DATA_DIR / f"recovery-before-restore-{tok}"
            os.replace(tomb, rec_arch)
        ret = app_backups.enforce_backup_retention(latest_snapshot=post_backup, verified_restore={backup_id: snap["verification"]})
        return {
            "restored": True, "backupId": backup_id, "months": len(rm),
            "preRestoreBackup": str(pre_backup) if pre_backup else None,
            "postRestoreBackup": str(post_backup), "backupRetention": ret,
            "recoveryArchive": str(rec_arch) if rec_arch else None,
            "currentToken": app_backups.current_data_token(),
        }


def save_final_bundle(bundle: dict, *, allow_partial_conflicts: bool = True) -> dict:
    _fail(not isinstance(bundle, dict) or bundle.get("schemaVersion") != SCHEMA_VERSION, "关闭页面状态必须是 schemaVersion=2 的实体包")
    conflicts, saved = [], []
    if isinstance(gw := bundle.get("global"), dict):
        try:
            save_global(gw.get("data") or {}, base_revision=gw.get("base_revision"))
            saved.append("global")
        except app_contracts.StateConflictError:
            conflicts.append("global")
    for item in bundle.get("months") or []:
        _req_dict(item, "关闭页面 months 项必须是对象")
        m = _month_key(item.get("month"))
        try:
            save_month(m, item.get("data") or {}, base_revision=item.get("base_revision"))
            saved.append(m)
        except app_contracts.StateConflictError:
            conflicts.append(m)
    if conflicts and not allow_partial_conflicts:
        raise app_contracts.StateConflictError(f"关闭页面状态冲突：{', '.join(conflicts)}")
    return {"saved": saved, "conflicts": conflicts}


def api_get_months():
    m, e = scan_months()
    return {"schemaVersion": SCHEMA_VERSION, "months": m, "errors": e}

def api_get_month(month: str):
    if (d := load_month(month)) is None:
        raise app_contracts.ResourceNotFoundError(f"月份 {_month_key(month)} 不存在")
    return d

def api_ensure_month(month: str, body: app_contracts.MonthEnsureIn):
    d, c = ensure_month(month, expected_defaults_revision=body.defaults_revision)
    return {"created": c, "month": d}

def api_put_month(month: str, body: app_contracts.MonthStateWriteIn):
    p = _dump(body)
    return save_month(month, p["data"], base_revision=p["base_revision"])

def api_reset_month_subscriptions(month: str, body: app_contracts.MonthSubscriptionsResetIn):
    return reset_month_subscriptions(month, base_revision=body.base_revision)

def api_delete_month(month: str, body: app_contracts.MonthDeleteIn):
    delete_month(month, base_revision=body.base_revision)
    return {"deleted": True, "month": _month_key(month)}

def api_get_global(): return load_global()
def api_put_global(body: app_contracts.GlobalStateWriteIn): return save_global(**_dump(body))
def api_put_selection(body: app_contracts.MonthSelectionIn): return save_selection(body.month)
def api_clear_all(body: app_contracts.StateClearIn): return clear_all(**_dump(body))
def api_list_backups(): return list_backups()
def api_restore_backup(body: app_contracts.BackupRestoreIn): return restore_backup(**_dump(body))

__all__ = [
    "SCHEMA_VERSION", "APP_STATE_FILE", "GLOBAL_STATE_FILE", "MONTHS_DIR", "LEGACY_DATA_DIR",
    "normalize_month_standards", "default_month_standards", "normalize_itinerary", "normalize_options",
    "normalize_subscriptions", "normalize_result", "normalize_month_document", "normalize_global_document",
    "load_month", "load_global", "scan_months", "list_months", "ensure_month", "save_month",
    "save_month_result", "delete_month", "reset_month_subscriptions", "save_global", "save_selection",
    "migrate_v1_to_v2", "validate_v2_store", "clear_all", "list_backups", "restore_backup", "save_final_bundle",
    "api_get_months", "api_get_month", "api_ensure_month", "api_put_month", "api_reset_month_subscriptions",
    "api_delete_month", "api_get_global", "api_put_global", "api_put_selection", "api_clear_all",
    "api_list_backups", "api_restore_backup",
]
