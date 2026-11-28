from application.contracts import service as contracts_service
from application.lifecycle import service as lifecycle_service
# -*- coding: utf-8 -*-
"""Verify browser tab leases when a close notification is lost."""
import unittest
from unittest import mock



class TabLeaseTests(unittest.TestCase):
    def setUp(self):
        holds = mock.patch.object(lifecycle_service, "_unsaved_closures", set())
        holds.start()
        self.addCleanup(holds.stop)
        recovered = mock.patch.object(lifecycle_service, "_recovered_closures", set())
        recovered.start()
        self.addCleanup(recovered.stop)

    def test_another_clean_tab_cannot_close_a_server_with_an_unrecovered_draft(self):
        tabs = {"draft": 1.0, "clean": 2.0}
        with (mock.patch.object(lifecycle_service, "_open_tabs", tabs),
              mock.patch.object(lifecycle_service, "_schedule_tab_expiry_check_locked"),
              mock.patch.object(lifecycle_service, "_cancel_tab_expiry_timer_locked"),
              mock.patch.object(lifecycle_service, "_arm_shutdown_timer") as shutdown):
            with self.assertRaises(contracts_service.StateSaveError):
                lifecycle_service.api_tabs_unregister(contracts_service.TabRegisterIn(tab_id="draft", state_omitted=True))
            lifecycle_service.api_tabs_unregister(contracts_service.TabRegisterIn(tab_id="clean"))
            shutdown.assert_not_called()
            lifecycle_service.api_tabs_register(contracts_service.TabRegisterIn(tab_id="new"))
            ack = lifecycle_service.api_tabs_heartbeat(contracts_service.TabRegisterIn(tab_id="new", recovered_tab_id="draft"))
            self.assertEqual(ack["recovered_tab_id"], "draft")
            lifecycle_service.api_tabs_unregister(contracts_service.TabRegisterIn(tab_id="draft", state_omitted=True))
            lifecycle_service.api_tabs_unregister(contracts_service.TabRegisterIn(tab_id="new"))
            shutdown.assert_called_once_with()

    def test_background_throttling_has_a_five_minute_lease_budget(self):
        self.assertGreaterEqual(lifecycle_service._TAB_LEASE_SECONDS, 300.0)

    def test_register_and_heartbeat_refresh_the_tab_lease(self):
        tabs = {}
        body = contracts_service.TabRegisterIn(tab_id="safari-tab")
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "_schedule_tab_expiry_check_locked") as schedule,
            mock.patch.object(lifecycle_service, "_cancel_shutdown_timer") as cancel_shutdown,
            mock.patch.object(lifecycle_service, "_cancel_final_state_retry_locked") as cancel_retry,
            mock.patch.object(lifecycle_service.time, "monotonic", side_effect=[10.0, 16.0]),
        ):
            self.assertEqual(lifecycle_service.api_tabs_register(body), {"open_tabs": 1})
            self.assertEqual(tabs, {"safari-tab": 10.0})
            self.assertEqual(
                lifecycle_service.api_tabs_heartbeat(body),
                {"open_tabs": 1, "registered": True},
            )
            self.assertEqual(tabs, {"safari-tab": 16.0})

        self.assertEqual(schedule.call_count, 2)
        self.assertEqual(cancel_shutdown.call_count, 2)
        self.assertEqual(cancel_retry.call_count, 2)

    def test_late_heartbeat_after_unregister_does_not_resurrect_tab(self):
        tabs = {"closing-tab": 10.0}
        body = contracts_service.TabRegisterIn(tab_id="closing-tab")
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "AUTO_SHUTDOWN_ENABLED", True),
            mock.patch.object(lifecycle_service, "_cancel_tab_expiry_timer_locked"),
            mock.patch.object(lifecycle_service, "_schedule_tab_expiry_check_locked") as schedule_expiry,
            mock.patch.object(lifecycle_service, "_cancel_shutdown_timer") as cancel_shutdown,
            mock.patch.object(lifecycle_service, "_arm_shutdown_timer") as arm_shutdown,
        ):
            self.assertEqual(lifecycle_service.api_tabs_unregister(body), {"open_tabs": 0})
            self.assertEqual(
                lifecycle_service.api_tabs_heartbeat(body),
                {"open_tabs": 0, "registered": False},
            )

        self.assertEqual(tabs, {})
        arm_shutdown.assert_called_once_with()
        cancel_shutdown.assert_not_called()
        schedule_expiry.assert_not_called()

    def test_stale_last_tab_is_expired_and_arms_shutdown(self):
        tabs = {"lost-safari-tab": 0.0}
        now = lifecycle_service._TAB_LEASE_SECONDS + 0.01
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "AUTO_SHUTDOWN_ENABLED", True),
            mock.patch.object(lifecycle_service, "_cancel_tab_expiry_timer_locked") as cancel_expiry,
            mock.patch.object(lifecycle_service, "_arm_shutdown_timer") as arm_shutdown,
        ):
            lifecycle_service._expire_stale_tabs(now=now)

        self.assertEqual(tabs, {})
        cancel_expiry.assert_called_once_with()
        arm_shutdown.assert_called_once_with()

    def test_fresh_tab_is_kept_and_next_expiry_check_is_scheduled(self):
        now = 100.0
        tabs = {"active-tab": now - lifecycle_service._TAB_LEASE_SECONDS + 1.0}
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "_schedule_tab_expiry_check_locked") as schedule,
            mock.patch.object(lifecycle_service, "_arm_shutdown_timer") as arm_shutdown,
        ):
            lifecycle_service._expire_stale_tabs(now=now)

        self.assertIn("active-tab", tabs)
        schedule.assert_called_once_with()
        arm_shutdown.assert_not_called()

    def test_oversized_final_state_unregisters_tab_but_keeps_server_running(self):
        tabs = {"large-tab": 10.0}
        body = contracts_service.TabRegisterIn(tab_id="large-tab", state_omitted=True)
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "AUTO_SHUTDOWN_ENABLED", True),
            mock.patch.object(lifecycle_service, "_cancel_tab_expiry_timer_locked"),
            mock.patch.object(lifecycle_service, "_arm_shutdown_timer") as arm_shutdown,
            mock.patch.object(lifecycle_service, "_schedule_final_state_retry_locked") as schedule_retry,
        ):
            with self.assertRaisesRegex(contracts_service.StateSaveError, "The server will remain running"):
                lifecycle_service.api_tabs_unregister(body)
        self.assertEqual(tabs, {})
        arm_shutdown.assert_not_called()
        schedule_retry.assert_not_called()

    def test_conflicting_final_entity_is_not_reported_as_saved_or_allowed_to_shutdown(self):
        tabs = {"conflict-tab": 10.0}
        body = contracts_service.TabRegisterIn(
            tab_id="conflict-tab", state={"schemaVersion": 2, "months": []},
        )
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "AUTO_SHUTDOWN_ENABLED", True),
            mock.patch.object(lifecycle_service, "_cancel_tab_expiry_timer_locked"),
            mock.patch.object(lifecycle_service, "_arm_shutdown_timer") as arm_shutdown,
            mock.patch.object(lifecycle_service, "_schedule_final_state_retry_locked") as schedule_retry,
            mock.patch.object(
                lifecycle_service.app_state, "save_final_bundle",
                return_value={"saved": [], "conflicts": ["2026-09"]},
            ),
        ):
            with self.assertRaisesRegex(contracts_service.StateSaveError, "The server will remain running"):
                lifecycle_service.api_tabs_unregister(body)
        self.assertEqual(tabs, {})
        arm_shutdown.assert_not_called()
        schedule_retry.assert_called_once_with(body.state, body.tab_id)

    def test_final_state_retry_success_arms_shutdown_only_without_new_tabs(self):
        tabs = {}
        timer = object()
        bundle = {"schemaVersion": 2, "months": []}
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "_final_state_retry_timer", timer),
            mock.patch.object(lifecycle_service, "AUTO_SHUTDOWN_ENABLED", True),
            mock.patch.object(
                lifecycle_service.app_state, "save_final_bundle",
                return_value={"saved": ["2026-09"], "conflicts": []},
            ) as save_bundle,
            mock.patch.object(lifecycle_service, "_arm_shutdown_timer") as arm_shutdown,
        ):
            lifecycle_service._retry_final_state(bundle, timer)

        save_bundle.assert_called_once_with(bundle, allow_partial_conflicts=True)
        arm_shutdown.assert_called_once_with()

    def test_final_state_retry_keeps_server_for_a_real_conflict(self):
        tabs = {}
        timer = object()
        bundle = {"schemaVersion": 2, "months": []}
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "_final_state_retry_timer", timer),
            mock.patch.object(lifecycle_service, "AUTO_SHUTDOWN_ENABLED", True),
            mock.patch.object(
                lifecycle_service.app_state, "save_final_bundle",
                return_value={"saved": [], "conflicts": ["2026-09"]},
            ),
            mock.patch.object(lifecycle_service, "_arm_shutdown_timer") as arm_shutdown,
        ):
            lifecycle_service._retry_final_state(bundle, timer)

        arm_shutdown.assert_not_called()

    def test_new_tab_cancels_started_final_state_retry_before_it_writes(self):
        tabs = {"new-tab": 20.0}
        timer = object()
        bundle = {"schemaVersion": 2, "months": []}
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "_final_state_retry_timer", timer),
            mock.patch.object(lifecycle_service.app_state, "save_final_bundle") as save_bundle,
            mock.patch.object(lifecycle_service, "_arm_shutdown_timer") as arm_shutdown,
        ):
            lifecycle_service._retry_final_state(bundle, timer)

        save_bundle.assert_not_called()
        arm_shutdown.assert_not_called()


if __name__ == "__main__":
    unittest.main()
