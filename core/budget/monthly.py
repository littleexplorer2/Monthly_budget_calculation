"""月度预算算法；标准由应用层传入，底层不持有用户状态。"""

from __future__ import annotations

from bisect import bisect_right
import calendar
import datetime as dt
import math

from core.rates import extract_rate_arrays
from core.standards import resolve_standards

_EPOCH_ORD = 719163


def _parse_epoch_day(value) -> int:
    if isinstance(value, str):
        s = value.strip()
        if len(s) == 10 and s[4] == "-" and s[7] == "-":
            return dt.date.fromisoformat(s).toordinal() - _EPOCH_ORD
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).date().toordinal() - _EPOCH_ORD
    if isinstance(value, dt.datetime):
        return value.date().toordinal() - _EPOCH_ORD
    if isinstance(value, dt.date):
        return value.toordinal() - _EPOCH_ORD
    if hasattr(value, "date") and callable(value.date) and isinstance(d := value.date(), dt.date):
        return d.toordinal() - _EPOCH_ORD
    raise ValueError("无效日期")


def _iso_day(epoch_day: int) -> str:
    return dt.date.fromordinal(epoch_day + _EPOCH_ORD).isoformat()


def calculate_travel_budget(itinerary, region, year, month,
                            standards_override=None, rates_dict=None,
                            resolved_standards=None, *, standards_snapshot=None):
    """根据行程安排与各地预算标准，精确计算本月多币种折合人民币的总预算。"""
    if resolved_standards is None:
        if standards_snapshot is None:
            raise ValueError("月度计算需要显式传入 standards_snapshot 或 resolved_standards")
        resolved_standards = resolve_standards(standards_override, defaults_snapshot=standards_snapshot)
    if not isinstance(resolved_standards, (tuple, list)) or len(resolved_standards) != 5:
        raise ValueError("resolved_standards 必须是 resolve_standards 返回的 5 元组")
    variable_std, fixed_std, travel_std, loc_registry, extra_std = resolved_standards
    if rates_dict is None:
        raise ValueError("月度计算需要显式传入 rates_dict 汇率数据")
    if region not in fixed_std:
        raise ValueError(f"未知的居住区域：{region}")

    rows = itinerary.to_dict("records") if hasattr(itinerary, "to_dict") else itinerary
    if not rows:
        raise ValueError("行程缺少字段：date, is_travel, location")
    try:
        if isinstance(year, bool) or isinstance(month, bool):
            raise TypeError("bool year/month")
        y_int, m_int = int(year), int(month)
        days_in_month = calendar.monthrange(y_int, m_int)[1]
        m_start = dt.date(y_int, m_int, 1).toordinal() - _EPOCH_ORD
        m_end = m_start + days_in_month - 1
    except (TypeError, ValueError) as exc:
        raise ValueError("行程日期或计算年月无效") from exc

    prefix = f"{y_int:04d}-{m_int:02d}-"
    groups: dict[tuple[bool, str], list[int]] = {}
    day_owner: dict[int, tuple[bool, str]] = {}
    travel_locs, seen_travel, outside = [], set(), []
    present = set()
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("行程日期或计算年月无效")
        present.update(k for k in ("date", "location", "is_travel") if k in row)
        if len(present) < 3:
            continue
        raw_date = row.get("date")
        try:
            if isinstance(raw_date, str) and len(raw_date) == 10 and raw_date.startswith(prefix):
                day_num = int(raw_date[8:10])
                if not 1 <= day_num <= days_in_month:
                    raise ValueError("day out of range")
                day_ord = m_start + day_num - 1
            else:
                day_ord = _parse_epoch_day(raw_date)
                if day_ord < m_start or day_ord > m_end:
                    outside.append(day_ord)
                    continue
        except (TypeError, ValueError) as exc:
            raise ValueError("行程日期或计算年月无效") from exc
        loc, is_travel = row.get("location"), row.get("is_travel")
        if loc not in loc_registry:
            raise ValueError(f"未知地点：{loc}（可先在页面「新建预算标准」中添加）")
        if not isinstance(is_travel, bool):
            raise ValueError("行程必须包含有效日期和定居／旅居标记")
        if (owner := day_owner.get(day_ord)) is not None and owner != (is_travel, loc):
            raise ValueError(f"日期 {_iso_day(day_ord)} 同时分配给地点 {owner[1]} 与 {loc}")
        day_owner[day_ord] = (is_travel, loc)
        groups.setdefault((is_travel, loc), []).append(day_ord)
        if is_travel and loc not in seen_travel:
            seen_travel.add(loc)
            travel_locs.append(loc)
    if len(present) < 3:
        raise ValueError(f"行程缺少字段：{', '.join(sorted({'date', 'location', 'is_travel'} - present))}")
    if outside:
        raise ValueError(f"行程包含计算月份以外的日期：{', '.join(_iso_day(d) for d in dict.fromkeys(outside))[:32]}")

    rate_cache: dict[str, tuple[list[int], list[float], bool, float]] = {}

    def _get_rates(currency: str):
        if (cached := rate_cache.get(currency)) is not None:
            return cached
        days_arr, vals_arr = extract_rate_arrays(rates_dict, currency)
        d_list, v_list = days_arr.tolist(), vals_arr.tolist()
        avg = float(vals_arr.sum() / vals_arr.size)
        if not math.isfinite(avg) or avg <= 0:
            raise ValueError(f"币种 {currency} 没有可用的平均汇率")
        entry = (d_list, v_list, d_list[-1] - d_list[0] + 1 == len(d_list), avg)
        rate_cache[currency] = entry
        return entry

    total_variable_rmb, variable_details = 0.0, []
    for (is_travel, loc), day_ords in sorted(groups.items()):
        standards = travel_std if is_travel else variable_std
        if loc not in standards:
            raise ValueError(f"地点 {loc} 的行程类型与预算标准不一致")
        currency, value = next(iter(standards[loc].items()))
        daily = value["daily"] if is_travel else value
        local_cost = daily * len(day_ords)
        if daily:
            d_list, v_list, contiguous, _ = _get_rates(currency)
            lo, hi = d_list[0], d_list[-1]
            if bad := sorted({d for d in day_ords if d < lo or d > hi}):
                raise ValueError(f"币种 {currency} 的汇率不覆盖行程日：{', '.join(_iso_day(d) for d in bad[:3])}")
            rate_sum = sum(v_list[d - lo] for d in day_ords) if contiguous else sum(v_list[bisect_right(d_list, d) - 1] for d in day_ords)
            cny_cost = rate_sum * daily
        else:
            cny_cost = 0.0
        if not math.isfinite(local_cost) or not math.isfinite(cny_cost):
            raise ValueError(f"地点 {loc} 的月度金额超出有限数范围")
        total_variable_rmb += cny_cost
        variable_details.append({
            "location": loc, "type": "旅居每日预算" if is_travel else "可变预算",
            "currency": currency, "day_count": len(day_ords),
            "daily_standard_local": daily, "variable_cost_local": local_cost,
            "variable_cost_rmb": round(cny_cost, 2),
        })

    total_fixed_rmb = total_extra_rmb = 0.0
    fixed_details, extra_details = [], []

    def _add_once(target: list, location: str, kind: str, curr: str, local_amt: float) -> float:
        if not local_amt:
            return 0.0
        avg = _get_rates(curr)[3]
        rmb = local_amt * avg
        target.append({"location": location, "type": kind, "currency": curr, "avg_rate": round(avg, 4), "local_cost": local_amt, "rmb_cost": round(rmb, 2)})
        return rmb

    for curr, amt in fixed_std[region].items():
        total_fixed_rmb += _add_once(fixed_details, region, "固定预算", curr, amt)
    for curr, amt in extra_std.items():
        rmb = _add_once(extra_details, "Extra", "额外预算", curr, amt)
        total_extra_rmb += rmb
        total_fixed_rmb += rmb
    for loc in travel_locs:
        curr, std = next(iter(travel_std[loc].items()))
        total_fixed_rmb += _add_once(fixed_details, loc, "旅居一次性费用", curr, std["once"])

    grand_total_rmb = total_variable_rmb + total_fixed_rmb
    if not math.isfinite(grand_total_rmb):
        raise ValueError("月度预算合计超出有限数范围")
    return {
        "summary": {
            "计算月份": f"{year}年{month}月", "居住区域": region,
            "可变费用合计(人民币)": round(total_variable_rmb, 2),
            "固定费用合计(人民币)": round(total_fixed_rmb, 2),
            "额外预算合计(人民币)": round(total_extra_rmb, 2),
            "总预算(人民币)": round(grand_total_rmb, 2),
        },
        "daily_details": variable_details, "fixed_details": fixed_details, "extra_details": extra_details,
    }
