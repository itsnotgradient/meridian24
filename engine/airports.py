"""Airport reference data (ICAO, name, game position, elevation, runways).

`AIRPORTS` holds fields we can place on the map. Some aerodromes exist in the
game (IGRV is used in the 24data docs) but have no published position or chart
plate, so they live in `CHARTLESS`: they can be filed to, but nothing tries to
draw or measure them.

`elevation` is the height **the world puts the field at**, because that is what
every measurement here needs: radio altitude, AGL, the phase tracker's ground
reference, the practice recording's touchdown and the glideslope path all hang
off it, and an aircraft parked on the tarmac must read zero above the ground.
For most fields that is the charted figure and the two are the same number;
where the world disagrees with the plate the world wins and the charted figure
is kept beside it as `publishedElevation`.

One number per field is not always enough. A field's runways can sit at
different heights (Tokyo: 17 ft on 13/31, 42 ft on 02/20) and a single strip can
climb along its length (Lukla: 957 ft at 07 down to 855 ft at 27). Those runways
carry their own `elevation`, either as one number for the whole strip or as a
table keyed by end designator, and `ground_elevation` is then the datum: it is
the height of the ground under the aircraft, not the field's reference height.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path

from . import geo

ROOT = Path(__file__).resolve().parents[1]
AIRPORTS = json.loads((ROOT / "assets" / "data" / "airports.json").read_text(encoding="utf-8"))
# The glideslope angle and threshold crossing height of each published approach,
# read off the AeroNav plates by engine/tools/extract_approaches.py. A runway that is
# not in here has no published path, so the below-glideslope warning stays
# silent there rather than inventing a 3 degree descent.
def _approach_data() -> dict:
    """The approach table, or none of it if it has not been extracted yet.

    The file is generated, so a checkout without it must still fly: no table
    means no runway has a published path, which silences Mode 5 and nothing
    else. Failing to import the whole server over a missing data file would
    take the deck down for a missing warning.
    """
    try:
        return json.loads((ROOT / "assets" / "data" / "approach.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


APPROACH_DATA = _approach_data()
APPROACHES = APPROACH_DATA.get("runways", {})
TCH_DEFAULT = float(APPROACH_DATA.get("tchDefault", 50))

# Aerodromes known to exist but with no reliable position or plate data.
CHARTLESS = [
    {
        "icao": "IGRV",
        "name": "Grindavik",
        "elevation": 0,
        "runways": [],
        "positionUnknown": True,
        "hasChart": False,
    }
]

ALL = AIRPORTS + CHARTLESS
BY_ICAO = {a["icao"]: a for a in ALL}
VALID_ICAO = {a["icao"] for a in ALL}
POSITIONED = {a["icao"]: a for a in AIRPORTS}

# The ground charts measure each runway's own centre and heading
# (engine/tools/extract_runway_geometry.py). The reference table holds one point
# per field, and a strip drawn there lands beside the pavement whenever a
# runway is not centred on the reference - Tokyo's 02/20 is most of a mile
# away, which put a landing in the sea. A runway the charts could not pin keeps
# the reference-point strip the deck has always drawn.
def _attach_runway_geometry() -> None:
    """Fold the charted runway centres into AIRPORTS, by runway name."""
    try:
        data = json.loads(
            (ROOT / "assets" / "data" / "runway_geometry.json").read_text(encoding="utf-8")
        )
    except (OSError, ValueError):
        return
    charts = data.get("runways") or {}
    for airport in AIRPORTS:
        rows = charts.get(airport.get("icao")) or {}
        for runway in airport.get("runways") or []:
            row = rows.get(runway.get("runway") or "")
            if not isinstance(row, dict):
                continue
            if all(isinstance(row.get(key), (int, float)) for key in ("x", "y", "heading")):
                runway["x"] = row["x"]
                runway["y"] = row["y"]
                runway["heading"] = row["heading"]
                # The measured pavement length and width, so the map strip
                # follows the ground chart outline exactly.
                for key in ("lengthFt", "widthFt"):
                    if isinstance(row.get(key), (int, float)) and row[key] > 0:
                        runway[key] = row[key]


_attach_runway_geometry()



def positioned(icao: str | None) -> dict | None:
    """An airport with usable coordinates, or None."""
    if not icao:
        return None
    return POSITIONED.get(str(icao).upper())


def nearest(x: float, y: float) -> tuple[dict, float]:
    """Nearest airport that actually has a position, and its distance in NM."""
    best = min(AIRPORTS, key=lambda a: geo.distance(x, y, a["x"], a["y"]))
    return best, geo.distance_nm(x, y, best["x"], best["y"])


def nearest_below(
    x: float, y: float, top_ft: float | None
) -> tuple[dict, float]:
    """The nearest field a shape of this height can be standing beside.

    The nearest field is not always the one a survey belongs to. Lukla sits on
    a hill, and it is nearer to the windmills flown at Perth than Perth's own
    strip is - so the height above the ground came out at -637 ft on seven
    records: a figure worse than none, and one that travelled into every page
    that prints AGL. A shape cannot stand under its own field, so the fields are
    tried nearest first and the first one whose ground is below the shape's top
    wins. With no top recorded there is nothing to compare, and the nearest
    field stays the answer (that is what `nearest` is for).
    """
    ranked = sorted(AIRPORTS, key=lambda a: geo.distance(x, y, a["x"], a["y"]))
    if ranked and top_ft is not None:
        for field in ranked:
            if ground_elevation(field, x, y) < float(top_ft) - 1.0:
                return field, geo.distance_nm(x, y, field["x"], field["y"])
    best = ranked[0]
    return best, geo.distance_nm(x, y, best["x"], best["y"])


def _designator(text: str | None) -> str | None:
    """Zero-pad a runway designator: the feed writes both \"7R\" and \"07R\"."""
    if not text:
        return None
    digits = text.rstrip("LRC")
    suffix = text[len(digits) :]
    try:
        return f"{int(digits):02d}{suffix}"
    except ValueError:
        return None


