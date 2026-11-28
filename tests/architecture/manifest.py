"""List production modules. Update the manifest when adding, moving, or renaming a module."""

PYTHON_MODULES = {
    "core": ("standards", "budget", "rates", "storage"),
    "application": (
        "config", "defaults", "contracts", "rates", "state", "backups", "lifecycle",
        "repository", "budget", "metadata", "api", "startup",
    ),
}
