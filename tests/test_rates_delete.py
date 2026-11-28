from application.contracts import service as contracts_service
from application.rates import service as rates_service
import core.rates as core_rates
# -*- coding: utf-8 -*-
"""Regression tests for validating exchange rate cache deletion requests.

All writes and deletions happen in TemporaryDirectory.
The project data directory is outside these tests.
"""
import tempfile
import unittest
from pathlib import Path
from unittest import mock



class RateCacheDeleteValidationTests(unittest.TestCase):
    def test_invalid_later_month_cannot_partially_delete_or_purge(self):
        invalid_months = (
            ("2026x09", "Invalid month format"),  # Slicing alone accepted an invalid separator.
            ("2026-9", "Invalid month format"),
            ("2026-09 ", "Invalid month format"),
            ("２０２６-09", "Invalid month format"),
            ("2026-00", "Invalid month format"),
            ("2026-13", "Invalid month format"),
            ("1999-09", "outside the supported range"),
            ("2101-09", "outside the supported range"),
        )
        for invalid, message in invalid_months:
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory() as temp:
                rates_dir = Path(temp) / "rates"
                rates_dir.mkdir()
                valid_file = rates_dir / "2026-08.json"
                valid_file.write_text("{}", encoding="utf-8")

                with (
                    mock.patch.object(rates_service, "RATES_DATA_DIR", rates_dir),
                    mock.patch.object(core_rates, "purge_rates_cache") as purge,
                ):
                    with self.assertRaisesRegex(ValueError, message):
                        rates_service.api_data_rates_delete(
                            contracts_service.MonthListIn(months=["2026-08", invalid])
                        )

                self.assertTrue(valid_file.exists())
                purge.assert_not_called()

    def test_supported_year_boundaries_are_deleted_after_validation(self):
        with tempfile.TemporaryDirectory() as temp:
            rates_dir = Path(temp) / "rates"
            rates_dir.mkdir()
            for month in ("2000-01", "2100-12"):
                (rates_dir / f"{month}.json").write_text("{}", encoding="utf-8")

            with (
                mock.patch.object(rates_service, "RATES_DATA_DIR", rates_dir),
                mock.patch.object(core_rates, "purge_rates_cache") as purge,
            ):
                result = rates_service.api_data_rates_delete(
                    contracts_service.MonthListIn(months=["2000-01", "2100-12"])
                )

            self.assertEqual(result, {"removed": ["2000-01", "2100-12"], "months": []})
            self.assertEqual(purge.call_count, 2)
            purge.assert_has_calls([
                mock.call("2000-01-01", "2000-01-31", rate_kind="monthly"),
                mock.call("2100-12-01", "2100-12-31", rate_kind="monthly"),
            ])


if __name__ == "__main__":
    unittest.main()
