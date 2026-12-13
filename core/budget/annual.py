"""年度预算计算：各币种全年金额乘以该币种平均 Close。"""

import math
import re

from core.standards import validate_amount

_CURR_RE = re.compile(r"[A-Z]{2,6}")


def normalize_annual_amounts(amounts, *, path="全年预算"):
    if not isinstance(amounts, dict):
        raise ValueError("全年预算金额必须是「币种: 金额」对象")
    out = {}
    for raw_curr, raw_amt in amounts.items():
        curr = str(raw_curr).strip().upper()
        if not _CURR_RE.fullmatch(curr):
            raise ValueError(f"全年预算币种代码无效：{raw_curr}")
        if curr in out:
            raise ValueError(f"全年预算币种重复：{curr}")
        validate_amount(raw_amt, f"{path}.{curr}")
        out[curr] = float(raw_amt)
    return out


def calculate_annual_budget(amounts, average_rates):
    """按「各币种全年金额 × 年初至截止日平均收盘汇率」计算人民币总额。"""
    normalized = normalize_annual_amounts(amounts)
    if not isinstance(average_rates, dict):
        raise ValueError("年平均汇率必须是「币种: 汇率」对象")
    details, total_cny = [], 0.0
    for curr, amount in sorted(normalized.items()):
        raw_rate = average_rates.get(curr)
        if raw_rate is None and amount == 0:
            avg_rate, cny_amount = None, 0.0
        else:
            if isinstance(raw_rate, bool) or not isinstance(raw_rate, (int, float)):
                raise ValueError(f"缺少 {curr} 的有效年平均收盘汇率")
            avg_rate = float(raw_rate)
            if not math.isfinite(avg_rate) or avg_rate <= 0:
                raise ValueError(f"{curr} 的年平均收盘汇率必须是正有限数")
            raw_cny = amount * avg_rate
            if not math.isfinite(raw_cny):
                raise ValueError(f"{curr} 的全年金额换算结果超出有限数范围")
            cny_amount = round(raw_cny, 2)
        next_total = total_cny + cny_amount
        if not math.isfinite(next_total):
            raise ValueError("全年预算合计超出有限数范围")
        total_cny = next_total
        details.append({"currency": curr, "amount": amount, "average_rate": avg_rate, "cny_amount": cny_amount})
    return {"summary": {"全年预算合计(人民币)": round(total_cny, 2)}, "details": details}
