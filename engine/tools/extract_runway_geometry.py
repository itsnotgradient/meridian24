"""Measure each runway from the game's own ground charts.

The strip a deck draws on the moving map must sit on the pavement the ground
chart paints, for every field, at every zoom. The published length and the
designator heading are rounded game data: they are close on most fields and
wrong on some - Larnaca's chart strip runs 64 degrees, not 90, and its drawn
outline is a little longer than the published figure. So the chart outline is
the reference: every runway is measured from `assets/maps/<ICAO>/GROUND.svg`
itself - centre, heading, length and width, in the same chart units the map
draws that chart in - and the map draws the strip from those numbers.

Runways are drawn in the chart's "Runways / Buildings" layer as filled
quadrilaterals on the larger fields and as a stroked centreline on the small
ones. Transforms (matrix, translate, scale, rotate) are followed, curves are
flattened, and every subpath is measured on its own, so a path that carries
several shapes cannot smear them into one box. A closed outline becomes its
smallest rectangle (centre, length, width, axis); an open line becomes the
segment between its ends.

To handle a field whose chart carries other long shapes (buildings, aprons)
the published runways are matched to the drawn shapes by length, designator
heading, distance from the field reference and a width sanity check. A runway
that cannot be matched is left out; the map then falls back to the published
length and designator heading at the field reference.

Run from the repository root:

    python engine/tools/extract_runway_geometry.py
"""

from __future__ import annotations

import json
import math
import re
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / "assets" / "data"
MAPS = ROOT / "assets" / "maps"

INKSCAPE = "{http://www.inkscape.org/namespaces/inkscape}"

# One chart unit is a hundred studs; the feed's stud is 3307.14286 to the
# nautical mile, and a nautical mile is 6076.12 ft. The map draws the ground
# chart in these units directly, so the strip is sized in the same feet.
FT_PER_UNIT = 6076.12 * 100 / 3307.14286

# A runway is a long, thin shape. The floor keeps taxiway stubs out; the aspect
# and width keep buildings and aprons out.
MIN_FT = 450
MIN_ASPECT = 3.2
MAX_WIDTH_FT = 400
# Runways sit on their field; an apron or building far from the reference point
# cannot be one.
MAX_FIELD_DISTANCE = 30.0
# A drawn outline and its own centreline are two drawings of one pavement; keep
# one row per place.
SAME_PLACE = 0.7
HEADING_TOLERANCE = 45.0
HEADING_SCORE = 60.0
LENGTH_SCORE = 3.0
DISTANCE_SCORE = 10.0

NUMBER = r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?"
TOKEN = re.compile(r"[A-Za-z]|" + NUMBER)
CURVE_STEPS = 8

IGNORED = {"defs", "marker", "symbol", "clipPath", "mask"}


def matrix_mul(a, b):
    a0, a1, a2, a3, a4, a5 = a
    b0, b1, b2, b3, b4, b5 = b
    return (
        a0 * b0 + a2 * b1,
        a1 * b0 + a3 * b1,
        a0 * b2 + a2 * b3,
        a1 * b2 + a3 * b3,
        a0 * b4 + a2 * b5 + a4,
        a1 * b4 + a3 * b5 + a5,
    )


def parse_transform(text: str):
    """The matrix an SVG transform list applies, in document order."""
    matrix = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
    for name, args in re.findall(r"(\w+)\(([^)]*)\)", text or ""):
        values = [float(v) for v in re.split(r"[ ,]+", args.strip()) if v]
        if name == "matrix" and len(values) == 6:
            step = tuple(values)
        elif name == "translate" and values:
            step = (1.0, 0.0, 0.0, 1.0, values[0], values[1] if len(values) > 1 else 0.0)
        elif name == "scale" and values:
            step = (values[0], 0.0, 0.0, values[1] if len(values) > 1 else values[0], 0.0, 0.0)
        elif name == "rotate" and values:
            angle = math.radians(values[0])
            cos_a, sin_a = math.cos(angle), math.sin(angle)
            step = (cos_a, sin_a, -sin_a, cos_a, 0.0, 0.0)
            if len(values) == 3:
                cx, cy = values[1], values[2]
                step = matrix_mul(
                    matrix_mul((1.0, 0.0, 0.0, 1.0, cx, cy), step),
                    (1.0, 0.0, 0.0, 1.0, -cx, -cy),
                )
        else:
            continue
        matrix = matrix_mul(matrix, step)
    return matrix


def apply(matrix, x: float, y: float) -> tuple[float, float]:
    return (
        matrix[0] * x + matrix[2] * y + matrix[4],
        matrix[1] * x + matrix[3] * y + matrix[5],
    )


