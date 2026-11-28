"""Annual budget calculation using each currency's average Close and annual amount."""

import math
import re

from core.standards import validate_amount

def normalize_annual_amounts(amounts, *, path="Annual budget"):
    if not isinstance(amounts, dict):
        raise ValueError("Annual budget amounts must be an object mapping currency codes to amounts")

    normalized_amounts = {}
    for raw_currency, raw_amount in amounts.items():
        currency = str(raw_currency).strip().upper()
        if not re.fullmatch(r"[A-Z]{2,6}", currency):
            raise ValueError(f"Invalid annual budget currency code {raw_currency}")
        if currency in normalized_amounts:
            raise ValueError(f"Duplicate annual budget currency {currency}")
        validate_amount(raw_amount, f"{path}.{currency}")
        normalized_amounts[currency] = float(raw_amount)
    return normalized_amounts


def calculate_annual_budget(amounts, average_rates):
    """Convert annual amounts to CNY using average closing rates from January 1 through the cutoff.

    The caller supplies average_rates as arithmetic means of actual trading-day Close observations.
    This keeps the budget calculation independent of rate fetching and testable with fixed inputs.
    """
    normalized_amounts = normalize_annual_amounts(amounts)
    if not isinstance(average_rates, dict):
        raise ValueError("Average annual exchange rates must be an object mapping currency codes to rates")

    details = []
    total_cny = 0.0
    for currency, amount in sorted(normalized_amounts.items()):
        raw_rate = average_rates.get(currency)
        if raw_rate is None and amount == 0:
            average_rate = None
            cny_amount = 0.0
        else:
            if isinstance(raw_rate, bool) or not isinstance(raw_rate, (int, float)):
                raise ValueError(f"No valid average annual closing rate is available for {currency}")
            average_rate = float(raw_rate)
            if not math.isfinite(average_rate) or average_rate <= 0:
                raise ValueError(f"The average annual closing rate for {currency} must be positive and finite")
            raw_cny_amount = amount * average_rate
            if not math.isfinite(raw_cny_amount):
                raise ValueError(f"The converted annual amount for {currency} exceeds the finite numeric range")
            cny_amount = round(raw_cny_amount, 2)
        next_total = total_cny + cny_amount
        if not math.isfinite(next_total):
            raise ValueError("The annual budget total exceeds the finite numeric range")
        total_cny = next_total
        details.append({
            "currency": currency,
            "amount": amount,
            # Keep the calculation's full precision so the saved rate can reproduce the CNY amount.
            # The display can format the rate to fewer decimal places.
            "average_rate": average_rate,
            "cny_amount": cny_amount,
        })
    return {
        "summary": {"全年预算合计(人民币)": round(total_cny, 2)},
        "details": details,
    }
