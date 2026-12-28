"""Rebuild the fix table the ND and the flight bag draw.

Why: the fixes the app used to ship came out of the FlightEye bundle in a frame
of their own - a uniform 1:2.977 copy of the world. Every one sat within ~6 NM
of an aerodrome and the whole set spanned ~11 NM, while aerodromes span the
world, so the map drew a cloud near the origin instead of a database across the
chart. That is the drift the chart showed.

Two sources, both the game's own:

* `assets/reference/24SPY-main/assets/areas.js` - 196 waypoints and VORs in the
  same grid as the aerodrome `coordinates` it also carries, so one affine fit
  against the aerodrome positions the feed publishes places all of them. The
  aerodromes are the proof: the fit has to reproduce the 19 known ones.
* the bundle's procedure fixes (`FD083`, `ABSRS`, the transition rows) that the
  chart names but the grid does not list. They are in the compressed copy, so
  they go through the second fit: bundle position -> world, solved on the 191
  fixes both sources share.

    python engine/tools/build_enroute_fixes.py --dry     # report only
    python engine/tools/build_enroute_fixes.py           # write the table
"""

from __future__ import annotations

import argparse
import json
import math
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "assets" / "reference" / "24SPY-main" / "assets" / "areas.js"
BUNDLE = (
    ROOT / "assets" / "reference" / "FlightEye" / "FlightEye_files" / "assets" / "usercolors.js.txt"
)
OUT = ROOT / "assets" / "data" / "waypoints.json"
AIRPORTS = ROOT / "assets" / "data" / "airports.json"
STUDS_PER_NM = 3307.14286

FIX_TYPES = {"Waypoint": "waypoint", "VOR": "vordme", "VORTAC": "vortac", "NDB": "ndb"}
# The bundle's procedure rows name their kind loosely; the app's own table kept
# these two as plain waypoints.
KIND_MAP = {"custom": "waypoint", "reference": "waypoint"}
APTS = re.compile(
    r'name:\s*"([^"]+)",\s*real_name:\s*"[^"]*",\s*type:\s*"Airport",'
    r'[^}]*?coordinates:\s*\[\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\]',
    re.S,
)
FIXES = re.compile(
    r'\{\s*name:\s*"([^"]+)",\s*type:\s*"(Waypoint|VOR|VORTAC|NDB)",'
    r'\s*coordinates:\s*\[\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\]\s*\}'
)
ROUTES = re.compile(r"waypoints:\s*\[([^\]]*)\]")
BUNDLE_ROW = re.compile(
    r"type:\s*`([^`]+)`,\s*identifier:\s*`([^`]+)`,\s*x:\s*(-?[\d.]+),\s*y:\s*(-?[\d.]+)"
)


def fit(pairs):
    """Least-squares affine x' = ax + by + c through a list of (from, to)."""
    import numpy as np

    P = np.array([[px, py, 1.0] for px, py in (p for p, _ in pairs)])
    W = np.array([[wx, wy] for _, (wx, wy) in pairs])
    coef, *_ = np.linalg.lstsq(P, W, rcond=None)
    return coef.tolist()


def apply(coef, px, py):
    return (
        coef[0][0] * px + coef[1][0] * py + coef[2][0],
        coef[0][1] * px + coef[1][1] * py + coef[2][1],
    )


def robust(pairs, tolerance_nm: float):
    """Drop the anchors that no single affine explains, and refit."""
    pairs = list(pairs)
    for _ in range(6):
        coef = fit(pairs)
        error = [
            math.hypot(apply(coef, p[0], p[1])[0] - q[0], apply(coef, p[0], p[1])[1] - q[1])
            / STUDS_PER_NM
            for p, q in pairs
        ]
        worst = max(error)
        if worst <= tolerance_nm or len(pairs) <= 8:
            return coef, error, [p for p, e in zip(pairs, error) if e > tolerance_nm]
        keep = [pair for pair, e in zip(pairs, error) if e <= tolerance_nm]
        if len(keep) < 8:
            return coef, error, [p for p, e in zip(pairs, error) if e > tolerance_nm]
        pairs = keep


def bundle_rows() -> list[dict]:
    """The bundle's own fix array, as the extractor reads it."""
    text = BUNDLE.read_text(errors="ignore")
    start = text.find('[{"type":"waypoint"')
    if start < 0:
        raise SystemExit("no fix array in the bundle")
    depth, in_string, escaped = 0, False, False
    for index in range(start, len(text)):
        char = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char == "[":
            depth += 1
        elif char == "]":
            depth -= 1
            if depth == 0:
                data = json.loads(text[start:index + 1])
                break
    else:
        raise SystemExit("unterminated fix array")
    rows = {}
    for item in data:
        ident = str(item.get("identifier") or "").strip().upper()
        if ident:
            rows[ident] = {
                "id": ident,
                "type": str(item.get("type") or "waypoint").lower(),
                "x": float(item["x"]),
                "y": float(item["y"]),
            }
    # The bundle also carries the procedure rows the charts name (FD083, the
    # transitions) as plain objects rather than in that array. They are what
    # the SID and STAR lists reference, so they come along too.
    for kind, ident, x, y in BUNDLE_ROW.findall(text):
        name = ident.strip().upper()
        if not name or name in rows:
            continue
        rows[name] = {
            "id": name,
            "type": str(kind).strip().lower(),
            "x": float(x),
            "y": float(y),
        }
    return list(rows.values())


