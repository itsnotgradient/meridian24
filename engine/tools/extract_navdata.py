"""Superseded: the fix table is built by ``build_enroute_fixes.py``.

The FlightEye bundle's fix coordinates are a uniform 1:2.977 copy of the world,
so the table this file used to write put every fix in a cloud near the origin
instead of across the chart. Rerunning it would bring that back, so it hands
off to the builder instead of extracting again.

    python engine/tools/extract_navdata.py --dry    # report, write nothing
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import build_enroute_fixes

if __name__ == "__main__":
    raise SystemExit(build_enroute_fixes.main())