def _bezier(points, steps):
    out = []
    for step in range(1, steps + 1):
        t = step / steps
        work = list(points)
        while len(work) > 1:
            work = [
                (
                    work[i][0] + (work[i + 1][0] - work[i][0]) * t,
                    work[i][1] + (work[i + 1][1] - work[i][1]) * t,
                )
                for i in range(len(work) - 1)
            ]
        out.append(work[0])
    return out


def outlines(d: str) -> list[list[tuple[float, float]]]:
    """Every subpath of an SVG path, flattened to points."""
    tokens = TOKEN.findall(d or "")
    position = (0.0, 0.0)
    start = (0.0, 0.0)
    control = None
    command = None
    subpaths: list[list[tuple[float, float]]] = []
    current: list[tuple[float, float]] = []
    index = 0

    def read(count: int) -> list[float]:
        nonlocal index
        values = [float(token) for token in tokens[index : index + count]]
        index += count
        return values

    while index < len(tokens):
        token = tokens[index]
        if token.isalpha():
            command = token
            index += 1
            if command in "zZ":
                if current:
                    current.append(start)
                position = start
                control = None
            continue
        if command is None:
            break
        letter = command.upper()
        relative = command.islower()

        def place(x: float, y: float) -> tuple[float, float]:
            return (position[0] + x, position[1] + y) if relative else (x, y)

        try:
            if letter in "ML":
                x, y = read(2)
                if letter == "M":
                    if current:
                        subpaths.append(current)
                    current = []
                    start = place(x, y)
                    command = "l" if relative else "L"
                position = place(x, y)
                current.append(position)
                control = None
            elif letter == "H":
                (x,) = read(1)
                position = (position[0] + x if relative else x, position[1])
                current.append(position)
                control = None
            elif letter == "V":
                (y,) = read(1)
                position = (position[0], position[1] + y if relative else y)
                current.append(position)
                control = None
            elif letter == "C":
                x1, y1, x2, y2, x, y = read(6)
                c1, c2, end = place(x1, y1), place(x2, y2), place(x, y)
                current += _bezier([position, c1, c2, end], CURVE_STEPS)
                control, position = c2, end
            elif letter == "S":
                x2, y2, x, y = read(4)
                c1 = (
                    (
                        position[0] + (position[0] - control[0]),
                        position[1] + (position[1] - control[1]),
                    )
                    if control
                    else position
                )
                c2, end = place(x2, y2), place(x, y)
                current += _bezier([position, c1, c2, end], CURVE_STEPS)
                control, position = c2, end
            elif letter == "Q":
                x1, y1, x, y = read(4)
                c1, end = place(x1, y1), place(x, y)
                current += _bezier([position, c1, end], CURVE_STEPS)
                control, position = c1, end
            elif letter == "T":
                x, y = read(2)
                c1 = (
                    (
                        position[0] + (position[0] - control[0]),
                        position[1] + (position[1] - control[1]),
                    )
                    if control
                    else position
                )
                end = place(x, y)
                current += _bezier([position, c1, end], CURVE_STEPS)
                control, position = c1, end
            elif letter == "A":
                _rx, _ry, _turn, _large, _sweep, x, y = read(7)
                position = place(x, y)
                current.append(position)
                control = None
            else:
                return subpaths
        except (IndexError, ValueError):
            break
    if current:
        subpaths.append(current)
    return subpaths


def hull(points):
    """The convex hull, so the rectangle fit is not moved by a stray vertex."""
    points = sorted(set((round(x, 5), round(y, 5)) for x, y in points))
    if len(points) < 3:
        return points

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower = []
    upper = []
    for point in points:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], point) <= 0:
            lower.pop()
        lower.append(point)
    for point in reversed(points):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], point) <= 0:
            upper.pop()
        upper.append(point)
    return lower[:-1] + upper[:-1]


def rectangle(points):
    """(x, y, length, width, axis) of the smallest rectangle around the points."""
    corners = hull(points)
    if len(corners) < 3:
        return None
    best = None
    for index in range(len(corners)):
        ax, ay = corners[index]
        bx, by = corners[(index + 1) % len(corners)]
        dx, dy = bx - ax, by - ay
        span = math.hypot(dx, dy)
        if not span:
            continue
        ux, uy = dx / span, dy / span
        vx, vy = -uy, ux
        us = [p[0] * ux + p[1] * uy for p in corners]
        vs = [p[0] * vx + p[1] * vy for p in corners]
        along, across = max(us) - min(us), max(vs) - min(vs)
        area = along * across
        if best is not None and area >= best[0]:
            continue
        mid_u = (max(us) + min(us)) / 2
        mid_v = (max(vs) + min(vs)) / 2
        x = mid_u * ux + mid_v * vx
        y = mid_u * uy + mid_v * vy
        if along >= across:
            best = (area, x, y, along, across, math.degrees(math.atan2(ux, -uy)) % 180)
        else:
            best = (area, x, y, across, along, math.degrees(math.atan2(vx, -vy)) % 180)
    return None if best is None else best[1:]


