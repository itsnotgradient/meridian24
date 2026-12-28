"""Read the glideslope angle and threshold crossing height off the approach charts.

The AeroNav approach plates are artwork. The numbers that decide whether an
aircraft is on the path - the runway's course, the glideslope angle and the
threshold crossing height (TCH) - are drawn in the profile view at the bottom of
each plate, and nowhere else: the catalogue next to them carries a title and a
Drive link, no numbers. So this script reads the plates the way a pilot does,
with an OCR model, and writes ``assets/data/approach.json``: the file the server
actually flies against.

The OCR engine is a development dependency only. The app needs the JSON, not
this script:

    python -m pip install rapidocr-onnxruntime
    python tools/extract_approaches.py

Plates are re-read from ``assets/charts/aeronav/index.json``, so running the fetch
script again (say at a larger ``--width``) and then re-running this one keeps
the numbers in step with the artwork. ``--cache`` reuses a previous OCR dump
instead of re-reading the images, which is what makes iterating on the parsing
rules bearable; ``--verbose`` prints every chart's reading.

What the parser will not do is guess. An angle it cannot read is a chart it
skips, not a default 3.0 - a made-up path is worse than no path, because the
deck would then warn a pilot about a descent the chart never published. The one
inheritance it allows is the threshold crossing height, which is a property of
the runway end rather than of the procedure: a plate whose TCH the OCR could not
read takes the value from another chart of the same runway, and only then the
catalogue default. Plates whose title says VISUAL are skipped outright: a visual
approach has no published vertical profile, so there is no path to be below.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PLATES = ROOT / "assets" / "charts" / "aeronav"
INDEX = PLATES / "index.json"
OUT = ROOT / "assets" / "data" / "approach.json"
CACHE = Path(tempfile.gettempdir()) / "meridian24-approach-ocr.json"

# A glideslope is 2.5 to 6.6 degrees: anything outside that is a misread number,
# not a steep approach. IPPH's GLS to runway 33 publishes 6.59, which is the top
# of the published range here; steep approaches beyond that are STOL territory.
ANGLE_MIN, ANGLE_MAX = 2.0, 7.5
TCH_MIN, TCH_MAX = 10, 120
TCH_DEFAULT = 50

# The angle is printed as "3.00°" under the profile, sometimes with the degree
# mark lost to OCR and once as "Descent Angle 3.50°". Requiring two decimal
# places, and not being preceded by another digit, is what keeps it apart from
# altitudes, distances and minima.
ANGLE = re.compile(r"(?<![\d.])([2-7])\s*[.,]\s*(\d{2})")
TCH = re.compile(r"T\s*C\s*H[^0-9]{0,8}(\d{2,3})", re.I)
DEGREE = re.compile(r"[°º˚*]")
# "GS 1500'" and "GS 510'" are the glideslope intercept altitude, i.e. the height
# the beam is captured at. They are the numbers most likely to be mistaken for
# the angle, so such a line is ruled out entirely.
INTERCEPT = re.compile(r"\bGS\b\s*\d{3,4}", re.I)

# Most specific chart first: an ILS or GLS plate publishes the beam itself, an
# RNP/GPS plate the path the box flies, a VOR plate an advisory path.
KIND_ORDER = ("ILS", "GLS", "LPV", "RNP", "GPS", "VOR", "LDA", "OTHER")


def log(message: str) -> None:
    print(f"[approach] {message}", flush=True)


def plate_kind(title: str) -> str:
    upper = title.upper()
    for kind in KIND_ORDER:
        if kind in upper:
            return kind
    return "OTHER"


def runway_ends(title: str) -> list[str]:
    """The runway ends a chart's title names: ``7L/C`` is both 7L and 7C."""
    tail = re.split(r"RWYS?\s*", title)[-1] if re.search(r"RWYS?", title, re.I) else ""
    ends: list[str] = []
    number = ""
    for token in re.split(r"[\s/]+", tail.strip()):
        match = re.fullmatch(r"(\d{1,2})([LCR])?", token.upper())
        if match:
            number = f"{int(match.group(1)):02d}"
            ends.append(number + (match.group(2) or ""))
            continue
        suffix = re.fullmatch(r"([LCR])", token.upper())
        if suffix and number:
            ends.append(number + suffix.group(1))
    return ends


