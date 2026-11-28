"""Monthly and annual budget use cases."""

from __future__ import annotations

import datetime as dt
from application import contracts as app_contracts
from application import defaults as app_defaults
from application import metadata as app_metadata
from application import rates as app_rates
from application import state as app_state
from core import budget as budget_core
from core import rates as rates_core
from .inputs import required_currencies


def _expand_itinerary(entries: list[app_contracts.ItineraryEntryIn], year: int, month: int,
                      loc_registry: dict,
                      include_travel: bool = False,
                      travel_locations: list[str] | None = None,
                      ) -> tuple[list[dict], list[str], int]:
    """Expand a list of date ranges per location into daily itinerary records.

    Validate that locations are registered and dates are valid and within the budget month.
    Count overlapping dates once for a location and reject dates assigned to multiple locations.
    Exclude travel when include_travel is false. Otherwise use travel_locations to select
    the locations to include. None includes all travel locations.
    Return the daily records, warnings, and count of duplicate days.
    """
    month_start = dt.date(year, month, 1)
    month_end = dt.date(year, month + 1, 1) - dt.timedelta(days=1) if month < 12 else dt.date(year + 1, 1, 1) - dt.timedelta(days=1)

    expanded: list[dict] = []
    warnings: list[str] = []
    seen: set[tuple[str, str, bool]] = set()
    owners: dict[str, str] = {}
    dup_count = 0

    for entry in entries:
        loc = entry.location
        if loc not in loc_registry:
            raise ValueError(f"Unknown location {loc}. Add it in the Add Budget Standard dialog.")
        # A residence uses the variable budget. A travel location uses the travel budget.
        is_travel = loc_registry[loc]["type"] == "travel"

        for rng in entry.ranges:
            s = app_contracts.parse_ymd(rng.start, loc)
            e = app_contracts.parse_ymd(rng.end, loc)
            if s > e:
                raise ValueError(f"The date range for {loc} starts after it ends ({rng.start} to {rng.end})")
            if s < month_start or e > month_end:
                raise ValueError(
                    f"The date range for {loc} ({rng.start} to {rng.end}) falls outside {year}-{month:02d}. Use dates within the budget month."
                )

            day = s
            while day <= e:
                day_key = day.isoformat()
                owner = owners.get(day_key)
                if owner is not None and owner != loc:
                    raise ValueError(
                        f"{day_key} is assigned to both {owner} and {loc}. Assign each day to one location."
                    )
                owners[day_key] = loc
                key = (day_key, loc, is_travel)
                if key in seen:
                    dup_count += 1
                else:
                    seen.add(key)
                    expanded.append({"date": day.isoformat(), "location": loc, "is_travel": is_travel})
                day += dt.timedelta(days=1)

    # Filter travel after deduplication so the warning counts unique days.
    if include_travel and travel_locations is not None:
        selected = {t for t in travel_locations if t in loc_registry and loc_registry[t]["type"] == "travel"}
        dropped = [e for e in expanded if e["is_travel"] and e["location"] not in selected]
        if dropped:
            warnings.append(
                f"Travel is limited to {len(selected)} selected locations. Excluded {len(dropped)} days at unselected locations."
            )
        expanded = [e for e in expanded if not (e["is_travel"] and e["location"] not in selected)]
    elif not include_travel:
        dropped = [e for e in expanded if e["is_travel"]]
        if dropped:
            warnings.append(f"Include travel is off. Excluded {len(dropped)} travel days and their one-time costs.")
        expanded = [e for e in expanded if not e["is_travel"]]

    if dup_count:
        warnings.append(f"Combined {dup_count} duplicate itinerary days. Overlapping dates at the same location count once.")
    return expanded, warnings, dup_count



