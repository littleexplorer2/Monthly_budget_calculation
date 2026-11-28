# -*- coding: utf-8 -*-
"""Test backup naming, retention boundaries, and shutdown integration."""

import datetime as dt
import json
from pathlib import Path
import re
import tempfile
import threading
import unittest
from unittest import mock

from application.backups import service as backup_service
from application.state import v2
from application.lifecycle import service as lifecycle_service


class BackupServiceTests(unittest.TestCase):
    def test_backup_is_timestamped_retains_only_latest_v2_and_excludes_rate_cache(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            rates = data / "rates"
            rates.mkdir(parents=True)
            (data / "global.json").write_bytes(b'{"schemaVersion":2,"revision":10}\n')
            (data / "defaults.json").write_bytes(b'{"variable":{"Home":{"CNY":1}},"fixed":{"Mainland":{"CNY":1},"Overseas":{"CNY":1}}}\n')
            (rates / "2026-10.json").write_bytes(b'{"cache":true}\n')
            fixed_now = dt.datetime(
                2026, 11, 1, 14, 15, 16, 123000,
                tzinfo=dt.timezone(dt.timedelta(hours=8)),
            )
            tokens = [
                mock.Mock(hex="0123456789abcdef0123456789abcdef"),
                mock.Mock(hex="fedcba9876543210fedcba9876543210"),
            ]
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
                mock.patch.object(backup_service.uuid, "uuid4", side_effect=tokens),
            ):
                first = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="test-run", now=fixed_now,
                    state_lock=threading.RLock(), defaults_lock=threading.RLock(),
                )
                first_state = (first / "data" / "global.json").read_bytes()
                first_manifest = (first / "manifest.json").read_bytes()

                (data / "global.json").write_bytes(b'{"schemaVersion":2,"revision":11}\n')
                second = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="test-run", now=fixed_now,
                    state_lock=threading.RLock(), defaults_lock=threading.RLock(),
                )

            self.assertRegex(
                first.name,
                re.compile(r"^2026-11-01_14-15-16\.123_UTC\+0800_run-01234567$"),
            )
            self.assertNotEqual(first, second)
            self.assertFalse(first.exists(), "A verified new snapshot should retire an older recognized snapshot")
            self.assertEqual(first_state, b'{"schemaVersion":2,"revision":10}\n')
            self.assertEqual((second / "data" / "global.json").read_bytes(), b'{"schemaVersion":2,"revision":11}\n')
            self.assertFalse((second / "data" / "rates").exists())
            manifest = json.loads(first_manifest.decode("utf-8"))
            self.assertTrue(manifest["immutable"])
            self.assertFalse(manifest["calculationInput"])
            self.assertEqual({row["path"] for row in manifest["files"]}, {
                "data/global.json", "data/defaults.json",
            })
            self.assertEqual(manifest["excluded"], ["data/rates/", "data/legacy/"])

    def test_backup_rejects_invalid_authoritative_json_before_publish(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            data.mkdir()
            (data / "app-state.json").write_text("{broken", encoding="utf-8")
            (data / "defaults.json").write_text("{}", encoding="utf-8")
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
            ):
                with self.assertRaisesRegex(ValueError, "Cannot back up corrupt JSON"):
                    backup_service.create_data_backup(
                        normalize_document=v2.normalize_snapshot_document,
                        reason="invalid-json",
                        state_lock=threading.RLock(), defaults_lock=threading.RLock(),
                        retention="defer",
                    )
            self.assertEqual(list(backups.iterdir()), [])

    def test_catalog_reads_only_manifests_and_defers_payload_validation_to_restore(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            months = data / "months"
            months.mkdir(parents=True)
            (data / "global.json").write_text(
                '{"schemaVersion":2,"revision":0,"updatedAt":null,'
                '"selectedMonth":null,"annualBudgetsByYear":{},'
                '"annualResultsByYear":{},"assetPortfoliosById":{}}\n',
                encoding="utf-8",
            )
            (months / "2026-03.json").write_text(
                json.dumps({"schemaVersion": 2, "month": "2026-03", "createdAt": "2026-03-01",
                            "createdFrom": {"kind": "defaults", "defaultsRevision": "0" * 64},
                            "revision": 1, "updatedAt": "2026-03-01",
                            "standards": v2.default_month_standards()}), encoding="utf-8",
            )
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
            ):
                snapshot = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="catalog-test",
                    state_lock=threading.RLock(), defaults_lock=threading.RLock(),
                    retention="defer",
                )
                with (
                    mock.patch.object(
                        backup_service, "load_restore_snapshot",
                        side_effect=AssertionError("catalog must not load payload"),
                    ),
                    mock.patch.object(
                        backup_service, "_sha256",
                        side_effect=AssertionError("catalog must not hash payload"),
                    ),
                ):
                    catalog = backup_service.list_data_backups()
            row = next(item for item in catalog["backups"] if item["id"] == snapshot.name)
            self.assertTrue(row["restorable"])
            self.assertEqual(row["kind"], "v2")
            self.assertEqual(row["verification"], "restore-time")

    def test_catalog_classifies_intact_v1_snapshot_as_manual_rollback(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            data.mkdir()
            (data / "app-state.json").write_text('{"version":1}\n', encoding="utf-8")
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
            ):
                snapshot = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="pre-v1-to-v2-migration",
                    state_lock=threading.RLock(), defaults_lock=threading.RLock(),
                    retention="defer",
                )
                catalog = backup_service.list_data_backups()
            row = next(item for item in catalog["backups"] if item["id"] == snapshot.name)
            self.assertFalse(row["restorable"])
            self.assertEqual(row["kind"], "legacy-v1")
            self.assertEqual(row["createdAt"], json.loads(
                (snapshot / "manifest.json").read_text(encoding="utf-8")
            )["createdAt"])
            self.assertIn("Restore a legacy v1 snapshot manually", row["error"])

    def test_empty_state_does_not_replace_existing_complete_restore_point(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            data.mkdir()
            (data / "global.json").write_text('{"schemaVersion":2,"revision":1}\n', encoding="utf-8")
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
            ):
                snapshot = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="before-clear", state_lock=threading.RLock(),
                    defaults_lock=threading.RLock(),
                )
                (data / "global.json").unlink()
                (data / "defaults.json").write_text('{}\n', encoding="utf-8")
                skipped = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="after-clear", state_lock=threading.RLock(),
                    defaults_lock=threading.RLock(),
                )
            self.assertIsNone(skipped)
            self.assertTrue(snapshot.is_dir())
            self.assertEqual([path.name for path in backups.iterdir()], [snapshot.name])

    def test_retention_preserves_unknown_directory_and_reports_cleanup_pending(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            data.mkdir()
            unknown = backups / "manual-folder"
            unknown.mkdir(parents=True)
            (unknown / "note.txt").write_text("do not delete", encoding="utf-8")
            (data / "global.json").write_text('{"schemaVersion":2,"revision":1}\n', encoding="utf-8")
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
            ):
                snapshot = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="retention-safety", state_lock=threading.RLock(),
                    defaults_lock=threading.RLock(),
                )
                catalog = backup_service.list_data_backups()
            self.assertTrue(snapshot.is_dir())
            self.assertEqual((unknown / "note.txt").read_text(encoding="utf-8"), "do not delete")
            self.assertTrue(catalog["retention"]["cleanupPending"])

    def test_old_snapshot_is_not_deleted_until_new_snapshot_passes_restore_validation(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            data.mkdir()
            global_file = data / "global.json"
            global_file.write_text('{"schemaVersion":2,"revision":1}\n', encoding="utf-8")
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
            ):
                first = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="known-good", state_lock=threading.RLock(),
                    defaults_lock=threading.RLock(),
                )
                global_file.write_text('{"schemaVersion":2,"revision":2}\n', encoding="utf-8")
                invalid = mock.Mock(side_effect=ValueError("injected validation failure"))
                with self.assertRaisesRegex(ValueError, "injected validation failure"):
                    backup_service.create_data_backup(
                        normalize_document=invalid, reason="unverified-new",
                        state_lock=threading.RLock(), defaults_lock=threading.RLock(),
                    )
            self.assertTrue(first.is_dir())
            self.assertEqual(list(backups.iterdir()), [first])


    def test_cleanup_failure_keeps_new_and_old_and_reports_pending(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            data.mkdir()
            global_file = data / "global.json"
            global_file.write_text('{"schemaVersion":2,"revision":1}\n', encoding="utf-8")
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
            ):
                first = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="first", state_lock=threading.RLock(), defaults_lock=threading.RLock(),
                )
                global_file.write_text('{"schemaVersion":2,"revision":2}\n', encoding="utf-8")
                real_rmtree = backup_service.shutil.rmtree

                def fail_old(path, *args, **kwargs):
                    if Path(path).name == first.name:
                        raise OSError("injected cleanup failure")
                    return real_rmtree(path, *args, **kwargs)

                with mock.patch.object(backup_service.shutil, "rmtree", side_effect=fail_old):
                    second = backup_service.create_data_backup(
                        normalize_document=v2.normalize_snapshot_document,
                        reason="second", state_lock=threading.RLock(), defaults_lock=threading.RLock(),
                    )
                catalog = backup_service.list_data_backups()
            self.assertTrue(first.is_dir())
            self.assertTrue(second.is_dir())
            self.assertTrue(catalog["retention"]["cleanupPending"])

    def test_capture_holds_state_lock_through_manifest_publication(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            data.mkdir()
            (data / "global.json").write_text('{"schemaVersion":2,"revision":1}\n', encoding="utf-8")
            state_lock = threading.RLock()
            defaults_lock = threading.RLock()
            manifest_started = threading.Event()
            allow_publish = threading.Event()
            failures = []
            real_atomic_write = backup_service.atomic_write_text

            def block_manifest(path, text):
                if Path(path).name == "manifest.json":
                    manifest_started.set()
                    if not allow_publish.wait(2):
                        raise TimeoutError("test did not release manifest publication")
                return real_atomic_write(path, text)

            def create_snapshot():
                try:
                    backup_service.create_data_backup(
                        normalize_document=v2.normalize_snapshot_document,
                        reason="concurrent-publication", state_lock=state_lock,
                        defaults_lock=defaults_lock,
                    )
                except Exception as exc:  # pragma: no cover - surfaced below
                    failures.append(exc)

            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
                mock.patch.object(backup_service, "atomic_write_text", side_effect=block_manifest),
            ):
                worker = threading.Thread(target=create_snapshot)
                worker.start()
                self.assertTrue(manifest_started.wait(2))
                acquired = state_lock.acquire(timeout=0.05)
                if acquired:
                    state_lock.release()
                self.assertFalse(acquired, "Hold the state lock until publication so a newer capture cannot publish first")
                allow_publish.set()
                worker.join(2)
            self.assertFalse(worker.is_alive())
            self.assertEqual(failures, [])
            self.assertEqual(len(list(backups.iterdir())), 1)

    def test_catalog_isolates_non_string_manifest_paths_and_restore_rejects_them(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            bad = backups / "bad-path"
            bad.mkdir(parents=True)
            data.mkdir()
            (bad / "manifest.json").write_text(json.dumps({
                "formatVersion": 2,
                "immutable": True,
                "files": [{"path": [], "bytes": 0, "sha256": "0" * 64}],
            }), encoding="utf-8")
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
            ):
                catalog = backup_service.list_data_backups()
                with self.assertRaisesRegex(ValueError, r"\.path must be a string"):
                    backup_service.load_restore_snapshot("bad-path", normalize_document=v2.normalize_snapshot_document)
            self.assertEqual(len(catalog["backups"]), 1)
            self.assertEqual(catalog["backups"][0]["kind"], "damaged-manifest")
            self.assertIn(".path must be a string", catalog["backups"][0]["error"])

    def test_catalog_defers_same_length_payload_tamper_until_explicit_restore(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / "data"
            backups = root / "backups"
            data.mkdir()
            global_file = data / "global.json"
            global_file.write_text('{"schemaVersion":2,"revision":0}\n', encoding="utf-8")
            with (
                mock.patch.object(backup_service.app_config, "DATA_DIR", data),
                mock.patch.object(backup_service.app_config, "BACKUP_DIR", backups),
            ):
                snapshot = backup_service.create_data_backup(
                    normalize_document=v2.normalize_snapshot_document,
                    reason="tamper-test",
                    state_lock=threading.RLock(), defaults_lock=threading.RLock(),
                )
                copied = snapshot / "data" / "global.json"
                copied.write_bytes(copied.read_bytes().replace(b'"revision":0', b'"revision":1'))
                row = backup_service.list_data_backups()["backups"][0]
                self.assertTrue(row["restorable"])
                self.assertEqual(row["verification"], "restore-time")
                with self.assertRaisesRegex(ValueError, "The digest for backup file .* does not match"):
                    backup_service.load_restore_snapshot(snapshot.name, normalize_document=v2.normalize_snapshot_document)
            self.assertEqual(global_file.read_text(encoding="utf-8"),
                             '{"schemaVersion":2,"revision":0}\n')


class BackupLifecycleTests(unittest.TestCase):
    def test_auto_shutdown_backs_up_before_exit(self):
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", {}),
            mock.patch.object(lifecycle_service, "AUTO_SHUTDOWN_ENABLED", True),
            mock.patch.object(lifecycle_service.app_repository, "repository_upload_lock", threading.RLock()),
            mock.patch.object(lifecycle_service.app_state, "create_backup", return_value=Path("snapshot")) as backup,
            mock.patch.object(lifecycle_service.os, "_exit") as exit_process,
        ):
            self.assertTrue(lifecycle_service._finish_shutdown())
        backup.assert_called_once_with(reason="last-browser-tab-closed")
        exit_process.assert_called_once_with(0)

    def test_new_tab_during_backup_cancels_exit(self):
        tabs = {}
        timer = object()
        def reopen(**kwargs):
            tabs["new"] = 1
        with (
            mock.patch.object(lifecycle_service, "_open_tabs", tabs),
            mock.patch.object(lifecycle_service, "_shutdown_timer", timer),
            mock.patch.object(lifecycle_service, "AUTO_SHUTDOWN_ENABLED", True),
            mock.patch.object(lifecycle_service.app_state, "create_backup", side_effect=reopen),
            mock.patch.object(lifecycle_service.os, "_exit") as exit_process,
        ):
            self.assertFalse(lifecycle_service._finish_shutdown(timer))
        exit_process.assert_not_called()

    def test_auto_shutdown_stays_running_when_backup_fails(self):
        with (
            mock.patch.object(lifecycle_service.app_state, "state_disk_lock", threading.RLock()),
            mock.patch.object(lifecycle_service, "AUTO_SHUTDOWN_ENABLED", True),
            mock.patch.object(lifecycle_service.app_repository, "repository_upload_lock", threading.RLock()),
            mock.patch.object(lifecycle_service.app_state, "create_backup", side_effect=OSError("disk full")),
            mock.patch.object(lifecycle_service.os, "_exit") as exit_process,
            mock.patch.object(lifecycle_service.logger, "exception"),
        ):
            self.assertFalse(lifecycle_service._finish_shutdown())
        exit_process.assert_not_called()


if __name__ == "__main__":
    unittest.main()
