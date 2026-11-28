"""预算用例共用的输入编排，不包含金额计算。"""

import pandas as pd

from application import metadata as app_metadata


def required_currencies(itinerary, region, resolved_standards) -> list[str]:
    """从同一标准快照和实际行程推导所需行情币种。"""
    variable, fixed, travel, registry, extra = resolved_standards
    currencies = {
        currency for currency, amount in fixed[region].items()
        if float(amount) > 0
    }
    for location in pd.DataFrame(itinerary)["location"].unique():
        if location not in registry:
            raise ValueError(f"未知地点：{location}（可先在页面「新建预算标准」中添加）")
        currency = registry[location]["currency"]
        amounts = travel[location][currency].values() if location in travel else variable[location].values()
        if any(amounts):
            currencies.add(currency)
    currencies.update(currency for currency, amount in extra.items() if amount)
    return app_metadata.sort_currencies(currencies)
