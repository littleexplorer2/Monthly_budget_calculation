# -*- coding: utf-8 -*-
"""Install the project dependencies.

Run the installer with the active Python interpreter.
    python main_requirement.py

The script runs pip with this interpreter. When run in a virtual environment,
dependencies are installed in that environment.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path


BASE_DIR = Path(__file__).resolve().parent
REQUIREMENTS_FILE = BASE_DIR / "requirements.txt"


def main() -> int:
    if not REQUIREMENTS_FILE.is_file():
        print(f"Error: Could not find the requirements file at {REQUIREMENTS_FILE}", file=sys.stderr)
        return 1

    command = [
        sys.executable,
        "-m",
        "pip",
        "install",
        "-r",
        str(REQUIREMENTS_FILE),
    ]
    print(f"Python interpreter {sys.executable}")
    print(f"Installing dependencies from {REQUIREMENTS_FILE}")

    try:
        completed = subprocess.run(command, cwd=BASE_DIR, check=False)
    except OSError as exc:
        print(f"Error: Could not start pip ({exc})", file=sys.stderr)
        return 1

    if completed.returncode != 0:
        print(
            f"Error: Dependency installation failed with pip exit code {completed.returncode}",
            file=sys.stderr,
        )
        return completed.returncode

    print("Dependencies installed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
