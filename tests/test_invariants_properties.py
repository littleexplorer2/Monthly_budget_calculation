"""Property-based & invariant tests covering core math, rate normalization, storage v2, and backups."""

from __future__ import annotations

import calendar
import datetime as dt
import json
import math
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import pandas as pd

from application.backups import service as backups_service
from application.rates import service as app_rates_service
from application.state import v2
from core.budget import calculate_annual_budget, calculate_travel_budget
from core.rates import annual_rate_stats, cache as rates_cache, fill_month_rate_series
from core.standards import normalize_defaults_payload, validate_amount
from tests.helpers.propcheck import forall


def _std_bundle(daily_cny: float, daily_hkd: float, fixed_usd: float, travel_once_jpy: float = 0.0):
    variable = {"Shenzhen": {"CNY": daily_cny}, "Hong_Kong": {"HKD": daily_hkd}}
    fixed = {
        "Mainland": {"CNY": 0.0, "HKD": 0.0, "USD": fixed_usd},
        "Overseas": {"CNY": 0.0, "HKD": 0.0, "USD": fixed_usd * 2},
    }
    travel = {"Tokyo": {"JPY": {"daily": 1000.0, "once": travel_once_jpy}}}
    registry = {
        "Shenzhen": {"type": "variable", "currency": "CNY"},
        "Hong_Kong": {"type": "variable", "currency": "HKD"},
        "Tokyo": {"type": "travel", "currency": "JPY"},
    }
    extra = {"CNY": 0.0, "HKD": 0.0, "USD": 0.0}
    return variable, fixed, travel, registry, extra