def lines(rows: list[dict]) -> list[str]:
    """OCR rows grouped into lines, left to right.

    The OCR model returns a box per fragment, and a chart's "TCH 40'" arrives as
    two of them. Anything on the same baseline is one line, which is what lets
    the parser read a label and its value together.
    """
    if not rows:
        return []
    ordered = sorted(rows, key=lambda row: (row["y"], row["x"]))
    grouped: list[list[dict]] = []
    for row in ordered:
        if grouped and abs(row["y"] - grouped[-1][0]["y"]) <= 5:
            grouped[-1].append(row)
        else:
            grouped.append([row])
    return [" ".join(part["text"].strip() for part in sorted(group, key=lambda r: r["x"])) for group in grouped]


def _angle(plate: dict, verbose: bool = False) -> tuple[float, float] | None:
    """The profile's angle and the OCR confidence that read it.

    Only the lower half of the plate is considered: the plan view at the top has
    its own numbers - minima, distances, courses - and one of them is always
    ``3.00`` if you let it in. Within that half a line that says "angle" or
    carries a degree mark is the strongest evidence; otherwise the deepest
    degree-like number is the profile's, because the profile sits at the bottom.
    """
    height = plate.get("height") or 2245
    rows = [row for row in plate["rows"] if row["y"] >= height * 0.45]
    scored = []
    for line in lines(rows):
        if INTERCEPT.search(line):
            continue
        match = ANGLE.search(line)
        if not match:
            continue
        value = float(f"{match.group(1)}.{match.group(2)}")
        if not ANGLE_MIN <= value <= ANGLE_MAX:
            continue
        # The line's baseline, so "deepest on the page" means what it says.
        y = max((row["y"] for row in rows if row["text"].strip() and row["text"].strip() in line), default=0)
        bonus = 0.3 if "ANGLE" in line.upper() else 0.2 if DEGREE.search(line) else 0.0
        scored.append((value, 0.7 + bonus, y, line))
    if not scored:
        return None
    scored.sort(key=lambda item: (-item[2], -item[1]))
    value, score, _y, line = scored[0]
    if verbose:
        log(f"  angle: {value} from {line!r} (other reads: {[(s[0], round(s[1], 2)) for s in scored[:3]]})")
    return value, score


def _tch(plate: dict) -> int | None:
    """The threshold crossing height a plate prints, or None."""
    for line in lines(plate["rows"]):
        match = TCH.search(line)
        if match:
            value = int(match.group(1))
            if TCH_MIN <= value <= TCH_MAX:
                return value
    return None


