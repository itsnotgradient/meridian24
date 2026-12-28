"""Regenerate assets/data/airports.json and data/runways.json.

The game publishes no airport database, so the reference data is extracted from
the saved third-party tracker page kept in assets/reference/FlightEye (its bundled
radar bundle contains the airport table with field positions, elevations and
runway lengths).

Run from the repository root:

    python engine/tools/build_reference_data.py

Positions are the field centres from the 24data airport table, not the old
tracker's published reference points. The two can differ by up to half a
nautical mile, which put airport symbols and the map window beside the runways
instead of on them. The table below keeps regeneration aligned with the ground
charts, which are drawn in the same world coordinates.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "assets" / "reference" / "FlightEye" / "FlightEye_files" / "assets" / "radar.js.txt"
DATA = ROOT / "assets" / "data"

# The height the game's own world puts each field at, in feet, read off the
# threshold. The dump below carries the tracker's charted figure and the two
# disagree often enough that the deck cannot measure from the chart (see
# engine/airports.py): an aircraft parked on the tarmac has to read zero above
# the ground. Regenerating without this table would quietly put the chart datum
# back, so it lives here beside the extractor rather than in the JSON alone.
MEASURED_ELEVATION = {
    "IRFD": 5,
    "IMLR": 40,
    "IGAR": 140,
    "IBLT": 1241,
    "ITRC": 7,
    "IBTH": 15,
    "ITKO": 30,
    "IBRD": 5,
    "IDCS": 68,
    "IZOL": 17,
    "IJAF": 9,
    "ISCM": 8,
    "ILAR": 16,
    "IPAP": 112,
    "IBAR": 7,
    "IIAB": 15,
    "IHEN": 6,
    "ISAU": 12,
    "IKFL": 50,
    "ITEY": 232,
    "ISKP": 6,
    "IPPH": 41,
    "ILKL": 906,
}

# A strip whose ends disagree is a ramp, and an approach and a touchdown hang
# off the threshold's own height rather than the field's. Only the fields that
# are not flat are listed; every other strip sits at its field elevation.
MEASURED_RUNWAY_ELEVATION = {
    "ITKO": {"13/31": {"13": 17, "31": 17}, "02/20": {"02": 42, "20": 42}},
    "ILKL": {"09/27": {"09": 957, "27": 855}},
}

# The charted figure, kept beside the measured one where the two disagree, so a
# plate can still be read without pretending it is the ground under the wheels.
CHARTED_ELEVATION = {"ITKO": 1, "ILKL": 954}

# Field centres aligned with the 24data airport table and the ground charts.
# The tracker dump's reference points were a symbol position, so a field could
# sit hundreds of studs from its own runways; regenerating must not put those
# old offsets back. Fields absent from this table keep the tracker position.
ALIGNED_POSITION = {
    "IRFD": (-2881, 20064),
    "IMLR": (-19450, 14816),
    "IGAR": (-16340, 23717),
    "IBLT": (-11250, 17513),
    "ITRC": (-2133, 30356),
    "ILAR": (21260, 32419),
    "IPAP": (31721, 34312),
    "IIAB": (23216, 40509),
    "IHEN": (17113, 41192),
    "IZOL": (44758, 3280),
    "IJAF": (46152, 242),
    "ISCM": (36078, -5009),
    "ITKO": (-7541, -32296),
    "IDCS": (-4910, -44973),
    "IPPH": (18320, -20456),
    "ILKL": (22590, -16515),
    "IBTH": (5756, -4501),
    "ISKP": (25444, 13157),
    "IKFL": (-43088, -1587),
    "ISAU": (-46107, 27523),
}

AIRPORT_RE = re.compile(
    r"icao: `(\w+)`,\s*\r?\n\s*name: `([^`]+)`,\s*\r?\n\s*x: ([-\deE.+]+),\s*\r?\n"
    r"\s*y: ([-\deE.+]+),\s*\r?\n\s*elevation: `(\d+)'`"
)
RUNWAY_RE = re.compile(
    r"runway: `([^`]+)`,\s*\r?\n\s*length: `([^`]+)`,\s*\r?\n\s*surface: `([^`]+)`"
)


def build() -> tuple[list[dict], dict[str, list[dict]]]:
    source = SOURCE.read_text(encoding="utf-8")

    runways: dict[str, list[dict]] = {}
    start = source.find("Nr = {")
    end = source.find("\r\n  , ", start)
    block = source[start : end if end > 0 else start + 20000]
    # The last field in the dump closes its map without a trailing comma, so
    # the entry does not end in "}],": match the bare close instead or that
    # field (ISKP, at the end of the map) silently loses its runway.
    for match in re.finditer(r"([A-Z]{4}): \[\{(.*?)\}\]", block, re.S):
        rows = RUNWAY_RE.findall(match.group(2))
        if rows:
            runways[match.group(1)] = [
                {"runway": runway, "length": length, "surface": surface}
                for runway, length, surface in rows
            ]

    airports = []
    for icao, name, x, y, elevation in AIRPORT_RE.findall(source):
        aligned = ALIGNED_POSITION.get(icao, (round(float(x)), round(float(y))))
        entry = {
            "icao": icao,
            "name": name,
            "x": aligned[0],
            "y": aligned[1],
            "elevation": MEASURED_ELEVATION.get(icao, int(elevation)),
        }
        charted = CHARTED_ELEVATION.get(icao)
        if charted is not None and charted != entry["elevation"]:
            entry["publishedElevation"] = charted
        ends = MEASURED_RUNWAY_ELEVATION.get(icao) or {}
        entry["runways"] = [
            {**row, **({"elevation": ends[row["runway"]]} if row["runway"] in ends else {})}
            for row in runways.get(icao, [])
        ]
        airports.append(entry)
    return airports, runways


def main() -> None:
    if not SOURCE.exists():
        raise SystemExit(f"reference dump not found: {SOURCE}")
    airports, runways = build()
    DATA.mkdir(exist_ok=True)
    (DATA / "airports.json").write_text(
        json.dumps(airports, indent=1, ensure_ascii=False), encoding="utf-8"
    )
    (DATA / "runways.json").write_text(
        json.dumps(runways, indent=1, ensure_ascii=False), encoding="utf-8"
    )
    print(f"wrote {len(airports)} airports and {len(runways)} runway sets")


if __name__ == "__main__":
    main()
