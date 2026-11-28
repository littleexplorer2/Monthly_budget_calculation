"""Compatibility entry point for the Web app. Implementation lives in application."""

from application.api import app
from application.startup import main

__all__ = ["app", "main"]

if __name__ == "__main__":
    main()