def runway_in_use(atis: dict | None) -> dict:
    """Pull departure/arrival runway out of an ATIS text block."""
    if not atis:
        return {}
    text = " ".join(atis.get("lines") or [])
    out: dict[str, str] = {}
    # One digit is a real designator: IRFD broadcasts "DEP RWY 7L 7R".
    dep = re.search(r"DEP(?:ARTURE)?\s*(?:RWY|RUNWAY)\s*(\d{1,2}[LRC]?)", text)
    arr = re.search(r"ARR(?:IVAL)?\s*(?:RWY|RUNWAY)\s*(\d{1,2}[LRC]?)", text)
    if dep:
        out["departure"] = _designator(dep.group(1))
    if arr:
        out["arrival"] = _designator(arr.group(1))
    return out


def path_height(angle: float, tch: float, distance_nm: float) -> float:
    """Height above the threshold on a path of ``angle`` degrees, in feet.

    The glideslope crosses the threshold at the threshold crossing height, not
    at zero: the antenna is behind the runway edge, and an aircraft that flew
    the beam down to the tarmac would touch down short of it.
    """
    return tch + distance_nm * geo.FT_PER_NM * math.tan(math.radians(angle))


# The window in which a published path is the thing to compare against: closer
# than 0.7 NM the aircraft is over the threshold and the crew is looking
# outside, and beyond ten it has not intercepted the beam yet.
GLIDESLOPE_MIN_NM = 0.7
GLIDESLOPE_MAX_NM = 10.0

# Published decision heights and minimum descent altitudes. The plate's minima
# table is not OCR'd, so these are the standard figures for the procedure kind:
# a precision approach to CAT I has a 200 ft decision height, and a
# non-precision procedure has a 500 ft MDA (the plate range is 400-600+, and
# 500 is the middle of it). A chart entry can carry ``minimumsFt`` and
# ``minimums`` when the extraction learns the real number; this table is the
# fallback, not a claim about every chart.
PRECISION_KINDS = {"ILS", "GLS", "LPV"}
MINIMUMS_DH_FT = 200
MINIMUMS_MDA_FT = 500


def approach_minimums(spec: dict) -> tuple[int, str]:
    """The minima to call at, and whether it is a DH or an MDA."""
    explicit = spec.get("minimumsFt")
    if isinstance(explicit, (int, float)) and not isinstance(explicit, bool) and explicit > 0:
        kind = str(spec.get("minimums") or "").upper()
        if kind not in ("DH", "MDA"):
            kind = "DH" if str(spec.get("kind") or "").upper() in PRECISION_KINDS else "MDA"
        return round(float(explicit)), kind
    if str(spec.get("kind") or "").upper() in PRECISION_KINDS:
        return MINIMUMS_DH_FT, "DH"
    return MINIMUMS_MDA_FT, "MDA"