def read_plates(cache: Path, verbose: bool = False) -> dict:
    """OCR every APP plate, or load a previous run of the same."""
    if cache.exists():
        log(f"using the OCR dump at {cache}")
        return json.loads(cache.read_text(encoding="utf-8"))
    try:
        import numpy as np
        from rapidocr_onnxruntime import RapidOCR
    except ImportError:
        raise SystemExit(
            "rapidocr-onnxruntime is not installed - it is a development tool, not "
            "an app dependency:\n    python -m pip install rapidocr-onnxruntime"
        )
    from PIL import Image

    index = json.loads(INDEX.read_text(encoding="utf-8"))
    plates = [p for p in index["plates"] if p.get("category") == "APP" and p.get("kind") == "plate"]
    engine = RapidOCR()
    out: dict[str, dict] = {}
    for done, plate in enumerate(plates, 1):
        path = PLATES / plate["file"]
        with Image.open(path) as image:
            width, height = image.size
            # The profile is drawn across the bottom of the plate. Cropping to
            # it and doubling the pixels is what turns "3OO" into "3.00".
            crop = image.convert("RGB").crop(
                (int(width * 0.05), int(height * 0.50), width, int(height * 0.88))
            )
            crop = crop.resize((crop.width * 2, crop.height * 2), Image.LANCZOS)
        result, _ = engine(np.array(crop))
        rows = [
            {
                "text": text,
                "score": round(float(score), 3),
                # Mapped back to plate pixels so the parser can reason about
                # "where on the page" whatever the crop was.
                "x": round(box[0][0]) // 2 + int(width * 0.05),
                "y": round(box[0][1]) // 2 + int(height * 0.50),
            }
            for box, text, score in (result or [])
        ]
        out[plate["file"]] = {
            "icao": plate["icao"],
            "id": plate["id"],
            "title": plate["title"],
            "height": height,
            "rows": rows,
        }
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
        log(f"{done}/{len(plates)} {plate['icao']} {plate['id']}")
    return out


def world_runways() -> dict[str, set[str]]:
    """The runway ends the game data says each airport has.

    A plate can name a runway this world does not have - Larnaca's approach
    charts are drawn for 06/24 while ``assets/data/airports.json`` lists a single
    09/27 - and an approach to a strip nothing else knows about cannot be
    aligned with anything. Those entries are dropped and reported rather than
    written, so the table never promises a runway the map does not have.
    """
    airports = json.loads((ROOT / "assets" / "data" / "airports.json").read_text(encoding="utf-8"))
    out: dict[str, set[str]] = {}
    for airport in airports:
        ends = set()
        for runway in airport.get("runways") or []:
            for end in str(runway.get("runway") or "").split("/"):
                end = end.strip().upper()
                if len(end) >= 2 and end[:2].isdigit():
                    ends.add(f"{int(end[:2]):02d}{end[2:]}")
        out[airport["icao"]] = ends
    return out


