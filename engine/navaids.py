"""The radio aids this world's runways publish: an ILS with a tuneable ident.

The plates in `assets/charts` are pictures, so no frequency can be read out of
them, and the aerodromes are the game's own (IRFD, IBTH, ...), not real fields.
So the **ident and the frequency are derived**, and honestly so: the ident is
the field's letters with the runway end's own letter - IRFD 07C is `IRFC`, so
the three parallels at Rockford are three different stations - and the
frequency is walked out of the forty real ILS channels (108.10 to 111.95, odd
tenths, the ones a localizer actually uses) by hashing the ident, then moved
along if that field already gave the channel away. They never move: the same
runway tunes the same way in every session, which is what makes them usable.

Everything else is the data the rest of the deck already flies, so no instrument
can disagree with another:

* the **course** is the runway designator, the same number `airports.py` gives
  the approach path and the ND's runway;
* the **angle** and the **threshold crossing height** are the published
  approach's, read off the plate by `engine/tools/extract_approaches.py`;
* the **threshold** is the one projected from the field position and the strip's
  length, the same point the glideslope maths uses;
* the **minima** are the approach's own (a decision height on a precision
  approach, an MDA on a non-precision one).

A runway with no published approach has no station: the world has no ILS there,
and a box that invented one would be lying to the crew.
"""

from __future__ import annotations

import hashlib

from . import airports

# The forty localizer channels. 108.10 to 111.95 in 50 kHz steps, keeping the odd
# tenths: 108.10 / 108.15 / 108.30 / 108.35 ... The even tenths are the VOR
# channels and an ILS is never published there.
def _channels() -> tuple[str, ...]:
    out = []
    step = 0
    while True:
        value = round(108.10 + 0.05 * step, 2)
        if value > 111.95 + 1e-9:
            break
        # The tenths digit of the channel: 108.10 -> 1081, 108.15 -> 1081.
        if (round(value * 100) // 10) % 2 == 1:
            out.append(f"{value:.2f}")
        step += 1
    return tuple(out)


CHANNELS = _channels()

# The approaches that are a radio beam in the sky and nothing else: a localizer
# and a glide path on a VHF channel, which is what this box tunes. A GPS or RNP
# approach is flown from a database and has no frequency at all; a GLS is a
# landing system too, but it is tuned on a channel rather than on the ILS page's
# frequency field, so it stays out of this table rather than being given a VHF
# number it does not have.
RADIO_KINDS = {"ILS", "LOC", "LDA"}

# What may follow the field's letters when two stations want the same ident. The
# runway's own L/C/R comes first, because that is the letter a pilot expects.
_SUFFIXES = ("L", "C", "R", "A", "B", "D", "E", "F", "G", "H", "K", "M", "N",
             "P", "S", "T", "U", "V", "W", "Y", "Z")


def _hash(value: str, modulo: int) -> int:
    """A stable index from a name: same ident, same channel, every run."""
    return int(hashlib.sha256(value.encode("utf-8")).hexdigest()[:8], 16) % modulo


def _base(icao: str) -> str:
    """The field's own letters: IRFD -> IRF, IBTH -> IBT."""
    letters = "".join(ch for ch in icao[1:] if ch.isalpha())
    return ("I" + letters[:2]).ljust(3, "I")[:3]


def _ident(base: str, end: str, taken: set[str]) -> str:
    """The ILS ident for a runway end, unique among the field's own stations.

    An end designator that ends in L, C or R is the real thing and is used when
    it is free; a plain number (09, 27) has no letter of its own, so the next
    free one in the pool is used. Sorted runway order is what makes the choice
    the same every time.
    """
    own = end[-1] if end and end[-1] in "LCR" else ""
    if own and (base + own) not in taken:
        return base + own
    for suffix in _SUFFIXES:
        candidate = base + suffix
        if candidate not in taken:
            return candidate
    return base + "Z"


def _stations() -> list[dict]:
    rows: list[dict] = []
    for icao, ends in airports.APPROACHES.items():
        field = airports.positioned(icao)
        if not field:
            continue
        lengths = airports.runway_ends(field)
        for end, spec in ends.items():
            if str(spec.get("kind") or "ILS").upper() not in RADIO_KINDS:
                # No localizer, no station: the RAD NAV page tunes a beam.
                continue
            length = lengths.get(end)
            if not length:
                # No strip to put a threshold on: there is no beam either.
                continue
            rows.append({"icao": icao, "end": end, "spec": spec, "length": length})
    # Sorted, so the ident pool is handed out in a fixed order rather than in
    # whatever order the JSON happens to have.
    rows.sort(key=lambda row: (row["icao"], row["end"]))

    stations: list[dict] = []
    idents: dict[str, set[str]] = {}
    channels: dict[str, set[str]] = {}
    for row in rows:
        icao, end, spec = row["icao"], row["end"], row["spec"]
        field = airports.positioned(icao)
        taken = idents.setdefault(icao, set())
        ident = _ident(_base(icao), end, taken)
        taken.add(ident)
        # A field never puts two of its stations on one channel, which is what
        # lets a pilot tune by frequency as well as by ident.
        used = channels.setdefault(icao, set())
        index = _hash(ident, len(CHANNELS))
        for step in range(len(CHANNELS)):
            channel = CHANNELS[(index + step) % len(CHANNELS)]
            if channel not in used:
                break
        used.add(channel)
        course = airports.runway_course(end)
        minimums_ft, minimums_kind = airports.approach_minimums(spec)
        threshold = airports.runway_threshold(field, end, row["length"])
        stations.append({
            "icao": icao,
            "name": field.get("name", ""),
            "runway": end,
            "ident": ident,
            "freq": channel,
            "course": course,
            "angle": float(spec.get("angle") or 3.0),
            "tch": round(float(spec.get("tch") or airports.TCH_DEFAULT)),
            "x": round(threshold[0], 1),
            "y": round(threshold[1], 1),
            "elevation": round(airports.runway_elevation(field, end)),
            "minimumsFt": minimums_ft,
            "minimums": minimums_kind,
            "kind": spec.get("kind") or "ILS",
            "chartId": spec.get("chartId"),
        })
    return stations


STATIONS = _stations()
BY_IDENT = {station["ident"]: station for station in STATIONS}


def for_airport(icao: str | None) -> list[dict]:
    """Every station at a field, in runway order."""
    want = str(icao or "").upper()
    return [station for station in STATIONS if station["icao"] == want]


def station(icao: str | None, runway: str | None) -> dict | None:
    """The station for one runway end, if the plate publishes an approach."""
    want_field = str(icao or "").upper()
    want_end = airports._designator(runway)
    for entry in STATIONS:
        if entry["icao"] == want_field and entry["runway"] == want_end:
            return entry
    return None


def lookup(query: str | None) -> dict | None:
    """A station by ident (`IRFC`) or by frequency (`110.30`).

    The box accepts either, and only one of them at a time: an entry that is
    both is a mistake, not a guess, and the caller refuses it before asking.
    """
    text = str(query or "").strip().upper()
    if not text:
        return None
    if text in BY_IDENT:
        return BY_IDENT[text]
    if len(text) == 6 and text.count(".") == 1:
        return next((entry for entry in STATIONS if entry["freq"] == text), None)
    return None


def as_json() -> dict:
    """The whole table, which is small: every station in the world at once."""
    return {
        "channels": len(CHANNELS),
        "stations": STATIONS,
    }