# How far off the extended centreline an aircraft may be and still count as
# flying that approach. Nobody flies a perfect centreline, and a warning that
# needs one would never sound; twelve degrees is about where "on final" stops.
ALIGN_DEG = 12.0
# A glideslope indicator shows 0.7 degrees full scale each way as two dots, so
# one dot of deviation is 0.35 degrees, and Mode 5 speaks at 1.3 dots below.
DOT_DEG = 0.35

_LENGTH_FT = re.compile(r"([\d.,]+)\s*ft", re.I)
_LENGTH_M = re.compile(r"([\d.,]+)\s*m\b", re.I)


def _number(text: str) -> float:
    try:
        return float(str(text).replace(",", ""))
    except (TypeError, ValueError):
        return 0.0


def runway_length_ft(runway: dict) -> float:
    """The strip's length in feet, from the published ``1,194m/3,917ft``."""
    text = str(runway.get("length") or "")
    feet = _LENGTH_FT.search(text)
    if feet:
        return _number(feet.group(1))
    metres = _LENGTH_M.search(text)
    if metres:
        return _number(metres.group(1)) * 3.28084
    return 0.0


def runway_ends(airport: dict) -> dict[str, float]:
    """Every direction of every runway at an airport, with its length in feet."""
    ends: dict[str, float] = {}
    for runway in airport.get("runways") or []:
        length = runway_length_ft(runway)
        for end in str(runway.get("runway") or "").split("/"):
            end = end.strip().upper()
            if len(end) >= 2 and end[:2].isdigit():
                ends[f"{int(end[:2]):02d}{end[2:]}"] = length
    return ends


def takeoff_runway(
    airport: dict | None,
    end: str | None = None,
    heading: float | None = None,
    preferred: str | None = None,
) -> dict:
    """The strip a departure is measured against, with its length in metres.

    Four answers, best first. ``preferred`` is a runway something already knows
    the aircraft is using - a practice recording's own strip, which geometry
    cannot tell from the parallel next door. ``end`` is the end the ATIS names;
    ``heading`` is the aircraft's nose, because an aircraft lined up on 25C is
    taking off on 25C whatever the ATIS did or did not say. Failing all three,
    the longest runway at the field: a pilot who has read nothing still has to
    be given speeds worked out against a strip that exists.

    ``source`` says which of them answered, so a page can print the runway it
    was given and leave the field blank rather than name one it guessed.
    """
    ends = runway_ends(airport or {})
    if not ends:
        return {}

    source = "field"
    ident = _designator(str(preferred or "").strip().upper() or None)
    if ident and ident in ends:
        source = "runway"
    else:
        ident = _designator(str(end or "").strip().upper() or None)
        if ident and ident in ends:
            source = "atis"
        else:
            # The nose is the next best evidence, and the parallels share a
            # course: among the strips the aircraft is pointing down, the longest
            # is the one that will take it.
            candidates = ends
            if heading is not None:
                aligned = {
                    name: length
                    for name, length in ends.items()
                    if abs(geo.norm180(float(heading) - runway_course(name))) <= ALIGN_DEG
                }
                if aligned:
                    candidates = aligned
                    source = "aligned"
            ident, _ = max(candidates.items(), key=lambda pair: pair[1])
    length = ends[ident]
    return {
        "end": ident,
        "lengthFt": int(round(length)),
        "lengthM": int(round(length / 3.28084)),
        # A runway the flight is known to be using, rather than one assumed from
        # the field. The page prints the designator only when this is true.
        "cleared": source in ("runway", "atis"),
        "source": source,
    }


def runway_course(end: str) -> float:
    """The heading an aircraft lands on this end with: 25L is flown at 250.

    In this world the designator and the strip agree - the aircraft parked on
    IRFD's 25s in the live feed sit at 250 to 254 - which is what lets the chart
    index and the map talk about the same runway.
    """
    return (int(end[:2]) % 36) * 10.0


