"""Fetch the AeroNav chart library for the airports Meridian 24 knows.

AeroNav (https://aeronav.space) publishes community charts for Roblox flight
simulators. Its whole catalogue is one static index - ``js/data.js`` - of
airports, each with charts carrying an id, a title, a category (TAXI, SID,
STAR, APP, REF) and a Google Drive file. There is no API and no bulk download;
this script is the bulk download.

What it does, once per chart:

  * download the Drive file (``uc?export=download&id=<id>``), caching the
    original bytes so a re-run does not fetch them twice;
  * an image is downscaled to plate width (A4, the size of the plates this
    project already ships) and written as a PNG under ``assets/charts/aeronav``;
  * a PDF cannot be drawn by the plate viewer (no PDF renderer is a dependency
    of this project), so it is stored as a document and linked instead;
  * the result is recorded in ``assets/charts/aeronav/index.json`` together with where
    it came from and the terms it came under, and ``SOURCE.md`` is rewritten
    with the same provenance in prose.

Downloads go to Google Drive rather than to aeronav.space, and the index is
fetched once: the site itself is not scraped.

Usage:
    python tools/fetch_aeronav.py                 # every plate for our airports
    python tools/fetch_aeronav.py --icao IRFD     # one airport
    python tools/fetch_aeronav.py --limit 3       # smoke test
    python tools/fetch_aeronav.py --width 3174    # a more legible plate size
    python tools/fetch_aeronav.py --all-airports  # include airports we do not fly
    python tools/fetch_aeronav.py --index-only    # just refresh index.json
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import re
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from PIL import Image  # noqa: E402

# The originals are 98 MP plates. Pillow's default bomb guard warns at 89 MP and
# refuses at twice that; these are charts, not an attack, so raise the ceiling
# explicitly rather than catch the warning.
Image.MAX_IMAGE_PIXELS = 400_000_000

INDEX_URL = "https://aeronav.space/js/data.js"
SITE = "https://aeronav.space"
DRIVE = "https://drive.google.com/uc?export=download&id="
PLATES = ROOT / "assets" / "charts" / "aeronav"
# Originals are cached outside the project: they are ~470 MB and exist only so a
# re-run does not fetch them twice.
CACHE = Path(tempfile.gettempdir()) / "meridian24-aeronav-cache"
INDEX_PATH = PLATES / "index.json"
SOURCE_PATH = PLATES / "SOURCE.md"

# A plate is drawn on a canvas that pans and zooms, but it is still a page: the
# shipped ground plates are 1587 px wide (A4 at 190 dpi), and resizing to the
# same size keeps a plate ~250 kB instead of the ~2.3 MB / 98 MP original.
DEFAULT_WIDTH = 1587
USER_AGENT = "Meridian24/1.0 (AeroNav plate fetch; local EFB)"

LICENCE_NOTE = (
    "AeroNav publishes these charts free to view but states no reuse licence. "
    "They are community artwork for Roblox flight simulators, bundled here with "
    "attribution to AeroNav; get AeroNav's permission before redistributing "
    "them further."
)


def log(message: str) -> None:
    print(f"[aeronav] {message}", flush=True)


def _get(url: str, timeout: int = 90) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read()


def fetch_index() -> tuple[str, list[dict]]:
    """The AeroNav catalogue: the enroute chart link, then the airports."""
    text = _get(INDEX_URL).decode("utf-8", "replace")
    enroute = re.search(r'const\s+ENROUTE_LINK\s*=\s*"([^"]+)"', text)
    match = re.search(r"const\s+AIRPORTS\s*=\s*(\[.*\])\s*;", text, re.S)
    if not match:
        raise SystemExit("aeronav index has no AIRPORTS array - the site changed")
    return (enroute.group(1) if enroute else ""), json.loads(match.group(1))


def our_icaos() -> set[str]:
    data = json.loads((ROOT / "assets" / "data" / "airports.json").read_text(encoding="utf-8"))
    return {str(a.get("icao", "")).upper() for a in data}


def drive_id(link: str) -> str:
    match = re.search(r"/file/d/([A-Za-z0-9_-]{10,})", link or "")
    if match:
        return match.group(1)
    query = urllib.parse.parse_qs(urllib.parse.urlparse(link or "").query).get("id")
    return (query or [""])[0]


def slug(text: str, limit: int = 46) -> str:
    clean = re.sub(r"[^A-Za-z0-9]+", "_", str(text or "")).strip("_").upper()
    return clean[:limit].strip("_") or "CHART"


def plate_name(icao: str, chart: dict, suffix: str) -> str:
    """``<CATEGORY>_<id>_<TITLE>.png`` - readable in a directory listing."""
    ident = slug(chart.get("id") or "NA", 12)
    return f"{icao}/{slug(chart.get('category') or 'CHART', 8)}_{ident}_{slug(chart.get('title'))}{suffix}"


def download(drive: str, cache_path: Path) -> bytes:
    """The original bytes, from the cache when it is already here."""
    if cache_path.exists() and cache_path.stat().st_size:
        return cache_path.read_bytes()
    raw = _get(DRIVE + drive)
    # A large file makes Drive answer with an HTML "scan" page instead of the
    # file; the second request carries the confirmation token back to it.
    if raw[:1] not in (b"\x89", b"%") and b"<html" in raw[:2048].lower():
        token = re.search(rb'name="confirm"\s+value="([^"]+)"', raw)
        if token:
            url = f"{DRIVE}{drive}&confirm={token.group(1).decode()}"
            raw = _get(url)
    raise_for_html(raw, drive)
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_bytes(raw)
    return raw


def raise_for_html(raw: bytes, drive: str) -> None:
    if raw.lstrip()[:1] == b"<":
        raise RuntimeError(f"Drive returned a page, not a file, for {drive}")


PALETTE_COLORS = 256
# Only take the palette when it is worth it: a plate that is already small does
# not need re-encoding, and a photograph would be wrecked by it. These are flat
# artwork, where a 256-colour version came out 4.8x smaller on a five-plate
# sample (531 kB to 99 kB on one plate) for a mean difference of 0.64/255.
PALETTE_GAIN = 0.75


def encode(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, "PNG", optimize=True)
    return buffer.getvalue()


def quantise(image: Image.Image) -> Image.Image | None:
    """A 256-colour copy of a plate, or None if it cannot be quantised.

    Chart artwork is flat colour and line work, so a palette is 4-5x smaller for
    a difference no one can see: measured at a mean of 0.64/255, a worst pixel
    of 37, and 0.5% of pixels off by more than 8, which is antialiasing along a
    line rather than anything a pilot reads. Pillow offers only the fast octree
    quantiser for images with transparency, which these plates have along their
    margins.
    """
    if image.mode == "RGBA":
        return image.quantize(colors=PALETTE_COLORS, method=Image.FASTOCTREE)
    if image.mode == "RGB":
        return image.quantize(colors=PALETTE_COLORS, method=Image.MEDIANCUT, dither=Image.NONE)
    return None


def write_plate(raw: bytes, dest: Path, width: int) -> tuple[tuple[int, int], int | None]:
    """Downscale an image plate to ``width`` and save it as a PNG.

    Returns the original size and the palette the plate was saved with (None
    means true colour).
    """
    with Image.open(io.BytesIO(raw)) as image:
        image.load()
        original = (image.width, image.height)
        if image.width > width:
            height = max(1, round(image.height * width / image.width))
            image = image.resize((width, height), Image.LANCZOS)
        if image.mode not in ("RGB", "RGBA", "L"):
            image = image.convert("RGB")
        dest.parent.mkdir(parents=True, exist_ok=True)
        data = encode(image)
        palette = None
        quantised = quantise(image)
        if quantised is not None:
            candidate = encode(quantised)
            if len(candidate) < len(data) * PALETTE_GAIN:
                data, palette = candidate, PALETTE_COLORS
        dest.write_bytes(data)
    return original, palette


def is_pdf(raw: bytes) -> bool:
    return raw[:4] == b"%PDF"


def collect(airports: list[dict], wanted: set[str], all_airports: bool) -> list[dict]:
    rows: list[dict] = []
    for airport in airports:
        icao = str(airport.get("icao", "")).upper()
        if not all_airports and icao not in wanted:
            continue
        for chart in airport.get("charts") or []:
            rows.append(
                {
                    "icao": icao,
                    "airport": str(airport.get("name", "")),
                    "id": str(chart.get("id", "")),
                    "title": str(chart.get("title", "")),
                    "category": str(chart.get("category", "")).upper(),
                    "link": chart.get("link", ""),
                    "enroute": False,
                }
            )
    return rows


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--width", type=int, default=DEFAULT_WIDTH, help="plate width in pixels")
    parser.add_argument("--icao", action="append", default=[], help="limit to one airport (repeatable)")
    parser.add_argument("--limit", type=int, default=0, help="stop after N charts (smoke test)")
    parser.add_argument("--jobs", type=int, default=3, help="parallel downloads")
    parser.add_argument("--cache", type=Path, default=CACHE, help="where the original downloads are cached")
    parser.add_argument("--force", action="store_true", help="re-write plates that already exist")
    parser.add_argument("--all-airports", action="store_true", help="include airports we do not fly")
    parser.add_argument("--index-only", action="store_true", help="refresh index.json, download nothing")
    args = parser.parse_args()

    PLATES.mkdir(parents=True, exist_ok=True)
    wanted = {code.upper() for code in args.icao} or our_icaos()
    enroute_link, airports = fetch_index()
    rows = collect(airports, wanted, args.all_airports or bool(args.icao))
    if args.icao:
        rows = [row for row in rows if row["icao"] in {c.upper() for c in args.icao}]
    if enroute_link:
        rows.append(
            {
                "icao": "ENROUTE",
                "airport": "ENROUTE",
                "id": "ENR",
                "title": "ENROUTE CHART",
                "category": "ENROUTE",
                "link": enroute_link,
                "enroute": True,
            }
        )
    if args.limit:
        rows = rows[: args.limit]
    log(f"{len(rows)} charts for {len({r['icao'] for r in rows})} airports")

    def run(row: dict) -> dict:
        drive = drive_id(row["link"])
        if not drive:
            return {**row, "error": "no Drive id in the link"}
        cache = args.cache / f"{drive}"
        try:
            raw = download(drive, cache)
        except (urllib.error.URLError, RuntimeError, OSError) as error:
            return {**row, "error": str(error)}
        record = {
            "icao": row["icao"],
            "airport": row["airport"],
            "id": row["id"],
            "title": row["title"],
            "category": row["category"],
            "source": row["link"],
            "enroute": row["enroute"],
            "sourceBytes": len(raw),
            "sourceSha256": hashlib.sha256(raw).hexdigest()[:16],
        }
        try:
            if is_pdf(raw):
                name = plate_name(row["icao"], row, ".pdf").replace(f"{row['icao']}/", "")
                dest = PLATES / "documents" / f"{row['icao']}_{name}"
                dest.parent.mkdir(parents=True, exist_ok=True)
                if args.force or not dest.exists():
                    dest.write_bytes(raw)
                record.update(
                    {
                        "kind": "pdf",
                        "file": f"documents/{dest.name}",
                        "sha256": hashlib.sha256(dest.read_bytes()).hexdigest()[:16],
                    }
                )
            else:
                dest = PLATES / plate_name(row["icao"], row, ".png")
                original, palette = None, None
                if args.force or not dest.exists():
                    original, palette = write_plate(raw, dest, args.width)
                with Image.open(dest) as image:
                    record.update(
                        {
                            "kind": "plate",
                            "file": plate_name(row["icao"], row, ".png"),
                            "width": image.width,
                            "height": image.height,
                            "original": list(original or (image.width, image.height)),
                            "colors": palette or "RGB",
                        }
                    )
            # The hash is of what we ship, for both kinds: a plate is re-encoded
            # and a document is only copied, and either can be damaged on disk.
            stored = PLATES / record["file"]
            record["stored"] = stored.stat().st_size
            record["sha256"] = hashlib.sha256(stored.read_bytes()).hexdigest()[:16]
            return record
        except Exception as error:  # noqa: BLE001 - reported per chart, not fatal
            return {**row, "error": f"{type(error).__name__}: {error}"}

    results: list[dict] = []
    if not args.index_only:
        with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
            for done, record in enumerate(pool.map(run, rows), start=1):
                results.append(record)
                if "error" in record:
                    log(f"{done}/{len(rows)} FAIL {record['icao']} {record['id']} - {record['error']}")
                else:
                    log(
                        f"{done}/{len(rows)} {record['icao']} {record['category']} "
                        f"{record['id']} -> {record['file']} ({record['stored'] // 1024} kB)"
                    )
    else:
        results = []

    # A re-run keeps what an earlier run produced: the index is rebuilt from the
    # files on disk, so a failure on one chart does not drop the other 188.
    previous: list[dict] = []
    if INDEX_PATH.exists():
        try:
            previous = json.loads(INDEX_PATH.read_text(encoding="utf-8")).get("plates", [])
        except (ValueError, OSError):
            previous = []
    # A key is not unique - "N/A" is a real chart id, and an airport can carry
    # two of those - so the list is deduplicated by key, never a dict built on
    # one, or an interrupted run would silently drop a chart it already had.
    plates: list[dict] = []
    seen: set = set()
    for record in results:
        if "error" in record:
            continue
        key = (record["icao"], record["id"], record["category"], record.get("file"))
        seen.add(key)
        plates.append({k: v for k, v in record.items() if k != "link"})
    for record in previous:
        key = (record.get("icao"), record.get("id"), record.get("category"), record.get("file"))
        if key not in seen:
            plates.append(record)
            seen.add(key)

    documents = [p for p in plates if p.get("kind") == "pdf"]
    print_index = {
        "source": {
            "name": "AeroNav",
            "url": SITE,
            "index": INDEX_URL,
            "licence": LICENCE_NOTE,
        },
        "retrieved": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "width": args.width,
        "totals": {
            "plates": len([p for p in plates if p.get("kind") == "plate"]),
            "documents": len(documents),
            "airports": len({p["icao"] for p in plates}),
        },
        "plates": sorted(plates, key=lambda p: (p["icao"], p["category"], p["id"])),
    }
    INDEX_PATH.write_text(json.dumps(print_index, indent=1, ensure_ascii=False), encoding="utf-8")
    SOURCE_PATH.write_text(source_markdown(print_index), encoding="utf-8")
    log(f"wrote {INDEX_PATH.relative_to(ROOT)} - {print_index['totals']}")
    failures = [r for r in results if "error" in r]
    if failures:
        log(f"{len(failures)} charts failed: " + ", ".join(f"{r['icao']}/{r['id']}" for r in failures[:10]))
    return 1 if failures and not plates else 0


def source_markdown(index: dict) -> str:
    totals = index["totals"]
    lines = [
        "# AeroNav plates",
        "",
        f"Downloaded from [{index['source']['name']}]({index['source']['url']}) "
        f"on {index['retrieved']} by `tools/fetch_aeronav.py`.",
        "",
        f"{totals['plates']} plates and {totals['documents']} documents across "
        f"{totals['airports']} airports, resized to {index['width']} px wide to match the",
        "plates this project already ships. `index.json` is the machine-readable copy of",
        "the same list - the app reads that, not this file.",
        "",
        "## Terms",
        "",
        index["source"]["licence"],
        "",
        "The catalogue itself is one static file at",
        f"`{index['source']['index']}`: airport, chart id, title, category and a Google",
        "Drive file. Nothing here is scraped from the site's pages.",
        "",
    ]
    return "\n".join(lines)


if __name__ == "__main__":
    raise SystemExit(main())