class InvariantPropertyTests(unittest.TestCase):
    def test_monthly_budget_homogeneity_and_bounds(self):
        """Non-negativity, finiteness, linear scaling with rate, and absence of internal rates_dict."""
        def gen(rng):
            days = rng.sample(range(1, 29), k=rng.randint(1, 10))
            split = rng.randint(0, len(days))
            return {
                "sz_days": sorted(days[:split]),
                "hk_days": sorted(days[split:]),
                "daily_cny": round(rng.uniform(0, 500), 2),
                "daily_hkd": round(rng.uniform(0, 500), 2),
                "fixed_usd": round(rng.uniform(0, 200), 2),
                "hkd_rate": round(rng.uniform(0.5, 1.5), 4),
                "usd_rate": round(rng.uniform(5.0, 9.0), 4),
                "region": rng.choice(["Mainland", "Overseas"]),
            }

        def prop(case):
            if not case["sz_days"] and not case["hk_days"]:
                return
            idx = pd.date_range("2026-03-01", "2026-03-31", freq="D")
            rates = {
                "CNY": pd.Series(1.0, index=idx),
                "HKD": pd.Series(case["hkd_rate"], index=idx),
                "USD": pd.Series(case["usd_rate"], index=idx),
            }
            itinerary = (
                [{"date": f"2026-03-{d:02d}", "location": "Shenzhen", "is_travel": False} for d in case["sz_days"]]
                + [{"date": f"2026-03-{d:02d}", "location": "Hong_Kong", "is_travel": False} for d in case["hk_days"]]
            )
            res = calculate_travel_budget(
                itinerary, case["region"], 2026, 3,
                resolved_standards=_std_bundle(case["daily_cny"], case["daily_hkd"], case["fixed_usd"]),
                rates_dict=rates,
            )
            self.assertNotIn("rates_dict", res)
            expected_var = (
                len(case["sz_days"]) * case["daily_cny"]
                + len(case["hk_days"]) * case["daily_hkd"] * case["hkd_rate"]
            )
            fixed_mult = 2 if case["region"] == "Overseas" else 1
            expected_fix = case["fixed_usd"] * fixed_mult * case["usd_rate"]
            self.assertAlmostEqual(res["summary"]["可变费用合计(人民币)"], round(expected_var, 2), places=2)
            self.assertAlmostEqual(res["summary"]["固定费用合计(人民币)"], round(expected_fix, 2), places=2)
            self.assertAlmostEqual(res["summary"]["总预算(人民币)"], round(expected_var + expected_fix, 2), places=2)

        forall(gen, prop, trials=60)

    def test_monthly_rejects_non_bool_is_travel_invalid_region_and_cross_location_conflict(self):
        idx = pd.date_range("2026-03-01", "2026-03-31", freq="D")
        rates = {"CNY": pd.Series(1.0, index=idx), "HKD": pd.Series(0.92, index=idx), "USD": pd.Series(7.2, index=idx)}
        stds = _std_bundle(100.0, 100.0, 10.0)

        with self.assertRaises(ValueError):
            calculate_travel_budget(
                [{"date": "2026-03-01", "location": "Shenzhen", "is_travel": 0}],
                "Mainland", 2026, 3, resolved_standards=stds, rates_dict=rates,
            )
        with self.assertRaises(ValueError):
            calculate_travel_budget(
                [{"date": "2026-03-01", "location": "Shenzhen", "is_travel": False}],
                "Mars", 2026, 3, resolved_standards=stds, rates_dict=rates,
            )
        with self.assertRaisesRegex(ValueError, "同时分配给地点"):
            calculate_travel_budget(
                [
                    {"date": "2026-03-01", "location": "Shenzhen", "is_travel": False},
                    {"date": "2026-03-01", "location": "Hong_Kong", "is_travel": False},
                ],
                "Mainland", 2026, 3, resolved_standards=stds, rates_dict=rates,
            )

    def test_annual_budget_exact_close_mean_and_conservation(self):
        """Annual budget uses unrounded trading-day Close arithmetic mean, no weekend padding, and exact sum of rounded CNY details."""
        def gen(rng):
            n_obs = rng.randint(1, 20)
            return {
                "cny": round(rng.uniform(0, 50000), 2),
                "hkd": round(rng.uniform(0, 50000), 2),
                "usd": round(rng.uniform(0, 10000), 2),
                "hkd_obs": [round(rng.uniform(0.85, 0.98), 6) for _ in range(n_obs)],
                "usd_obs": [round(rng.uniform(6.8, 7.5), 6) for _ in range(n_obs)],
            }

        def prop(case):
            dates = pd.bdate_range("2026-01-02", periods=len(case["hkd_obs"]))
            rates = {
                "CNY": pd.Series([1.0], index=pd.to_datetime(["2026-01-02"])),
                "HKD": pd.Series(case["hkd_obs"], index=dates),
                "USD": pd.Series(case["usd_obs"], index=dates),
            }
            stats = annual_rate_stats(rates, ["CNY", "HKD", "USD"])
            self.assertEqual(stats["HKD"]["observation_count"], len(case["hkd_obs"]))
            self.assertAlmostEqual(stats["HKD"]["average"], sum(case["hkd_obs"]) / len(case["hkd_obs"]), places=12)
            res = calculate_annual_budget(
                {"CNY": case["cny"], "HKD": case["hkd"], "USD": case["usd"]},
                {k: v["average"] for k, v in stats.items()},
            )
            detail_sum = round(sum(row["cny_amount"] for row in res["details"]), 2)
            self.assertEqual(res["summary"]["全年预算合计(人民币)"], detail_sum)
            for row in res["details"]:
                if row["currency"] == "CNY":
                    self.assertEqual(row["average_rate"], 1.0)
                    self.assertEqual(row["cny_amount"], round(case["cny"], 2))

        forall(gen, prop, trials=50)

    def test_fill_month_rate_series_bounds_and_future_mean(self):
        """Every calendar day in month is filled, strictly positive, and days after as_of equal the known-days mean."""
        def gen(rng):
            year, month = 2026, rng.randint(1, 12)
            last_day = calendar.monthrange(year, month)[1]
            as_of_day = rng.randint(1, last_day)
            obs_days = sorted(rng.sample(range(1, as_of_day + 1), k=rng.randint(1, min(as_of_day, 6))))
            obs_vals = [round(rng.uniform(0.5, 8.5), 4) for _ in obs_days]
            return year, month, last_day, as_of_day, obs_days, obs_vals

        def prop(case):
            year, month, last_day, as_of_day, obs_days, obs_vals = case
            start = f"{year:04d}-{month:02d}-01"
            end = f"{year:04d}-{month:02d}-{last_day:02d}"
            as_of = dt.date(year, month, as_of_day)
            raw = pd.Series(obs_vals, index=pd.to_datetime([f"{year:04d}-{month:02d}-{d:02d}" for d in obs_days]))
            filled = fill_month_rate_series(raw, start, end, as_of=as_of)
            self.assertEqual(len(filled), last_day)
            self.assertTrue((filled > 0).all())
            self.assertTrue(all(math.isfinite(float(v)) for v in filled))
            if as_of_day < last_day:
                expected_mean = float(filled.iloc[:as_of_day].mean())
                for v in filled.iloc[as_of_day:]:
                    self.assertAlmostEqual(float(v), expected_mean, places=12)

        forall(gen, prop, trials=50)

    def test_negative_zero_normalized_to_positive_zero(self):
        val = validate_amount(-0.0, "test")
        self.assertFalse(math.copysign(1.0, val) < 0)
        norm = normalize_defaults_payload(
            {
                "variable": {"Shenzhen": {"CNY": -0.0}},
                "fixed": {"Mainland": {"CNY": -0.0}, "Overseas": {"CNY": -0.0}},
                "extra": {"CNY": -0.0, "HKD": -0.0, "USD": -0.0},
                "travel": {},
            },
            default_extra={"CNY": 0.0, "HKD": 0.0, "USD": 0.0},
        )
        self.assertNotIn("-0.0", json.dumps(norm))

    def test_itinerary_normalization_idempotent_and_exclusive(self):
        def gen(rng):
            locs = ["Shenzhen", "Hong_Kong", "Tokyo"]
            days = rng.sample(range(1, 31), k=rng.randint(1, 15))
            raw = {loc: [] for loc in locs}
            for d in days:
                loc = rng.choice(locs)
                raw[loc].append({"start": f"2026-04-{d:02d}", "end": f"2026-04-{d:02d}"})
            return raw

        def prop(raw):
            once = v2.normalize_itinerary(raw, "2026-04")
            twice = v2.normalize_itinerary(once, "2026-04")
            self.assertEqual(once, twice)
            seen = set()
            for loc, ranges in once.items():
                for r in ranges:
                    s, e = dt.date.fromisoformat(r["start"]), dt.date.fromisoformat(r["end"])
                    self.assertLessEqual(s, e)
                    for o in range(s.toordinal(), e.toordinal() + 1):
                        self.assertNotIn(o, seen)
                        seen.add(o)

        forall(gen, prop, trials=40)

    def test_day1_fallback_purges_partial_current_month_ram_cache(self):
        start, end = "2026-04-01", "2026-04-30"
        idx = pd.date_range(start, end, freq="D")
        prev_idx = pd.date_range("2026-03-01", "2026-03-31", freq="D")
        calls = []

        def fake_cached(currencies, s, e, as_of=None, force=False):
            curr = currencies[0]
            calls.append((curr, s))
            if s == start and curr == "HKD":
                key = rates_cache._rates_cache_key("HKD", start, end, "monthly", as_of=as_of)
                rates_cache._RATES_CACHE[key] = (0.0, pd.Series(0.92, index=idx))
                return {"HKD": pd.Series(0.92, index=idx)}
            if s == start and curr == "USD":
                raise RuntimeError("USD not published on day 1")
            return {curr: pd.Series(0.91 if curr == "HKD" else 7.2, index=prev_idx)}

        with tempfile.TemporaryDirectory() as td, \
             mock.patch.object(app_rates_service, "RATES_DATA_DIR", Path(td)), \
             mock.patch.object(app_rates_service.rates_core, "get_historical_rates_cached", side_effect=fake_cached):
            rates_cache._RATES_CACHE.clear()
            rates, meta = app_rates_service._fetch_budget_rates(["HKD", "USD"], 2026, 4, today=dt.date(2026, 4, 1))
            self.assertTrue(meta["fallback"])
            self.assertEqual(meta["source_month"], "2026-03")
            self.assertEqual(
                [k for k in rates_cache._RATES_CACHE if k[1] == start and k[3] == "monthly"],
                [],
                "Partial current-month cache entries must be purged upon day-1 fallback",
            )

    def test_backup_utc_sort_key_orders_across_timezones(self):
        older_plus8 = {"id": "2026-04-01_10-00-00.000_UTC+0800_run-aaaaaaaa", "createdAt": "2026-04-01T10:00:00.000+08:00"}
        newer_minus5 = {"id": "2026-04-01_00-00-00.000_UTC-0500_run-bbbbbbbb", "createdAt": "2026-04-01T00:00:00.000-05:00"}
        ordered = sorted([older_plus8, newer_minus5], key=backups_service._utc_sort_key, reverse=True)
        self.assertEqual(ordered[0]["id"], newer_minus5["id"])


if __name__ == "__main__":
    unittest.main()
