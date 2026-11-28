"""User data uploads and Git integration."""

from __future__ import annotations

from pathlib import Path
import datetime as dt
import os
import re
import subprocess
import threading
from application import config as app_config
from application import contracts as app_contracts
from application import defaults as app_defaults
from application import state as app_state


_repository_upload_lock = threading.Lock()



_GIT_COMMAND_TIMEOUT = 30



_GIT_PUSH_TIMEOUT = 120


_MONTH_FILE = re.compile(r"months/(?:20[0-9]{2}|2100)-(?:0[1-9]|1[0-2])\.json")


def _budget_path(name: str) -> bool:
    return name in {"global.json", "defaults.json"} or bool(_MONTH_FILE.fullmatch(name))


def _upload_paths(root: Path, data_relative: str) -> list[str]:
    data = root / data_relative
    if data.resolve() != data or (data / "months").resolve() != data / "months":
        raise app_contracts.RepositoryUploadError("The data directory must be a regular directory")
    tracked = _run_git(["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", data_relative], root)
    tracked_paths = {name for name in tracked.stdout.split("\0") if name}
    paths = tracked_paths.copy()
    paths.update(f"{data_relative}/{name}" for name in ("global.json", "defaults.json"))
    months = data / "months"
    if months.is_dir():
        paths.update(f"{data_relative}/months/{p.name}" for p in months.iterdir())
    candidates = []
    for path in sorted(paths):
        name = path.removeprefix(data_relative + "/")
        file = root / path
        if name == "app-state.json":
            if not file.exists() and not file.is_symlink() and path in tracked_paths:
                candidates.append(path)
        elif _budget_path(name):
            if file.is_symlink() or file.resolve() != file or (file.exists() and not file.is_file()):
                raise app_contracts.RepositoryUploadError(f"Invalid file type for authoritative user data at {name}")
            if file.is_file() or path in tracked_paths:
                candidates.append(path)
    return candidates


def _remote_tip(root: Path, remote: str, branch: str) -> str:
    ref = f"refs/heads/{branch}"
    remote_ref = _run_git(["ls-remote", "--heads", remote, ref], root).stdout.split()
    if not remote_ref:
        raise app_contracts.RepositoryUploadError("The remote branch does not exist. Sync the project manually before uploading budget data.")
    return remote_ref[0]


def _check_outgoing_history(root: Path, tip: str, commit_id: str, data_relative: str) -> bool:
    if _run_git(["merge-base", "--is-ancestor", tip, commit_id], root, allowed_codes=(0, 1, 128)).returncode:
        raise app_contracts.RepositoryUploadError("The local branch is missing remote changes. Sync the project manually first.")
    commits = _run_git(["rev-list", f"{tip}..{commit_id}"], root).stdout.split()
    for commit in commits:
        diff = _run_git(["diff-tree", "-m", "--root", "-r", "--no-renames", "--no-commit-id",
                         "--name-status", "-z", commit], root).stdout.split("\0")
        for status, path in zip(diff[::2], diff[1::2]):
            name = path.removeprefix(data_relative + "/")
            allowed = path.startswith(data_relative + "/") and (
                _budget_path(name) or (name == "app-state.json" and status == "D"))
            if not allowed:
                raise app_contracts.RepositoryUploadError("Local commits include changes outside budget data. Sync the project manually before uploading.")
    return bool(commits)


def _git_error_detail(result: subprocess.CompletedProcess[str]) -> str:
    """Summarize the Git error and redact any credentials in URLs."""
    detail = (result.stderr or result.stdout or "").strip()
    detail = re.sub(r"(https?://)[^/@\s]+@", r"\1***@", detail)
    lines = [line.strip() for line in detail.splitlines() if line.strip()]
    return " | ".join(lines[-4:])[:800]



def _run_git(args: list[str], cwd: Path, *, timeout: int = _GIT_COMMAND_TIMEOUT,
             allowed_codes: tuple[int, ...] = (0,)) -> subprocess.CompletedProcess[str]:
    """Run Git noninteractively across platforms, using an argument list to avoid shell injection."""
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GCM_INTERACTIVE"] = "Never"
    try:
        result = subprocess.run(
            ["git", *args],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=env,
            check=False,
        )
    except FileNotFoundError as exc:
        raise app_contracts.RepositoryUploadError("Git was not found. Install Git and restart the app.") from exc
    except subprocess.TimeoutExpired as exc:
        raise app_contracts.RepositoryUploadError("Git timed out. Check your network or remote repository connection and retry.") from exc
    if result.returncode not in allowed_codes:
        detail = _git_error_detail(result)
        hint = "Check your Git sign-in, remote permissions, and whether you need to pull remote updates manually"
        raise app_contracts.RepositoryUploadError(f"{detail or 'The Git command failed'}. {hint}.")
    return result



