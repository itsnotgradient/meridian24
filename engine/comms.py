"""The ATC COMM page: every frequency in the world, in the order you will tune them.

The deck cannot tune a radio - the aircraft's own COM panel is in the game's
window - so this page is a board rather than a control: the frequencies exist,
they are in the order the flight needs them, and the next one is read off the
MCDU instead of hunted through the game's menu.

The order is the one a crew works through, and it is built out of the positions
the rest of the deck already flies by:

  1. the sector that owns the region you are sitting in, because that is whose
     airspace it is - the world names them the same way, so IRFD's is IRCC;
  2. your own field, tower then ground;
  3. every other sector, the nearest first;
  4. the destination's tower and ground: you are not there yet, so they follow
     the sectors you will talk to on the way;
  5. every other field, nearest first;
  6. the voice rooms, last, because they are not frequencies at all.

A station's position is the field it belongs to, and a sector's is the nearest
field in its own region: IRCC is wherever the IR fields are. A sector whose
region has no field in this world (none, in the current data) sorts after the
others rather than at the top.

The frequency is carried as the five-digit channel the community publishes
(``18100``) and printed as the airband frequency it is (``118.100``): the number
is kilohertz with the megahertz's leading 1 dropped, which is why the whole
registry lands inside 118-136 MHz, and why STAFF_VC's 21500 comes out as 121.500
- the guard frequency, which is what a staff room would be.
"""

from __future__ import annotations

import json
from pathlib import Path

from . import airports, geo

ROOT = Path(__file__).resolve().parents[1]
RAW = json.loads(
    (ROOT / "assets" / "data" / "frequencies.json").read_text(encoding="utf-8")
)

# The world's own naming: a field is four letters, its sector is the first two
# followed by CC (IRFD and IRCC are the same region), and a service sits after
# an underscore (IRFD_TWR). Both are read off the ident rather than kept in a
# second table that could disagree with it.
SECTOR_SUFFIX = "CC"
# Tower before ground at the same field: you call the tower last before the
# runway, and it is the one you will need again first after the landing.
SERVICE_RANK = {"TWR": 0, "APP": 0, "GND": 1, "CTR": 0, "VC": 2}


def _split(ident: str) -> tuple[str, str]:
    """The station's own code and its service, from the ident it is filed under."""
    text = str(ident or "").strip().upper()
    if "_" in text:
        code, _, service = text.partition("_")
        return code, service
    # No suffix: a sector is the region's, and anything else is a voice room.
    if text.endswith(SECTOR_SUFFIX) and len(text) == 4:
        return text, "CTR"
    return text, "VC"


STATIONS: list[dict] = []
for entry in RAW:
    code, service = _split(entry["ident"])
    STATIONS.append(
        {
            "ident": entry["ident"],
            "code": code,
            "service": service,
            "khz": int(entry["khz"]),
            "channel": entry.get("channel") or "",
            # The sector's region, for finding the fields under it.
            "region": code[:2] if service == "CTR" else code,
        }
    )


def frequency(khz: int) -> str:
    """The airband frequency for a game channel number: 18100 is 118.100."""
    return f"{khz / 1000.0 + 100.0:.3f}"


def fields() -> dict[str, dict[str, str]]:
    """Every field's channels, by ICAO: tower, approach and ground.

    The flight bag's frequency page is a list of the fields a pilot may want the
    Discord room on, so it needs the registry by field rather than by aircraft.
    A field with no published channel is simply absent: a blank is not a
    frequency, and a row that cannot be called is a row that wastes a bind.
    """
    out: dict[str, dict[str, str]] = {}
    for station in STATIONS:
        if station["service"] not in ("TWR", "APP", "GND"):
            continue
        out.setdefault(station["code"], {}).setdefault(
            station["service"].lower(), frequency(station["khz"])
        )
    return out


def stations() -> list[dict[str, str]]:
    """Every voice channel the bridge can switch to, as a flat list.

    The flight bag's ten frequency keys can be set to any of these. Each
    field's channels stay together - tower, approach, ground - then the
    sectors, then the voice rooms, so the page can group them by field
    without splitting one field across the list. Each row carries the
    frequency the bridge looks a Discord room up by.
    """
    field_rank = {"TWR": 0, "APP": 1, "GND": 2}
    rows = [
        {
            "code": station["code"],
            "service": station["service"],
            "freq": frequency(station["khz"]),
        }
        for station in STATIONS
    ]

    def sort_key(row: dict[str, str]) -> tuple:
        service = row["service"]
        if service in field_rank:
            return (0, row["code"], field_rank[service], row["freq"])
        if service == "CTR":
            return (1, row["code"], 0, row["freq"])
        return (2, row["code"], 0, row["freq"])

    rows.sort(key=sort_key)
    return rows


def board(own: dict | None, here: str | None = None, destination: str | None = None) -> list[dict]:
    """Every station, ordered for this aircraft, as the page prints it.

    ``here`` is the field the aircraft is at or over, and ``destination`` the one
    it is filed to; both are ICAOs. Neither is required - an aircraft with no plan
    still gets the list, ordered by distance from where it is.
    """
    x = float((own or {}).get("x") or 0)
    y = float((own or {}).get("y") or 0)
    here = str(here or "").upper()
    destination = str(destination or "").upper()
    fields = airports.POSITIONED

    def distance_to(icao: str | None) -> float:
        field = fields.get(str(icao or "").upper())
        if not field:
            return float("inf")
        return geo.distance_nm(x, y, field["x"], field["y"])

    def distance_to_sector(region: str) -> float:
        """A sector is wherever its region's fields are: the nearest stands for it."""
        return min(
            (distance_to(icao) for icao in fields if icao[:2] == region),
            default=float("inf"),
        )

    def region_of(icao: str) -> str:
        return icao[:2]

    ordered: list[tuple[tuple, dict]] = []
    for station in STATIONS:
        service = station["service"]
        distance = (
            distance_to_sector(station["region"])
            if service == "CTR"
            else distance_to(station["code"])
        )
        if service == "VC":
            tier = 6
        elif service == "CTR" and here and station["region"] == region_of(here):
            # The sector you are actually in, before anything else.
            tier = 0
        elif here and station["code"] == here:
            tier = 1 if service == "TWR" else 2 if service == "GND" else 1
        elif service == "CTR":
            tier = 3
        elif destination and station["code"] == destination:
            tier = 4
        else:
            tier = 5
        ordered.append(
            (
                (tier, distance, SERVICE_RANK.get(service, 2), station["ident"]),
                {
                    "code": station["code"],
                    "service": service,
                    "freq": frequency(station["khz"]),
                },
            )
        )

    ordered.sort(key=lambda pair: pair[0])
    return [station for _, station in ordered]
