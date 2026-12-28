"""Geometry helpers for the ATC24 world.

All horizontal positions are in game "studs", matching the 24data API.
Conversions come from assets/reference/HOWTOUSEAPI.txt:
  3307.14286 studs = 1 NM
  1 game knot = 0.5442765 studs/second
"""

from __future__ import annotations

import math

STUDS_PER_NM = 3307.14286
KT_TO_STUDS_PER_S = 0.5442765
FT_PER_NM = 6076.12

# The game's world is smaller than the one its aircraft are modelled for: a
# stud is a fixed fraction of a nautical mile, and a game knot is 0.592172785
# of a real one. That is a fact about ground travel - the map, the route, the
# range rings and the ETA along them are all drawn in game scale - and it is
# deliberately not applied to airspeed. The game's HUD and its aerodynamics use
# its knots one for one: an A320 there stalls at 141 clean and over-speeds at
# 350, in the number the pilot reads off the glass. Scaling that number put the
# deck's tape at 59% of the pilot's airspeed, which is how an aircraft holding
# 240 kt came to hear the stall horn and cross VNE with no warning at all.
REAL_KT_PER_GAME_KT = 0.592172785


def tas_from_ias(ias_kt: float, altitude_ft: float) -> float:
    """True airspeed for an indicated airspeed, in the standard atmosphere.

    The one airspeed the game sends is the indicated one - the figure on its HUD
    and on the deck's tape. True airspeed is the speed through the air the Mach
    number is made of, and it is higher with altitude because the same tape
    reading is the wing meeting thinner air. Deriving it here keeps the deck's
    `TAS` readouts from printing the indicated figure a second time under
    another label, which is what they used to do.

    Below the tropopause the density ratio is the standard-atmosphere one; above
    it the isothermal layer is, so nothing tries to take the square root of a
    negative at 50,000 ft.
    """
    indicated = float(ias_kt or 0.0)
    if indicated <= 0:
        return 0.0
    height = max(0.0, float(altitude_ft or 0.0))
    if height <= 36089.0:
        sigma = (1.0 - 6.87535e-6 * height) ** 4.2559
    else:
        sigma = 0.2971 * math.exp(-(height - 36089.0) / 20806.0)
    return indicated / math.sqrt(max(sigma, 1e-6))


TROPOPAUSE_FT = 36089.0


def sat_c(altitude_ft: float) -> float:
    """Static air temperature of the standard atmosphere, in degrees Celsius.

    The feed publishes no thermometer, and a temperature is not a measurement
    this deck can wait for: ISA is the air the world's aircraft are certified in,
    and at a height it is one line - 15 degrees at sea level, 1.98 degrees colder
    per thousand feet, and 56.5 below the tropopause, where the layer stops
    cooling.
    """
    height = max(0.0, float(altitude_ft or 0.0))
    if height <= TROPOPAUSE_FT:
        return 15.0 - 1.98 * (height / 1000.0)
    return -56.5


def tat_c(altitude_ft: float, tas_kt: float) -> float:
    """Total air temperature: the static air, heated by the speed through it.

    TAT = SAT x (1 + 0.2 M^2), with the Mach number made from the true airspeed
    and the local speed of sound, which follows the static temperature. At rest
    on the ground it is the static temperature to the degree, which is the figure
    on the overhead strip before the first engine start.
    """
    sat = sat_c(altitude_ft)
    kelvin = sat + 273.15
    sound = 38.967854 * math.sqrt(kelvin)
    mach = max(0.0, float(tas_kt or 0.0)) / sound
    # The heating is of the air itself, so the ratio is taken on the absolute
    # temperature and the answer is brought back to degrees: TAT is always the
    # warmer of the two, which is what the strip on the real glass shows.
    return kelvin * (1.0 + 0.2 * mach * mach) - 273.15


def distance(ax: float, ay: float, bx: float, by: float) -> float:
    return math.hypot(bx - ax, by - ay)


def distance_nm(ax: float, ay: float, bx: float, by: float) -> float:
    return distance(ax, ay, bx, by) / STUDS_PER_NM


def bearing(ax: float, ay: float, bx: float, by: float) -> float:
    """Compass bearing from A to B. In game coords -y is north, +x is east."""
    dx = bx - ax
    dy = by - ay
    return math.degrees(math.atan2(dx, -dy)) % 360.0


def velocity(heading: float, ground_speed_kt: float) -> tuple[float, float]:
    """Velocity vector in studs/second for a heading (deg) and game ground speed."""
    speed = max(0.0, ground_speed_kt) * KT_TO_STUDS_PER_S
    rad = math.radians(heading % 360.0)
    return math.sin(rad) * speed, -math.cos(rad) * speed


def closest_approach(
    rx: float, ry: float, rvx: float, rvy: float
) -> tuple[float, float, float]:
    """Closest point of approach for a relative position/velocity.

    Returns (t_cpa_seconds, min_range_studs, closure_studs_per_s).
    t_cpa can be negative when the closest point is in the past.
    """
    vv = rvx * rvx + rvy * rvy
    rng = math.hypot(rx, ry)
    closure = 0.0
    if rng > 0.001:
        closure = -(rx * rvx + ry * rvy) / rng
    if vv <= 1e-9:
        return 0.0, rng, closure
    t = -(rx * rvx + ry * rvy) / vv
    cx, cy = rx + rvx * t, ry + rvy * t
    return t, math.hypot(cx, cy), closure


def project(x: float, y: float, heading: float, distance_studs: float) -> tuple[float, float]:
    rad = math.radians(heading % 360.0)
    return x + math.sin(rad) * distance_studs, y - math.cos(rad) * distance_studs


def norm180(deg: float) -> float:
    return ((deg + 180.0) % 360.0) - 180.0


def flight_level(altitude_ft: float) -> str:
    """Format an altitude as a flight level, e.g. 25000 -> FL250."""
    return f"FL{int(round(altitude_ft / 100.0)):03d}"
