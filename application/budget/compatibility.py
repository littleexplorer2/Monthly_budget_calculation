"""旧 Python 调用方式的应用编排；复用同一套标准、汇率与预算算法。"""

from application import rates as app_rates
from application.defaults import resolve_standards
from core.budget import calculate_travel_budget as _calculate_travel_budget
from .inputs import required_currencies


def legacy_calculate_travel_budget(itinerary, region, year, month,
                                   standards_override=None, rates_dict=None,
                                   resolved_standards=None):
    rows = itinerary.to_dict("records") if hasattr(itinerary, "to_dict") else list(itinerary)
    if resolved_standards is None:
        resolved_standards = resolve_standards(standards_override)
    if rates_dict is None:
        rates_dict, _ = app_rates.fetch_budget_rates(required_currencies(rows, region, resolved_standards), year, month)
    return _calculate_travel_budget(
        rows, region, year, month, standards_override=standards_override,
        rates_dict=rates_dict, resolved_standards=resolved_standards,
    )
