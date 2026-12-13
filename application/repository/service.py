"""数据上传用例与 Git 适配。"""

from __future__ import annotations

import datetime as dt
import os
from pathlib import Path
import re
import subprocess
import threading

from application import config as app_config, contracts as app_contracts, defaults as app_defaults, state as app_state

_repository_upload_lock = threading.Lock()
_GIT_COMMAND_TIMEOUT = 30
_GIT_PUSH_TIMEOUT = 120
_MONTH_FILE = re.compile(r"months/(?:20[0-9]{2}|2100)-(?:0[1-9]|1[0-2])\.json")


def _fail(cond: bool, msg: str) -> None:
    if cond:
        raise app_contracts.RepositoryUploadError(msg)


def _budget_path(name: str) -> bool:
    return name in {"global.json", "defaults.json"} or bool(_MONTH_FILE.fullmatch(name))


def _upload_paths(root: Path, data_relative: str) -> list[str]:
    data = root / data_relative
    _fail(data.resolve() != data or (data / "months").resolve() != data / "months", "数据目录不能是链接")
    tracked = {n for n in _run_git(["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", data_relative], root).stdout.split("\0") if n}
    paths = tracked | {f"{data_relative}/{n}" for n in ("global.json", "defaults.json")}
    if (months := data / "months").is_dir():
        paths.update(f"{data_relative}/months/{p.name}" for p in months.iterdir())
    out = []
    for path in sorted(paths):
        name, file = path.removeprefix(data_relative + "/"), root / path
        if name == "app-state.json":
            if not file.exists() and not file.is_symlink() and path in tracked:
                out.append(path)
        elif _budget_path(name):
            _fail(file.is_symlink() or file.resolve() != file or (file.exists() and not file.is_file()), f"权威数据文件类型无效：{name}")
            if file.is_file() or path in tracked:
                out.append(path)
    return out


def _remote_tip(root: Path, remote: str, branch: str) -> str:
    ref = _run_git(["ls-remote", "--heads", remote, f"refs/heads/{branch}"], root).stdout.split()
    _fail(not ref, "远程分支尚未建立，请先手动同步项目，再上传预算数据")
    return ref[0]


def _check_outgoing_history(root: Path, tip: str, commit_id: str, data_relative: str) -> bool:
    _fail(bool(_run_git(["merge-base", "--is-ancestor", tip, commit_id], root, allowed_codes=(0, 1, 128)).returncode), "本地分支未包含远程版本，请先手动同步项目")
    commits = _run_git(["rev-list", f"{tip}..{commit_id}"], root).stdout.split()
    for commit in commits:
        diff = _run_git(["diff-tree", "-m", "--root", "-r", "--no-renames", "--no-commit-id", "--name-status", "-z", commit], root).stdout.split("\0")
        for status, path in zip(diff[::2], diff[1::2]):
            name = path.removeprefix(data_relative + "/")
            _fail(not (path.startswith(data_relative + "/") and (_budget_path(name) or (name == "app-state.json" and status == "D"))),
                  "本地有包含非预算数据的待推送提交，请先手动同步项目")
    return bool(commits)


def _git_error_detail(result: subprocess.CompletedProcess[str]) -> str:
    raw = re.sub(r"(https?://)[^/@\s]+@", r"\1***@", (result.stderr or result.stdout or "").strip())
    return "；".join([ln.strip() for ln in raw.splitlines() if ln.strip()][-4:])[:800]


def _run_git(args: list[str], cwd: Path, *, timeout: int = _GIT_COMMAND_TIMEOUT,
             allowed_codes: tuple[int, ...] = (0,)) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "Never"}
    try:
        res = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True,
                             encoding="utf-8", errors="replace", timeout=timeout, env=env, check=False)
    except FileNotFoundError as exc:
        raise app_contracts.RepositoryUploadError("未找到 Git，请先安装 Git 并重新启动程序") from exc
    except subprocess.TimeoutExpired as exc:
        raise app_contracts.RepositoryUploadError("Git 操作超时，请检查网络或远程仓库连接后重试") from exc
    if res.returncode not in allowed_codes:
        raise app_contracts.RepositoryUploadError(f"{_git_error_detail(res) or 'Git 命令执行失败'}。请检查 Git 登录状态、远程仓库权限以及是否需要先手动拉取远端更新")
    return res