def _runway_elevations(runway: dict, field_elevation: float) -> dict[str, float]:
    """The threshold heights of one runway entry, keyed by end designator.

    ``elevation`` on a runway is either one number for the whole strip or a
    table keyed by end for a strip whose ends disagree. A runway with neither
    is flat at the field's own height.
    """
    ends: dict[str, float] = {}
    for side in str(runway.get("runway") or "").split("/"):
        end = _designator(side)
        if end:
            ends[end] = field_elevation
    raw = runway.get("elevation")
    if isinstance(raw, dict):
        for end in ends:
            try:
                if raw.get(end) is not None:
                    ends[end] = float(raw[end])
            except (TypeError, ValueError):
                pass
    elif isinstance(raw, (int, float)) and not isinstance(raw, bool):
        ends = {end: float(raw) for end in ends}
    return ends


def runway_elevation(airport: dict | None, end: str) -> float:
    """The height of the ground at the threshold of ``end``, in feet.

    A published approach crosses the threshold at its own height, and a
    recording touches down on it, so both hang off this number rather than the
    field's reference height. The wheel on the tarmac reads zero.
    """
    if not airport:
        return 0.0
    field_elevation = float(airport.get("elevation") or 0)
    want = _designator(end)
    for runway in airport.get("runways") or []:
        ends = _runway_elevations(runway, field_elevation)
        if want and want in ends:
            return ends[want]
    return field_elevation


# How far off a runway centreline a point can be and still be over that strip's
# ground: half a mile covers the strip, its shoulders and a slightly mis-flown
# final, and the nearest band wins where two runways cross.
GROUND_BAND_NM = 0.5
# Inside this of an aerodrome reference point the aircraft is at that field,
# whichever other field has a runway that lines up with its nose. It is the
# flare and the roll-out this is for, not a mile out on final: at a mile, a
# neighbouring field's approach can be nearer to the aircraft than the one it
# is landing at, and the runway in front is the honest answer there.
ON_TOP_NM = 0.75
# And a runway ahead only decides the field inside this; beyond it the aircraft
# is not on anybody's final, it is just closer to a different patch of world.
BEYOND_NM = 15.0


def ground_elevation(airport: dict | None, x: float, y: float) -> float:
    """The height of the ground under a point, in feet.

    A flat field is one number and there is nothing else to ask. Where its
    runways disagree, the ground under the aircraft is the one it is over: a
    strip is flat across its width and even along its length between its two
    threshold heights, so the middle of Lukla is halfway up the ramp and the
    extended centreline carries the threshold's height out over the final.

    Every "above the ground" figure the deck works out goes through here, so a
    field with two heights is never measured against the wrong one.
    """
    if not airport:
        return 0.0
    field_elevation = float(airport.get("elevation") or 0)
    lengths = runway_ends(airport)
    best_lateral = GROUND_BAND_NM
    best_height = field_elevation
    for runway in airport.get("runways") or []:
        ends = _runway_elevations(runway, field_elevation)
        if len(ends) != 2:
            continue
        if all(abs(height - field_elevation) < 1e-6 for height in ends.values()):
            continue
        (end_a, height_a), (end_b, height_b) = list(ends.items())
        length = lengths.get(end_a) or lengths.get(end_b) or 0
        if not length:
            continue
        ax, ay = runway_threshold(airport, end_a, length)
        bx, by = runway_threshold(airport, end_b, length)
        dx, dy = bx - ax, by - ay
        span = math.hypot(dx, dy)
        if not span:
            continue
        # ``along`` is a fraction of the strip and may fall outside it - an
        # aircraft on final is before its threshold - while ``lateral`` is
        # measured from the centreline wherever along the axis the point is.
        along = ((x - ax) * dx + (y - ay) * dy) / (span * span)
        lateral = abs((x - ax) * dy - (y - ay) * dx) / span / geo.STUDS_PER_NM
        if lateral >= best_lateral:
            continue
        best_lateral = lateral
        best_height = height_a + (height_b - height_a) * min(1.0, max(0.0, along))
    return best_height


# How far out a final still belongs to the runway it is aimed at, and how far
# off that centreline the aircraft may be and still be flying it. The window is
# the published-path one; a transit across the extended centreline is not a
# final, so the same twelve degrees the glideslope corridor uses applies here.
FINAL_MAX_NM = 12.0
FINAL_ALIGN_DEG = 12.0