def measure(points):
    """(x, y, length, width, axis, closed) of a drawn shape, or None."""
    if len(points) < 2:
        return None
    if len(hull(points)) < 3:
        (ax, ay), (bx, by) = points[0], points[-1]
        span = math.hypot(bx - ax, by - ay)
        if span < 1e-9:
            return None
        return (
            (ax + bx) / 2,
            (ay + by) / 2,
            span,
            0.0,
            math.degrees(math.atan2(bx - ax, -(by - ay))) % 180,
            False,
        )
    box = rectangle(points)
    return None if box is None else (*box, True)


def drawn(chart: str):
    """Every runway-shaped line or outline in a chart.

    Each row is a dict: x, y (chart units), length/widh in feet, axis in degrees,
    closed, and whether the shape sits in the chart's own runway layer.
    """
    root = ET.fromstring(chart)
    found = []

    def add(points, runway_layer):
        measured = measure(points)
        if not measured:
            return
        x, y, along, across, axis, closed = measured
        feet = along * FT_PER_UNIT
        width = across * FT_PER_UNIT
        if feet < MIN_FT:
            return
        if width > 0:
            if along / across < MIN_ASPECT:
                return
            if width > MAX_WIDTH_FT:
                return
        found.append(
            {
                "x": x,
                "y": y,
                "feet": feet,
                "width": width,
                "axis": axis,
                "closed": closed,
                "runway_layer": runway_layer,
            }
        )

    def walk(node, matrix, ignored=False, layer=""):
        tag = node.tag.split("}")[-1]
        if ignored or tag in IGNORED:
            return
        transform = node.get("transform")
        if transform:
            matrix = matrix_mul(matrix, parse_transform(transform))
        layer = node.get(INKSCAPE + "label") or layer
        runway_layer = "runway" in layer.lower()
        if tag == "path":
            for sub in outlines(node.get("d") or ""):
                add([apply(matrix, x, y) for x, y in sub], runway_layer)
        elif tag == "rect":
            try:
                x0 = float(node.get("x") or 0)
                y0 = float(node.get("y") or 0)
                w = float(node.get("width") or 0)
                h = float(node.get("height") or 0)
            except ValueError:
                w = h = 0.0
            if w > 0 and h > 0:
                corners = [
                    apply(matrix, x0, y0),
                    apply(matrix, x0 + w, y0),
                    apply(matrix, x0 + w, y0 + h),
                    apply(matrix, x0, y0 + h),
                ]
                add(corners, runway_layer)
        elif tag in ("polyline", "polygon"):
            values = [float(v) for v in re.split(r"[ ,]+", (node.get("points") or "").strip()) if v]
            points = [
                apply(matrix, values[i], values[i + 1])
                for i in range(0, len(values) - 1, 2)
            ]
            if points:
                add(points, runway_layer)
        elif tag == "line":
            try:
                points = [
                    apply(matrix, float(node.get("x1") or 0), float(node.get("y1") or 0)),
                    apply(matrix, float(node.get("x2") or 0), float(node.get("y2") or 0)),
                ]
            except ValueError:
                points = []
            if points:
                add(points, runway_layer)
        for child in node:
            walk(child, matrix, ignored, layer)

    walk(root, (1.0, 0.0, 0.0, 1.0, 0.0, 0.0))
    return found


def near_field(rows, ref_x, ref_y):
    """The shapes close enough to a field reference to belong to its runways."""
    kept = []
    for row in rows:
        if math.hypot(row["x"] - ref_x, row["y"] - ref_y) > MAX_FIELD_DISTANCE:
            continue
        kept.append(row)
    if any(row["runway_layer"] for row in kept):
        kept = [row for row in kept if row["runway_layer"]]
    return kept


def unique_shapes(rows):
    """One row per pavement: an outline wins over its own centreline."""
    ordered = sorted(
        rows,
        key=lambda row: (not row["closed"], -row["width"], -row["feet"]),
    )
    kept = []
    for row in ordered:
        if any(
            math.hypot(row["x"] - other["x"], row["y"] - other["y"]) < SAME_PLACE
            and turn(row["axis"], other["axis"]) < 4
            and abs(row["feet"] - other["feet"]) <= max(120.0, other["feet"] * 0.12)
            for other in kept
        ):
            continue
        kept.append(row)
    return kept


