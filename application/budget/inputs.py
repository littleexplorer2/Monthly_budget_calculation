"""Prepare shared inputs for budget calculations."""

import pandas as pd

from application import metadata as app_metadata


def required_currencies(itinerary, region, resolved_standards) -> list[str]:
    """Identify the rate currencies from the same budget standards snapshot and itinerary."""
    variable, fixed, travel, registry, extra = resolved_standards
    currencies = {
        currency for currency, amount in fixed[region].items()
        if float(amount) > 0
    }
    for location in pd.DataFrame(itinerary)["location"].unique():
        if location not in registry:
            raise ValueError(f"Unknown location {location}. Add it in the Add Budget Standard dialog.")
        currency = registry[location]["currency"]
        amounts = travel[location][currency].values() if location in travel else variable[location].values()
        if any(amounts):
            currencies.add(currency)
    currencies.update(currency for currency, amount in extra.items() if amount)
    return app_metadata.sort_currencies(currencies)
