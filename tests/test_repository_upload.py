from application.repository import service as repository_service
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock



def run_git(cwd: Path, *args: str) -> subprocess.CompletedProcess[str]:
    process = subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        check=False,
        text=True,
        encoding="utf-8", errors="replace",
    )
    if process.returncode:
        raise AssertionError(f"git {args[0]}: {process.stderr.strip()}")
    return process


class RepositoryUploadTests(unittest.TestCase):
    def test_api_requires_explicit_user_confirmation_before_uploading_user_data(self):
        with self.assertRaisesRegex(
                repository_service.app_contracts.RepositoryUploadError,
                "Explicit user confirmation is required",
        ):
            repository_service._upload_data_to_remote()

        with mock.patch.object(
                repository_service,
                "_upload_data_to_remote",
                return_value={"uploaded": True},
        ) as upload:
            with self.assertRaisesRegex(
                    repository_service.app_contracts.RepositoryUploadError,
                    "Explicit user confirmation is required",
            ):
                repository_service.api_data_upload(SimpleNamespace(user_confirmed=False))
            upload.assert_not_called()

            self.assertEqual(
                repository_service.api_data_upload(SimpleNamespace(user_confirmed=True)),
                {"uploaded": True},
            )
            upload.assert_called_once_with(user_confirmed=True)

    def test_upload_commits_budget_state_and_defaults_but_not_rate_cache(self):
        with tempfile.TemporaryDirectory() as temp:
            temp_dir = Path(temp)
            root = temp_dir / "repo"
            remote = temp_dir / "remote.git"
            project = root / "每月预算"
            data_dir = project / "data"
            data_dir.mkdir(parents=True)
            root.mkdir(exist_ok=True)

            run_git(root, "init", "-b", "main")
            run_git(root, "config", "user.name", "Budget Test")
            run_git(root, "config", "user.email", "budget@example.invalid")
            run_git(temp_dir, "init", "--bare", str(remote))

            legacy_state_file = data_dir / "app-state.json"
            global_file = data_dir / "global.json"
            months_dir = data_dir / "months"
            defaults_file = data_dir / "defaults.json"
            rates_dir = data_dir / "rates"
            rates_dir.mkdir()
            rate_file = rates_dir / "2026-10.json"
            other_file = root / "other.txt"
            legacy_state_file.write_text(json.dumps({"version": 1}), encoding="utf-8")
            defaults_file.write_text(json.dumps({"fixed": {"Mainland": {"CNY": 1}}}), encoding="utf-8")
            rate_file.write_text(json.dumps({"USD": {"2026-10-01": 7.0}}), encoding="utf-8")
            other_file.write_text("original", encoding="utf-8")
            run_git(root, "add", "--", "每月预算/data", "other.txt")
            run_git(root, "commit", "-m", "initial")
            run_git(root, "remote", "add", "origin", str(remote))

            run_git(root, "push", "origin", "main")
            legacy_state_file.write_text('{"private":"legacy"}', encoding="utf-8")
            months_dir.mkdir()
            unrelated = months_dir / "personal-notes.txt"
            unrelated.write_text("private fixture", encoding="utf-8")
            unchanged = repository_service._upload_data_to_remote(project, user_confirmed=True)
            self.assertFalse(unchanged["committed"])
            self.assertNotIn("private", run_git(root, "show", "HEAD:每月预算/data/app-state.json").stdout)
            legacy_state_file.unlink()
            global_file.write_text(json.dumps({"schemaVersion": 2, "revision": 1}), encoding="utf-8")
            (months_dir / "2026-10.json").write_text(
                json.dumps({"schemaVersion": 2, "month": "2026-10", "revision": 1}),
                encoding="utf-8",
            )
            defaults_file.write_text(json.dumps({"fixed": {"Mainland": {"CNY": 2}}}), encoding="utf-8")
            rate_file.write_text(json.dumps({"USD": {"2026-10-01": 7.2}}), encoding="utf-8")
            other_file.write_text("keep staged", encoding="utf-8")
            run_git(root, "add", "--", "other.txt")

            result = repository_service._upload_data_to_remote(
                project,
                user_confirmed=True,
            )

            self.assertTrue(result["uploaded"])
            self.assertTrue(result["committed"])
            self.assertEqual(result["remote"], "origin")
            self.assertEqual(result["branch"], "main")
            self.assertEqual(run_git(root, "show", "HEAD:other.txt").stdout, "original")
            self.assertEqual(run_git(root, "diff", "--cached", "--name-only").stdout.strip(), "other.txt")
            remote_global = run_git(root, "--git-dir", str(remote), "show", "main:每月预算/data/global.json")
            self.assertEqual(json.loads(remote_global.stdout), {"schemaVersion": 2, "revision": 1})
            remote_month = run_git(root, "--git-dir", str(remote), "show", "main:每月预算/data/months/2026-10.json")
            self.assertEqual(json.loads(remote_month.stdout), {
                "schemaVersion": 2, "month": "2026-10", "revision": 1,
            })
            tree = run_git(root, "--git-dir", str(remote), "ls-tree", "-r", "--name-only", "main").stdout
            self.assertNotIn("personal-notes.txt", tree)
            self.assertNotIn("每月预算/data/app-state.json", tree)
            remote_defaults = run_git(root, "--git-dir", str(remote), "show", "main:每月预算/data/defaults.json")
            self.assertEqual(json.loads(remote_defaults.stdout), {"fixed": {"Mainland": {"CNY": 2}}})
            remote_rates = run_git(root, "--git-dir", str(remote), "show", "main:每月预算/data/rates/2026-10.json")
            self.assertEqual(json.loads(remote_rates.stdout), {"USD": {"2026-10-01": 7.0}})
            status = run_git(root, "-c", "core.quotePath=false", "status", "--short").stdout
            self.assertIn("每月预算/data/rates/2026-10.json", status)
            checked_id = run_git(root, "rev-parse", "HEAD").stdout.strip()
            original_run = repository_service._run_git

            def make_concurrent_commit(args, cwd, **kwargs):
                if args[0] == "push":
                    run_git(root, "commit", "-m", "concurrent unrelated changes")
                return original_run(args, cwd, **kwargs)

            with mock.patch.object(repository_service, "_run_git", side_effect=make_concurrent_commit):
                repository_service._upload_data_to_remote(project, user_confirmed=True)
            self.assertEqual(run_git(root, "--git-dir", str(remote), "rev-parse", "main").stdout.strip(), checked_id)
            with self.assertRaisesRegex(repository_service.app_contracts.RepositoryUploadError, "Local commits include changes outside budget data"):
                repository_service._upload_data_to_remote(project, user_confirmed=True)
            self.assertEqual(run_git(root, "--git-dir", str(remote), "show", "main:other.txt").stdout, "original")


if __name__ == "__main__":
    unittest.main()
