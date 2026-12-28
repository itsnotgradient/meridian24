"""Filed-route geometry for the navigation display.

24data's ``FLIGHT_PLAN`` stream gives the route exactly as the crew typed it:
``"DCT NOONU TALIS SISTA"``, sometimes with a runway at one end
(``"25L NOONU TALIS 07R"``, ``"ILS 25L NOONU ..."``). The game's own fix table
lives in ``assets/data/waypoints.json`` (built by
``engine/tools/build_enroute_fixes.py``),
with positions in studs from the world origin, so a route string can be turned
into the polyline the ND draws.

A runway is not a fix in that table. Its point is derived from the aerodrome
reference point and the runway designator: the threshold sits half the runway
length back along the runway heading. That is schematic - the game's runway
thresholds are not published - but it puts the line at the right end of the
right runway, which is what the display needs.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path

from . import airports

ROOT = Path(__file__).resolve().parents[1]
FIXES = json.loads((ROOT / "assets" / "data" / "waypoints.json").read_text(encoding="utf-8"))
BY_ID = {fix["id"]: fix for fix in FIXES}


def _load_airways() -> dict[str, list[list[str]]]:
    """The airway table read from the enroute chart, keyed by designator."""
    try:
        raw = json.loads(
            (ROOT / "assets" / "data" / "airways.json").read_text(encoding="utf-8")
        )
    except (OSError, ValueError):
        return {}
    table: dict[str, list[list[str]]] = {}
    for row in raw.get("airways") or []:
        key = str(row.get("id") or "").strip().upper()
        paths = [
            [str(name).strip().upper() for name in path]
            for path in row.get("paths") or []
            if path
        ]
        if key and paths:
            table[key] = paths
    return table


AIRWAYS = _load_airways()
# The game's own identifiers put an A in front of a few fixes: the EFB offers
# both AMORRD and MORRD for the same point. An alias resolves to the row that
# holds the position, and it is kept beside BY_ID rather than in it, so the table
# and the payload the tablet builds its routes from stay one and the same list.
ALIASES = {
    str(alias).upper(): fix
    for fix in FIXES
    for alias in fix.get("alias") or []
}

# "25L", "RWY 25", "ILS25R", "ILS 07". The optional prefix is accepted only
# when it is stuck to the number; a bare "ILS" is its own token and is skipped.
RUNWAY = re.compile(
    r"^(?:RWY|RUNWAY|ILS|LOC|LDA|GLS|RNAV|RNP|VOR|NDB)?(\d{2})([LRC]?)$"
)
METRES = re.compile(r"([\d,]+)\s*m", re.IGNORECASE)
# 1 stud = 0.56 m (assets/reference/HOWTOUSEAPI.txt). Used only for runway length.
STUDS_PER_METRE = 1 / 0.56

# Tokens that carry no position. Anything else that is not a fix, airport or
# runway is an airway, a SID/STAR name or a cruising level, and is ignored.
SKIP = {"DCT", "DIRECT", "N/A", "NA", "IFR", "VFR", "SID", "STAR", "ILS", "RWY", "RUNWAY"}

# What the ND's EFIS keys draw. The fix table carries the database's own
# types (a VOR/DME is one row, a VORTAC another); the panel only needs the
# three groups it has keys for.
ND_GROUPS = {"waypoint": "wpt", "vor": "vor", "vortac": "vor", "vordme": "vor", "dme": "vor", "tacan": "vor", "ndb": "ndb"}


def nd_group(kind: str | None) -> str:
    """The EFIS group a fix table row belongs to: wpt, vor or ndb."""
    return ND_GROUPS.get(str(kind or "").strip().lower(), "wpt")


def fixes() -> list[dict]:
    """The whole fix table, for the tablet's flight-plan maker.

    The ND resolves a route string on the server, but the flight bag builds a
    route *before* it is filed, so it needs the same positions the server will
    use. Shipping the table rather than duplicating it keeps one answer to
    "where is NOONU": the preview and the drawn route cannot disagree.
    """
    return [
        {
            "id": fix["id"],
            "type": fix.get("type", "waypoint"),
            # Which EFIS key on the ND draws this row: WPT, VOR/D or NDB.
            "group": nd_group(fix.get("type")),
            "x": float(fix["x"]),
            "y": float(fix["y"]),
            # The other identifiers the game answers to for this point, so the
            # flight bag accepts what the EFB offers.
            "alias": [str(name).upper() for name in fix.get("alias") or []],
        }
        for fix in FIXES
    ]


def airways() -> list[dict]:
    """The airway table, for the tablet's flight-plan maker and map."""
    return [
        {"id": key, "paths": [list(path) for path in paths]}
        for key, paths in AIRWAYS.items()
    ]


def _node_id(name: str) -> str:
    """The identifier a token resolves to, fix or positioned airport."""
    token = str(name or "").strip().upper()
    fix = resolve(token)
    if fix:
        return fix["id"]
    airport = airports.positioned(token)
    if airport:
        return airport["icao"]
    return ""


def airway_chain(name: str, before: str = "", after: str = "") -> list[str]:
    """The fixes an airway token stands for, in the direction of travel.

    A route that enters an airway at one of its fixes continues from there;
    when the next route fix is also on the airway, the chain stops there.
    Otherwise the whole airway is flown from the first path.
    """
    paths = AIRWAYS.get(str(name or "").strip().upper())
    if not paths:
        return []
    before = str(before or "").upper()
    after = str(after or "").upper()
    path = next((p for p in paths if before in p and after in p), None)
    if path is None:
        path = next((p for p in paths if before in p), None)
    if path is None:
        path = next((p for p in paths if after in p), None)
    if path is None:
        path = paths[0]
    if before in path:
        start = path.index(before)
        if after in path and after != before:
            end = path.index(after)
            if end > start:
                return path[start : end + 1]
            return list(reversed(path[end : start + 1]))
        if start >= len(path) - 1:
            return list(reversed(path))
        return path[start:]
    if after in path:
        end = path.index(after)
        return path[: end + 1]
    return list(path)


