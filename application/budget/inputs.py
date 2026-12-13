"""预算用例共用的输入编排，不包含金额计算。"""

from application import metadata as app_metadata


def required_currencies(itinerary, region, resolved_standards) -> list[str]:
    variable, fixed, travel, registry, extra = resolved_standards
    currencies = {c for c, amt in fixed[region].items() if float(amt) > 0}
    rows = itinerary.to_dict("records") if hasattr(itinerary, "to_dict") else itinerary
    for loc in dict.fromkeys(r["location"] for r in rows):
        if loc not in registry:
            raise ValueError(f"未知地点：{loc}（可先在页面「新建预算标准」中添加）")
        curr = registry[loc]["currency"]
        if any(travel[loc][curr].values() if loc in travel else variable[loc].values()):
            currencies.add(curr)
    currencies.update(c for c, amt in extra.items() if amt)
    return app_metadata.sort_currencies(currencies)
