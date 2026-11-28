"""Monthly budget calculations use budget standards supplied by the application."""

import math

import pandas as pd

from core.rates import valid_rate_series
from core.standards import resolve_standards

def _rates_for_dates(rates_dict, currency, dates):
    """Read rates for the requested dates, filling gaps within the series bounds."""
    values = valid_rate_series(rates_dict, currency)
    target = pd.DatetimeIndex(pd.to_datetime(dates)).normalize()
    unique_target = target.unique().sort_values()
    outside = unique_target[(unique_target < values.index.min()) | (unique_target > values.index.max())]
    if len(outside):
        missing = outside.strftime("%Y-%m-%d").tolist()
        raise ValueError(f"Exchange rates for {currency} do not cover these itinerary dates: {', '.join(missing[:3])}")
    completed_axis = values.index.union(unique_target).unique().sort_values()
    completed = values.reindex(completed_axis).ffill().reindex(target)
    if completed.isna().any():
        missing = target[completed.isna()].strftime("%Y-%m-%d").tolist()
        raise ValueError(f"Exchange rates for {currency} are missing on these itinerary dates: {', '.join(missing[:3])}")
    return completed


def _average_rate(rates_dict, currency):
    values = valid_rate_series(rates_dict, currency)
    average = float(values.mean())
    if not math.isfinite(average) or average <= 0:
        raise ValueError(f"No valid average exchange rate is available for {currency}")
    return average


