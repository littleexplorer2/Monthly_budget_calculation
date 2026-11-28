"""Define project paths independently of the working directory or entry point."""

from pathlib import Path

BASE_DIR = Path(__file__).resolve().parents[2]
DATA_DIR = BASE_DIR / "data"
GLOBAL_STATE_FILE = DATA_DIR / "global.json"
MONTHS_DIR = DATA_DIR / "months"
LEGACY_DATA_DIR = DATA_DIR / "legacy"
WEB_DIR = BASE_DIR / "web"
BACKUP_DIR = BASE_DIR / "backups"

LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")
