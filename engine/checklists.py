"""Per-aircraft checklists: the card each airframe actually flies.

A checklist is not a property of the app, it is a property of the aeroplane.
A 737 has packs and fuel pumps; a Chinook has a tandem rotor, a ramp and no
flaps at all; an A330 MRTT has a boom and an offload to settle; a Bell 412 has
a rotor brake that must not be touched until the blades are below 40% NR. One
generic card with "GEAR UP" on it is wrong for most of the fleet, and "SEAT
BELTS SIGN AS REQUIRED" is wrong for every single-seat fighter.

The library therefore has two levels:

``families``
    the flow for a kind of aeroplane - airline, light aircraft, floatplane,
    fast jet, tanker, helicopter, airship - each with its own phase list and
    its own design for the tablet.

``types``
    one entry per airframe in the game's fleet. An entry names its family and
    overrides only the phases where that airframe genuinely differs: the 787
    has no bleed, the Vulcan has no flaps, the Harrier's nozzles are 60
    degrees for a short takeoff, the S-92 is the one helicopter here that
    retracts its gear.

The ``excluded`` list is the novelty end of the fleet: Santa's sled, the
Walrus, a hot-air balloon, a paratrike, the Wright Flyer and the Fokker
triplane carry a paper card, not a tablet. They resolve to ``efb: False`` and
the flight bag says so rather than inventing procedures for them.

The content is written in the sim's own voice - challenge, response, capitals
- and modelled on published flows. It is not a reproduction of any operator's
checklist and is not an approved flight publication.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# The exterior inspection is its own library: it is a tour of the airframe,
# not a flow in the cockpit, and it changes for reasons the flows do not (a
# radome, a boom, a lift fan, a set of floats).
WALKS = json.loads(
    (ROOT / "assets" / "data" / "walkarounds.json").read_text(encoding="utf-8")
)
RAW = json.loads(
    (ROOT / "assets" / "data" / "checklists.json").read_text(encoding="utf-8")
)

FAMILIES: dict[str, dict] = RAW.get("families", {})
TYPES: dict[str, dict] = {}
EXCLUDED_LABELS: dict[str, str] = {}

GENERIC = {
    "id": "generic",
    "label": "Unidentified type",
    "family": "generic",
    "design": FAMILIES.get("generic", {}).get("design", "ga"),
    "efb": FAMILIES.get("generic", {}).get("efb", "ga"),
    "note": FAMILIES.get("generic", {}).get("note"),
}


def _norm(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", str(text or "").casefold())


def _record(key: str, entry: dict) -> dict:
    family = entry.get("family") or "generic"
    fam = FAMILIES.get(family) or FAMILIES["generic"]
    return {
        "id": key,
        "label": entry.get("label") or fam.get("label") or key,
        "family": family,
        "design": fam.get("design", "airline"),
        "efb": entry.get("efb", fam.get("efb", "airline")),
        "note": entry.get("note") or fam.get("note"),
        # Only the phases this airframe overrides; the client lays them over
        # the family's flow.
        "phases": entry.get("phases") or {},
    }


# The walkaround each airframe is walked, in the order a crew walks it: nose,
# one side at a time, tail, back up the other side. Every card opens with it,
# because the walk happens before the first checklist line is read.
WALK_ID = "walk"
WALK_PHASE = {
    "id": WALK_ID,
    "label": "Exterior inspection",
    "short": "Inspect",
}
# Families that share the airliner walk: the A320 and the 737 differ at the
# nose and under the wing, not in how they are walked.
WALK_ALIASES = {"airbus": "airline", "boeing": "airline"}


def _family_walk(key: str) -> list[str]:
    lists = WALKS.get("families") or {}
    return lists.get(key) or lists.get(WALK_ALIASES.get(key, ""), []) or lists.get("generic", [])


for _key, _family in FAMILIES.items():
    _items = _family_walk(_key)
    if _items:
        _family["phases"] = [dict(WALK_PHASE, items=list(_items))] + list(
            _family.get("phases") or []
        )

_ALIASES: list[tuple[str, dict]] = []

for _key, _entry in RAW.get("types", {}).items():
    _rec = _record(_key, _entry)
    _walk = (WALKS.get("types") or {}).get(_key)
    if _walk:
        _rec["phases"] = {**_rec["phases"], WALK_ID: list(_walk)}
    TYPES[_key] = _rec
    # The key itself is an alias so a feed that names the model id ("A330MRTT",
    # "KC-10") lands on the right card. Labels and explicit aliases follow.
    for _alias in {_key, _rec["label"], *_entry.get("aliases", [])}:
        _normalized = _norm(_alias)
        if _normalized:
            _ALIASES.append((_normalized, _rec))

for _entry in RAW.get("excluded", []):
    for _alias in {_entry.get("label", ""), *_entry.get("aliases", [])}:
        _normalized = _norm(_alias)
        if _normalized:
            EXCLUDED_LABELS[_normalized] = _entry.get("label") or _alias

# Longest alias first, so "Piper Cub Float" cannot be swallowed by "Piper Cub"
# and "A330 MRTT" cannot be swallowed by "A330".
_ALIASES.sort(key=lambda pair: len(pair[0]), reverse=True)
_EXACT = {alias: record for alias, record in _ALIASES}

NO_EFB_NOTE = "PAPER FLIGHT BAG · NO ELECTRONIC CHECKLIST FOR THIS AIRFRAME"


def for_type(profile: dict | None = None, feed_type: str | None = None) -> dict:
    """The checklist record for an aircraft, by feed name then by type key.

    The feed name is consulted first on purpose: the type library folds the
    A330 MRTT into the A330 and the KC-130J into the C-130, but those four fly
    completely different missions and must not share a card.
    """
    name = _norm(feed_type or "")
    record = _EXACT.get(name) if name else None
    if record is None and name:
        for alias, candidate in _ALIASES:
            if len(alias) >= 4 and name.startswith(alias):
                record = candidate
                break
    if record is None and profile:
        record = TYPES.get(str(profile.get("key") or ""))
    if record is not None:
        return record
    label = EXCLUDED_LABELS.get(name)
    if label:
        return {
            "id": "",
            "label": label,
            "family": "",
            "design": "none",
            "efb": False,
            "note": NO_EFB_NOTE,
        }
    return dict(GENERIC)


def efb_kind(profile: dict | None = None, feed_type: str | None = None) -> str | bool:
    """Which flight-bag experience the airframe gets, or False for a paper bag."""
    return for_type(profile, feed_type).get("efb", "airline")


def payload() -> dict:
    """The library for the tablet: family flows plus per-type overrides."""
    families = {}
    for key, family in FAMILIES.items():
        families[key] = {
            "label": family.get("label", key),
            "design": family.get("design", "airline"),
            "efb": family.get("efb", "airline"),
            "note": family.get("note"),
            "emergency": family.get("emergency") or [],
            "phases": family.get("phases") or [],
        }
    types = {}
    for key, record in TYPES.items():
        types[key] = {
            "label": record["label"],
            "family": record["family"],
            "note": record["note"],
            "phases": record["phases"],
        }
    return {"families": families, "types": types}