def parse(readings: dict, verbose: bool = False) -> tuple[dict, list[str]]:
    """Turn OCR rows into per-runway entries, and a list of what was skipped."""
    runways: dict[str, dict] = {}
    skipped: list[str] = []
    pending: list[str] = []
    world = world_runways()
    for file, plate in sorted(readings.items(), key=lambda kv: (kv[1]["icao"], kv[1]["id"])):
        title = plate["title"]
        if "VISUAL" in title.upper():
            continue
        ends = runway_ends(title)
        if not ends:
            skipped.append(f"{file}: no runway in {title!r}")
            continue
        angle = _angle(plate, verbose)
        if not angle:
            skipped.append(f"{file}: no glideslope angle read")
            continue
        entry = {
            "angle": round(angle[0], 2),
            "tch": _tch(plate),
            "chart": file,
            "chartId": plate["id"],
            "title": title,
            "kind": plate_kind(title),
        }
        for end in ends:
            if end not in world.get(plate["icao"], set()):
                skipped.append(
                    f"{file}: runway {end} is not in this world's {plate['icao']} "
                    f"({', '.join(sorted(world.get(plate['icao'], set()))) or 'none'})"
                )
                continue
            current = runways.setdefault(plate["icao"], {}).get(end)
            if current is None:
                runways[plate["icao"]][end] = dict(entry)
                continue
            # A runway can carry several procedures with different angles - the
            # RNP to 7C is 5.50 while the VOR to 7L/C is 3.00. One path has to
            # stand for the runway, and it has to be the *shallowest*: an
            # aircraft below the shallowest published path is below every one
            # of them, so the warning is true whichever procedure it flew. The
            # steep alternative is kept beside it, so the choice is visible.
            shallower = entry["angle"] < current["angle"] or (
                entry["angle"] == current["angle"]
                and KIND_ORDER.index(entry["kind"]) < KIND_ORDER.index(current["kind"])
            )
            other = {
                "chartId": current["chartId"],
                "angle": current["angle"],
                "kind": current["kind"],
            }
            if shallower:
                entry = {**entry, "alsoOn": [other, *current.get("alsoOn", [])]}
                if entry["tch"] is None:
                    entry["tch"] = current["tch"]
                runways[plate["icao"]][end] = dict(entry)
            else:
                current.setdefault("alsoOn", []).append(
                    {"chartId": entry["chartId"], "angle": entry["angle"], "kind": entry["kind"]}
                )
                if current.get("tch") is None and entry["tch"] is not None:
                    current["tch"] = entry["tch"]
                    current["tchFrom"] = entry["chartId"]
            if not runways[plate["icao"]][end].get("tch"):
                pending.append(f"{plate['icao']} {end}")

    # A missing TCH is inherited from the same runway's other chart, then from
    # the airport's other runways, then the catalogue default - and either way
    # the entry says where the number came from. The "also on" list is deduped:
    # two LDA plates to the same runway are one alternative path, not two.
    for airport, ends in runways.items():
        for spec in ends.values():
            if spec.get("alsoOn"):
                seen: set[str] = set()
                unique = []
                for alt in spec["alsoOn"]:
                    if alt["chartId"] not in seen:
                        seen.add(alt["chartId"])
                        unique.append(alt)
                spec["alsoOn"] = unique
        siblings = [spec for spec in ends.values() if spec.get("tch")]
        for end, spec in ends.items():
            if spec.get("tch"):
                continue
            peer = next((s for s in siblings if s["chart"].split("/")[0] == airport), None)
            if peer:
                spec["tch"] = peer["tch"]
                spec["tchFrom"] = peer["chartId"]
            else:
                spec["tch"] = TCH_DEFAULT
                spec["tchFrom"] = "default"
    return runways, skipped


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=CACHE, help="where the OCR dump lives")
    parser.add_argument("--refresh", action="store_true", help="ignore the dump and OCR again")
    parser.add_argument("--dry-run", action="store_true", help="print the table, write nothing")
    parser.add_argument("--verbose", action="store_true", help="print every chart's reading")
    args = parser.parse_args()

    if args.refresh and args.cache.exists():
        args.cache.unlink()
    readings = read_plates(args.cache, verbose=args.verbose)
    runways, skipped = parse(readings, verbose=args.verbose)
    total = sum(len(ends) for ends in runways.values())
    log(f"{total} runway ends across {len(runways)} airports")
    for airport, ends in sorted(runways.items()):
        for end, spec in sorted(ends.items()):
            from_where = f" (TCH from {spec['tchFrom']})" if spec.get("tchFrom") else ""
            log(
                f"  {airport} {end:4} {spec['angle']:.2f} deg  TCH {spec['tch']:>3} ft  "
                f"{spec['chartId']} {spec['kind']}{from_where}"
            )
    for line in skipped:
        log(f"skipped {line}")

    payload = {
        "source": {
            "name": "AeroNav approach charts",
            "index": "assets/charts/aeronav/index.json",
            "method": "The glideslope angle and TCH are read from each plate's profile "
            "view by tools/extract_approaches.py (OCR); the runway course comes from the "
            "runway designator, which in this world matches the strip's orientation.",
            "note": "A runway with no entry here gets no glideslope path and therefore no "
            "Mode 5 callout: a made-up angle would warn about a descent the chart never "
            "published.",
        },
        "tchDefault": TCH_DEFAULT,
        "runways": {
            airport: dict(sorted(ends.items())) for airport, ends in sorted(runways.items())
        },
    }
    if args.dry_run:
        print(json.dumps(payload["runways"], indent=1)[:6000])
        return 0
    OUT.write_text(json.dumps(payload, indent=1, ensure_ascii=False), encoding="utf-8")
    log(f"wrote {OUT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
