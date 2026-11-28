"""Publish restorable snapshots and keep the latest complete backup after transactions commit."""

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
# Public constants define authoritative data categories. Resolve the actual
# file set under the state lock because month entities can be added or removed.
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
        raise ValueError(f"Cannot back up corrupt JSON in {path.name} ({exc})") from exc
    if not isinstance(value, dict):
        raise ValueError(f"The JSON file {path.name} must contain a top-level object to be backed up")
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
    """Return authoritative JSON files for the current storage version, excluding caches and local legacy archives."""
    data_dir = app_config.DATA_DIR
    global_file = data_dir / "global.json"
    files: list[Path] = []
    if global_file.is_file():
        files.append(global_file)
        months_dir = data_dir / "months"
        if _is_link(months_dir):
            raise ValueError("The months directory must be a regular directory")
        if months_dir.exists():
            for path in sorted(months_dir.glob("*.json")):
                if (_is_link(path) or not path.is_file()
                        or not _MONTH_BACKUP_PATH_RE.fullmatch("data/months/" + path.name)):
                    raise ValueError(f"The months directory contains an unrecognized file ({path.name}). Move it elsewhere and keep it.")
                files.append(path)
    else:
        # Include v1 only for a pre-migration startup backup. v2 runtime ignores that file.
        legacy_state = data_dir / "app-state.json"
        if legacy_state.is_file():
            files.append(legacy_state)
    defaults = data_dir / "defaults.json"
    if defaults.is_file():
        files.append(defaults)
    return files


def _current_authoritative_paths() -> list[Path]:
    """Gather current raw bytes for restore concurrency checks, including corrupt or incomplete storage."""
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
    """Return a token over the current raw bytes to detect concurrent changes before an explicit restore."""
    digest = hashlib.sha256()
    for path in _current_authoritative_paths():
        if _path_contains_symlink(app_config.DATA_DIR, path):
            raise ValueError("The current state contains links. Move the authoritative files back into the data directory.")
        relative = path.relative_to(app_config.DATA_DIR).as_posix().encode("utf-8")
        payload = path.read_bytes()
        digest.update(len(relative).to_bytes(4, "big"))
        digest.update(relative)
        digest.update(len(payload).to_bytes(8, "big"))
        digest.update(payload)
    return digest.hexdigest()


def _backup_directory(snapshot_id: str) -> Path:
    if not isinstance(snapshot_id, str) or not _BACKUP_ID_RE.fullmatch(snapshot_id):
        raise ValueError("Invalid backup identifier")
    if _is_link(app_config.BACKUP_DIR):
        raise ValueError("The backup root cannot be a symbolic link")
    root = app_config.BACKUP_DIR.resolve()
    raw_candidate = root / snapshot_id
    if _is_link(raw_candidate):
        raise ValueError("The backup directory cannot be a symbolic link")
    candidate = raw_candidate.resolve()
    if candidate.parent != root or not candidate.is_dir():
        raise ValueError("The selected backup does not exist")
    return candidate


