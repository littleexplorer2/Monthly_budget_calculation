# -*- coding: utf-8 -*-
"""Keep extra budget details separate while preserving the fixed and grand totals.

The results page displays extra costs from their own detail array.
The tests verify the structure and confirm that the fixed subtotal still
includes extra costs.

Pass a standards_override snapshot so the tests use synthetic budget
standards and leave the project data directory untouched.
"""
import copy
import unittest
from unittest import mock

import pandas as pd

from core.budget import monthly
from core.standards import builtin_standards_snapshot, resolve_standards

STANDARDS_SNAPSHOT = {
    "_snapshot": True,
    "variable": {"Shenzhen": {"CNY": 100.0}},
    "fixed": {"Mainland": {"CNY": 50.0, "USD": 10.0}, "Overseas": {"CNY": 1.0}},
    "travel": {"Shanghai": {"CNY": {"daily": 20.0, "once": 30.0}}},
    "extra": {"CNY": 0.0, "USD": 5.0, "HKD": 0.0},
    "_location_names": {},
    "_currency_names": {},
}

# Use constant monthly rates so the totals can be verified by hand.
RATES = {"CNY": 1.0, "USD": 7.0}


def _rates_dict():
    days = pd.date_range("2026-09-01", "2026-09-30", freq="D")
    return {curr: pd.Series(rate, index=days) for curr, rate in RATES.items()}


def _itinerary():
    rows = [{"location": "Shenzhen", "date": "2026-09-%02d" % day, "is_travel": False}
            for day in (1, 2, 3)]
    rows += [{"location": "Shanghai", "date": "2026-09-%02d" % day, "is_travel": True}
             for day in (10, 11, 12)]
    return rows


class ExtraDetailsSplitTests(unittest.TestCase):
    def setUp(self):
        self.result = monthly.calculate_travel_budget(
            _itinerary(), "Mainland", 2026, 9,
            standards_override=STANDARDS_SNAPSHOT,
            standards_snapshot=builtin_standards_snapshot(),
            rates_dict=_rates_dict(),
        )

    def test_extra_budget_has_its_own_details(self):
        extra = self.result["extra_details"]
        self.assertEqual([d["type"] for d in extra], ["额外预算"])
        self.assertEqual(extra[0]["currency"], "USD")
        self.assertEqual(extra[0]["rmb_cost"], 35.0)  # 5 USD × 7.0

    def test_fixed_details_excludes_extra_budget(self):
        fixed = self.result["fixed_details"]
        self.assertEqual(
            [d["type"] for d in fixed],
            ["固定预算", "固定预算", "旅居一次性费用"],
        )
        self.assertFalse([d for d in fixed if d["type"] == "额外预算"])

    def test_totals_unchanged_by_the_split(self):
        summary = self.result["summary"]
        self.assertEqual(summary["额外预算合计(人民币)"], 35.0)
        self.assertEqual(summary["可变费用合计(人民币)"], 360.0)   # 100×3 + 20×3
        self.assertEqual(summary["固定费用合计(人民币)"], 185.0)   # 50 + 10×7 + 5×7 + 30
        self.assertEqual(summary["总预算(人民币)"], 545.0)

    def test_detail_totals_add_up_to_the_fixed_total(self):
        fixed = self.result["fixed_details"]
        extra = self.result["extra_details"]
        detail_sum = sum(d["rmb_cost"] for d in fixed) + sum(d["rmb_cost"] for d in extra)
        self.assertAlmostEqual(detail_sum, self.result["summary"]["固定费用合计(人民币)"], places=2)

    def test_pre_resolved_standards_are_not_resolved_again(self):
        resolved = resolve_standards(
            STANDARDS_SNAPSHOT, defaults_snapshot=builtin_standards_snapshot(),
        )
        with mock.patch.object(
                monthly, "resolve_standards",
                side_effect=AssertionError("Unexpected second read of the runtime defaults")):
            result = monthly.calculate_travel_budget(
                _itinerary(), "Mainland", 2026, 9,
                standards_override=STANDARDS_SNAPSHOT,
                rates_dict=_rates_dict(),
                resolved_standards=resolved,
            )
        self.assertEqual(result["summary"]["总预算(人民币)"], 545.0)

    def test_explicit_default_snapshot_is_used_without_mutating_it(self):
        snapshot = copy.deepcopy(STANDARDS_SNAPSHOT)
        before = copy.deepcopy(snapshot)
        result = monthly.calculate_travel_budget(
            _itinerary(), "Mainland", 2026, 9,
            standards_snapshot=snapshot,
            rates_dict=_rates_dict(),
        )
        self.assertEqual(result["summary"]["总预算(人民币)"], 545.0)
        self.assertEqual(snapshot, before)

    def test_core_cannot_implicitly_read_user_default_standards(self):
        with self.assertRaisesRegex(ValueError, "requires an explicit standards_snapshot or resolved_standards"):
            monthly.calculate_travel_budget(
                _itinerary(), "Mainland", 2026, 9,
                rates_dict=_rates_dict(),
            )

    def test_core_cannot_implicitly_download_rates(self):
        with self.assertRaisesRegex(ValueError, "requires explicit rates_dict exchange rates"):
            monthly.calculate_travel_budget(
                _itinerary(), "Mainland", 2026, 9,
                standards_snapshot=STANDARDS_SNAPSHOT,
            )

    def test_invalid_month_is_rejected_even_with_explicit_rates(self):
        for month in (0, 13):
            with self.subTest(month=month), self.assertRaises(ValueError):
                monthly.calculate_travel_budget(
                    _itinerary(), "Mainland", 2026, month,
                    standards_snapshot=STANDARDS_SNAPSHOT,
                    rates_dict=_rates_dict(),
                )


if __name__ == "__main__":
    unittest.main()
