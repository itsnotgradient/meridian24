"""Aircraft type library for Meridian 24.

The 24data feed names each aircraft with a display name or a model id. This
module maps those names to one type key and label, and keeps the aliases the
feed uses. The EFB uses the key to match photographs, checklists and the plan.

This is the flight bag, not the deck. It carries no warning limits or takeoff
speeds: Meridian 24 plans and records flights, and gives no warnings.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from . import checklists

ROOT = Path(__file__).resolve().parents[1]
RAW = json.loads((ROOT / "assets" / "data" / "aircraft.json").read_text(encoding="utf-8"))

CATEGORY_ORDER = [
    "Airbus",
    "Boeing",
    "Regional",
    "General aviation",
    "Business",
    "Military",
    "Historic",
    "Special",
]

# Types that carry no electronic checklist. The checklist registry owns the
# policy, so this set stays empty unless a type is excluded there.
NO_EFB: set[str] = set()


def _norm(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", str(text or "").casefold())


TYPES: list[dict] = []
BY_KEY: dict[str, dict] = {}
_ALIASES: list[tuple[str, dict]] = []

for entry in RAW:
    record = {
        "key": entry["key"],
        "label": entry["label"],
        "category": entry.get("category", "Special"),
        "efb": entry.get("category", "Special") not in ("Military", "Historic")
        and entry["key"] not in NO_EFB,
    }
    TYPES.append(record)
    BY_KEY[record["key"]] = record
    for alias in {entry["label"], *entry.get("aliases", [])}:
        normalized = _norm(alias)
        if normalized:
            _ALIASES.append((normalized, record))

# Longest alias first: "f4u" before "f4", "piperpa28" before "piper".
_ALIASES.sort(key=lambda pair: len(pair[0]), reverse=True)
_EXACT = {alias: record for alias, record in _ALIASES}


def resolve(name: str | None) -> dict | None:
    """The type profile for a feed name/model id, or None when unknown."""
    normalized = _norm(name or "")
    if not normalized:
        return None
    exact = _EXACT.get(normalized)
    if exact:
        return exact
    for alias, record in _ALIASES:
        if len(alias) >= 3 and normalized.startswith(alias):
            return record
    return None


def by_key(key: str | None) -> dict | None:
    return BY_KEY.get(str(key or ""))


# The three types offered at check-in, in the order they were built.
FEATURED = ("a320", "sf50", "c172")


def offer() -> list[dict]:
    """The aircraft offered by the type picker, in a stable order."""
    return [dict(BY_KEY[key]) for key in FEATURED if key in BY_KEY]


def choices() -> list[dict]:
    """Every type the library knows, grouped in a stable order."""
    rank = {name: index for index, name in enumerate(CATEGORY_ORDER)}
    return [
        dict(entry)
        for entry in sorted(
            TYPES,
            key=lambda t: (rank.get(t["category"], len(rank)), t["label"]),
        )
    ]


def has_efb(profile: dict | None) -> bool:
    """Whether the airframe carries the tablet checklist."""
    if not profile or profile.get("key") in NO_EFB:
        return False
    return bool(checklists.for_type(profile).get("efb"))