def api_annual_budget(req: app_contracts.AnnualBudgetRequest):
    """Calculate the annual budget using each currency's mean trading-day Close."""
    start, end = app_contracts.annual_bounds(req.year)
    amounts = budget_core.normalize_annual_amounts(req.amounts)
    unsupported = set(amounts) - set(app_metadata.CURRENCY_PRIORITY)
    if unsupported:
        raise ValueError("The annual budget supports CNY, HKD, and USD. Unsupported currencies: " + ", ".join(sorted(unsupported)))
    curr_list = app_metadata.sort_currencies(amounts)
    needed = [currency for currency in curr_list if amounts[currency] > 0 or currency == "CNY"]
    rates, errors = app_rates.fetch_annual_close_rates(needed, start, end)
    if errors:
        raise app_contracts.RateFetchError(", ".join(f"{currency}: {error}" for currency, error in errors.items()))

    stats = rates_core.annual_rate_stats(rates, curr_list)
    averages = {currency: row["average"] for currency, row in stats.items()}
    result = budget_core.calculate_annual_budget(amounts, averages)
    for detail in result["details"]:
        rate_stat = stats.get(detail["currency"])
        detail["observation_count"] = rate_stat["observation_count"] if rate_stat else 0
        detail["first_date"] = rate_stat["first_date"] if rate_stat else None
        detail["last_date"] = rate_stat["last_date"] if rate_stat else None
    result.update({
        "year": req.year,
        "start_date": start,
        "requested_through": end,
        "observed_through": app_rates.annual_observed_through(stats),
        "source": "Yahoo Finance",
        "price_field": "Close",
        "non_trading_days": "excluded",
        "errors": errors,
    })
    return result



def api_calculate(req: app_contracts.CalculateRequest):
    """Resolve standards, expand and filter the itinerary, fetch rates, and calculate the monthly budget."""
    # Resolve the standards and register any custom locations or currencies for this month.
    resolved_standards = app_defaults.resolve_standards(req.standards_override)
    _, _, _, loc_registry, _ = resolved_standards

    # Expand the itinerary and apply the travel selection.
    expanded, warnings, dup_count = _expand_itinerary(
        req.itinerary, req.year, req.month, loc_registry,
        include_travel=req.include_travel,
        travel_locations=req.travel_locations,
    )
    if not expanded:
        raise ValueError("The itinerary is empty or all travel was excluded. Keep at least one date range.")

    budget_curr_list = required_currencies(expanded, req.region, resolved_standards)

    rates, rate_source = app_rates.fetch_budget_rates(
        budget_curr_list, req.year, req.month,
    )
    if rate_source.get("fallback"):
        warnings.append(
            f"No exchange rates were available on the first day of {rate_source['requested_month']}. "
            f"This calculation uses the average rates for {rate_source['source_month']}."
        )

    result = budget_core.calculate_travel_budget(
        expanded, req.region, req.year, req.month,
        standards_override=req.standards_override,
        rates_dict=rates,
        resolved_standards=resolved_standards,
    )
    result["warnings"] = warnings
    result["deduped_entries"] = dup_count
    result["rate_source"] = rate_source
    return result


def api_calculate_stored_month(month: str, req: app_contracts.StoredMonthCalculateIn):
    """Calculate from the saved month and save only if its revision still matches."""
    document = app_state.load_month(month)
    if document is None:
        raise app_contracts.ResourceNotFoundError(f"Month {month} does not exist. Confirm the new month first.")
    if document["revision"] != req.base_revision:
        raise app_contracts.StateConflictError(
            f"Month {month} changed from revision {req.base_revision} to {document['revision']}. Refresh the page and recalculate."
        )

    year, month_number = map(int, document["month"].split("-"))
    entries = [
        app_contracts.ItineraryEntryIn(location=location, ranges=ranges)
        for location, ranges in document["itinerary"].items()
        if ranges
    ]
    if not entries:
        raise ValueError("The itinerary is empty. Add dates in the Itinerary section first.")

    fixed = {
        "Mainland": {currency: 0.0 for currency in ("CNY", "HKD", "USD")},
        "Overseas": {currency: 0.0 for currency in ("CNY", "HKD", "USD")},
    }
    for item in document["subscriptions"]["items"]:
        if not item["included"]:
            continue
        amount = float(item["amount"]) / (12 if item["cycle"] == "yearly" else 1)
        for region in ("Mainland", "Overseas"):
            if item["appliesTo"][region]:
                fixed[region][item["currency"]] += amount

    standards = dict(document["standards"])
    standards["fixed"] = fixed
    standards["extra"] = {"CNY": 0.0, "HKD": 0.0, "USD": 0.0}
    options = document["options"]
    calculate_request = app_contracts.CalculateRequest(
        year=year,
        month=month_number,
        region=options["region"],
        itinerary=entries,
        standards_override=standards,
        include_travel=options["includeTravel"],
        travel_locations=options["travelSelected"],
    )
    result = api_calculate(calculate_request)
    result.update({
        "savedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "region": options["region"],
        "includeTravel": options["includeTravel"],
        "budgetModel": "subscription-fixed-monthly-equivalent-v2",
        "stale": False,
    })
    saved = app_state.save_month_result(
        document["month"], result, base_revision=req.base_revision,
    )
    return {"result": saved["result"], "month": saved}
