"""Yahoo Finance 适配器的超时与错误保真回归测试；不访问外网。"""

import datetime as dt
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from core.rates import provider


class RateProviderTests(unittest.TestCase):
    def _ascii_temp_parent(self) -> Path:
        roots = provider._ascii_temp_roots()
        if not roots:
            self.skipTest("当前环境没有可写的 ASCII 临时目录")
        return roots[0]

    def test_unicode_ca_bundle_is_copied_without_disabling_tls(self):
        with tempfile.TemporaryDirectory(dir=self._ascii_temp_parent()) as temporary:
            root = Path(temporary)
            source = root / "证书" / "cacert.pem"
            source.parent.mkdir()
            source.write_bytes(b"fixture-ca\n")
            ascii_root = root / "ascii"
            ascii_root.mkdir()

            copied = provider._materialize_ascii_ca_bundle(source, [ascii_root])
            repeated = provider._materialize_ascii_ca_bundle(source, [ascii_root])

            self.assertTrue(str(copied).isascii())
            self.assertEqual(copied, repeated)
            self.assertEqual(copied.read_bytes(), b"fixture-ca\n")

    def test_utf8_mode_with_non_ascii_windows_ca_path_requires_copy(self):
        path = Path("C:/预算/cacert.pem")
        with (
            mock.patch.object(provider, "_IS_WINDOWS", True),
            mock.patch.object(provider.locale, "getpreferredencoding", return_value="utf-8"),
            mock.patch.object(provider, "_windows_ansi_encoding", return_value="cp936"),
        ):
            self.assertTrue(provider._ca_path_needs_ascii_copy(path))

        with (
            mock.patch.object(provider, "_IS_WINDOWS", True),
            mock.patch.object(provider.locale, "getpreferredencoding", return_value="cp936"),
            mock.patch.object(provider, "_windows_ansi_encoding", return_value="cp936"),
        ):
            self.assertFalse(provider._ca_path_needs_ascii_copy(path))

    def test_windows_ca_workaround_points_tls_at_the_identical_ascii_copy(self):
        with tempfile.TemporaryDirectory(dir=self._ascii_temp_parent()) as temporary:
            root = Path(temporary)
            source = root / "证书" / "cacert.pem"
            source.parent.mkdir()
            source.write_bytes(b"fixture-ca\n")
            ascii_root = root / "ascii"
            ascii_root.mkdir()
            with (
                mock.patch.object(provider, "_IS_WINDOWS", True),
                mock.patch.object(provider, "_selected_ca_source", return_value=(None, source)),
                mock.patch.object(provider, "_ca_path_needs_ascii_copy", return_value=True),
                mock.patch.object(provider, "_ascii_temp_roots", return_value=[ascii_root]),
                mock.patch.object(provider.os, "environ", {}),
            ):
                configured = provider._configure_windows_ca_bundle()
                configured_env = os.environ.get("SSL_CERT_FILE")

            self.assertIsNotNone(configured)
            self.assertEqual(configured_env, str(configured))
            self.assertTrue(str(configured).isascii())
            self.assertEqual(configured.read_bytes(), source.read_bytes())

    def test_both_yahoo_attempts_are_bounded_and_report_their_causes(self):
        ticker = mock.Mock()
        ticker.history.side_effect = RuntimeError("HTTP 429 Too Many Requests")

        with (
            mock.patch.object(
                provider.yf, "download",
                side_effect=RuntimeError("TLS certificate verify failed"),
            ) as download,
            mock.patch.object(provider.yf, "Ticker", return_value=ticker) as ticker_factory,
            mock.patch.object(provider.time, "sleep") as sleep,
        ):
            with self.assertRaises(ValueError) as raised:
                provider.get_historical_rates(
                    ["HKD"], "2026-10-01", "2026-10-02",
                    as_of=dt.date(2026, 10, 3),
                )

        message = str(raised.exception)
        self.assertIn("download: RuntimeError: TLS certificate verify failed", message)
        self.assertIn("history: RuntimeError: HTTP 429 Too Many Requests", message)
        self.assertEqual(download.call_args.kwargs["timeout"], 10)
        ticker_factory.assert_called_once_with("HKDCNY=X")
        self.assertEqual(ticker.history.call_args.kwargs["timeout"], 10)
        sleep.assert_called_once_with(1)

    def test_system_proxy_is_resolved_even_when_only_no_proxy_env_is_set(self):
        with (
            mock.patch.object(
                provider.urllib.request, "getproxies_environment",
                return_value={"no": "localhost,127.0.0.1"},
            ),
            mock.patch.object(
                provider, "_os_system_proxies",
                return_value=({"http": "http://127.0.0.1:7897", "https": "http://127.0.0.1:7897", "ftp": "http://127.0.0.1:7897"}, False),
            ),
        ):
            self.assertEqual(
                provider._resolve_system_proxies(),
                {"http": "http://127.0.0.1:7897", "https": "http://127.0.0.1:7897"},
            )

    def test_explicit_env_proxy_and_bypass_rules_are_respected(self):
        with (
            mock.patch.object(
                provider.urllib.request, "getproxies_environment",
                return_value={"https": "http://127.0.0.1:8080"},
            ),
            mock.patch.object(provider, "_os_system_proxies") as os_proxies,
        ):
            self.assertIsNone(provider._resolve_system_proxies())
            os_proxies.assert_not_called()

        with (
            mock.patch.object(
                provider.urllib.request, "getproxies_environment",
                return_value={"no": "yahoo.com"},
            ),
            mock.patch.object(provider, "_os_system_proxies") as os_proxies,
        ):
            self.assertEqual(provider._resolve_system_proxies(), {})
            os_proxies.assert_not_called()

        with (
            mock.patch.object(provider.urllib.request, "getproxies_environment", return_value={}),
            mock.patch.object(
                provider, "_os_system_proxies",
                return_value=({"http": "http://127.0.0.1:7897", "https": "http://127.0.0.1:7897"}, True),
            ),
        ):
            self.assertEqual(provider._resolve_system_proxies(), {})

    def test_socks_only_system_proxy_normalizes_for_curl_cffi(self):
        self.assertEqual(
            provider._normalize_system_proxies({"socks": "http://127.0.0.1:7891"}),
            {"http": "socks5h://127.0.0.1:7891", "https": "socks5h://127.0.0.1:7891"},
        )
        self.assertEqual(
            provider._normalize_system_proxies({"socks": "socks://127.0.0.1:1080"}),
            {"http": "socks5h://127.0.0.1:1080", "https": "socks5h://127.0.0.1:1080"},
        )

    def test_configure_yahoo_proxy_tracks_dynamic_changes_without_overwriting_custom_proxy(self):
        fake_yf = SimpleNamespace(config=SimpleNamespace(network=SimpleNamespace(proxy=None)))
        proxy_a = {"http": "http://127.0.0.1:7897", "https": "http://127.0.0.1:7897"}
        proxy_b = {"http": "http://127.0.0.1:7890", "https": "http://127.0.0.1:7890"}
        with mock.patch.object(provider, "_MANAGED_PROXY", None):
            with mock.patch.object(provider, "_resolve_system_proxies", return_value=proxy_a):
                self.assertEqual(provider._configure_yahoo_proxy(fake_yf), proxy_a)
                self.assertEqual(fake_yf.config.network.proxy, proxy_a)

            with mock.patch.object(provider, "_resolve_system_proxies", return_value=proxy_b):
                self.assertEqual(provider._configure_yahoo_proxy(fake_yf), proxy_b)
                self.assertEqual(fake_yf.config.network.proxy, proxy_b)

            with mock.patch.object(provider, "_resolve_system_proxies", return_value={}):
                self.assertIsNone(provider._configure_yahoo_proxy(fake_yf))
                self.assertEqual(fake_yf.config.network.proxy, {})

            with mock.patch.object(provider, "_resolve_system_proxies", return_value=proxy_a):
                self.assertEqual(provider._configure_yahoo_proxy(fake_yf), proxy_a)
                self.assertEqual(fake_yf.config.network.proxy, proxy_a)

            fake_yf.config.network.proxy = "http://custom:9999"
            with mock.patch.object(provider, "_resolve_system_proxies", return_value=proxy_b):
                self.assertIsNone(provider._configure_yahoo_proxy(fake_yf))
                self.assertEqual(fake_yf.config.network.proxy, "http://custom:9999")


if __name__ == "__main__":
    unittest.main()
