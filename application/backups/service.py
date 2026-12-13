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
BACKUP_DATA_FILES = ("global.json", "months/*.json", "defaults.json")
_BACKUP_ID_RE = re.compile(r"[A-Za-z0-9._+-]{1,200}")
_MONTH_BACKUP_PATH_RE = re.compile(r"data/months/(\d{4}-(?:0[1-9]|1[0-2]))\.json")
_GENERATED_ID_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}-[0-9]{2}\.[0-9]{3}_UTC[+-][0-9]{4}_run-[0-9a-f]{8}")
_SHA64_RE = re.compile(r"[0-9a-fA-F]{64}")
_backup_operation_lock = threading.RLock()
logger = logging.getLogger(__name__)


def _fail(cond: bool, msg: str) -> None:
    if cond:
        raise ValueError(msg)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1048576), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _validated_json_object(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"拒绝备份损坏的 JSON 文件：{path.name}（{exc}）") from exc
    _fail(not isinstance(value, dict), f"拒绝备份顶层不是对象的 JSON 文件：{path.name}")
    return value


def _is_link(path: Path) -> bool:
    try:
        attrs = getattr(path.lstat(), "st_file_attributes", 0)
    except FileNotFoundError:
        return False
    return path.is_symlink() or bool(attrs & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _path_contains_symlink(root: Path, path: Path) -> bool:
    cur = path
    while cur != root:
        if _is_link(cur) or cur.parent == cur:
            return True
        cur = cur.parent
    return _is_link(root)


def _file_stamp(info: os.stat_result) -> list[int]:
    return [info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns]


def _snapshot_name(created_at: dt.datetime, token: str) -> str:
    local = created_at.astimezone()
    return f"{local:%Y-%m-%d_%H-%M-%S}.{local.microsecond // 1000:03d}_UTC{local.strftime('%z') or '+0000'}_run-{token[:8]}"


def _authoritative_data_files() -> list[Path]:
    data_dir, files = app_config.DATA_DIR, []
    if (global_file := data_dir / "global.json").is_file():
        files.append(global_file)
        months_dir = data_dir / "months"
        _fail(_is_link(months_dir), "月份目录不能是链接")
        if months_dir.exists():
            for p in sorted(months_dir.glob("*.json")):
                _fail(_is_link(p) or not p.is_file() or not _MONTH_BACKUP_PATH_RE.fullmatch("data/months/" + p.name),
                      f"月份目录包含未识别文件，请先移出并保留：{p.name}")
                files.append(p)
    elif (legacy := data_dir / "app-state.json").is_file():
        files.append(legacy)
    if (defaults := data_dir / "defaults.json").is_file():
        files.append(defaults)
    return files


def current_data_token() -> str:
    data_dir = app_config.DATA_DIR
    paths = [p for n in ("global.json", "defaults.json", "app-state.json") if (p := data_dir / n).is_file()]
    if (months_dir := data_dir / "months").is_dir():
        paths.extend(p for p in months_dir.glob("*.json") if p.is_file())
    digest = hashlib.sha256()
    for path in sorted(paths, key=lambda p: p.relative_to(data_dir).as_posix()):
        _fail(_path_contains_symlink(data_dir, path), "当前数据包含链接，请先将权威文件放回数据目录")
        rel = path.relative_to(data_dir).as_posix().encode("utf-8")
        payload = path.read_bytes()
        digest.update(len(rel).to_bytes(4, "big") + rel + len(payload).to_bytes(8, "big") + payload)
    return digest.hexdigest()


def _backup_directory(snapshot_id: str) -> Path:
    _fail(not isinstance(snapshot_id, str) or not _BACKUP_ID_RE.fullmatch(snapshot_id), "备份标识无效")
    _fail(_is_link(app_config.BACKUP_DIR), "备份根目录不能是符号链接")
    root = app_config.BACKUP_DIR.resolve()
    raw = root / snapshot_id
    _fail(_is_link(raw), "备份目录不能是符号链接")
    cand = raw.resolve()
    _fail(cand.parent != root or not cand.is_dir(), "所选备份不存在")
    return cand


def _inspect_snapshot(directory: Path, *, verify_payload=False, normalize_document=None,
                      require_stamp=False, verified_restore=None):
    manifest_path, seal = directory / "manifest.json", directory / "manifest.sha256"
    _fail(_is_link(manifest_path), "备份清单不能是符号链接")
    manifest = _validated_json_object(manifest_path)
    _fail(_is_link(seal) or (seal.exists() and not seal.is_file()), "备份清单验真记录不是普通文件")
    if require_stamp or verify_payload:
        digest = _sha256(manifest_path)
        if seal.is_file():
            _fail(seal.read_text(encoding="ascii").strip() != digest, "备份清单与发布时的摘要不一致")
        elif require_stamp and (verified_restore or {}).get("manifestDigest") != digest:
            raise ValueError("旧备份缺少清单发布验真记录，保留原目录")
    entries = manifest.get("files")
    _fail(not isinstance(entries, list), "备份清单缺少 files 数组")
    paths, documents, stamps = [], {}, {}
    for idx, entry in enumerate(entries):
        _fail(not isinstance(entry, dict), f"备份清单 files[{idx}] 必须是对象")
        rel = entry.get("path")
        _fail(not isinstance(rel, str), f"备份清单 files[{idx}].path 必须是字符串")
        _fail(rel not in {"data/global.json", "data/defaults.json", "data/app-state.json"} and not _MONTH_BACKUP_PATH_RE.fullmatch(rel), f"备份包含不受支持的路径：{rel!r}")
        _fail(rel in paths, f"备份清单路径重复：{rel}")
        src = directory.joinpath(*rel.split("/"))
        _fail(_path_contains_symlink(directory, src) or not src.is_file(), f"备份文件缺失或为符号链接：{rel}")
        st = src.stat()
        stamps[rel] = _file_stamp(st)
        _fail(require_stamp and stamps[rel] != (verified_restore or {}).get("files", {}).get(rel, entry.get("verifiedFile")),
              f"备份文件缺少有效的发布验真记录或曾被改动：{rel}")
        exp_bytes, sha = entry.get("bytes"), entry.get("sha256")
        _fail(isinstance(exp_bytes, bool) or not isinstance(exp_bytes, int) or exp_bytes < 0 or st.st_size != exp_bytes, f"备份文件大小与清单不一致：{rel}")
        _fail(not isinstance(sha, str) or not _SHA64_RE.fullmatch(sha), f"备份清单摘要无效：{rel}")
        if verify_payload:
            payload = src.read_bytes()
            _fail(hashlib.sha256(payload).hexdigest() != sha.lower(), f"备份文件摘要不匹配：{rel}")
            try:
                doc = json.loads(payload.decode("utf-8-sig"))
            except (UnicodeError, ValueError) as exc:
                raise ValueError(f"备份文件 JSON 损坏：{rel}") from exc
            _fail(not isinstance(doc, dict), f"备份文件顶层必须是对象：{rel}")
            documents[rel] = doc
        paths.append(rel)

    _fail(_is_link(directory / "data"), "备份 data 目录不能是符号链接")
    expected = {"manifest.json", "data", *paths}
    if seal.is_file():
        expected.add("manifest.sha256")
    if any(p.startswith("data/months/") for p in paths):
        expected.add("data/months")
    for entry in directory.rglob("*"):
        _fail(_is_link(entry) or entry.relative_to(directory).as_posix() not in expected, "备份数据目录与清单不一致，含未知文件或链接")

    v2_ok = all(p in {"data/global.json", "data/defaults.json"} or _MONTH_BACKUP_PATH_RE.fullmatch(p) for p in paths)
    is_v2 = manifest.get("formatVersion") == BACKUP_FORMAT_VERSION and manifest.get("immutable") is True and "data/global.json" in paths and v2_ok
    is_v1 = manifest.get("formatVersion") in (1, BACKUP_FORMAT_VERSION) and manifest.get("immutable") is True and "data/app-state.json" in paths and set(paths) <= {"data/app-state.json", "data/defaults.json"}
    kind, restorable, err = (
        ("v2", True, None) if is_v2 else
        ("legacy-v1", False, "旧版 v1 快照须使用对应旧版本在隔离目录中人工回滚") if is_v1 else
        ("unsupported", False, "快照格式不受当前整库恢复流程支持")
    )
    if is_v2 and normalize_document is not None:
        documents = {p: normalize_document(p, raw) for p, raw in documents.items()}
    info = {
        "id": directory.name, "createdAt": manifest.get("createdAt"), "reason": manifest.get("reason"),
        "fileCount": len(paths), "monthCount": sum(1 for p in paths if _MONTH_BACKUP_PATH_RE.fullmatch(p)),
        "kind": kind, "restorable": restorable, "verification": "restore-time" if restorable else "manifest-only", "error": err,
    }
    return info, manifest, documents, stamps


def _error_entry(name: str, kind: str, error: str) -> dict:
    return {"id": name, "createdAt": None, "reason": None, "fileCount": 0, "monthCount": 0,
            "kind": kind, "restorable": False, "verification": "manifest-only", "error": error}


def _utc_sort_key(entry: dict) -> tuple[float, str]:
    raw = entry.get("createdAt")
    if isinstance(raw, str):
        try:
            return dt.datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp(), entry["id"]
        except ValueError:
            pass
    return float("-inf"), entry["id"]


def list_data_backups() -> dict:
    entries, root = [], app_config.BACKUP_DIR
    _fail(_is_link(root), "备份根目录不能是符号链接")
    if root.is_dir():
        for d in sorted((p for p in root.iterdir() if (p.is_dir() or p.is_symlink()) and not p.name.startswith(".")), reverse=True):
            if _is_link(d):
                entries.append(_error_entry(d.name, "symbolic-link", "符号链接不属于受管备份，已拒绝读取"))
                continue
            try:
                entries.append(_inspect_snapshot(d)[0])
            except (OSError, ValueError) as exc:
                entries.append(_error_entry(d.name, "damaged-manifest", str(exc)))
    entries.sort(key=_utc_sort_key, reverse=True)
    latest = next((e["id"] for e in entries if e.get("restorable")), None)
    return {
        "backups": entries, "currentToken": current_data_token(),
        "retention": {"targetCount": 1, "actualCount": len(entries), "latestId": latest,
                      "cleanupPending": bool(latest and any(e["id"] != latest for e in entries))},
    }


def load_restore_snapshot(snapshot_id: str, *, normalize_document) -> dict:
    directory = _backup_directory(snapshot_id)
    info, manifest, documents, stamps = _inspect_snapshot(directory, verify_payload=True, normalize_document=normalize_document)
    _fail(not info["restorable"], "所选备份不含可恢复的完整 v2 状态")
    return {"id": snapshot_id, "manifest": manifest, "documents": documents,
            "verification": {"manifestDigest": _sha256(directory / "manifest.json"), "files": stamps}}


def checkpoint_is_verified(path: Path) -> bool:
    try:
        directory = _backup_directory(path.name)
        return path.absolute() == directory and bool(_GENERATED_ID_RE.fullmatch(path.name)) and _inspect_snapshot(directory, require_stamp=True)[0]["restorable"]
    except (OSError, ValueError):
        return False


def enforce_backup_retention(*, latest_snapshot: Path, protected_snapshot_ids=(), verified_restore=None) -> dict:
    with _backup_operation_lock:
        _fail(_is_link(app_config.BACKUP_DIR), "备份根目录不能是符号链接")
        root, latest_raw = app_config.BACKUP_DIR.resolve(), Path(latest_snapshot)
        _fail(_is_link(latest_raw), "最新备份不能是符号链接")
        latest = latest_raw.resolve()
        _fail(latest.parent != root or not latest.is_dir(), "最新备份不在受管备份目录中")
        _fail(not _inspect_snapshot(latest, require_stamp=True)[0]["restorable"], "最新快照缺少可恢复的 v2 状态")
        protected = set()
        for val in protected_snapshot_ids or ():
            name = Path(val).name
            _fail(not _BACKUP_ID_RE.fullmatch(name), f"受保护备份标识无效：{name!r}")
            protected.add(name)
        keep, removed, skipped, errors = {latest.name, *protected}, [], [], []
        if root.is_dir():
            for d in sorted((p for p in root.iterdir() if p.is_dir() and not p.name.startswith(".") and p.name not in keep), reverse=True):
                if _is_link(d):
                    skipped.append({"id": d.name, "reason": "symbolic-link"})
                elif not _GENERATED_ID_RE.fullmatch(d.name):
                    skipped.append({"id": d.name, "reason": "unrecognized-name"})
                else:
                    try:
                        info = _inspect_snapshot(d, require_stamp=True, verified_restore=(verified_restore or {}).get(d.name))[0]
                    except (OSError, ValueError) as exc:
                        skipped.append({"id": d.name, "reason": "damaged-or-unknown", "error": str(exc)})
                        continue
                    if info["kind"] not in {"v2", "legacy-v1"}:
                        skipped.append({"id": d.name, "reason": info["kind"]})
                    elif (resolved := d.resolve()).parent != root or resolved != d.absolute():
                        skipped.append({"id": d.name, "reason": "outside-backup-root"})
                    else:
                        try:
                            shutil.rmtree(resolved)
                            removed.append(d.name)
                        except OSError as exc:
                            errors.append({"id": d.name, "error": str(exc)})
        remaining = [p.name for p in root.iterdir() if p.is_dir() and not p.name.startswith(".") and p.name not in keep] if root.is_dir() else []
        return {"latestId": latest.name, "targetCount": 1, "removed": removed, "protected": sorted(protected),
                "skipped": skipped, "errors": errors, "cleanupPending": bool(remaining)}


def create_data_backup(*, reason: str = "server-stopped", now: dt.datetime | None = None,
                       state_lock, defaults_lock, normalize_document,
                       legacy_v1_only: bool = False, retention: str = "latest") -> Path | None:
    _fail(retention not in {"latest", "defer"}, "备份保留模式必须是 latest 或 defer")
    _fail(legacy_v1_only and retention != "defer", "v1 迁移快照必须延迟清理，直到迁移事务提交")
    with state_lock, defaults_lock, _backup_operation_lock:
        created_at = (now or dt.datetime.now().astimezone()).astimezone()
        root = app_config.BACKUP_DIR
        _fail(_is_link(root), "备份根目录不能是符号链接")
        root.mkdir(parents=True, exist_ok=True)
        token = uuid.uuid4().hex
        while (final := root / _snapshot_name(created_at, token)).exists():
            token = uuid.uuid4().hex
        pending = root / f".pending-{token}"
        try:
            if legacy_v1_only:
                legacy = app_config.DATA_DIR / "app-state.json"
                _fail(not legacy.is_file(), "迁移续跑缺少 data/app-state.json，无法建立 v1 快照")
                sources = [legacy] + ([p] if (p := app_config.DATA_DIR / "defaults.json").is_file() else [])
            else:
                sources = _authoritative_data_files()
            rel_names = {s.relative_to(app_config.DATA_DIR).as_posix() for s in sources}
            has_v2, has_v1 = "global.json" in rel_names, "app-state.json" in rel_names
            if not has_v2 and not has_v1:
                md = app_config.DATA_DIR / "months"
                _fail(_is_link(md) or (md.is_dir() and any(md.glob("*.json"))), "月份仍存在但缺少 global.json，无法创建完整备份")
                return None
            _fail(retention == "latest" and not has_v2, "旧版 v1 状态只能作为迁移事务快照，不能替换最新 v2 备份")
            pending.mkdir(parents=False, exist_ok=False)
            data_copy = pending / "data"
            data_copy.mkdir()
            files = []
            for src in sources:
                _fail(_path_contains_symlink(app_config.DATA_DIR, src), f"拒绝备份通过链接访问的文件：{src.name}")
                rel = src.relative_to(app_config.DATA_DIR)
                dst = data_copy / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
                doc, st = _validated_json_object(dst), dst.stat()
                files.append({
                    "path": f"data/{rel.as_posix()}", "bytes": st.st_size, "verifiedFile": _file_stamp(st),
                    "sha256": _sha256(dst), "jsonObject": True, "schemaVersion": doc.get("schemaVersion", doc.get("version")),
                })
            manifest = {
                "formatVersion": BACKUP_FORMAT_VERSION, "createdAt": created_at.isoformat(timespec="milliseconds"),
                "reason": str(reason)[:120], "immutable": True, "calculationInput": False,
                "files": files, "excluded": ["data/rates/", "data/legacy/"],
            }
            atomic_write_text(pending / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
            info = _inspect_snapshot(pending, verify_payload=True, normalize_document=normalize_document)[0]
            _fail(has_v2 and not info["restorable"], "新备份不含可恢复的完整 v2 状态")
            atomic_write_text(pending / "manifest.sha256", _sha256(pending / "manifest.json") + "\n")
            pending.rename(final)
            if retention == "latest":
                cleanup = enforce_backup_retention(latest_snapshot=final)
                if cleanup["cleanupPending"]:
                    logger.warning("最新备份已发布，但旧备份仍待清理：%s", cleanup)
            return final
        except Exception:
            if pending.exists():
                shutil.rmtree(pending)
            raise
