"""Read and write UTF-8 files independently of project paths."""

import json
import os
from pathlib import Path
import secrets


def _fsync_directory(path: Path) -> None:
    """Sync the directory where supported. Windows still provides file-level durability."""
    flags = os.O_RDONLY
    if hasattr(os, "O_DIRECTORY"):
        flags |= os.O_DIRECTORY
    try:
        fd = os.open(str(path), flags)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)

def atomic_write_text(path: Path, text: str) -> None:
    """Write UTF-8 text atomically on all supported platforms.

    Write and sync a complete, uniquely named temporary file alongside the destination.
    Publish with os.replace. If replace fails, preserve the original file and propagate the error.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{secrets.token_hex(16)}.tmp")
    payload = text.encode("utf-8")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    fd = os.open(str(tmp), flags, 0o644)
    try:
        try:
            remaining = memoryview(payload)
            while remaining:
                written = os.write(fd, remaining)
                if written <= 0:
                    raise OSError("Writing the temporary file made no progress")
                remaining = remaining[written:]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(str(tmp), str(path))
        _fsync_directory(path.parent)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def read_json_file(path: Path, *, strict: bool = False) -> dict | None:
    """Read a JSON object, accepting a UTF-8 BOM as used by Windows Notepad.

    The default returns None for missing or corrupt cache files. For authoritative
    user state, strict=True raises a path-specific error to prevent overwriting an unreadable file.
    """
    path = Path(path)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        if strict:
            raise ValueError(f"The JSON file at {path} is unreadable or corrupt ({exc})") from exc
        return None
    if not isinstance(data, dict):
        if strict:
            raise ValueError(f"The JSON file at {path} must contain a top-level object")
        return None
    return data