def calculate_travel_budget(itinerary, region, year, month,
                            standards_override=None, rates_dict=None,
                            resolved_standards=None, *, standards_snapshot=None):
    """Calculate the monthly total in CNY from the itinerary and location budget standards.

    Use standards_override for this calculation only. See resolve_standards for its structure.
    If it is None, use the explicit standards_snapshot.
    The caller must supply rates_dict as a mapping of currency codes to pandas Series.
    Pass resolved_standards to reuse the exact snapshot the Web layer used to expand the itinerary.
    All standards and rates come from explicit inputs.
    """
    # Resolve budget standards. Overrides apply to a copy of the defaults.
    if resolved_standards is None:
        if standards_snapshot is None:
            raise ValueError("Monthly calculation requires an explicit standards_snapshot or resolved_standards")
        resolved_standards = resolve_standards(
            standards_override, defaults_snapshot=standards_snapshot,
        )
    if not isinstance(resolved_standards, (tuple, list)) or len(resolved_standards) != 5:
        raise ValueError("resolved_standards must be the five-element tuple from resolve_standards")
    variable_std, fixed_std, travel_std, loc_registry, extra_std = resolved_standards
    if rates_dict is None:
        raise ValueError("Monthly calculation requires explicit rates_dict exchange rates")

    # Parse the itinerary.
    df_itinerary = pd.DataFrame(itinerary)
    required_columns = {"date", "location", "is_travel"}
    missing_columns = required_columns - set(df_itinerary.columns)
    if missing_columns:
        raise ValueError(f"The itinerary is missing required fields: {', '.join(sorted(missing_columns))}")
    try:
        df_itinerary["date"] = pd.to_datetime(df_itinerary["date"], errors="raise").dt.normalize()
        month_start = pd.Timestamp(year=year, month=month, day=1)
    except (TypeError, ValueError) as exc:
        raise ValueError("Invalid itinerary date or budget year and month") from exc
    month_end = month_start + pd.offsets.MonthEnd(1)
    outside_month = df_itinerary.loc[
        (df_itinerary["date"] < month_start) | (df_itinerary["date"] > month_end),
        "date",
    ]
    if not outside_month.empty:
        dates = outside_month.dt.strftime("%Y-%m-%d").drop_duplicates().tolist()
        raise ValueError(f"The itinerary contains dates outside the budget month: {', '.join(dates[:3])}")

    # Check itinerary locations against the registry, which includes custom locations.
    visited_locations = df_itinerary["location"].unique()
    for loc in visited_locations:
        if loc not in loc_registry:
            raise ValueError(f"Unknown location {loc}. Add it in the Add Budget Standard dialog.")

    # Group days by location and convert each day's variable budget to CNY.
    total_variable_rmb = 0.0
    variable_details = []

    if df_itinerary["date"].isna().any() or not df_itinerary["is_travel"].isin([True, False]).all():
        raise ValueError("The itinerary must contain valid dates and travel or residence flags")
    for (is_travel, loc), group in df_itinerary.groupby(["is_travel", "location"]):
        standards = travel_std if is_travel else variable_std
        if loc not in standards:
            raise ValueError(f"The itinerary type for {loc} does not match its budget standard")
        currency, value = next(iter(standards[loc].items()))
        daily = value["daily"] if is_travel else value
        day_count = len(group)
        local_cost = daily * day_count
        cny_cost = 0.0
        if daily:
            daily_rates = _rates_for_dates(rates_dict, currency, group["date"])
            cny_cost = float((daily_rates * daily).sum())
        if not math.isfinite(local_cost) or not math.isfinite(cny_cost):
            raise ValueError(f"The monthly amount for {loc} exceeds the finite numeric range")
        total_variable_rmb += cny_cost
        variable_details.append({
            "location": loc,
            "type": "旅居每日预算" if is_travel else "可变预算",
            "currency": currency,
            "day_count": day_count,
            "daily_standard_local": daily,
            "variable_cost_local": local_cost,
            "variable_cost_rmb": round(cny_cost, 2),
        })

    # Count fixed costs once per month for the selected region.
    total_fixed_rmb = 0.0
    fixed_details = []

    fixed_standard = fixed_std[region]
    for curr, monthly_local in fixed_standard.items():
        if not monthly_local:
            continue
        avg_rate = _average_rate(rates_dict, curr)
        monthly_rmb = monthly_local * avg_rate

        total_fixed_rmb += monthly_rmb
        fixed_details.append({
            "location": region,
            "type": "固定预算",
            "currency": curr,
            "avg_rate": round(avg_rate, 4),
            "local_cost": monthly_local,
            "rmb_cost": round(monthly_rmb, 2)
        })

    # Count extra costs once per month at average rates, skipping zero amounts.
    # Include extra_details for a separate display.
    # The fixed-cost subtotal still includes extra costs for compatibility with saved results.
    total_extra_rmb = 0.0
    extra_details = []
    for curr, monthly_local in extra_std.items():
        if not monthly_local:
            continue
        avg_rate = _average_rate(rates_dict, curr)
        monthly_rmb = monthly_local * avg_rate

        total_extra_rmb += monthly_rmb
        total_fixed_rmb += monthly_rmb
        extra_details.append({
            "location": "Extra",
            "type": "额外预算",
            "currency": curr,
            "avg_rate": round(avg_rate, 4),
            "local_cost": monthly_local,
            "rmb_cost": round(monthly_rmb, 2)
        })

    # Count each travel location's one-time cost once per month.
    travel_locs = df_itinerary[df_itinerary["is_travel"] == True]["location"].unique()
    for loc in travel_locs:
        budget_standard = travel_std[loc]
        curr = next(iter(budget_standard.keys()))
        standard = budget_standard[curr]

        once_local = standard["once"]
        if not once_local:
            continue
        avg_rate = _average_rate(rates_dict, curr)
        once_rmb = once_local * avg_rate

        total_fixed_rmb += once_rmb
        fixed_details.append({
            "location": loc,
            "type": "旅居一次性费用",
            "currency": curr,
            "avg_rate": round(avg_rate, 4),
            "local_cost": once_local,
            "rmb_cost": round(once_rmb, 2)
        })

    # Add all costs.
    grand_total_rmb = total_variable_rmb + total_fixed_rmb
    if not math.isfinite(grand_total_rmb):
        raise ValueError("The monthly budget total exceeds the finite numeric range")

    return {
        "summary": {
            "计算月份": f"{year}年{month}月",
            "居住区域": region,
            "可变费用合计(人民币)": round(total_variable_rmb, 2),
            "固定费用合计(人民币)": round(total_fixed_rmb, 2),
            # Part of the fixed-cost subtotal attributable to the extra budget.
            "额外预算合计(人民币)": round(total_extra_rmb, 2),
            "总预算(人民币)": round(grand_total_rmb, 2)
        },
        "daily_details": variable_details,
        "fixed_details": fixed_details,
        "extra_details": extra_details,
    }
