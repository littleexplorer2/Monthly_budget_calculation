"""Support legacy Python callers with the same budget standards, rates, and calculations."""

import pandas as pd

from application import rates as app_rates
from application.defaults import resolve_standards
from core.budget import calculate_travel_budget as _calculate_travel_budget
from .inputs import required_currencies


def legacy_calculate_travel_budget(itinerary, region, year, month,
                            standards_override=None, rates_dict=None,
                            resolved_standards=None):
    """Load the default standards in the application before calling the core calculator."""
    # Normalize DataFrames and single-use iterators once so rates and calculations can both use the itinerary.
    itinerary = pd.DataFrame(itinerary)
    if resolved_standards is None:
        resolved_standards = resolve_standards(standards_override)
    if rates_dict is None:
        currencies = required_currencies(itinerary, region, resolved_standards)
        rates_dict, _ = app_rates.fetch_budget_rates(currencies, year, month)
    return _calculate_travel_budget(
        itinerary, region, year, month,
        standards_override=standards_override,
        rates_dict=rates_dict,
        resolved_standards=resolved_standards,
    )