def published_ft(text: str) -> float:
    match = re.search(r"([\d,]+(?:\.\d+)?)\s*ft", str(text))
    if match:
        return float(match.group(1).replace(",", ""))
    match = re.search(r"([\d,]+(?:\.\d+)?)\s*m", str(text))
    return float(match.group(1).replace(",", "")) * 3.28084 if match else 0.0


def designator_heading(end: str) -> float | None:
    match = re.match(r"(\d+)", end)
    return None if not match else int(match.group(1)) % 36 * 10


def turn(a: float, b: float) -> float:
    """The smaller angle between two axes, in degrees."""
    return abs((a - b + 90) % 180 - 90)


def norm180(angle: float) -> float:
    return (angle + 180) % 360 - 180


def match(airport: dict, drawn_rows: list) -> dict:
    """The charted geometry of each published runway, where it can be pinned.

    Every runway/strip pair is scored, and the best pairs are taken first, so
    two parallel strips of the same length land on different runways instead of
    both matching the first one. The chart is the truth for length and width;
    the published figures only say which drawn shape is which runway.
    """
    ref_x = float(airport.get("x") or 0) / 100
    ref_y = float(airport.get("y") or 0) / 100
    wanted = []
    for runway in airport.get("runways") or []:
        name = str(runway.get("runway") or "")
        ends = [part.strip() for part in name.split("/")]
        first = designator_heading(ends[0]) if ends else None
        feet = published_ft(runway.get("length"))
        if first is None or feet <= 0:
            continue
        wanted.append((name, first, feet))

    pairs = []
    for name, first, feet in wanted:
        for index, shape in enumerate(drawn_rows):
            if shape["feet"] < feet * 0.55 or shape["feet"] > feet * 1.6:
                continue
            angle = turn(shape["axis"], first)
            if angle > HEADING_TOLERANCE:
                continue
            aspect = shape["feet"] / shape["width"] if shape["width"] > 0 else 40.0
            score = (
                abs(shape["feet"] - feet) / feet * LENGTH_SCORE
                + angle / HEADING_SCORE
                + math.hypot(shape["x"] - ref_x, shape["y"] - ref_y) / DISTANCE_SCORE
                + (0.0 if shape["closed"] and shape["width"] > 0 else 0.35)
                + max(0.0, shape["width"] - 250.0) / 150.0
                + (0.25 if aspect < 5.0 else 0.0)
            )
            pairs.append((score, name, index, first))

    rows: dict[str, dict] = {}
    used_shapes: set[int] = set()
    taken: set[str] = set()
    for _score, name, index, first in sorted(pairs):
        if name in taken or index in used_shapes:
            continue
        shape = drawn_rows[index]
        # Orient the strip so the first designator's heading points down the
        # runway: its label end is the threshold that designator names.
        heading = shape["axis"]
        if abs(norm180(heading - first)) > 90:
            heading = (heading + 180) % 360
        row = {
            "x": round(shape["x"] * 100),
            "y": round(shape["y"] * 100),
            "heading": round(heading % 360, 1),
            "lengthFt": round(shape["feet"]),
        }
        if shape["width"] > 0:
            row["widthFt"] = round(shape["width"], 1)
        rows[name] = row
        taken.add(name)
        used_shapes.add(index)
    return rows


def main() -> None:
    airports = {
        item["icao"]: item
        for item in json.loads((DATA / "airports.json").read_text(encoding="utf-8"))
    }
    runways: dict[str, dict] = {}
    for icao, airport in sorted(airports.items()):
        chart_path = MAPS / icao / "GROUND.svg"
        wanted = len(airport.get("runways") or [])
        if wanted == 0 or not chart_path.exists():
            continue
        ref_x = float(airport.get("x") or 0) / 100
        ref_y = float(airport.get("y") or 0) / 100
        rows = unique_shapes(near_field(drawn(chart_path.read_text(encoding="utf-8")), ref_x, ref_y))
        placed = match(airport, rows)
        if placed:
            runways[icao] = placed
        print(f"{icao}: {len(placed)}/{wanted} placed")
    payload = {
        "source": "assets/maps/<ICAO>/GROUND.svg runway outlines and stroked centrelines, measured in the chart's own units (the same frame the map draws the ground chart in)",
        "units": "x and y in chart units times 100; heading degrees clockwise from north, at the first designator's end; lengthFt and widthFt measured from the drawn pavement",
        "runways": runways,
    }
    (DATA / "runway_geometry.json").write_text(
        json.dumps(payload, indent=1, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    total = sum(len(rows) for rows in runways.values())
    print(f"wrote {total} runways at {len(runways)} fields -> assets/data/runway_geometry.json")


if __name__ == "__main__":
    main()
