"""The fuel the flight would burn: the numbers on the MCDU's FUEL PRED page.

The feed carries no fuel at all, and the game gives every aircraft an infinite
tank. Nothing here can therefore run out, and the page never says it might:
there is no amber EFOB and no INSUFFICIENT FUEL message, because a flight in this
world cannot have one. What the page shows instead is the plan a crew would have
loaded - which is what the real page shows too, a prediction rather than a
measurement:

    trip        the type's own cruise flow for the time the route takes
    RTE RSV     5% of the trip, the route reserve
    ALTN        15 minutes at cruise flow, the alternate
    FINAL       30 minutes in the hold, at 55% of cruise flow
    MIN DEST    FINAL + ALTN, the minimum fuel at destination
    EXTRA       3% of the trip
    FOB         TAXI + TRIP + RSV + MIN DEST + EXTRA
    EFOB        FOB less what the flight burns getting there

So EFOB is the reserves, as it is on a correctly planned flight, and it does not
drift: no tank is being measured. Those percentages and minutes are the figures
an operational flight plan carries, not any one airline's small print.

The flow table is ``assets/data/fuel.json``: the published cruise burn of each
type, all engines together, in kilograms per hour. The cruise speed comes from
the type's own MMO where the library has one - a Mach 0.82 aeroplane cruises
around Mach 0.77 - and from its category where it does not, because a Cub has no
MMO to read.
"""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FLOWS: dict[str, float] = {
    key: float(value)
    for key, value in json.loads(
        (ROOT / "assets" / "data" / "fuel.json").read_text(encoding="utf-8")
    ).items()
}

ROUTE_RESERVE_PCT = 5.0
ALTERNATE_MIN = 15.0
FINAL_MIN = 30.0
# A hold is flown slow and low: the engines are well below their cruise setting.
HOLDING_FLOW = 0.55
EXTRA_PCT = 3.0
TAXI_MIN = 12.0
TAXI_FLOW = 0.30

# Cruise is a little below the never-exceed Mach, and Mach 1 at FL350 is about
# 573 knots of true airspeed.
CRUISE_OF_MMO = 0.94
SOUND_KT = 573.0
# Types with no MMO in the library: what their category cruises at, in knots.
CATEGORY_CRUISE_KT = {
    "Airbus": 440.0,
    "Boeing": 440.0,
    "Business": 400.0,
    "Special": 440.0,
    "Regional": 280.0,
    "Military": 400.0,
    "General aviation": 115.0,
    "Historic": 200.0,
}
CRUISE_KT_DEFAULT = 250.0


def flow(profile: dict | None) -> float:
    """The type's cruise fuel flow, all engines, in kilograms per hour."""
    return FLOWS.get(str((profile or {}).get("key") or ""), 0.0)


def cruise_kt(profile: dict | None) -> float:
    """The type's cruise true airspeed in knots, for timing a route."""
    mmo = float((profile or {}).get("mmo") or 0)
    if mmo > 0:
        return mmo * CRUISE_OF_MMO * SOUND_KT
    category = (profile or {}).get("category") or ""
    return CATEGORY_CRUISE_KT.get(category, CRUISE_KT_DEFAULT)


def minutes(profile: dict | None, route: dict | None) -> float | None:
    """How long the whole flight takes, in minutes, or None without a route.

    In the air the route carries an ETA for what is left of it, and dividing by
    the share still to fly gives the whole flight at the speed being made good.
    On the ground there is no speed to scale it with - a parked aircraft's ground
    speed is zero - so the type's own cruise stands in, which is what the flight
    is being planned at anyway.
    """
    if not route:
        return None
    total = float(route.get("totalNm") or 0)
    if total <= 0:
        return None
    eta = route.get("etaMin")
    if eta:
        progress = min(0.95, max(0.0, float(route.get("progress") or 0)))
        return float(eta) / (1.0 - progress)
    speed = cruise_kt(profile)
    return total / speed * 60.0 if speed > 0 else None


def plan(profile: dict | None, route: dict | None) -> dict | None:
    """The FUEL PRED quantities for this airframe on this route, in kilograms.

    Only ``ff`` when there is nothing to plan against - no route yet - which is
    what the page shows as dashes around it. None only for a type the flow table
    does not know, because a fuel figure for an aeroplane nobody can identify is
    worse than no figure at all.
    """
    cruise = flow(profile)
    if cruise <= 0:
        return None
    # The flow is the airframe's own, so the page can always say it; everything
    # else needs a route to be planned against.
    base = {"ff": round(cruise)}
    mins = minutes(profile, route)
    if not mins:
        return base
    trip = cruise * mins / 60.0
    reserve = trip * ROUTE_RESERVE_PCT / 100.0
    alternate = cruise * ALTERNATE_MIN / 60.0
    final = cruise * HOLDING_FLOW * FINAL_MIN / 60.0
    extra = trip * EXTRA_PCT / 100.0
    taxi = cruise * TAXI_FLOW * TAXI_MIN / 60.0
    min_dest = final + alternate
    fob = taxi + trip + reserve + min_dest + extra
    return {
        **base,
        "tripMin": round(mins),
        "trip": round(trip),
        "rsv": round(reserve),
        "altn": round(alternate),
        "final": round(final),
        "minDest": round(min_dest),
        "extra": round(extra),
        "taxi": round(taxi),
        "fob": round(fob),
        # What is left at the destination: the reserves and the extra, which is
        # what EFOB reads on a flight planned with exactly what it needs.
        "efob": round(fob - taxi - trip),
    }

# What the airframes weigh, in kilograms: the dry operating weight of the type -
# its operating empty weight plus the crew, the catering and the water it flies
# with - and the payload a full flight of it carries. The feed has no passenger
# count and no loadsheet, so the figure the lower ECAM prints is this nominal
# load plus the planned fuel: a full aeroplane's gross weight, not an empty one.
WEIGHTS_KG = {
    "a320": (44600.0, 15600.0),
    "sf50": (3900.0, 440.0),
}

# Types with no weights of their own take their category's, and the load is the
# category's smallest, so a figure this deck cannot stand behind is never high.
CATEGORY_WEIGHTS_KG = {
    "Airbus": (44600.0, 15600.0),
    "Boeing": (43000.0, 16000.0),
    "Business": (6000.0, 900.0),
    "Special": (14000.0, 4000.0),
    "Regional": (21000.0, 6000.0),
    "Military": (12000.0, 3000.0),
    "General aviation": (900.0, 300.0),
    "Historic": (2600.0, 700.0),
}


def gross_weight(profile: dict | None, route: dict | None) -> int | None:
    """The gross weight the lower ECAM prints, in kilograms.

    The type's dry operating weight, its nominal payload and the fuel the flight
    is planned to carry: the aircraft as it would be dispatched, not an empty
    one. None for a type the table cannot identify, because a weight for an
    aeroplane nobody knows is worse than no weight at all.
    """
    key = str((profile or {}).get("key") or "").lower()
    dry, load = WEIGHTS_KG.get(
        key,
        CATEGORY_WEIGHTS_KG.get(str((profile or {}).get("category") or ""), (0.0, 0.0)),
    )
    if dry <= 0:
        return None
    fob = float((plan(profile, route) or {}).get("fob") or 0.0)
    return int(round(dry + load + fob))