def _is_link(path: Path) -> bool:
    # Windows directory junctions also redirect to different directories.
    try:
        attributes = getattr(path.lstat(), "st_file_attributes", 0)
    except FileNotFoundError:
        return False
    return path.is_symlink() or bool(attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _path_contains_symlink(root: Path, path: Path) -> bool:
    """Check for links between the target and root without following them."""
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
    """Read historical payloads on confirmed restore. Cleanup uses recorded file identities from publication."""
    manifest_path = directory / "manifest.json"
    if _is_link(manifest_path):
        raise ValueError("The backup manifest cannot be a symbolic link")
    manifest = _validated_json_object(manifest_path)
    seal = directory / "manifest.sha256"
    if _is_link(seal) or (seal.exists() and not seal.is_file()):
        raise ValueError("The backup manifest verification record must be a regular file")
    if require_stamp or verify_payload:
        digest = _sha256(manifest_path)
        if seal.is_file():
            if seal.read_text(encoding="ascii").strip() != digest:
                raise ValueError("The backup manifest does not match the digest recorded at publication")
        elif require_stamp and (verified_restore or {}).get("manifestDigest") != digest:
            raise ValueError("The older backup lacks a manifest publication record. Keep the original directory.")
    entries = manifest.get("files")
    if not isinstance(entries, list):
        raise ValueError("The backup manifest is missing the files array")
    paths: list[str] = []
    documents = {}
    stamps = {}
    for index, entry in enumerate(entries):
        if not isinstance(entry, dict):
            raise ValueError(f"Backup manifest files[{index}] must be an object")
        relative = entry.get("path")
        if not isinstance(relative, str):
            raise ValueError(f"Backup manifest files[{index}].path must be a string")
        is_v2_path = relative in {"data/global.json", "data/defaults.json"} \
            or _MONTH_BACKUP_PATH_RE.fullmatch(relative)
        is_v1_path = relative in {"data/app-state.json", "data/defaults.json"}
        if not is_v2_path and not is_v1_path:
            raise ValueError(f"The backup contains an unsupported path ({relative!r})")
        if relative in paths:
            raise ValueError(f"The backup manifest contains a duplicate path ({relative})")
        source = directory.joinpath(*relative.split("/"))
        if _path_contains_symlink(directory, source) or not source.is_file():
            raise ValueError(f"Backup file {relative} is missing or a symbolic link")
        file_stat = source.stat()
        stamps[relative] = _file_stamp(file_stat)
        if require_stamp:
            expected = (verified_restore or {}).get("files", {}).get(relative, entry.get("verifiedFile"))
            if stamps[relative] != expected:
                raise ValueError(f"Backup file {relative} lacks a valid publication record or was modified")
        expected_bytes = entry.get("bytes")
        if isinstance(expected_bytes, bool) or not isinstance(expected_bytes, int) \
                or expected_bytes < 0 or file_stat.st_size != expected_bytes:
            raise ValueError(f"Backup file {relative} differs in size from the manifest")
        digest = entry.get("sha256")
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", digest):
            raise ValueError(f"The backup manifest has an invalid digest for {relative}")
        if verify_payload:
            payload = source.read_bytes()
            if hashlib.sha256(payload).hexdigest() != digest.lower():
                raise ValueError(f"The digest for backup file {relative} does not match")
            try:
                document = json.loads(payload.decode("utf-8-sig"))
            except (UnicodeError, ValueError) as exc:
                raise ValueError(f"Backup file {relative} contains corrupt JSON") from exc
            if not isinstance(document, dict):
                raise ValueError(f"Backup file {relative} must contain a top-level object")
            documents[relative] = document
        paths.append(relative)

    data_directory = directory / "data"
    if _is_link(data_directory):
        raise ValueError("The backup data directory cannot be a symbolic link")
    expected_entries = {"manifest.json", "data", *paths}
    if seal.is_file():
        expected_entries.add("manifest.sha256")
    if any(path.startswith("data/months/") for path in paths):
        expected_entries.add("data/months")
    # Clean up only manifest files and their parents. Preserve unknown entries as found.
    for entry in directory.rglob("*"):
        if _is_link(entry) or entry.relative_to(directory).as_posix() not in expected_entries:
            raise ValueError("The backup data directory differs from the manifest and contains unknown files or links")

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
        error = "Restore a legacy v1 snapshot manually using the matching older version in a separate directory"
    else:
        kind = "unsupported"
        restorable = False
        error = "The current full restore workflow does not support this snapshot format"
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
    """List backups from their manifests. Read and verify payloads on explicit restore."""
    entries = []
    root = app_config.BACKUP_DIR
    if _is_link(root):
        raise ValueError("The backup root cannot be a symbolic link")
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
                    "error": "Symbolic links are excluded from managed backups",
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
        raise ValueError("The selected backup does not contain a complete, restorable v2 state")
    return {"id": snapshot_id, "manifest": manifest, "documents": documents,
            "verification": {"manifestDigest": _sha256(directory / "manifest.json"), "files": stamps}}


def checkpoint_is_verified(path: Path) -> bool:
    """Check managed snapshot publication records using manifests and file metadata."""
    try:
        directory = _backup_directory(path.name)
        if path.absolute() != directory or not _GENERATED_ID_RE.fullmatch(path.name):
            return False
        info, _, _, _ = _inspect_snapshot(directory, require_stamp=True)
        return info["restorable"]
    except (OSError, ValueError):
        return False


def enforce_backup_retention(*, latest_snapshot: Path, protected_snapshot_ids=(), verified_restore=None) -> dict:
    """Verify the latest v2 snapshot before deleting recognized older snapshots. Preserve unknown or corrupt directories."""
    with _backup_operation_lock:
        if _is_link(app_config.BACKUP_DIR):
            raise ValueError("The backup root cannot be a symbolic link")
        root = app_config.BACKUP_DIR.resolve()
        latest_raw = Path(latest_snapshot)
        if _is_link(latest_raw):
            raise ValueError("The latest backup cannot be a symbolic link")
        latest = latest_raw.resolve()
        if latest.parent != root or not latest.is_dir():
            raise ValueError("The latest backup is outside the managed backup directory")
        info, _, _, _ = _inspect_snapshot(latest, require_stamp=True)
        if not info["restorable"]:
            raise ValueError("The latest snapshot lacks a restorable v2 state")

        protected = set()
        for value in protected_snapshot_ids or ():
            name = Path(value).name
            if not _BACKUP_ID_RE.fullmatch(name):
                raise ValueError(f"Invalid protected backup identifier {name!r}")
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
    """Create a verified snapshot and retain the latest complete v2 backup in steady state.

    Snapshots contain authoritative user state and defaults. Use legacy_v1_only
    to snapshot v1 and defaults when resuming after v2 publication but before archival.
    The exchange rate cache is rebuildable. Tests can point DATA_DIR and BACKUP_DIR
    to temporary directories. Migration and restore transactions must use
    retention="defer" and call enforce_backup_retention after committing.
    Return None when both global.json and v1 state are absent so a clear operation
    cannot replace its restore point with a defaults-only snapshot.
    """
    if retention not in {"latest", "defer"}:
        raise ValueError("Backup retention mode must be latest or defer")
    if legacy_v1_only and retention != "defer":
        raise ValueError("Defer cleanup of v1 migration snapshots until the migration commits")

    # Acquire reentrant locks in state, defaults, backup order to avoid deadlocks
    # between shutdown backups and ongoing recovery or migration.
    with state_lock, defaults_lock, _backup_operation_lock:
        created_at = (now or dt.datetime.now().astimezone()).astimezone()
        backup_root = app_config.BACKUP_DIR
        if _is_link(backup_root):
            raise ValueError("The backup root cannot be a symbolic link")
        backup_root.mkdir(parents=True, exist_ok=True)

        token = uuid.uuid4().hex
        final = backup_root / _snapshot_name(created_at, token)
        while final.exists():
            token = uuid.uuid4().hex
            final = backup_root / _snapshot_name(created_at, token)
        pending = backup_root / f".pending-{token}"

        try:
            files = []
            # Hold the state, defaults, and backup locks through publication and cleanup.
            # This prevents edits during capture and older captures publishing out of order.
            if legacy_v1_only:
                legacy_state = app_config.DATA_DIR / "app-state.json"
                if not legacy_state.is_file():
                    raise ValueError("Cannot create a v1 snapshot while resuming migration without data/app-state.json")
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
                    raise ValueError("Cannot create a complete backup while month data exists without global.json")
                return None
            if retention == "latest" and not has_v2:
                raise ValueError("Legacy v1 state supports migration snapshots only and cannot replace the latest v2 backup")

            pending.mkdir(parents=False, exist_ok=False)
            data_copy = pending / "data"
            data_copy.mkdir()
            for source in sources:
                if _path_contains_symlink(app_config.DATA_DIR, source):
                    raise ValueError(f"Cannot back up {source.name} through a symbolic link")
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
                raise ValueError("The new backup does not contain a complete, restorable v2 state")
            atomic_write_text(pending / "manifest.sha256", _sha256(pending / "manifest.json") + "\n")
            pending.rename(final)
            if retention == "latest":
                cleanup = enforce_backup_retention(latest_snapshot=final)
                if cleanup["cleanupPending"]:
                    logger.warning("The latest backup was published. Cleanup of older backups is pending (%s).", cleanup)
            return final
        except Exception:
            # Remove only this attempt's unpublished staging directory. Keep published snapshots.
            if pending.exists():
                shutil.rmtree(pending)
            raise