def _repository_context(base_dir: Path) -> tuple[Path, str, str, str]:
    """Return the repository root, remote, branch, and repository-relative data path."""
    root_text = _run_git(["rev-parse", "--show-toplevel"], base_dir).stdout.strip()
    root = Path(root_text).resolve()
    project = base_dir.resolve()
    try:
        data_relative = (project / "data").relative_to(root).as_posix()
    except ValueError as exc:
        raise app_contracts.RepositoryUploadError("The data directory is outside the Git repository and cannot be uploaded") from exc

    remotes = [name.strip() for name in _run_git(["remote"], root).stdout.splitlines() if name.strip()]
    if not remotes:
        raise app_contracts.RepositoryUploadError("No Git remote is configured. Add origin first.")
    if "origin" in remotes:
        remote = "origin"
    elif len(remotes) == 1:
        remote = remotes[0]
    else:
        raise app_contracts.RepositoryUploadError("Multiple Git remotes are configured. Set one up as origin.")

    branch = _run_git(["branch", "--show-current"], root).stdout.strip()
    if not branch:
        raise app_contracts.RepositoryUploadError("Git is in detached HEAD state. Switch to a branch first.")
    return root, remote, branch, data_relative



def _upload_data_to_remote(base_dir: Path = app_config.BASE_DIR,
                           *, user_confirmed: bool = False) -> dict:
    """Commit and push budget state, itinerary, and defaults after explicit confirmation.

    The upload includes authoritative data and excludes the rate cache and local migration archive.
    Stage only the deletion of app-state.json to finish replacing v1 with v2 on the remote.
    """
    if user_confirmed is not True:
        raise app_contracts.RepositoryUploadError("Explicit user confirmation is required before uploading user data")
    with _repository_upload_lock:
        root, remote, branch, data_relative = _repository_context(base_dir)
        tip = _remote_tip(root, remote, branch)
        branch_ref = f"refs/heads/{branch}"
        initial = _run_git(["rev-parse", branch_ref], root).stdout.strip()
        pending = _check_outgoing_history(root, tip, initial, data_relative)
        changed = False
        # git commit --only rereads the working tree, so hold the data locks until it finishes.
        with app_state.state_disk_lock, app_defaults.defaults_disk_lock:
            upload_paths = _upload_paths(root, data_relative)
            if upload_paths:
                changed = _run_git(["diff", "--quiet", "HEAD", "--", *upload_paths], root,
                                   allowed_codes=(0, 1)).returncode == 1
                untracked = _run_git(["ls-files", "--others", "--exclude-standard", "-z", "--", *upload_paths], root)
                changed = changed or bool(untracked.stdout)
            if changed:
                _run_git(["add", "-A", "--", *upload_paths], root)
                message = f"Save budget and itinerary data {dt.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}"
                _run_git(["commit", "--only", "-m", message, "--", *upload_paths], root)

        if _run_git(["branch", "--show-current"], root).stdout.strip() != branch:
            raise app_contracts.RepositoryUploadError("The current branch changed during upload. Check the local commit and retry.")
        commit_id = _run_git(["rev-parse", branch_ref], root).stdout.strip()
        commit = commit_id[:12]
        try:
            if commit_id != initial:
                pending = _check_outgoing_history(root, tip, commit_id, data_relative)
            if not pending and not upload_paths:
                raise app_contracts.RepositoryUploadError("No authoritative user data files are available to upload")
            _run_git(
                ["push", remote, f"{commit_id}:refs/heads/{branch}"],
                root,
                timeout=_GIT_PUSH_TIMEOUT,
            )
        except app_contracts.RepositoryUploadError as exc:
            if changed:
                raise app_contracts.RepositoryUploadError(
                    f"Data was committed locally as {commit}. Upload failed ({exc}). Fix the issue, then click Upload again."
                ) from exc
            raise
        return {
            "uploaded": True,
            "committed": changed,
            "remote": remote,
            "branch": branch,
            "commit": commit,
            "message": "Budget and itinerary data was committed and uploaded" if changed else "Budget and itinerary data is already synchronized with the remote",
        }



def api_data_upload(body: app_contracts.DataUploadRequest):
    """Upload authoritative user data after explicit confirmation for this request."""
    if getattr(body, "user_confirmed", False) is not True:
        raise app_contracts.RepositoryUploadError("Explicit user confirmation is required before uploading user data")
    return _upload_data_to_remote(user_confirmed=True)
