"""月度及年度预算应用用例。"""

from __future__ import annotations

import calendar
import datetime as dt

from application import (
    contracts as app_contracts,
    defaults as app_defaults,
    metadata as app_metadata,
    rates as app_rates,
    state as app_state,
)
from core import budget as budget_core
from core import rates as rates_core
from .inputs import required_currencies


def _expand_itinerary(entries: list[app_contracts.ItineraryEntryIn], year: int, month: int,
                      loc_registry: dict, include_travel: bool = False,
                      travel_locations: list[str] | None = None) -> tuple[list[dict], list[str], int]:
    month_start = dt.date(year, month, 1)
    month_end = dt.date(year, month, calendar.monthrange(year, month)[1])
    expanded: list[dict] = []
    warnings: list[str] = []
    seen: set[tuple[str, str, bool]] = set()
    owners: dict[str, str] = {}
    dup_count = 0

    for entry in entries:
        loc = entry.location
        if loc not in loc_registry:
            raise ValueError(f"未知地点：{loc}（可先在页面「新建预算标准」中添加）")
        is_travel = loc_registry[loc]["type"] == "travel"
        for rng in entry.ranges:
            s, e = app_contracts.parse_ymd(rng.start, loc), app_contracts.parse_ymd(rng.end, loc)
            if s > e:
                raise ValueError(f"地点 {loc} 的日期区间开始晚于结束：{rng.start} ~ {rng.end}")
            if s < month_start or e > month_end:
                raise ValueError(f"地点 {loc} 的日期区间 {rng.start} ~ {rng.end} 超出 {year}年{month}月，仅支持当月日期")
            for ordinal in range(s.toordinal(), e.toordinal() + 1):
                day_key = dt.date.fromordinal(ordinal).isoformat()
                owner = owners.get(day_key)
                if owner is not None and owner != loc:
                    raise ValueError(f"日期 {day_key} 同时分配给了地点 {owner} 与 {loc}；同一天只能属于一个地点")
                owners[day_key] = loc
                key = (day_key, loc, is_travel)
                if key in seen:
                    dup_count += 1
                else:
                    seen.add(key)
                    expanded.append({"date": day_key, "location": loc, "is_travel": is_travel})

    if include_travel and travel_locations is not None:
        selected = {t for t in travel_locations if t in loc_registry and loc_registry[t]["type"] == "travel"}
        dropped = sum(1 for r in expanded if r["is_travel"] and r["location"] not in selected)
        if dropped:
            warnings.append(f"旅居选择仅包含 {len(selected)} 个地点，已排除 {dropped} 天未选中的旅居行程")
        expanded = [r for r in expanded if not (r["is_travel"] and r["location"] not in selected)]
    elif not include_travel:
        dropped = sum(1 for r in expanded if r["is_travel"])
        if dropped:
            warnings.append(f"未勾选「包含旅居」，已排除 {dropped} 天旅居行程及其单次费用")
        expanded = [r for r in expanded if not r["is_travel"]]
    if dup_count:
        warnings.append(f"已自动合并 {dup_count} 天重复行程（同地点重叠日期只计一次）")
    return expanded, warnings, dup_count


def api_annual_budget(req: app_contracts.AnnualBudgetRequest):
    start, end = app_contracts.annual_bounds(req.year)
    amounts = budget_core.normalize_annual_amounts(req.amounts)
    if unsupported := set(amounts) - set(app_metadata.CURRENCY_PRIORITY):
        raise ValueError("全年预算只支持 CNY、HKD、USD：" + "、".join(sorted(unsupported)))
    curr_list = app_metadata.sort_currencies(amounts)
    needed = [c for c in curr_list if amounts[c] > 0 or c == "CNY"]
    rates, errors = app_rates.fetch_annual_close_rates(needed, start, end)
    if errors:
        raise app_contracts.RateFetchError("；".join(f"{c}: {e}" for c, e in errors.items()))
    stats = rates_core.annual_rate_stats(rates, curr_list)
    result = budget_core.calculate_annual_budget(amounts, {c: row["average"] for c, row in stats.items()})
    for detail in result["details"]:
        st = stats.get(detail["currency"])
        detail.update(
            observation_count=st["observation_count"] if st else 0,
            first_date=st["first_date"] if st else None,
            last_date=st["last_date"] if st else None,
        )
    result.update(
        year=req.year, start_date=start, requested_through=end,
        observed_through=app_rates.annual_observed_through(stats),
        source="Yahoo Finance", price_field="Close", non_trading_days="excluded", errors=errors,
    )
    return result


def api_calculate(req: app_contracts.CalculateRequest):
    resolved = app_defaults.resolve_standards(req.standards_override)
    expanded, warnings, dup_count = _expand_itinerary(
        req.itinerary, req.year, req.month, resolved[3],
        include_travel=req.include_travel, travel_locations=req.travel_locations,
    )
    if not expanded:
        raise ValueError("行程为空（或旅居全部被排除），请至少保留一个日期区间")
    currencies = required_currencies(expanded, req.region, resolved)
    rates, rate_source = app_rates.fetch_budget_rates(currencies, req.year, req.month)
    if rate_source.get("fallback"):
        warnings.append(f"{rate_source['requested_month']} 月首日暂无可用行情，已使用 {rate_source['source_month']} 月平均汇率计算")
    result = budget_core.calculate_travel_budget(
        expanded, req.region, req.year, req.month,
        standards_override=req.standards_override, rates_dict=rates, resolved_standards=resolved,
    )
    result.update(warnings=warnings, deduped_entries=dup_count, rate_source=rate_source)
    return result


def api_calculate_stored_month(month: str, req: app_contracts.StoredMonthCalculateIn):
    doc = app_state.load_month(month)
    if doc is None:
        raise app_contracts.ResourceNotFoundError(f"月份 {month} 不存在，请先确认新增月份")
    if doc["revision"] != req.base_revision:
        raise app_contracts.StateConflictError(f"月份 {month} 已从修订 {req.base_revision} 更新为 {doc['revision']}；请刷新后重算")
    year, month_num = map(int, doc["month"].split("-"))
    entries = [app_contracts.ItineraryEntryIn(location=loc, ranges=rngs) for loc, rngs in doc["itinerary"].items() if rngs]
    if not entries:
        raise ValueError("行程为空，请先在「行程安排」中添加行程")
    fixed = {r: {c: 0.0 for c in ("CNY", "HKD", "USD")} for r in ("Mainland", "Overseas")}
    for item in doc["subscriptions"]["items"]:
        if item["included"]:
            amt = float(item["amount"]) / (12 if item["cycle"] == "yearly" else 1)
            for reg in ("Mainland", "Overseas"):
                if item["appliesTo"][reg]:
                    fixed[reg][item["currency"]] += amt
    options = doc["options"]
    result = api_calculate(app_contracts.CalculateRequest(
        year=year, month=month_num, region=options["region"], itinerary=entries,
        standards_override={**doc["standards"], "fixed": fixed, "extra": {"CNY": 0.0, "HKD": 0.0, "USD": 0.0}},
        include_travel=options["includeTravel"], travel_locations=options["travelSelected"],
    ))
    result.update(
        savedAt=dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        region=options["region"], includeTravel=options["includeTravel"],
        budgetModel="subscription-fixed-monthly-equivalent-v2", stale=False,
    )
    saved = app_state.save_month_result(doc["month"], result, base_revision=req.base_revision)
    return {"result": saved["result"], "month": saved}