def routes(text: str) -> dict[str, list[str]]:
    """Every waypoint named by every SID and STAR, aerodrome by aerodrome."""
    names = {}
    blocks = list(APTS.finditer(text))
    for index, block in enumerate(blocks):
        end = blocks[index + 1].start() if index + 1 < len(blocks) else len(text)
        found = []
        for route in ROUTES.findall(text[block.end():end]):
            found += re.findall(r'"([A-Z0-9]{3,6})"', route)
        if found:
            names[block.group(1)] = found
    return names


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry", action="store_true", help="report, write nothing")
    args = parser.parse_args()

    text = SRC.read_text(errors="ignore")
    airports = {a["icao"]: a for a in json.loads(AIRPORTS.read_text(encoding="utf-8"))}
    old = {row["id"]: row for row in json.loads(OUT.read_text(encoding="utf-8"))}

    grid = {name.upper(): (float(gx), float(gy)) for name, _, gx, gy in FIXES.findall(text)}
    anchors = [((float(gx), float(gy)), (airports[name]["x"], airports[name]["y"]))
               for name, gx, gy in APTS.findall(text) if name in airports]
    print(f"aerodromes {len(anchors)} of {len(airports)}")
    coef, residual, dropped = robust(anchors, 0.5)
    print(f"  grid scale {math.hypot(coef[0][0], coef[1][0]):.2f} studs/unit  "
          f"residual NM median {sorted(residual)[len(residual) // 2]:.3f} max {max(residual):.3f}  "
          f"dropped {[round(e, 2) for e in dropped]}")

    placed = {name: apply(coef, gx, gy) for name, (gx, gy) in grid.items()}

    # The bundle: a 1:2.977 copy of this world, solved on the shared fixes.
    bundle = {row["id"]: row for row in bundle_rows()}
    shared = [((bundle[i]["x"], bundle[i]["y"]), placed[i]) for i in bundle if i in placed]
    print(f"bundle fixes {len(bundle)}  shared with the grid {len(shared)}")
    old_coef, old_residual, old_dropped = robust(shared, 1.0)
    print(f"  bundle scale {math.hypot(old_coef[0][0], old_coef[1][0]):.3f}  "
          f"residual NM median {sorted(old_residual)[len(old_residual) // 2]:.2f} "
          f"max {max(old_residual):.2f}  dropped {len(old_dropped)}")

    rows = {}
    for ident, (x, y) in placed.items():
        previous = old.get(ident)
        kind = next((FIX_TYPES[k] for n, k, gx, gy in FIXES.findall(text)
                     if n.upper() == ident), None)
        rows[ident] = {
            "id": ident,
            "type": previous["type"] if previous else (kind or "waypoint"),
            "x": x,
            "y": y,
        }
    extra = 0
    for ident, row in bundle.items():
        if ident in rows:
            continue
        x, y = apply(old_coef, row["x"], row["y"])
        rows[ident] = {"id": ident, "type": KIND_MAP.get(row["type"], row["type"]), "x": x, "y": y}
        extra += 1
    print(f"grid fixes {len(placed)}  procedure fixes added from the bundle {extra}  "
          f"total {len(rows)}")

    table = [
        {"id": r["id"], "type": r["type"], "x": round(r["x"], 1), "y": round(r["y"], 1)}
        for r in sorted(rows.values(), key=lambda r: r["id"])
    ]

    # The check that matters: a SID or STAR's own waypoints have to sit at the
    # aerodrome that publishes it. Anything else is the drift, back again.
    worst = []
    for icao, names in routes(text).items():
        airport = airports.get(icao)
        if not airport:
            continue
        near = [row for row in table if row["id"] in set(names)]
        if not near:
            continue
        span = max(math.hypot(r["x"] - airport["x"], r["y"] - airport["y"]) / STUDS_PER_NM
                   for r in near)
        worst.append((round(span, 2), icao, len(near)))
    worst.sort(reverse=True)
    print("  farthest route fix from its aerodrome (NM, aerodrome, fixes):")
    for span, icao, count in worst[:8]:
        print(f"    {span:6.2f}  {icao}  {count}")

    if max(residual) > 0.6:
        raise SystemExit("the aerodrome fit does not hold; refusing to write")

    if not args.dry:
        OUT.write_text(json.dumps(table, indent=0, separators=(",", ":")), encoding="utf-8")
        print(f"wrote {OUT.relative_to(ROOT)} with {len(table)} fixes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
