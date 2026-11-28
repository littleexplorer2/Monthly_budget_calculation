"""Public interface for application configuration."""

from .paths import (
    BACKUP_DIR, BASE_DIR, DATA_DIR, GLOBAL_STATE_FILE, LEGACY_DATA_DIR,
    MONTHS_DIR, WEB_DIR, LOOPBACK_HOSTS,
)

__all__ = [
    "BACKUP_DIR", "BASE_DIR", "DATA_DIR", "GLOBAL_STATE_FILE",
    "LEGACY_DATA_DIR", "MONTHS_DIR", "WEB_DIR", "LOOPBACK_HOSTS",
]
