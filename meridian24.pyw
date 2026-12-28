"""Meridian 24 - the flight bag, on its own.

Double-click this file. The flight bag parks itself in the bottom left corner of
the desktop as its own edge - the little rail - and clicking that rail slides the
tablet out: plan, charts, map, weather, checks, notes, log and tools. No cockpit
deck and no attachment to the game: the bag as an app rather than as a sheet
pinned over Roblox.

This folder is a whole application: its own engine, its own port and its own
album under app/assets/data. It runs alone and never reads or writes another
app's files.

From a terminal:

    python meridian24.pyw           park the rail; click it for the tablet
    python meridian24.pyw --stop    close it again
    python meridian24.pyw --help    the same text in the console
"""

from __future__ import annotations

import sys
from pathlib import Path

if getattr(sys, "frozen", False):
    ROOT = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
else:
    ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

if "--server" in sys.argv[1:]:
    from engine.app import main as server_main

    sys.exit(server_main())

from engine.desktop import efb_main  # noqa: E402  (after the path is set up)


if __name__ == "__main__":
    sys.exit(efb_main())
