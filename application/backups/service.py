"""发布可恢复的用户数据快照，并在事务提交后只保留最新完整版本。"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import shutil
import stat
import threading
import uuid

from application import config as app_config
from core.storage import atomic_write_text


BACKUP_FORMAT_VERSION = 2
# 公开常量只描述权威数据类别；实际文件集合由 _authoritative_data_files
# 在同一把状态锁内解析，月份实体可以动态增减。
BACKUP_DATA_FILES = ("global.json", "months/*.json", "defaults.json")
_BACKUP_ID_RE = re.compile(r"[A-Za-z0-9._+-]{1,200}")
_MONTH_BACKUP_PATH_RE = re.compile(r"data/months/(\d{4}-(?:0[1-9]|1[0-2]))\.json")
_GENERATED_ID_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}-[0-9]{2}\.[0-9]{3}_UTC[+-][0-9]{4}_run-[0-9a-f]{8}")
_backup_operation_lock = threading.RLock()
logger = logging.getLogger(__name__)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _validated_json_object(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"拒绝备份损坏的 JSON 文件：{path.name}（{exc}）") from exc
    if not isinstance(value, dict):
        raise ValueError(f"拒绝备份顶层不是对象的 JSON 文件：{path.name}")
    return value


def _snapshot_name(created_at: dt.datetime, token: str) -> str:
    local = created_at.astimezone()
    milliseconds = local.microsecond // 1000
    offset = local.strftime("%z") or "+0000"
    return (
        f"{local:%Y-%m-%d_%H-%M-%S}.{milliseconds:03d}_"
        f"UTC{offset}_run-{token[:8]}"
    )


def _authoritative_data_files() -> list[Path]:
    """返回当前存储代际的权威 JSON；从不包含缓存或本机 legacy 归档。"""
    data_dir = app_config.DATA_DIR
    global_file = data_dir / "global.json"
    files: list[Path] = []
    if global_file.is_file():
        files.append(global_file)
        months_dir = data_dir / "months"
        if _is_link(months_dir):
            raise ValueError("月份目录不能是链接")
        if months_dir.exists():
            for path in sorted(months_dir.glob("*.json")):
                if (_is_link(path) or not path.is_file()
                        or not _MONTH_BACKUP_PATH_RE.fullmatch("data/months/" + path.name)):
                    raise ValueError(f"月份目录包含未识别文件，请先移出并保留：{path.name}")
                files.append(path)
    else:
        # 只供尚未迁移的启动前备份使用；v2 运行时不读取该文件。
        legacy_state = data_dir / "app-state.json"
        if legacy_state.is_file():
            files.append(legacy_state)
    defaults = data_dir / "defaults.json"
    if defaults.is_file():
        files.append(defaults)
    return files


def _current_authoritative_paths() -> list[Path]:
    """为恢复 CAS 计算当前原始字节集合，损坏/未完成的存储也必须可参与。"""
    data_dir = app_config.DATA_DIR
    candidates: list[Path] = []
    for name in ("global.json", "defaults.json", "app-state.json"):
        path = data_dir / name
        if path.is_file():
            candidates.append(path)
    months_dir = data_dir / "months"
    if months_dir.is_dir():
        candidates.extend(sorted(path for path in months_dir.glob("*.json") if path.is_file()))
    return sorted(candidates, key=lambda path: path.relative_to(data_dir).as_posix())


def current_data_token() -> str:
    """返回覆盖损坏文件原始字节的存储令牌，用于显式恢复的乐观并发保护。"""
    digest = hashlib.sha256()
    for path in _current_authoritative_paths():
        if _path_contains_symlink(app_config.DATA_DIR, path):
            raise ValueError("当前数据包含链接，请先将权威文件放回数据目录")
        relative = path.relative_to(app_config.DATA_DIR).as_posix().encode("utf-8")
        payload = path.read_bytes()
        digest.update(len(relative).to_bytes(4, "big"))
        digest.update(relative)
        digest.update(len(payload).to_bytes(8, "big"))
        digest.update(payload)
    return digest.hexdigest()


def _backup_directory(snapshot_id: str) -> Path:
    if not isinstance(snapshot_id, str) or not _BACKUP_ID_RE.fullmatch(snapshot_id):
        raise ValueError("备份标识无效")
    if _is_link(app_config.BACKUP_DIR):
        raise ValueError("备份根目录不能是符号链接")
    root = app_config.BACKUP_DIR.resolve()
    raw_candidate = root / snapshot_id
    if _is_link(raw_candidate):
        raise ValueError("备份目录不能是符号链接")
    candidate = raw_candidate.resolve()
    if candidate.parent != root or not candidate.is_dir():
        raise ValueError("所选备份不存在")
    return candidate


def _is_link(path: Path) -> bool:
    # Windows 目录联接也会重定向到其它目录。
    try:
        attributes = getattr(path.lstat(), "st_file_attributes", 0)
    except FileNotFoundError:
        return False
    return path.is_symlink() or bool(attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _path_contains_symlink(root: Path, path: Path) -> bool:
    """检查 root 之下从目标到根的任一组件是否为链接，不跟随链接读取。"""
    current = path
    while current != root:
        if _is_link(current):
            return True
        parent = current.parent
        if parent == current:
            return True
        current = parent
    return _is_link(root)


def _file_stamp(info: os.stat_result) -> list[int]:
    return [info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns]


def _inspect_snapshot(directory: Path, *, verify_payload=False, normalize_document=None,
                      require_stamp=False, verified_restore=None):
    """已发布的历史文件只在确认恢复时打开，清理使用完整发布验真留下的文件标识。"""
    manifest_path = directory / "manifest.json"
    if _is_link(manifest_path):
        raise ValueError("备份清单不能是符号链接")
    manifest = _validated_json_object(manifest_path)
    seal = directory / "manifest.sha256"
    if _is_link(seal) or (seal.exists() and not seal.is_file()):
        raise ValueError("备份清单验真记录不是普通文件")
    if require_stamp or verify_payload:
        digest = _sha256(manifest_path)
        if seal.is_file():
            if seal.read_text(encoding="ascii").strip() != digest:
                raise ValueError("备份清单与发布时的摘要不一致")
        elif require_stamp and (verified_restore or {}).get("manifestDigest") != digest:
            raise ValueError("旧备份缺少清单发布验真记录，保留原目录")
    entries = manifest.get("files")
    if not isinstance(entries, list):
        raise ValueError("备份清单缺少 files 数组")
    paths: list[str] = []
    documents = {}
    stamps = {}
    for index, entry in enumerate(entries):
        if not isinstance(entry, dict):
            raise ValueError(f"备份清单 files[{index}] 必须是对象")
        relative = entry.get("path")
        if not isinstance(relative, str):
            raise ValueError(f"备份清单 files[{index}].path 必须是字符串")
        is_v2_path = relative in {"data/global.json", "data/defaults.json"} \
            or _MONTH_BACKUP_PATH_RE.fullmatch(relative)
        is_v1_path = relative in {"data/app-state.json", "data/defaults.json"}
        if not is_v2_path and not is_v1_path:
            raise ValueError(f"备份包含不受支持的路径：{relative!r}")
        if relative in paths:
            raise ValueError(f"备份清单路径重复：{relative}")
        source = directory.joinpath(*relative.split("/"))
        if _path_contains_symlink(directory, source) or not source.is_file():
            raise ValueError(f"备份文件缺失或为符号链接：{relative}")
        file_stat = source.stat()
        stamps[relative] = _file_stamp(file_stat)
        if require_stamp:
            expected = (verified_restore or {}).get("files", {}).get(relative, entry.get("verifiedFile"))
            if stamps[relative] != expected:
                raise ValueError(f"备份文件缺少有效的发布验真记录或曾被改动：{relative}")
        expected_bytes = entry.get("bytes")
        if isinstance(expected_bytes, bool) or not isinstance(expected_bytes, int) \
                or expected_bytes < 0 or file_stat.st_size != expected_bytes:
            raise ValueError(f"备份文件大小与清单不一致：{relative}")
        digest = entry.get("sha256")
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", digest):
            raise ValueError(f"备份清单摘要无效：{relative}")
        if verify_payload:
            payload = source.read_bytes()
            if hashlib.sha256(payload).hexdigest() != digest.lower():
                raise ValueError(f"备份文件摘要不匹配：{relative}")
            try:
                document = json.loads(payload.decode("utf-8-sig"))
            except (UnicodeError, ValueError) as exc:
                raise ValueError(f"备份文件 JSON 损坏：{relative}") from exc
            if not isinstance(document, dict):
                raise ValueError(f"备份文件顶层必须是对象：{relative}")
            documents[relative] = document
        paths.append(relative)

    data_directory = directory / "data"
    if _is_link(data_directory):
        raise ValueError("备份 data 目录不能是符号链接")
    expected_entries = {"manifest.json", "data", *paths}
    if seal.is_file():
        expected_entries.add("manifest.sha256")
    if any(path.startswith("data/months/") for path in paths):
        expected_entries.add("data/months")
    # 清理只接管清单内的文件及其父目录，同目录中的未知内容须原样保留。
    for entry in directory.rglob("*"):
        if _is_link(entry) or entry.relative_to(directory).as_posix() not in expected_entries:
            raise ValueError("备份数据目录与清单不一致，含未知文件或链接")

    v2_paths = all(
        path in {"data/global.json", "data/defaults.json"}
        or _MONTH_BACKUP_PATH_RE.fullmatch(path)
        for path in paths
    )
    is_v2 = (
        manifest.get("formatVersion") == BACKUP_FORMAT_VERSION
        and manifest.get("immutable") is True
        and "data/global.json" in paths
        and v2_paths
    )
    is_v1 = (
        manifest.get("formatVersion") in (1, BACKUP_FORMAT_VERSION)
        and manifest.get("immutable") is True
        and "data/app-state.json" in paths
        and set(paths) <= {"data/app-state.json", "data/defaults.json"}
    )
    if is_v2:
        kind = "v2"
        restorable = True
        error = None
    elif is_v1:
        kind = "legacy-v1"
        restorable = False
        error = "旧版 v1 快照须使用对应旧版本在隔离目录中人工回滚"
    else:
        kind = "unsupported"
        restorable = False
        error = "快照格式不受当前整库恢复流程支持"
    if is_v2 and normalize_document is not None:
        documents = {path: normalize_document(path, raw) for path, raw in documents.items()}
    return {
        "id": directory.name,
        "createdAt": manifest.get("createdAt"),
        "reason": manifest.get("reason"),
        "fileCount": len(paths),
        "monthCount": sum(1 for path in paths if _MONTH_BACKUP_PATH_RE.fullmatch(path)),
        "kind": kind,
        "restorable": restorable,
        "verification": "restore-time" if restorable else "manifest-only",
        "error": error,
    }, manifest, documents, stamps


def list_data_backups() -> dict:
    """只读清单列出备份；payload 仅在用户明确恢复后读取和验真。"""
    entries = []
    root = app_config.BACKUP_DIR
    if _is_link(root):
        raise ValueError("备份根目录不能是符号链接")
    if root.is_dir():
        for directory in sorted(
                (path for path in root.iterdir() if path.is_dir() or path.is_symlink()),
                reverse=True):
            if directory.name.startswith("."):
                continue
            if _is_link(directory):
                entries.append({
                    "id": directory.name,
                    "createdAt": None,
                    "reason": None,
                    "fileCount": 0,
                    "monthCount": 0,
                    "kind": "symbolic-link",
                    "restorable": False,
                    "verification": "manifest-only",
                    "error": "符号链接不属于受管备份，已拒绝读取",
                })
                continue
            try:
                info, _, _, _ = _inspect_snapshot(directory)
                entries.append(info)
            except (OSError, ValueError) as exc:
                entries.append({
                    "id": directory.name,
                    "createdAt": None,
                    "reason": None,
                    "fileCount": 0,
                    "monthCount": 0,
                    "kind": "damaged-manifest",
                    "restorable": False,
                    "verification": "manifest-only",
                    "error": str(exc),
                })
    visible_ids = [entry["id"] for entry in entries]
    latest = next((entry["id"] for entry in entries if entry.get("restorable")), None)
    return {
        "backups": entries,
        "currentToken": current_data_token(),
        "retention": {
            "targetCount": 1,
            "actualCount": len(entries),
            "latestId": latest,
            "cleanupPending": bool(latest and any(item != latest for item in visible_ids)),
        },
    }


def load_restore_snapshot(snapshot_id: str, *, normalize_document) -> dict:
    directory = _backup_directory(snapshot_id)
    info, manifest, documents, stamps = _inspect_snapshot(
        directory, verify_payload=True, normalize_document=normalize_document,
    )
    if not info["restorable"]:
        raise ValueError("所选备份不含可恢复的完整 v2 状态")
    return {"id": snapshot_id, "manifest": manifest, "documents": documents,
            "verification": {"manifestDigest": _sha256(directory / "manifest.json"), "files": stamps}}


def checkpoint_is_verified(path: Path) -> bool:
    """检查受管快照的发布记录，仅访问清单和文件元数据。"""
    try:
        directory = _backup_directory(path.name)
        if path.absolute() != directory or not _GENERATED_ID_RE.fullmatch(path.name):
            return False
        info, _, _, _ = _inspect_snapshot(directory, require_stamp=True)
        return info["restorable"]
    except (OSError, ValueError):
        return False


def enforce_backup_retention(*, latest_snapshot: Path, protected_snapshot_ids=(), verified_restore=None) -> dict:
    """验证最新 v2 快照后删除其它已识别快照；未知或损坏目录保持原样。"""
    with _backup_operation_lock:
        if _is_link(app_config.BACKUP_DIR):
            raise ValueError("备份根目录不能是符号链接")
        root = app_config.BACKUP_DIR.resolve()
        latest_raw = Path(latest_snapshot)
        if _is_link(latest_raw):
            raise ValueError("最新备份不能是符号链接")
        latest = latest_raw.resolve()
        if latest.parent != root or not latest.is_dir():
            raise ValueError("最新备份不在受管备份目录中")
        info, _, _, _ = _inspect_snapshot(latest, require_stamp=True)
        if not info["restorable"]:
            raise ValueError("最新快照缺少可恢复的 v2 状态")

        protected = set()
        for value in protected_snapshot_ids or ():
            name = Path(value).name
            if not _BACKUP_ID_RE.fullmatch(name):
                raise ValueError(f"受保护备份标识无效：{name!r}")
            protected.add(name)
        keep = {latest.name, *protected}
        removed: list[str] = []
        skipped: list[dict] = []
        errors: list[dict] = []

        if root.is_dir():
            directories = sorted(
                (path for path in root.iterdir() if path.is_dir() and not path.name.startswith(".")),
                reverse=True,
            )
            for directory in directories:
                if directory.name in keep:
                    continue
                if _is_link(directory):
                    skipped.append({"id": directory.name, "reason": "symbolic-link"})
                    continue
                if not _GENERATED_ID_RE.fullmatch(directory.name):
                    skipped.append({"id": directory.name, "reason": "unrecognized-name"})
                    continue
                try:
                    info, _, _, _ = _inspect_snapshot(
                        directory, require_stamp=True,
                        verified_restore=(verified_restore or {}).get(directory.name),
                    )
                except (OSError, ValueError) as exc:
                    skipped.append({
                        "id": directory.name,
                        "reason": "damaged-or-unknown",
                        "error": str(exc),
                    })
                    continue
                if info["kind"] not in {"v2", "legacy-v1"}:
                    skipped.append({"id": directory.name, "reason": info["kind"]})
                    continue
                resolved = directory.resolve()
                if resolved.parent != root or resolved != directory.absolute():
                    skipped.append({"id": directory.name, "reason": "outside-backup-root"})
                    continue
                try:
                    shutil.rmtree(resolved)
                    removed.append(directory.name)
                except OSError as exc:
                    errors.append({"id": directory.name, "error": str(exc)})

        remaining = []
        if root.is_dir():
            remaining = sorted(
                path.name for path in root.iterdir()
                if path.is_dir() and not path.name.startswith(".") and path.name not in keep
            )
        return {
            "latestId": latest.name,
            "targetCount": 1,
            "removed": removed,
            "protected": sorted(protected),
            "skipped": skipped,
            "errors": errors,
            "cleanupPending": bool(remaining),
        }


def create_data_backup(*, reason: str = "server-stopped", now: dt.datetime | None = None,
                       state_lock, defaults_lock, normalize_document,
                       legacy_v1_only: bool = False,
                       retention: str = "latest") -> Path | None:
    """建立经校验的快照；稳定状态自动收敛为最新一份完整 v2 备份。

    备份只包含不可重建的用户状态和默认配置。``legacy_v1_only`` 仅供
    v2 已发布但 v1 尚未归档的迁移续跑使用，强制保存 v1+defaults。
    汇率缓存不属于权威用户数据，因而不复制。调用方可把
    ``DATA_DIR`` / ``BACKUP_DIR`` 指向临时目录测试。迁移与恢复事务必须用
    ``retention="defer"``，并在提交后调用 :func:`enforce_backup_retention`。
    没有 ``global.json`` 或 v1 状态时返回 ``None``，避免清空后用仅含默认值
    的不完整快照替换清空前的完整恢复点。
    """
    if retention not in {"latest", "defer"}:
        raise ValueError("备份保留模式必须是 latest 或 defer")
    if legacy_v1_only and retention != "defer":
        raise ValueError("v1 迁移快照必须延迟清理，直到迁移事务提交")

    # 全部生产调用使用可重入的状态/默认锁。统一顺序为状态 -> 默认 -> 备份，
    # 避免恢复/迁移已持有状态锁时与普通退出备份形成锁反转。
    with state_lock, defaults_lock, _backup_operation_lock:
        created_at = (now or dt.datetime.now().astimezone()).astimezone()
        backup_root = app_config.BACKUP_DIR
        if _is_link(backup_root):
            raise ValueError("备份根目录不能是符号链接")
        backup_root.mkdir(parents=True, exist_ok=True)

        token = uuid.uuid4().hex
        final = backup_root / _snapshot_name(created_at, token)
        while final.exists():
            token = uuid.uuid4().hex
            final = backup_root / _snapshot_name(created_at, token)
        pending = backup_root / f".pending-{token}"

        try:
            files = []
            # 外层已按状态 -> 默认 -> 备份顺序持锁；复制、发布和清理期间
            # 权威文件不能被替换，较旧捕获也不能在较新捕获之后发布。
            if legacy_v1_only:
                legacy_state = app_config.DATA_DIR / "app-state.json"
                if not legacy_state.is_file():
                    raise ValueError("迁移续跑缺少 data/app-state.json，无法建立 v1 快照")
                sources = [legacy_state]
                legacy_defaults = app_config.DATA_DIR / "defaults.json"
                if legacy_defaults.is_file():
                    sources.append(legacy_defaults)
            else:
                sources = _authoritative_data_files()
            relative_names = {
                source.relative_to(app_config.DATA_DIR).as_posix() for source in sources
            }
            has_v2 = "global.json" in relative_names
            has_v1 = "app-state.json" in relative_names
            if not has_v2 and not has_v1:
                months_dir = app_config.DATA_DIR / "months"
                if _is_link(months_dir) or (months_dir.is_dir() and any(months_dir.glob("*.json"))):
                    raise ValueError("月份仍存在但缺少 global.json，无法创建完整备份")
                return None
            if retention == "latest" and not has_v2:
                raise ValueError("旧版 v1 状态只能作为迁移事务快照，不能替换最新 v2 备份")

            pending.mkdir(parents=False, exist_ok=False)
            data_copy = pending / "data"
            data_copy.mkdir()
            for source in sources:
                if _path_contains_symlink(app_config.DATA_DIR, source):
                    raise ValueError(f"拒绝备份通过链接访问的文件：{source.name}")
                relative = source.relative_to(app_config.DATA_DIR)
                target = data_copy / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, target)
                document = _validated_json_object(target)
                files.append({
                    "path": f"data/{relative.as_posix()}",
                    "bytes": target.stat().st_size,
                    "verifiedFile": _file_stamp(target.stat()),
                    "sha256": _sha256(target),
                    "jsonObject": True,
                    "schemaVersion": document.get("schemaVersion", document.get("version")),
                })

            manifest = {
                "formatVersion": BACKUP_FORMAT_VERSION,
                "createdAt": created_at.isoformat(timespec="milliseconds"),
                "reason": str(reason)[:120],
                "immutable": True,
                "calculationInput": False,
                "files": files,
                "excluded": ["data/rates/", "data/legacy/"],
            }
            atomic_write_text(
                pending / "manifest.json",
                json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            )
            info, _, _, _ = _inspect_snapshot(
                pending, verify_payload=True, normalize_document=normalize_document,
            )
            if has_v2 and not info["restorable"]:
                raise ValueError("新备份不含可恢复的完整 v2 状态")
            atomic_write_text(pending / "manifest.sha256", _sha256(pending / "manifest.json") + "\n")
            pending.rename(final)
            if retention == "latest":
                cleanup = enforce_backup_retention(latest_snapshot=final)
                if cleanup["cleanupPending"]:
                    logger.warning("最新备份已发布，但旧备份仍待清理：%s", cleanup)
            return final
        except Exception:
            # 只清理本次尚未发布的临时目录；已发布快照永远不会被此分支回退。
            if pending.exists():
                shutil.rmtree(pending)
            raise
