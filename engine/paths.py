"""Where the app finds its files, in source or in a packaged build.

In source the bundle root is ``src/`` and every data file is read and written
beside the code. In a frozen build the read-only bundle is unpacked in a
temporary folder that disappears when the app closes, so the files the pilot
writes live in ``%LOCALAPPDATA%\\Meridian24App\\data``. A new install starts
with an empty folder: no draft, notes, plans, flights or Skyart image come
with the executable.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

FROZEN = bool(getattr(sys, "frozen", False))
BUNDLE_ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1]))


def user_dir() -> Path:
    """The folder for files the app owns on this machine."""
    if not FROZEN:
        return BUNDLE_ROOT
    base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(base) / "Meridian24App"


def data_dir() -> Path:
    """The writable data folder. A fresh install starts empty."""
    if not FROZEN:
        return BUNDLE_ROOT / "assets" / "data"
    dest = user_dir() / "data"
    dest.mkdir(parents=True, exist_ok=True)
    return dest
