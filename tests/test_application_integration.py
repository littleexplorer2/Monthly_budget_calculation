"""HTTP 装配集成测试：固定行情、临时项目数据树，禁止真实网络。

直接运行 ASGI 应用，不要求额外安装 httpx，也不启动 HTTP 服务。所有可写路径都指向
项目 .scratch 下的临时副本；不读取真实用户数据来构造断言。
"""

import asyncio
import copy
import json
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

import pandas as pd

import functions
from application import config as app_config
from application.api import app
from application.defaults import service as defaults_service
from application.rates import service as rates_service
from application.state import v2 as state_v2
from core.rates import cache as rates_cache
from core.rates import provider
from core.standards import builtin_standards_snapshot


SCRATCH = Path(__file__).resolve().parents[1] / ".scratch"
STANDARDS = {
    "variable": {"Shenzhen": {"CNY": 100.0}},
    "fixed": {"Mainland": {"CNY": 50.0, "USD": 10.0}, "Overseas": {"CNY": 1.0}},
    "travel": {"Shanghai": {"CNY": {"daily": 20.0, "once": 30.0}}},
    "extra": {"CNY": 0.0, "USD": 5.0, "HKD": 0.0},
    "location_names": {"Shenzhen": "定居甲", "Shanghai": "旅居乙"},
    "currency_names": {"USD": "测试美元"},
}


async def _request_asgi(method, target, payload=None, extra_headers=None):
    """执行真实路由、请求模型、错误映射及 JSON 编码，无网络传输。"""
    parsed = urlsplit(target)
    request_body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else b""
    messages = []
    response_finished = asyncio.Event()
    delivered = False

    async def receive():
        nonlocal delivered
        if not delivered:
            delivered = True
            return {"type": "http.request", "body": request_body, "more_body": False}
        await response_finished.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        messages.append(message)
        if message["type"] == "http.response.body" and not message.get("more_body", False):
            response_finished.set()

    headers = [(b"host", b"127.0.0.1"), (b"content-type", b"application/json")]
    headers.extend(extra_headers or [])
    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1", "method": method, "scheme": "http",
        "path": parsed.path, "raw_path": parsed.path.encode("ascii"),
        "query_string": parsed.query.encode("ascii"), "root_path": "",
        "headers": headers,
        "server": ("127.0.0.1", 80), "client": ("127.0.0.1", 12345),
    }
    await asyncio.wait_for(app(scope, receive, send), timeout=10)
    start = next(item for item in messages if item["type"] == "http.response.start")
    body = b"".join(item.get("body", b"") for item in messages if item["type"] == "http.response.body")
    return start["status"], json.loads(body)


