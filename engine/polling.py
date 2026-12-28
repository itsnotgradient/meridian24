"""How often the REST fallback asks 24data for aircraft data.

The websocket carries the whole picture about once a second and is the source
this app actually flies on. This table matters when the socket is down or has
gone quiet, and it is the table the smart-request note in ``assets/reference``
asks for:

==========================  ==============
where the aircraft is       REST cadence
==========================  ==============
on the ground, taxi/parked  every 8 s (5-10 s is enough to keep the map)
below 1000 ft AGL           every second - the ladder lives here
below 2000 ft AGL           every 2 s
2000-3000 ft AGL            every 3 s
above 3000 ft AGL           every 6 s
TCAS / dangerous alarm      no slower than every 2 s, wherever it is
economy (budget running)    double the cadence, never slower than 10 s;
                            the below-1000 ft band stays at 1 s
==========================  ==============

The order matters. A taxi is slow no matter how low it is: an aircraft parked
at 20 ft does not need a radar update a second, and spending the minute's
budget there is how the quota is gone by the time the takeoff roll starts. A
TCAS resolution advisory overrides the ground cadence too: traffic does not
wait for the aircraft to line up.

``Planner`` holds the worst case across every pilot on this server: the lowest
aircraft, any resolution advisory, any warning-level alert. One request serves
the whole picture, so one aircraft in the flare buys the fast cadence for
everyone - which is the right way round.
"""

from __future__ import annotations

from . import phases

# The resting cadence on stand and in the taxi; the note asks for 5-10 s.
TAXI_S = 8.0
# The approach ladder. 1000 ft is where the radio altimeter starts counting.
CRITICAL_AGL_FT = 1000.0
CRITICAL_S = 1.0
LOW_AGL_FT = 2000.0
LOW_S = 2.0
PATTERN_AGL_FT = 3000.0
PATTERN_S = 3.0
HIGH_S = 6.0
# A live TCAS RA or a warning alert is allowed to interrupt any of the above,
# but it still may not exceed two requests a second-minute.
ALERT_S = 2.0
# Economy mode halves the rate (doubles the interval) and stops at this floor:
# slower than ten seconds and the picture is a guess rather than a report.
ECONOMY_MAX_S = 10.0


def cadence(
    agl_ft: float | None,
    phase: str = "",
    *,
    traffic: bool = False,
    alarm: bool = False,
    economy: bool = False,
) -> float:
    """Seconds between REST aircraft requests for this situation."""
    if phase in (phases.PARKED, *phases.TAXI_PHASES):
        # On the ground: the map and the field, nothing the altimeter ladder
        # needs. This is the economy mode the note asks for by name.
        interval = TAXI_S
    elif agl_ft is None or agl_ft > PATTERN_AGL_FT:
        interval = HIGH_S
    elif agl_ft >= LOW_AGL_FT:
        interval = PATTERN_S
    elif agl_ft >= CRITICAL_AGL_FT:
        interval = LOW_S
    else:
        interval = CRITICAL_S
    if economy:
        # The landing ladder is not a place to save requests. A two-second
        # gap there is two seconds of dead reckoning, and the last hundred
        # feet are exactly where the callouts are missed; the budget is
        # stretched everywhere else instead.
        if (
            phase not in (phases.PARKED, *phases.TAXI_PHASES)
            and agl_ft is not None
            and agl_ft < CRITICAL_AGL_FT
        ):
            interval = min(interval, CRITICAL_S)
        else:
            interval = min(ECONOMY_MAX_S, interval * 2.0)
    if traffic or alarm:
        # The danger ladder is never economised: two seconds is the slowest
        # cadence a resolution advisory may be flown at.
        interval = min(interval, ALERT_S)
    return float(interval)


class Planner:
    """The flight situation the poller measures its cadence against.

    ``Meridian`` updates it once a tick with the lowest airborne aircraft it
    is serving. The return value of ``update`` says whether the picture just
    turned critical, which is what makes a smart burst worthwhile: waiting out
    a six-second cruise cadence with a new RA on the scope is six seconds of
    stale traffic.
    """

    def __init__(self) -> None:
        self.agl_ft: float | None = None
        self.phase: str = ""
        self.traffic = False
        self.alarm = False
        self._critical = False
        self.at: float | None = None

    # ------------------------------------------------------------------ state
    def update(
        self,
        *,
        agl_ft: float | None = None,
        phase: str = "",
        traffic: bool = False,
        alarm: bool = False,
        now: float | None = None,
    ) -> bool:
        """Record the situation; True when it has just become critical."""
        critical = bool(traffic or alarm)
        turned = critical and not self._critical
        self.agl_ft = agl_ft
        self.phase = phase or ""
        self.traffic = bool(traffic)
        self.alarm = bool(alarm)
        self._critical = critical
        self.at = now
        return turned

    def interval(self, economy: bool = False) -> float:
        return cadence(
            self.agl_ft,
            self.phase,
            traffic=self.traffic,
            alarm=self.alarm,
            economy=economy,
        )

    def stats(self, economy: bool = False) -> dict:
        return {
            "intervalSec": self.interval(economy),
            "aglFt": None if self.agl_ft is None else round(self.agl_ft),
            "phase": self.phase,
            "traffic": self.traffic,
            "alarm": self.alarm,
            "economy": bool(economy),
        }