def _repository_context(base_dir: Path) -> tuple[Path, str, str, str]:
    root = Path(_run_git(["rev-parse", "--show-toplevel"], base_dir).stdout.strip()).resolve()
    try:
        data_rel = (base_dir.resolve() / "data").relative_to(root).as_posix()
    except ValueError as exc:
        raise app_contracts.RepositoryUploadError("当前项目的 data 目录不在 Git 仓库内，无法上传") from exc
    remotes = [n.strip() for n in _run_git(["remote"], root).stdout.splitlines() if n.strip()]
    _fail(not remotes, "尚未配置 Git 远程仓库，请先添加 origin")
    remote = "origin" if "origin" in remotes else (remotes[0] if len(remotes) == 1 else "")
    _fail(not remote, "存在多个远程仓库但没有 origin，请先配置 origin")
    branch = _run_git(["branch", "--show-current"], root).stdout.strip()
    _fail(not branch, "当前处于 detached HEAD，请先切换到一个分支")
    return root, remote, branch, data_rel


def _upload_data_to_remote(base_dir: Path = app_config.BASE_DIR, *, user_confirmed: bool = False) -> dict:
    _fail(user_confirmed is not True, "上传用户数据前必须取得用户明确确认")
    with _repository_upload_lock:
        root, remote, branch, data_rel = _repository_context(base_dir)
        tip, branch_ref = _remote_tip(root, remote, branch), f"refs/heads/{branch}"
        initial = _run_git(["rev-parse", branch_ref], root).stdout.strip()
        pending = _check_outgoing_history(root, tip, initial, data_rel)
        changed = False
        with app_state.state_disk_lock, app_defaults.defaults_disk_lock:
            upload_paths = _upload_paths(root, data_rel)
            if upload_paths:
                changed = (
                    _run_git(["diff", "--quiet", "HEAD", "--", *upload_paths], root, allowed_codes=(0, 1)).returncode == 1
                    or bool(_run_git(["ls-files", "--others", "--exclude-standard", "-z", "--", *upload_paths], root).stdout)
                )
            if changed:
                _run_git(["add", "-A", "--", *upload_paths], root)
                _run_git(["commit", "--only", "-m", f"保存预算与行程数据 {dt.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}", "--", *upload_paths], root)
        _fail(_run_git(["branch", "--show-current"], root).stdout.strip() != branch, "上传期间当前分支已切换，请核对本地提交后重试")
        commit_id = _run_git(["rev-parse", branch_ref], root).stdout.strip()
        commit = commit_id[:12]
        try:
            if commit_id != initial:
                pending = _check_outgoing_history(root, tip, commit_id, data_rel)
            _fail(not pending and not upload_paths, "没有可上传的权威用户数据文件")
            _run_git(["push", remote, f"{commit_id}:refs/heads/{branch}"], root, timeout=_GIT_PUSH_TIMEOUT)
        except app_contracts.RepositoryUploadError as exc:
            if changed:
                raise app_contracts.RepositoryUploadError(f"数据已在本地提交为 {commit}，但上传失败：{exc}；修复后可直接再次点击上传") from exc
            raise
        return {
            "uploaded": True, "committed": changed, "remote": remote, "branch": branch, "commit": commit,
            "message": "预算与行程数据已提交并上传" if changed else "预算与行程数据没有新变化，远程仓库已同步",
        }


def api_data_upload(body: app_contracts.DataUploadRequest):
    _fail(getattr(body, "user_confirmed", False) is not True, "上传用户数据前必须取得用户明确确认")
    return _upload_data_to_remote(user_confirmed=True)