def final_runway(
    airport: dict | None, x: float, y: float, heading: float
) -> tuple[str, float] | None:
    """The runway at this field the aircraft is on final for, and how far out.

    A final is a line, not a circle: the aircraft has to be before a threshold,
    inside the corridor that runway's course implies, and pointing down it.
    Returns None when nothing at this field is in front of the nose.
    """
    if not airport:
        return None
    best: tuple[float, str, float] | None = None
    for end, length in runway_ends(airport).items():
        if not length:
            continue
        course = runway_course(end)
        if abs(geo.norm180(float(heading or 0) - course)) > FINAL_ALIGN_DEG:
            continue
        tx, ty = runway_threshold(airport, end, length)
        rad = math.radians(course)
        ux, uy = math.sin(rad), -math.cos(rad)
        dx, dy = x - tx, y - ty
        # Positive along is before the threshold, on final.
        along = -(dx * ux + dy * uy) / geo.STUDS_PER_NM
        if not 0.0 <= along <= FINAL_MAX_NM:
            continue
        lateral = abs(dx * uy - dy * ux) / geo.STUDS_PER_NM
        if lateral > along * math.tan(math.radians(FINAL_ALIGN_DEG)) + 0.15:
            continue
        if best is None or lateral < best[0]:
            best = (lateral, end, along)
    return None if best is None else (best[1], best[2])


def field_for(
    x: float, y: float, heading: float | None = None
) -> tuple[dict, float]:
    """The field the aircraft is flying to, and its distance from it.

    `nearest` is the right answer for an aircraft on the ground, taxiing or
    crossing the middle of the world: the field it is parked on is the field.
    On final it is the wrong question. A threshold is a mile or two from the
    aerodrome reference point, and a neighbouring field can be closer to the
    aircraft than the one it is landing at - Lukla's 09 approach sits inside
    Perth's patch and its 27 approach reaches towards Scampton - so the deck
    would name the wrong airport, quote its ATIS, hang its glideslope and
    measure its radio altitude against somebody else's ground.

    So a runway in front of the nose wins, and the nearest field is the
    fallback. The distance returned is to the field itself, which is what every
    caller's "close enough to measure against the ground" test means.
    """
    if heading is not None:
        best: tuple[float, dict] | None = None
        for airport in AIRPORTS:
            if not final_runway(airport, x, y, heading):
                continue
            distance = geo.distance_nm(x, y, airport["x"], airport["y"])
            if best is None or distance < best[0]:
                best = (distance, airport)
        # A field the aircraft is on top of is that field, whatever is on final
        # to a runway twelve miles away. This is the landing itself: over the
        # threshold of a 1,547 ft strip, some other aerodrome's approach can
        # still see the aircraft on its centreline, and naming that one leaves
        # the deck measuring radio altitude against a hillside it is not near.
        close = nearest(x, y)
        if close[1] <= ON_TOP_NM:
            return close
        if best and best[0] <= BEYOND_NM:
            return best[1], best[0]
    return nearest(x, y)


def runway_threshold(airport: dict, end: str, length_ft: float) -> tuple[float, float]:
    """Where the landing threshold is, from the field position and strip length.

    The published position is the aerodrome reference point - the middle of the
    field - so the threshold for a landing on ``end`` is half a runway away on
    the reciprocal heading. No plate publishes surveyed thresholds, and this is
    the same approximation the runway lengths themselves come from.
    """
    half = (length_ft / 2) / geo.FT_PER_NM * geo.STUDS_PER_NM
    return geo.project(airport["x"], airport["y"], runway_course(end) + 180.0, half)


