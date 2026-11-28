"""Validate subscriptions and assets with all file writes redirected to temporary directories."""

import unittest

from application.state import service as state_service


def subscription(item_id: str, **overrides):
    item = {
        "id": item_id,
        "name": item_id,
        "currency": "USD",
        "cycle": "monthly",
        "amount": 10,
        "included": True,
        "includeByDefault": True,
    }
    item.update(overrides)
    return item


def portfolio():
    return {
        "calculationBase": {"CNY": 20000, "HKD": 1000, "USD": 500},
        "rates": {"CNY": 1, "HKD": 0.92, "USD": 7.2},
        "items": [
            {
                "id": "cash-cny",
                "kind": "cash",
                "location": "Shenzhen",
                "name": "Spending Account",
                "purpose": "spending",
                "currency": "CNY",
                "amount": 3000,
            },
            {
                "id": "term-usd",
                "kind": "term",
                "location": "HSBC",
                "name": "US Dollar Term Deposit",
                "purpose": "other",
                "currency": "USD",
                "amount": 2000,
            },
        ],
    }


class SubscriptionAssetStateTests(unittest.TestCase):
    def test_missing_fields_are_backward_compatible(self):
        state = state_service._normalize_app_state({"version": 1})
        self.assertEqual(state["subscriptionsByMonth"], {})
        self.assertEqual(state["assetPortfoliosById"], {})

    def test_valid_state_is_normalized_without_changing_month_snapshots(self):
        state = state_service._normalize_app_state({
            "subscriptionsByMonth": {
                "2026-09": {"items": [subscription("monthly")]},
                "2026-10": {"items": [subscription(
                    "yearly", cycle="yearly", amount=1200,
                    included=False, includeByDefault=False,
                )]},
            },
            "assetPortfoliosById": {"current": portfolio()},
        })
        self.assertTrue(state["subscriptionsByMonth"]["2026-09"]["items"][0]["included"])
        self.assertEqual(
            state["subscriptionsByMonth"]["2026-09"]["items"][0]["appliesTo"],
            {"Mainland": True, "Overseas": True},
            "Legacy subscriptions without a region field apply to both regions",
        )
        self.assertFalse(state["subscriptionsByMonth"]["2026-10"]["items"][0]["included"])
        self.assertEqual(state["subscriptionsByMonth"]["2026-10"]["retiredIds"], [])
        self.assertEqual(
            state["subscriptionsByMonth"]["2026-10"]["items"][0]["amount"],
            1200.0,
        )
        self.assertEqual(state["assetPortfoliosById"]["current"]["rates"]["CNY"], 1.0)
        self.assertEqual(
            state["assetPortfoliosById"]["current"]["calculationBase"],
            {"CNY": 20000.0, "HKD": 1000.0, "USD": 500.0},
        )
        self.assertEqual(state["assetPortfoliosById"]["current"]["items"][1]["amount"], 2000.0)

    def test_legacy_numeric_calculation_base_is_normalized_as_cny_only(self):
        legacy = portfolio()
        legacy["calculationBase"] = 20000
        state = state_service._normalize_app_state({
            "assetPortfoliosById": {"current": legacy},
        })
        self.assertEqual(
            state["assetPortfoliosById"]["current"]["calculationBase"],
            {"CNY": 20000.0, "HKD": 0.0, "USD": 0.0},
        )

    def test_legacy_fixed_and_extra_overrides_are_ignored_for_every_month(self):
        state = state_service._normalize_app_state({
            "overridesByMonth": {
                "2026-03": {
                    "_snapshot": True,
                    "variable": {"深圳": {"CNY": 80}},
                    "fixed": {"Mainland": {"CNY": 999}},
                    "extra": {"CNY": 88},
                },
                "2026-10": {
                    "travel": {},
                    "fixed": {"Overseas": {"USD": 50}},
                },
            },
        })
        self.assertNotIn("fixed", state["overridesByMonth"]["2026-03"])
        self.assertNotIn("extra", state["overridesByMonth"]["2026-03"])
        self.assertEqual(
            state["overridesByMonth"]["2026-03"]["variable"],
            {"深圳": {"CNY": 80}},
        )
        self.assertNotIn("fixed", state["overridesByMonth"]["2026-10"])

    def test_subscription_validation_rejects_corrupt_boundaries(self):
        invalid = [
            ({"subscriptionsByMonth": []}, "subscriptionsByMonth must be an object"),
            ({"subscriptionsByMonth": {"2026-13": {"items": []}}}, "has an invalid month"),
            ({"subscriptionsByMonth": {"2026-09": {"items": [
                subscription("bad", currency="EUR")
            ]}}}, "currency must be CNY, HKD, or USD"),
            ({"subscriptionsByMonth": {"2026-09": {"items": [
                subscription("bad", amount=True)
            ]}}}, "amount must be a non-negative finite number"),
            ({"subscriptionsByMonth": {"2026-09": {"items": [
                subscription("bad", included=1)
            ]}}}, "included must be a Boolean"),
            ({"subscriptionsByMonth": {"2026-09": {"items": [
                subscription("bad", appliesTo={"Mainland": True})
            ]}}}, "appliesTo must include both Mainland and Overseas"),
            ({"subscriptionsByMonth": {"2026-09": {"items": [
                subscription("bad", appliesTo={"Mainland": False, "Overseas": False})
            ]}}}, "appliesTo must select at least one budget region"),
            ({"subscriptionsByMonth": {"2026-09": {
                "items": [], "retiredIds": "bad",
            }}}, "retiredIds must be an array"),
            ({"subscriptionsByMonth": {"2026-09": {
                "items": [], "retiredIds": ["same", "same"],
            }}}, r"retiredIds\[1\] duplicates"),
            ({"subscriptionsByMonth": {"2026-09": {
                "items": [subscription("same")], "retiredIds": ["same"],
            }}}, "retiredIds cannot contain an ID still present in items"),
        ]
        for payload, message in invalid:
            with self.subTest(payload=payload):
                with self.assertRaisesRegex(ValueError, message):
                    state_service._normalize_app_state(payload)

    def test_retired_subscription_ids_are_preserved_as_forward_only_tombstones(self):
        state = state_service._normalize_app_state({
            "subscriptionsByMonth": {
                "2026-09": {"items": [subscription("active")]},
                "2026-10": {"items": [], "retiredIds": ["cancelled"]},
            },
        })
        self.assertEqual(
            state["subscriptionsByMonth"]["2026-09"]["retiredIds"], [],
            "A legacy snapshot with no retiredIds field reads as an empty list",
        )
        self.assertEqual(
            state["subscriptionsByMonth"]["2026-10"],
            {"items": [], "retiredIds": ["cancelled"]},
        )

    def test_asset_validation_rejects_fake_or_ambiguous_totals(self):
        invalid = []
        bad_rate = portfolio()
        bad_rate["rates"]["USD"] = 0
        invalid.append((bad_rate, r"rates\.USD must be a positive finite number"))
        bad_cny = portfolio()
        bad_cny["rates"]["CNY"] = 0.99
        invalid.append((bad_cny, r"rates\.CNY must be 1"))
        bad_amount = portfolio()
        bad_amount["items"][0]["amount"] = float("nan")
        invalid.append((bad_amount, "amount must be a non-negative finite number"))
        bad_kind = portfolio()
        bad_kind["items"][0]["kind"] = "crypto"
        invalid.append((bad_kind, "kind must be cash, term, or investment"))
        empty_base = portfolio()
        empty_base["calculationBase"] = {"CNY": 0, "HKD": 0, "USD": 0}
        invalid.append((empty_base, "must be greater than zero for at least one currency"))
        unknown_base = portfolio()
        unknown_base["calculationBase"] = {"CNY": 20000, "EUR": 100}
        invalid.append((unknown_base, "calculationBase contains unknown currencies"))

        for value, message in invalid:
            with self.subTest(message=message):
                with self.assertRaisesRegex(ValueError, message):
                    state_service._normalize_app_state({
                        "assetPortfoliosById": {"current": value},
                    })

if __name__ == "__main__":
    unittest.main()