def resolve(name: str) -> dict | None:
    """A fix by identifier, tolerating a trailing procedure digit.

    ``CAMEL2`` is the SID built on the CAMEL fix; ``NOONU`` is just itself.
    The fix table has no digits in its identifiers, so trying the name with one
    trailing digit removed is unambiguous.
    """
    token = str(name or "").strip().upper()
    fix = BY_ID.get(token) or ALIASES.get(token)
    if fix:
        return fix
    if len(token) > 3 and token[-1].isdigit():
        fix = BY_ID.get(token[:-1]) or ALIASES.get(token[:-1])
        if fix:
            return fix
    return None


def _tokens(route: str | None) -> list[str]:
    text = str(route or "").upper()
    for char in ",;./-":
        text = text.replace(char, " ")
    return [token for token in text.split() if token]


def _airport_point(airport: dict) -> dict:
    return {
        "id": airport["icao"],
        "label": airport["icao"],
        "kind": "airport",
        "type": "airport",
        "x": float(airport["x"]),
        "y": float(airport["y"]),
    }


def _runway_length_studs(airport: dict, designator: str) -> float:
    """Runway length in studs, from the published metres, if we have it."""
    for runway in airport.get("runways") or []:
        parts = str(runway.get("runway") or "").upper().split("/")
        if designator.upper() not in parts:
            continue
        match = METRES.search(str(runway.get("length") or ""))
        if match:
            metres = float(match.group(1).replace(",", ""))
            if metres > 0:
                return metres * STUDS_PER_METRE
    return 0.0


def runway_point(airport: dict, designator: str) -> dict | None:
    """Threshold point for a runway, half a runway length back from the field."""
    match = RUNWAY.match(str(designator or "").strip().upper())
    if not match:
        return None
    number = int(match.group(1))
    if not 1 <= number <= 36:
        return None
    label = f"{number:02d}{match.group(2)}"
    heading = number * 10.0
    half = _runway_length_studs(airport, label) / 2
    rad = math.radians(heading)
    # The threshold is where you start the takeoff roll or touch down: back
    # along the reciprocal from the field reference point.
    return {
        "id": label,
        "label": label,
        "kind": "runway",
        "type": "runway",
        "airport": airport["icao"],
        "heading": heading,
        "x": round(airport["x"] - math.sin(rad) * half, 1),
        "y": round(airport["y"] + math.cos(rad) * half, 1),
    }


def build(route: str | None, departing: dict | None = None, arriving: dict | None = None) -> list[dict]:
    """Turn a filed route string into the ordered points of a route line.

    Departure and arrival airports bracket the route. A runway at the start of
    the string replaces the departure airport with that runway's threshold; a
    runway at the end replaces the arrival airport the same way.
    """
    fixes: list[dict] = []
    dep_runway = ""
    arr_runway = ""
    fixed = False
    seen_route = False
    tokens = _tokens(route)
    last_id = departing["icao"] if departing else ""

    for index, token in enumerate(tokens):
        if token in SKIP:
            continue
        if token in ("RDR", "VECT", "GPS"):
            seen_route = True
        match = RUNWAY.match(token)
        if match and 1 <= int(match.group(1)) <= 36:
            designator = f"{int(match.group(1)):02d}{match.group(2)}"
            # A runway before any route content is the departure end. Once a
            # fix or the literal vect/direct route has appeared, a runway is the
            # arrival end. Two runways with no fix between (25L RDR VECT 07R)
            # must not both land in dep_runway.
            if departing and not dep_runway and not fixed and not seen_route:
                dep_runway = designator
            elif arriving and not arr_runway:
                arr_runway = designator
            continue
        if token in AIRWAYS:
            after = ""
            for later in tokens[index + 1 :]:
                if later in SKIP:
                    continue
                after = _node_id(later)
                if after:
                    break
            chain = airway_chain(token, last_id, after)
            if chain and chain[0] == last_id:
                chain = chain[1:]
            for node in chain:
                fix = resolve(node)
                if fix:
                    fixes.append(
                        {
                            "id": fix["id"],
                            "label": fix["id"],
                            "kind": "fix",
                            "type": fix.get("type", "waypoint"),
                            "x": float(fix["x"]),
                            "y": float(fix["y"]),
                        }
                    )
                    last_id = fix["id"]
                    fixed = True
                    continue
                airport = airports.positioned(node)
                if airport:
                    fixes.append(_airport_point(airport))
                    last_id = airport["icao"]
                    fixed = True
            continue
        fix = resolve(token)
        if fix:
            fixes.append(
                {
                    "id": fix["id"],
                    "label": fix["id"],
                    "kind": "fix",
                    "type": fix.get("type", "waypoint"),
                    "x": float(fix["x"]),
                    "y": float(fix["y"]),
                }
            )
            last_id = fix["id"]
            fixed = True
            continue
        airport = airports.positioned(token)
        if airport:
            fixes.append(_airport_point(airport))
            last_id = airport["icao"]
            fixed = True

    path: list[dict] = []

    def add(point: dict | None) -> None:
        if not point:
            return
        if path and path[-1]["kind"] == point["kind"] and path[-1]["id"] == point["id"]:
            return
        path.append(point)

    if departing:
        add(runway_point(departing, dep_runway) if dep_runway else _airport_point(departing))
    for point in fixes:
        add(point)
    if arriving:
        add(runway_point(arriving, arr_runway) if arr_runway else _airport_point(arriving))
    return path