def approach_path(
    own: dict, preferred: tuple[str, str] | None = None
) -> dict | None:
    """The runway the aircraft is on final for, and how far off its path it is.

    This is Mode 5's input and the approach alert's arithmetic in one place, so
    the two can never disagree about the path. It looks for the *closest runway
    ahead* - not the filed destination - because the runway in front of the nose
    is the runway, whether it was filed, vectored or flown visually. A candidate
    has to be inside the published window, within a few degrees of the runway
    course and inside the corridor that    course implies, and the best of them is the nearest.

    ``preferred`` is the runway the aircraft is known to be cleared for, when
    something knows it - the practice replay, for one. At IRFD the parallel
    runways are collinear in this world's data, so geometry cannot tell 07C from
    07L or 07R; without the hint the nearest threshold wins, which is harmless
    for the warning maths but wrong on the label.
    """
    x, y = float(own.get("x") or 0), float(own.get("y") or 0)
    heading = float(own.get("hdg") or 0)
    altitude = float(own.get("alt") or 0)
    candidates: list[dict] = []
    for icao, ends in APPROACHES.items():
        field = positioned(icao)
        if not field:
            continue
        if geo.distance_nm(x, y, field["x"], field["y"]) > GLIDESLOPE_MAX_NM + 2:
            continue
        lengths = runway_ends(field)
        for end, spec in ends.items():
            length = lengths.get(end)
            if not length:
                continue
            course = runway_course(end)
            if abs(geo.norm180(heading - course)) > ALIGN_DEG:
                continue
            threshold = runway_threshold(field, end, length)
            rad = math.radians(course)
            ux, uy = math.sin(rad), -math.cos(rad)
            dx, dy = x - threshold[0], y - threshold[1]
            # Positive *along* is before the threshold, on final.
            along = -(dx * ux + dy * uy) / geo.STUDS_PER_NM
            lateral = abs(dx * uy - dy * ux) / geo.STUDS_PER_NM
            if not GLIDESLOPE_MIN_NM <= along <= GLIDESLOPE_MAX_NM:
                continue
            if lateral > along * math.tan(math.radians(ALIGN_DEG)) + 0.15:
                continue
            # The path crosses the threshold at the threshold's own height, so
            # a strip that climbs (Lukla) is not measured from the field's
            # reference height, which is neither end.
            elevation = runway_elevation(field, end)
            angle = float(spec["angle"])
            tch = float(spec.get("tch") or TCH_DEFAULT)
            minimums_ft, minimums_kind = approach_minimums(spec)
            path_ft = along * geo.FT_PER_NM
            ideal = path_height(angle, tch, along) + elevation
            delta = altitude - ideal
            candidate = {
                "icao": icao,
                "runway": end,
                "course": course,
                "angle": angle,
                "tch": round(tch),
                "distanceNm": round(along, 2),
                "lateralNm": round(lateral, 2),
                "idealFt": round(ideal),
                "actualFt": round(altitude),
                "deltaFt": round(delta),
                "dots": round(math.degrees(math.atan2(delta, path_ft)) / DOT_DEG, 2),
                "aligned": True,
                "chart": spec.get("chart"),
                "chartId": spec.get("chartId"),
                "chartTitle": spec.get("title"),
                "kind": spec.get("kind"),
                # The height the MINIMUMS callout belongs at, and whether the
                # chart publishes it as a decision height or an MDA. The client
                # remembers this when the path leaves its window in the flare.
                "minimumsFt": minimums_ft,
                "minimums": minimums_kind,
                # The strip itself, so the deck can dead reckon a touchdown
                # against it: an aircraft on final is not an aircraft about to
                # hit the ground under its nose, and the length is what tells
                # the two apart.
                "runwayLengthFt": round(length),
            }
            candidates.append(candidate)
    if not candidates:
        return None
    if preferred:
        want_icao = str(preferred[0] or "").upper()
        want_end = str(preferred[1] or "").upper()
        for candidate in candidates:
            if candidate["icao"] == want_icao and candidate["runway"] == want_end:
                return candidate
        if not want_end:
            # "This field, whichever runway": a flight cleared to an aerodrome
            # should not be judged against a neighbour's glideslope.
            mine = [c for c in candidates if c["icao"] == want_icao]
            if mine:
                return min(mine, key=lambda c: c["distanceNm"])
    # The path the aircraft is judged against belongs to the field it is flying
    # to. This world is small enough that two aerodromes can share a centreline
    # and a neighbour's threshold can be nearer along than the runway in front,
    # and a caution about somebody else's glideslope is worse than none.
    field, _ = field_for(x, y, heading)
    mine = [c for c in candidates if c["icao"] == field.get("icao")]
    return min(mine or candidates, key=lambda c: c["distanceNm"])
