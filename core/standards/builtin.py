"""Source of built-in budget standards. The application manages user overrides."""

import copy

# The application copies the built-in standards before applying user overrides.
VARIABLE_BUDGET_STANDARDS = {
    # Shenzhen residence budget
    "Shenzhen": {"CNY": 80},
    # Hong Kong residence budget
    "Hong_Kong": {"HKD": 150},
    # Chengdu residence budget
    "Chengdu": {"CNY": 30},
}

FIXED_BUDGET_STANDARDS = {
    # Mainland China
    "Mainland": {"USD": 22, "CNY": 64, "HKD": 46},
    # Overseas
    "Overseas": {"USD": 10, "CNY": 64, "HKD": 88},
}

# Extra budget uses each currency's monthly amount and the month's average rate once per month.
EXTRA_BUDGET_STANDARDS = {
    "CNY": 0,
    "USD": 0,
    "HKD": 0,
}

TRAVEL_BUDGET_STANDARDS = {
    # Shanghai travel budget
    "Shanghai": {"CNY": {
            "daily": 175,
            "once": 200,
        },},
    # Taipei travel budget
    "Taipei": {"TWD": {
            "daily": 1450,
            "once": 1000,
        },},
    # Bangkok travel budget
    "Bangkok": {"THB": {
            "daily": 1100,
            "once": 2000,
        },},
}


def builtin_standards_snapshot() -> dict:
    """Return a deep copy of the built-in standards."""
    return copy.deepcopy({
        "variable": VARIABLE_BUDGET_STANDARDS,
        "fixed": FIXED_BUDGET_STANDARDS,
        "extra": EXTRA_BUDGET_STANDARDS,
        "travel": TRAVEL_BUDGET_STANDARDS,
    })
