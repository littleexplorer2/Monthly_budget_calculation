"""Verify the Yahoo Finance connectivity probe using stubbed downloads."""

from __future__ import annotations

import json
import time
import unittest
from unittest import mock

import pandas as pd
from fastapi.responses import JSONResponse

from application.rates import service as rates_service


def response_body(response) -> dict:
    if isinstance(response, JSONResponse):
        return json.loads(response.body.decode("utf-8"))
    return response


class NetworkCheckTests(unittest.TestCase):
    def test_probe_has_a_bounded_user_visible_timeout(self):
        self.assertGreaterEqual(rates_service.NETWORK_CHECK_TIMEOUT, 5.0)
        self.assertLessEqual(rates_service.NETWORK_CHECK_TIMEOUT, 30.0)

    def test_success_requires_non_empty_rate_series(self):
        series = pd.Series(
            [0.92, 0.93],
            index=pd.to_datetime(["2026-10-30", "2026-11-02"]),
        )
        observed = {}

        def fetch(currencies, start, end, *, as_of):
            observed.update({
                "currencies": currencies, "start": start,
                "end": end, "as_of": as_of,
            })
            return {"HKD": series}

        with mock.patch.object(
                rates_service.rates_core, "get_historical_rates", side_effect=fetch,
        ):
            body = response_body(rates_service.api_network_check())

        self.assertTrue(body["ok"])
        self.assertEqual(body["source"], "Yahoo Finance")
        self.assertEqual(observed["currencies"], ["HKD"])
        self.assertEqual(observed["as_of"], rates_service.dt.date.today())
        self.assertLessEqual(observed["start"], observed["end"])

    def test_timeout_reports_slow_source_without_claiming_vpn_failure(self):
        def slow_download(*_args, **_kwargs):
            time.sleep(0.03)
            return {"HKD": pd.Series([0.92], index=pd.to_datetime(["2026-11-02"]))}

        with mock.patch.object(rates_service, "NETWORK_CHECK_TIMEOUT", 0.001), \
                mock.patch.object(
                    rates_service.rates_core,
                    "get_historical_rates",
                    side_effect=slow_download,
                ):
            body = response_body(rates_service.api_network_check())

        self.assertFalse(body["ok"])
        self.assertEqual(body["reason"], "timeout")
        self.assertIn("Yahoo Finance timed out", body["hint"])
        self.assertNotIn("VPN", body["hint"])
        self.assertNotIn("network error", body["hint"].lower())

    def test_download_error_is_source_failure_not_a_categorical_network_diagnosis(self):
        with mock.patch.object(
                rates_service.rates_core,
                "get_historical_rates",
                side_effect=ValueError("fixture failure"),
        ):
            body = response_body(rates_service.api_network_check())

        self.assertFalse(body["ok"])
        self.assertEqual(body["reason"], "source_unavailable")
        self.assertIn("fixture failure", body["error"])
        self.assertIn("Yahoo Finance", body["hint"])
        self.assertNotIn("network error", body["hint"].lower())


if __name__ == "__main__":
    unittest.main()
