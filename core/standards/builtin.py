"""预算出厂默认值的唯一来源；用户覆盖由应用层管理。"""

import copy

VARIABLE_BUDGET_STANDARDS = {"Shenzhen": {"CNY": 80}, "Hong_Kong": {"HKD": 150}, "Chengdu": {"CNY": 30}}
FIXED_BUDGET_STANDARDS = {
    "Mainland": {"USD": 22, "CNY": 64, "HKD": 46},
    "Overseas": {"USD": 10, "CNY": 64, "HKD": 88},
}
EXTRA_BUDGET_STANDARDS = {"CNY": 0, "USD": 0, "HKD": 0}
TRAVEL_BUDGET_STANDARDS = {
    "Shanghai": {"CNY": {"daily": 175, "once": 200}},
    "Taipei": {"TWD": {"daily": 1450, "once": 1000}},
    "Bangkok": {"THB": {"daily": 1100, "once": 2000}},
    "Macau": {"MOP": {"daily": 300, "once": 400}},
}


def builtin_standards_snapshot() -> dict:
    """返回可独立修改的出厂配置副本，不共享嵌套可变对象。"""
    return copy.deepcopy({
        "variable": VARIABLE_BUDGET_STANDARDS,
        "fixed": FIXED_BUDGET_STANDARDS,
        "extra": EXTRA_BUDGET_STANDARDS,
        "travel": TRAVEL_BUDGET_STANDARDS,
    })
