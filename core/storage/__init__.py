"""Public interface for general-purpose storage."""

from .files import atomic_write_text, read_json_file

__all__ = ["atomic_write_text", "read_json_file"]