class ApplicationIntegrationTests(unittest.TestCase):
    def setUp(self):
        SCRATCH.mkdir(exist_ok=True)
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        temp = self.stack.enter_context(tempfile.TemporaryDirectory(prefix="application-integration-", dir=SCRATCH))
        self.project = Path(temp)
        self.data = self.project / "data"
        self.data.mkdir()
        self.global_path = self.data / "global.json"
        self.months_dir = self.data / "months"
        self.defaults_path = self.data / "defaults.json"
        self.rates_dir = self.data / "rates"
        self.backups_dir = self.project / "backups"

        self.stack.enter_context(mock.patch.object(app_config, "DATA_DIR", self.data))
        self.stack.enter_context(mock.patch.object(app_config, "BACKUP_DIR", self.backups_dir))
        self.stack.enter_context(mock.patch.object(defaults_service, "_DEFAULTS_FILE", self.defaults_path))
        self.stack.enter_context(mock.patch.object(state_v2, "APP_STATE_FILE", self.data / "app-state.json"))
        self.stack.enter_context(mock.patch.object(state_v2, "GLOBAL_STATE_FILE", self.global_path))
        self.stack.enter_context(mock.patch.object(state_v2, "MONTHS_DIR", self.months_dir))
        self.stack.enter_context(mock.patch.object(state_v2, "LEGACY_DATA_DIR", self.data / "legacy"))
        self.stack.enter_context(mock.patch.object(rates_service, "RATES_DATA_DIR", self.rates_dir))
        for name in ("_RATES_CACHE", "_RATES_CACHE_KEY_LOCKS", "_RATES_CACHE_REFRESHING"):
            self.stack.enter_context(mock.patch.object(rates_cache, name, {}))

        before = defaults_service.default_standards_snapshot()

        def restore_defaults():
            with defaults_service._DEFAULTS_LOCK:
                defaults_service._apply_defaults_dict(
                    before,
                    subscriptions_configured=before["subscriptions_configured"],
                )
                defaults_service._DEFAULTS_LOADED_FROM_FILE = before["customized"]
                defaults_service._DEFAULTS_LOAD_ERROR = before["load_error"]

        self.stack.callback(restore_defaults)
        with defaults_service._DEFAULTS_LOCK:
            defaults_service._apply_defaults_dict(copy.deepcopy(STANDARDS))
            defaults_service._DEFAULTS_LOADED_FROM_FILE = False
            defaults_service._DEFAULTS_LOAD_ERROR = None

        self.download = self.stack.enter_context(mock.patch.object(
            provider.yf, "download", side_effect=self._fixture_download,
        ))
        self.stack.enter_context(mock.patch.object(
            provider.yf, "Ticker", side_effect=AssertionError("测试不得使用 Yahoo 备援网络"),
        ))
        # Windows asyncio 创建内部唤醒 socketpair；先创建事件循环，之后所有请求
        # 的 socket.connect 都被拒绝，不需要给外部 HTTP 留网络例外。
        self.loop = asyncio.new_event_loop()
        self.stack.callback(self.loop.close)
        self.stack.enter_context(mock.patch("socket.create_connection", side_effect=AssertionError("测试禁止网络")))
        self.stack.enter_context(mock.patch("socket.socket.connect", side_effect=AssertionError("测试禁止网络")))

    @staticmethod
    def _fixture_download(ticker, **kwargs):
        if ticker == "MOPCNY=X":
            return pd.DataFrame(
                {"Open": [0.25, 0.75], "Close": [0.75, 1.25]},
                index=pd.to_datetime(["2025-01-02", "2025-01-06"]),
            )
        if ticker != "USDCNY=X":
            raise AssertionError(f"未声明的行情依赖：{ticker}")
        # 两个不同年份的哨兵记录必须被排除。有效交易日是周四和下周一，
        # 月度使用 4 / 9 的开收盘均值，年度只使用 6 / 8 的 Close。
        return pd.DataFrame(
            {"Open": [999.0, 2.0, 10.0, 999.0], "Close": [999.0, 6.0, 8.0, 999.0]},
            index=pd.to_datetime(["2024-12-31", "2025-01-02", "2025-01-06", "2026-01-01"]),
        )

    def request(self, method, path, payload=None, *, status=200, extra_headers=None):
        actual_status, body = self.loop.run_until_complete(
            _request_asgi(method, path, payload, extra_headers),
        )
        self.assertEqual(actual_status, status, body)
        return body

    def save_subscription_catalog(self, *items):
        revision = self.request("GET", "/api/meta")["defaults_revision"]
        return self.request("POST", "/api/defaults", {
            **STANDARDS, "base_revision": revision, "subscriptions": list(items),
        })

    @staticmethod
    def default_subscription(item_id, **overrides):
        return {"id": item_id, "name": item_id, "currency": "CNY", "cycle": "monthly",
                "amount": 12, "includeByDefault": True, **overrides}

    def test_non_local_browser_origin_is_rejected_before_write_route(self):
        body = self.request(
            "POST", "/api/months/2025-01/ensure", {}, status=403,
            extra_headers=[(b"origin", b"https://attacker.example")],
        )
        self.assertEqual(body["error"]["code"], "ORIGIN_REJECTED")
        self.assertFalse(self.months_dir.exists())

    def test_asgi_lifespan_migrates_and_backs_up_without_the_cli(self):
        legacy = self.data / "app-state.json"
        legacy.write_text(json.dumps({"version": 1, "year": 2025, "month": 1,
            "itineraryByMonth": {"2025-01": {"Shenzhen": [{"start": "2025-01-01", "end": "2025-01-02"}]}}}),
            encoding="utf-8")

        async def enter_and_exit():
            async with app.router.lifespan_context(app):
                self.assertTrue(self.global_path.is_file())
                self.assertTrue((self.months_dir / "2025-01.json").is_file())
                self.assertFalse(legacy.exists())

        self.loop.run_until_complete(enter_and_exit())
        self.assertEqual(state_v2.list_backups()["backups"][0]["reason"], "server-process-stopped")

    def test_only_mapped_local_origin_can_save_selection(self):
        url = "/api/global/selection"
        self.request("PUT", url, {"month": None}, extra_headers=[(b"origin", b"http://127.0.0.1:80")])
        blocked = self.request("PUT", url, {"month": None}, status=403,
                               extra_headers=[(b"origin", b"http://127.0.0.1:8123")])
        self.assertEqual(blocked["error"]["code"], "ORIGIN_REJECTED")

    def test_zero_foreign_travel_and_monthly_overflow_use_normal_routes(self):
        path = "/api/months/2025-01"
        month = self.request("POST", path + "/ensure", {})["month"]
        month["standards"]["travel"]["Zero"] = {"USD": {"daily": 0, "once": 0}}
        month["itinerary"] = {"Zero": [{"start": "2025-01-01", "end": "2025-01-02"}]}
        month["options"]["includeTravel"] = True
        saved = self.request("PUT", path, {"base_revision": month["revision"], "data": month})
        zero = self.request("POST", path + "/calculate", {"base_revision": saved["revision"]})["month"]
        self.assertEqual(zero["result"]["summary"]["总预算(人民币)"], 0)
        self.download.assert_not_called()
        zero["itinerary"] = {"Shenzhen": [{"start": "2025-01-01", "end": "2025-01-02"}]}
        zero["standards"]["variable"]["Shenzhen"]["CNY"] = 1e308
        saved = self.request("PUT", path, {"base_revision": zero["revision"], "data": zero})
        invalid = self.request("POST", path + "/calculate", {"base_revision": saved["revision"]}, status=400)
        self.assertIn("有限", invalid["error"]["message"])
        self.assertTrue(state_v2.load_month("2025-01")["result"]["stale"])

    def test_cny_identity_does_not_read_existing_currency_cache(self):
        with mock.patch.object(rates_service, "_load_rates_month_file", side_effect=AssertionError("缓存不应被读取")):
            result = rates_service._fetch_rates_parallel(["CNY"], "2025-01-01", "2025-01-31")
        self.assertTrue((result["CNY"] == 1).all())
        self.download.assert_not_called()

    def test_builtin_macau_travel_standard_uses_daily_and_monthly_mop_rates(self):
        revision = self.request("GET", "/api/meta")["defaults_revision"]
        meta = self.request("POST", "/api/defaults/reset", {"base_revision": revision})
        travel = {row["key"]: row for row in meta["locations"] if row["category"] == "travel"}
        self.assertEqual({key: row["name"] for key, row in travel.items()}, {
            "Shanghai": "内地", "Taipei": "台湾", "Bangkok": "泰国", "Macau": "澳门",
        })
        macau = travel["Macau"]
        self.assertEqual((macau["currency"], macau["currency_name"], macau["daily"], macau["once"]),
                         ("MOP", "澳门元", 300, 400))

        path = "/api/months/2025-01"
        month = self.request("POST", path + "/ensure", {})["month"]
        self.assertEqual(month["standards"]["travel"]["Macau"], {"MOP": {"daily": 300, "once": 400}})
        month["itinerary"] = {"Macau": [
            {"start": "2025-01-02", "end": "2025-01-02"},
            {"start": "2025-01-06", "end": "2025-01-06"},
        ]}
        month["options"].update(includeTravel=True, travelSelected=["Macau"])
        saved = self.request("PUT", path, {"base_revision": month["revision"], "data": month})
        result = self.request("POST", path + "/calculate", {"base_revision": saved["revision"]})["result"]
        daily, = result["daily_details"]
        once, = result["fixed_details"]
        once_rmb = round(400 * (0.5 * 5 + 1.0 * 26) / 31, 2)
        self.assertEqual((daily["location"], daily["currency"], daily["variable_cost_local"], daily["variable_cost_rmb"]),
                         ("Macau", "MOP", 600, 450))
        self.assertEqual((once["location"], once["currency"], once["local_cost"], once["rmb_cost"]),
                         ("Macau", "MOP", 400, once_rmb))
        self.assertEqual(result["summary"]["总预算(人民币)"], 450 + once_rmb)
        self.download.assert_called_once()
        self.assertEqual(self.download.call_args.args[0], "MOPCNY=X")

    def test_monthly_rate_cache_separates_two_cutoff_dates_in_the_same_month(self):
        import datetime as dt
        first = rates_service._fetch_rates_parallel(["USD"], "2025-01-01", "2025-01-31",
                                                   as_of=dt.date(2025, 1, 3))["USD"]
        later = rates_service._fetch_rates_parallel(["USD"], "2025-01-01", "2025-01-31",
                                                   as_of=dt.date(2025, 1, 7))["USD"]
        self.assertEqual(self.download.call_count, 2)
        self.assertEqual(first.loc["2025-01-06"], 4)
        self.assertEqual(later.loc["2025-01-06"], 9)

    def test_backup_catalog_and_restore_route_replace_the_complete_v2_store(self):
        march = self.request("POST", "/api/months/2025-01/ensure", {})["month"]
        self.request("PUT", "/api/global/selection", {"month": "2025-01"})
        snapshot = state_v2.create_backup(
            reason="integration-restore-source",
        )
        changed = copy.deepcopy(march)
        changed["options"]["region"] = "Overseas"
        self.request("PUT", "/api/months/2025-01", {
            "base_revision": march["revision"], "data": changed,
        })
        self.request("POST", "/api/months/2025-02/ensure", {})
        catalog = self.request("GET", "/api/backups")
        self.assertTrue(any(row["id"] == snapshot.name and row["restorable"] for row in catalog["backups"]))

        restored = self.request("POST", "/api/backups/restore", {
            "backup_id": snapshot.name,
            "base_token": catalog["currentToken"],
            "user_confirmed": True,
        })

        self.assertTrue(restored["restored"])
        self.assertEqual(set(self.request("GET", "/api/months")["months"]), {"2025-01"})
        self.assertEqual(self.request("GET", "/api/months/2025-01")["options"]["region"], "Mainland")

    def test_monthly_route_reaches_defaults_rates_core_and_legacy_facade(self):
        ensured = self.request("POST", "/api/months/2025-01/ensure", {})["month"]
        month_data = {key: copy.deepcopy(ensured[key]) for key in (
            "itinerary", "options", "standards", "subscriptions", "result",
        )}
        month_data["itinerary"] = {
            "Shenzhen": [{"start": "2025-01-01", "end": "2025-01-03"}],
            "Shanghai": [{"start": "2025-01-10", "end": "2025-01-12"}],
        }
        month_data["options"].update({"region": "Mainland", "includeTravel": True})
        month_data["subscriptions"]["items"] = [{
            "id": "test-usd", "name": "测试订阅", "currency": "USD",
            "cycle": "monthly", "amount": 15.0, "included": True,
            "includeByDefault": True,
            "appliesTo": {"Mainland": True, "Overseas": True},
        }]
        stored = self.request("PUT", "/api/months/2025-01", {
            "base_revision": ensured["revision"], "data": month_data,
        })
        response = self.request("POST", "/api/months/2025-01/calculate", {
            "base_revision": stored["revision"],
        })
        result = response["result"]
        monthly_average = (4.0 * 5 + 9.0 * 26) / 31
        self.assertEqual(result["summary"]["可变费用合计(人民币)"], 360.0)
        self.assertEqual(result["summary"]["总预算(人民币)"], round(390.0 + 15 * monthly_average, 2))
        self.assertEqual(result["extra_details"], [])
        self.assertNotIn("rates", result, "月度计算响应不再携带已删除图表模块的原始序列")
        self.assertEqual(result["rate_source"], {
            "kind": "current_month",
            "requested_month": "2025-01",
            "fallback": False,
        })
        usd_fixed = next(row for row in result["fixed_details"] if row["currency"] == "USD")
        self.assertEqual(usd_fixed["avg_rate"], round(monthly_average, 4))
        self.assertEqual(result["warnings"], [])
        self.assertEqual(result["deduped_entries"], 0)
        self.assertEqual(result["inputRevision"], stored["revision"])
        self.assertFalse(result["stale"])
        self.download.assert_called_once()
        self.assertEqual(self.download.call_args.args[0], "USDCNY=X")

        cache = json.loads((self.rates_dir / "2025-01.json").read_text(encoding="utf-8"))
        self.assertEqual(cache["_meta"]["rate_kind"], "monthly_open_close_estimate")
        self.assertEqual(len(cache["USD"]), 31)
        self.assertNotIn("CNY", cache)

        itinerary = [
            {"location": "Shenzhen", "date": f"2025-01-{day:02d}", "is_travel": False}
            for day in (1, 2, 3)
        ] + [
            {"location": "Shanghai", "date": f"2025-01-{day:02d}", "is_travel": True}
            for day in (10, 11, 12)
        ]
        dates = pd.date_range("2025-01-01", "2025-01-31")
        rates = {
            "CNY": pd.Series(1.0, index=dates),
            "USD": pd.Series([4.0] * 5 + [9.0] * 26, index=dates),
        }
        explicit = functions.calculate_travel_budget(itinerary, "Mainland", 2025, 1, rates_dict=rates)
        automatic = functions.calculate_travel_budget(itinerary, "Mainland", 2025, 1)
        self.assertEqual(explicit["daily_details"], result["daily_details"])
        self.assertEqual(automatic["daily_details"], result["daily_details"])
        for label, rows in (("iterator", iter(itinerary)), ("dataframe", pd.DataFrame(itinerary))):
            with self.subTest(itinerary=label):
                compatible = functions.calculate_travel_budget(rows, "Mainland", 2025, 1)
                self.assertEqual(compatible["daily_details"], result["daily_details"])
        self.assertEqual(self.download.call_count, 1)  # facade 下载编排复用本次测试的内存缓存。

    def test_month_created_after_region_update_only_charges_the_catalog_region(self):
        old_default = self.default_subscription("regional-service", currency="HKD", amount=48)
        self.save_subscription_catalog(old_default)
        self.request("POST", "/api/months/2024-12/ensure", {})
        previous_file = self.months_dir / "2024-12.json"
        previous_bytes = previous_file.read_bytes()
        overseas_only = {"Mainland": False, "Overseas": True}
        self.save_subscription_catalog({**old_default, "appliesTo": overseas_only})

        path = "/api/months/2025-01"
        month = self.request("POST", path + "/ensure", {})["month"]
        self.assertEqual(month["subscriptions"]["items"][0]["appliesTo"], overseas_only)
        month["itinerary"] = {"Shenzhen": [{"start": "2025-01-01", "end": "2025-01-01"}]}
        saved = self.request("PUT", path, {"base_revision": month["revision"], "data": month})
        mainland = self.request("POST", path + "/calculate", {"base_revision": saved["revision"]})
        self.assertEqual(mainland["result"]["fixed_details"], [])
        self.download.assert_not_called()

        self.download.side_effect = None
        self.download.return_value = pd.DataFrame(
            {"Open": [0.9], "Close": [0.9]}, index=pd.to_datetime(["2025-01-02"]),
        )
        month = mainland["month"]
        month["options"]["region"] = "Overseas"
        saved = self.request("PUT", path, {"base_revision": month["revision"], "data": month})
        overseas = self.request("POST", path + "/calculate", {"base_revision": saved["revision"]})
        self.assertEqual([(row["currency"], row["local_cost"], row["rmb_cost"])
                          for row in overseas["result"]["fixed_details"]], [("HKD", 48, 43.2)])
        self.assertEqual(self.download.call_args.args[0], "HKDCNY=X")
        self.assertEqual(previous_file.read_bytes(), previous_bytes)

    def test_reset_subscriptions_uses_latest_catalog_and_only_writes_the_target_month(self):
        active = self.default_subscription("active")
        stops_here = self.default_subscription("stops-here")
        already_retired = self.default_subscription("already-retired")
        self.save_subscription_catalog(active, stops_here, already_retired)
        path = "/api/months/2025-01"
        month = self.request("POST", path + "/ensure", {})["month"]
        month["itinerary"] = {"Shenzhen": [{"start": "2025-01-01", "end": "2025-01-01"}]}
        month["options"].update(region="Overseas", includeTravel=True, travelSelected=[])
        month["standards"]["variable"]["Shenzhen"]["CNY"] = 123
        local_only = self.default_subscription("local-only", includeByDefault=False)
        month["subscriptions"] = {"items": [
            {**active, "amount": 50, "included": False},
            {**stops_here, "included": True, "includeByDefault": False},
            {**local_only, "included": True},
        ], "retiredIds": ["already-retired"]}
        saved = self.request("PUT", path, {"base_revision": month["revision"], "data": month})
        calculated = self.request("POST", path + "/calculate", {"base_revision": saved["revision"]})["month"]
        self.request("POST", "/api/months/2025-03/ensure", {})
        self.save_subscription_catalog(
            {**active, "amount": 120, "cycle": "yearly", "name": "Latest name",
             "currency": "HKD", "appliesTo": {"Mainland": False, "Overseas": True}},
            stops_here, already_retired, self.default_subscription("inactive", includeByDefault=False),
        )
        untouched_files = [self.defaults_path, self.global_path, self.months_dir / "2025-03.json"]
        untouched_bytes = [file.read_bytes() for file in untouched_files]

        url = path + "/subscriptions/reset"
        reset = self.request("POST", url, {"base_revision": calculated["revision"]})
        self.assertEqual(reset["revision"], calculated["revision"] + 1)
        for field in ("itinerary", "options", "standards", "createdAt", "createdFrom"):
            self.assertEqual(reset[field], calculated[field])
        self.assertTrue(reset["result"]["stale"])
        self.assertEqual(reset["result"]["summary"], calculated["result"]["summary"])
        self.assertEqual(reset["result"]["inputRevision"], calculated["result"]["inputRevision"])
        self.assertEqual([item["id"] for item in reset["subscriptions"]["items"]], ["active", "stops-here", "already-retired"])
        self.assertEqual(reset["subscriptions"]["items"][0], {
            "id": "active", "name": "Latest name", "currency": "HKD", "cycle": "yearly",
            "amount": 120, "included": True, "includeByDefault": True,
            "appliesTo": {"Mainland": False, "Overseas": True},
        })
        self.assertEqual(reset["subscriptions"]["retiredIds"], [])
        self.assertEqual([file.read_bytes() for file in untouched_files], untouched_bytes)
        self.assertEqual(self.request("GET", path), reset)
        self.assertEqual(self.request("POST", url, {"base_revision": reset["revision"]}), reset)
        conflict = self.request("POST", url, {"base_revision": calculated["revision"]}, status=409)
        self.assertEqual(conflict["error"]["code"], "STATE_CONFLICT")
        self.assertEqual(self.request("GET", path), reset)
        next_month = self.request("POST", "/api/months/2025-02/ensure", {})["month"]
        self.assertEqual(
            [item["id"] for item in next_month["subscriptions"]["items"]],
            ["active", "stops-here", "already-retired"],
        )
        self.assertEqual(next_month["subscriptions"]["retiredIds"], [])

    def test_reset_refuses_missing_month_and_unsaved_or_broken_catalog(self):
        path = "/api/months/2025-01"
        url = path + "/subscriptions/reset"
        self.request("POST", url, {"base_revision": 1}, status=404)
        month = self.request("POST", path + "/ensure", {})["month"]
        month["subscriptions"]["items"] = [
            {**self.default_subscription("monthly-item"), "included": True},
        ]
        month = self.request("PUT", path, {"base_revision": month["revision"], "data": month})
        payload = {"base_revision": month["revision"]}
        self.assertIn("尚未保存", self.request("POST", url, payload, status=400)["error"]["message"])
        month_file = self.months_dir / "2025-01.json"
        original = month_file.read_bytes()
        for invalid in ("{ broken", json.dumps({**STANDARDS, "subscriptions": None})):
            with self.subTest(invalid=invalid):
                self.defaults_path.write_text(invalid, encoding="utf-8")
                self.assertFalse(defaults_service.load_saved_defaults())
                self.assertIn("损坏", self.request("POST", url, payload, status=400)["error"]["message"])
                self.assertEqual(month_file.read_bytes(), original)
        meta = self.request("GET", "/api/meta")
        self.request("POST", "/api/defaults/reset", {"base_revision": meta["defaults_revision"]})
        self.save_subscription_catalog()
        reset = self.request("POST", url, payload)
        self.assertEqual(reset["subscriptions"], {"items": [], "retiredIds": []})

    def test_malformed_month_subscription_is_rejected_instead_of_calculating_as_empty(self):
        self.save_subscription_catalog(self.default_subscription("configured"))
        path = "/api/months/2025-01"
        month = self.request("POST", path + "/ensure", {})["month"]
        month["itinerary"] = {"Shenzhen": [{"start": "2025-01-01", "end": "2025-01-01"}]}
        month = self.request("PUT", path, {"base_revision": month["revision"], "data": month})
        file = self.months_dir / "2025-01.json"
        for invalid in ([], None, False):
            with self.subTest(invalid=invalid):
                original = json.dumps({**month, "subscriptions": invalid}).encode("utf-8")
                file.write_bytes(original)
                listing = self.request("GET", "/api/months")
                self.assertIn("2025-01.json", listing["errors"])
                self.assertNotIn("2025-01", listing["months"])
                for endpoint in ("/calculate", "/subscriptions/reset"):
                    error = self.request("POST", path + endpoint, {"base_revision": month["revision"]}, status=400)
                    self.assertIn("subscriptionsByMonth.2025-01", error["error"]["message"])
                    self.assertEqual(file.read_bytes(), original)
        del month["subscriptions"]
        file.write_text(json.dumps(month), encoding="utf-8")
        self.assertEqual(self.request("GET", path)["subscriptions"], {"items": [], "retiredIds": []})

    def test_missing_month_is_a_404_and_read_does_not_create_it(self):
        body = self.request("GET", "/api/months/2025-02", status=404)
        self.assertEqual(body["error"]["code"], "NOT_FOUND")
        self.assertFalse((self.months_dir / "2025-02.json").exists())

    def test_new_annual_amounts_reject_unmanaged_currency_and_skip_zero_foreign(self):
        self.request("POST", "/api/annual-budget", {"year": 2025, "amounts": {"EUR": 1}}, status=400)
        result = self.request("POST", "/api/annual-budget",
                              {"year": 2025, "amounts": {"CNY": 7, "HKD": 0, "USD": 0}})
        self.assertEqual(result["summary"]["全年预算合计(人民币)"], 7)
        self.download.assert_not_called()

    def test_annual_routes_use_only_actual_close_and_never_monthly_disk_cache(self):
        annual_rates = self.request("GET", "/api/annual-rates?year=2025&currencies=USD,CNY")
        self.assertEqual(annual_rates["stats"]["USD"], {
            "average": 7.0, "observation_count": 2,
            "first_date": "2025-01-02", "last_date": "2025-01-06",
        })
        self.assertEqual(annual_rates["observed_through"], "2025-01-06")
        self.assertEqual(annual_rates["requested_through"], "2025-12-31")
        result = self.request("POST", "/api/annual-budget", {
            "year": 2025, "amounts": {"USD": 100.0, "CNY": 50.0},
        })
        self.assertEqual(result["summary"]["全年预算合计(人民币)"], 750.0)
        usd = next(row for row in result["details"] if row["currency"] == "USD")
        self.assertEqual((usd["average_rate"], usd["observation_count"]), (7.0, 2))
        self.assertEqual(result["price_field"], "Close")
        self.assertEqual(result["non_trading_days"], "excluded")
        self.assertEqual(result["errors"], {})
        self.assertFalse(self.rates_dir.exists())
        self.download.assert_called_once()

    def test_asset_rates_route_uses_trailing_close_window(self):
        rates = {
            "HKD": pd.Series([0.90, 0.94], index=pd.to_datetime(["2025-09-29", "2026-09-25"])),
            "USD": pd.Series([7.0, 7.2], index=pd.to_datetime(["2025-09-29", "2026-09-25"])),
        }
        with mock.patch.object(
            rates_service.app_contracts,
            "trailing_year_bounds",
            return_value=("2025-09-29", "2026-09-28"),
        ), mock.patch.object(
            rates_service,
            "_fetch_annual_close_rates",
            return_value=(rates, {}),
        ) as fetch:
            payload = self.request("GET", "/api/asset-rates?currencies=HKD,USD")

        self.assertEqual(payload["kind"], "trailing_365_day_close_average")
        self.assertEqual(payload["window_days"], 365)
        self.assertEqual(payload["start_date"], "2025-09-29")
        self.assertEqual(payload["requested_through"], "2026-09-28")
        self.assertEqual(payload["observed_through"], "2026-09-25")
        self.assertEqual(payload["price_field"], "Close")
        self.assertEqual(payload["non_trading_days"], "excluded")
        self.assertAlmostEqual(payload["stats"]["HKD"]["average"], 0.92)
        self.assertEqual(payload["stats"]["USD"]["observation_count"], 2)
        fetch.assert_called_once_with(
            ["HKD", "USD"], "2025-09-29", "2026-09-28", refresh=False,
        )

    def test_defaults_save_meta_conflict_and_reset_share_one_service(self):
        initial = self.request("GET", "/api/meta")
        self.assertEqual(initial["currency_priority"], ["CNY", "HKD", "USD"])
        self.assertEqual(initial["currencies"][:3], ["CNY", "HKD", "USD"])
        mainland = next(region for region in initial["regions"] if region["key"] == "Mainland")
        self.assertEqual(list(mainland["currencies"]), ["CNY", "USD"])
        month = self.request("POST", "/api/months/2025-01/ensure", {
            "defaults_revision": initial["defaults_revision"],
        })["month"]
        month_path = self.months_dir / "2025-01.json"
        month_bytes = month_path.read_bytes()
        month_mtime = month_path.stat().st_mtime_ns
        payload = copy.deepcopy(STANDARDS)
        payload["location_names"]["Shenzhen"] = "更新后的定居地"
        payload["base_revision"] = initial["defaults_revision"]
        saved = self.request("POST", "/api/defaults", payload)
        self.assertEqual(month_path.read_bytes(), month_bytes)
        self.assertEqual(month_path.stat().st_mtime_ns, month_mtime)
        self.assertEqual(month["createdFrom"]["defaultsRevision"], initial["defaults_revision"])
        self.assertTrue(saved["defaults_customized"])
        self.assertNotEqual(saved["defaults_revision"], initial["defaults_revision"])
        self.assertEqual(self.request("GET", "/api/meta"), saved)
        location = next(row for row in saved["locations"] if row["key"] == "Shenzhen")
        self.assertEqual(location["name"], "更新后的定居地")
        self.assertEqual(saved["currency_names"]["USD"], "测试美元")
        persisted = self.defaults_path.read_bytes()
        conflict = self.request("POST", "/api/defaults", payload, status=409)
        self.assertEqual(conflict["error"]["code"], "DEFAULTS_CONFLICT")
        self.assertEqual(self.defaults_path.read_bytes(), persisted)

        reset = self.request("POST", "/api/defaults/reset", {"base_revision": saved["defaults_revision"]})
        self.assertFalse(reset["defaults_customized"])
        self.assertEqual(reset["default_standards"], builtin_standards_snapshot())
        self.assertFalse(self.defaults_path.exists())

    def test_v2_state_http_roundtrip_and_corrupt_file_is_never_overwritten(self):
        empty = self.request("GET", "/api/global")
        self.assertGreaterEqual(empty["revision"], 0)
        self.assertEqual(self.request("GET", "/api/months")["months"], {})
        self.assertFalse(self.global_path.exists())
        saved = self.request("PUT", "/api/global", {
            "base_revision": empty["revision"],
            "data": {
                "annualBudgetsByYear": {"2025": {"USD": 100.0}},
                "annualResultsByYear": {},
                "assetPortfoliosById": {},
            },
        })
        self.assertEqual(saved["annualBudgetsByYear"], {"2025": {"USD": 100.0}})
        self.assertEqual(self.request("GET", "/api/global"), saved)
        self.assertEqual(json.loads(self.global_path.read_text(encoding="utf-8")), saved)

        broken = b"{not-json"
        self.global_path.write_bytes(broken)
        for method, payload in (
            ("GET", None),
            ("PUT", {"base_revision": saved["revision"], "data": {}}),
        ):
            with self.subTest(method=method):
                failure = self.request(method, "/api/global", payload, status=400)
                self.assertEqual(failure["error"]["code"], "BAD_REQUEST")
                self.assertIn("JSON 文件无法读取或已损坏", failure["error"]["message"])
                self.assertEqual(self.global_path.read_bytes(), broken)


if __name__ == "__main__":
    unittest.main()
