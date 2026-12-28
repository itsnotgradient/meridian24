"""Which flights are finished, and what they were.

The album is a record of flights, not of flying. A takeoff roll, a circuit and
a landing are practice; a flight is what a pilot logs: an aircraft that left one
field, arrived at another (or the same one), and then came to a stop on the
ramp. So the tracker waits for all three, in that order, and saves nothing until
the wheels have stopped moving:

    TAKEOFF at a field        the roll, not the climb
    LANDING                   the first ground sample after being airborne
    PARKED, stopped, held     the gate: speed at zero, held for a few seconds

That order is the whole rule. A go-around is not a landing, a touch-and-go is
not a completed flight (the next roll starts a new one), and an aircraft that
stops in the middle of a taxi has not arrived anywhere - so a flight that never
reaches its gate is not logged at all, and the pilot's album only holds the
flights they actually finished.

Everything the entry carries is something the deck already knows: the fields,
the times, the weather off each field's ATIS, the vertical speed the wheels
touched down at, and the height and speed the flight reached. Nothing is
invented for a nicer card.
"""

from __future__ import annotations

import math
import time

from . import geo

# A "field" is a point with a name, so the apron is somewhere inside it: a
# takeoff roll further out than this is a takeoff from nowhere, and a stop
# further out than that is not at a gate.
TAKEOFF_FIELD_NM = 12.0
GATE_FIELD_NM = 6.0
# Wheels on the ground this close to the field the plan named is the arrival,
# and that is the rule a pilot asked for in as many words: off the ground, less
# than 2.5 NM from the destination, and `isOnGround` - the flight is complete
# and it goes in the book. No gate, no pause, no taxi speed to wait for: the
# touchdown sample itself closes the flight. The gate rule above is what still
# catches a flight with no filed destination to be down at.
TOUCHDOWN_FIELD_NM = 2.5
# A full stop is a stop. Two knots in a taxi is the aircraft still rolling.
STOP_GS = 1.0
# Held this long. A pause at a hold-short line is not a gate, and a landing roll
# that dips through one knot for a frame is not a stop.
STOP_HOLD_S = 5.0
# A VFR flight is logged only when the wheels are still: zero knots on the ground
# at a field, held for more than ten seconds, after the aircraft has actually
# left the ground. A local circuit starts and ends at the same field, so the
# destination-only touchdown rule cannot close it.
VFR_STOP_GS = 0.0
VFR_STOP_HOLD_S = 10.0
# A jump between two samples is a respawn or a dropped frame, not distance
# flown: the game will happily teleport an aircraft across the map.
MAX_STEP_NM = 2.0
# A flight is at least this long off the ground. A bounce, or a ground flag that
# flaps on its own, is not something a pilot logs, and the album is a record of
# flights rather than of samples that happened to look like one.
#
# There is deliberately no speed test to go with it. This world is compressed -
# twenty miles of route in half a minute, at a ground speed that would not make
# sense in a real one - so a distance over a time says nothing here; the only
# number that is unambiguous is the step between two samples, and that is
# MAX_STEP_NM above.
MIN_AIRBORNE_S = 20.0
# A trail, not a flight data recorder: a point every few seconds is enough to
# draw the shape of a flight on the album's little map, and a few hundred of
# them is the whole of it.
TRACK_EVERY_S = 4.0
TRACK_MAX = 240


def _iso(at: float) -> str:
    """The tick's clock as a stored timestamp."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(at))


def _date(at: float) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(at))


def _weather(atis: dict | None) -> dict | None:
    """The part of an ATIS a logbook keeps, or None when there was no ATIS."""
    if not isinstance(atis, dict):
        return None
    report = atis.get("weather") or {}
    return {
        "letter": atis.get("letter"),
        "wind": report.get("wind"),
        "temperatureC": report.get("temperatureC"),
        "qnh": report.get("qnh"),
        "pressureKind": report.get("pressureKind"),
        "altimeterInHg": report.get("altimeterInHg"),
        "clouds": report.get("cloudText"),
        "summary": report.get("summary"),
    }


def _airport(field: dict | None, atis: dict | None) -> dict | None:
    if not field:
        return None
    return {
        "icao": str(field.get("icao") or ""),
        "name": str(field.get("name") or ""),
        "elevationFt": field.get("elevation"),
        "weather": _weather(atis),
    }


class FlightTracker:
    """One aircraft's flight in progress, if it has one.

    ``update`` is called once per tick with what the deck already works out for
    that tick - the phase, the nearest field, the runway it was given - and is
    the only place the album's rules live.
    """

    def __init__(self) -> None:
        self.reset()

    # ---------------------------------------------------------------- state
    def reset(self) -> None:
        self.departure: dict | None = None
        self.arrival: dict | None = None
        self.off_at = 0.0
        self.landed_at = 0.0
        self.stopped_since: float | None = None
        self.landing_fpm: int | None = None
        self.last_vs: float | None = None
        self.last_x: float | None = None
        self.last_y: float | None = None
        self.last_airborne = False
        self.max_alt = 0.0
        self.max_gs = 0.0
        self.distance_nm = 0.0
        # Samples that moved the aircraft further than a wing can in a second,
        # and the reason the last track was refused. Both are diagnostics for
        # the album's rules: one refuses the flight, the other says why.
        self.jumps = 0
        self.last_refusal = ""
        self.approaches = 0
        self.in_approach = False
        self.runway = ""
        self.aircraft = ""
        self.type = ""
        self.track: list[list[float]] = []
        self.track_at: float | None = None
        self.track_every = TRACK_EVERY_S
        # The callsign the plan was filed under, and the one the feed carries:
        # the album keeps both, because an airline callsign is the flight and
        # the in-game name is the pilot who flew it.
        self.plan_callsign = ""
        self.plan_arrival = ""
        self.ingame = ""
        self.player = ""
        # VFR rules come from the filed plan. A local VFR flight starts and ends
        # at the same field, so it waits for a real full stop instead of closing
        # on the touchdown sample.
        self.vfr = False
        # Only a plan filed in Meridian 24 makes a flight that belongs in the
        # album. A plan seen on the game's plan stream is somebody else's
        # filing, so a flight flown on it alone is not journaled.
        self.meridian_plan = False

    @property
    def flying(self) -> bool:
        return self.departure is not None

    @property
    def landed(self) -> bool:
        return self.landed_at > 0.0

    # --------------------------------------------------------------- update
    def update(
        self,
        *,
        own: dict,
        phase: str,
        field: dict | None,
        field_distance: float,
        atis: dict | None,
        profile: dict | None,
        runway: str | None,
        now: float,
        callsign: str,
        ingame: str | None = None,
        plan_callsign: str | None = None,
        player: str | None = None,
        plan: dict | None = None,
        destination_nm: float | None = None,
        meridian_plan: bool = True,
    ) -> dict | None:
        """Advance one tick; return the finished flight, or None.

        ``phase`` is the server's phase tracker (engine/phases.py), which is
        what makes a roll a takeoff and a roll-out a landing rather than a
        guess from the groundspeed alone.
        """
        # A held frame is the last sample repeated while the feed is quiet: it
        # must not be counted as five seconds of standing still.
        if own.get("stale"):
            return None

        # The filed plan is handed in by the tick: `own` is the feed's aircraft
        # and carries no plan, so reading the destination out of it was reading
        # a key that is never there - and a pilot who landed at the filed field
        # was only logged if they happened to stop dead on the apron. The plan
        # is taken as given, with the feed's own copy as the fallback the lab
        # and the tests pass.
        filed = plan or own.get("plan") or {}
        plan_arrival = str(filed.get("arriving") or "").strip().upper()
        plan_rules = str(filed.get("rules") or filed.get("flightrules") or "").strip().upper()
        # The destination belongs to the flight, not to the tick. A sheet with
        # both legs of an out-and-back is filed newest first, and letting every
        # tick overwrite this would move the arrival to the other leg's field
        # once the wheels were up. So it only fills an empty destination: a plan
        # filed after the roll still counts, and one filed before it cannot be
        # taken away mid-flight.
        if plan_arrival and not self.plan_arrival:
            self.plan_arrival = plan_arrival
        if plan_rules == "VFR":
            self.vfr = True

        alt = float(own.get("alt") or 0.0)
        gs = float(own.get("gs") or 0.0)
        vs = float(own.get("vs") or 0.0)
        ground = bool(own.get("ground"))
        x = float(own.get("x") or 0.0)
        y = float(own.get("y") or 0.0)

        # A new takeoff roll is a new flight. It also means the previous one is
        # not going to be finished - a touch-and-go, or a second circuit - so it
        # is dropped rather than left half-recorded.
        if phase == "TAKEOFF" and field_distance <= TAKEOFF_FIELD_NM:
            if not self.flying or self.landed:
                self.reset()
                self.departure = _airport(field, atis)
                self.off_at = now
                self.aircraft = str((profile or {}).get("label") or own.get("type") or "")
                self.type = str((profile or {}).get("key") or "")
                self.plan_callsign = str(plan_callsign or "")
                self.ingame = str(ingame or callsign)
                self.player = str(player or "")
                self.vfr = plan_rules == "VFR"
                self.meridian_plan = bool(meridian_plan)
                # The leg being flown fixes the destination at the roll.
                self.plan_arrival = plan_arrival
                self.last_x, self.last_y = x, y
                self.last_vs = vs
                self.last_airborne = False
                # The trail starts on the runway, not at the first radar dot.
                self.sample(now, x, y, alt, gs, force=True)
                return None

        # Nothing else starts a flight. An aircraft already airborne when the
        # app opened has no departure to log, and a practice run is not the
        # pilot's flight at all: the album counts what they flew.
        if not self.flying:
            return None

        # A plan filed in Meridian 24 during the flight still belongs to it, as
        # it did before: only a flight with no Meridian plan at all is refused.
        if meridian_plan:
            self.meridian_plan = True

        # ---- the flight, accumulating -----------------------------------
        if not ground:
            if alt > self.max_alt:
                self.max_alt = alt
            if gs > self.max_gs:
                self.max_gs = gs
            self.last_vs = vs
        if self.last_x is not None and self.last_y is not None:
            # The world is in game studs, the same ones the field table is
            # written in, so the step is the map's own arithmetic. A step no
            # wing could fly is counted rather than added: it is the signature
            # of a respawn, and a track with one in it is not a flight.
            step_nm = geo.distance_nm(self.last_x, self.last_y, x, y)
            if step_nm > MAX_STEP_NM:
                self.jumps += 1
            elif not ground:
                self.distance_nm += step_nm
        # The trail is kept on the ground too: the landing roll and the taxi in
        # are part of the flight, and the map should end at the gate.
        self.sample(now, x, y, alt, gs)
        # A new approach counts once, on the way in.
        if phase == "APPROACH" and not self.in_approach:
            self.approaches += 1
        self.in_approach = phase == "APPROACH"

        # ---- touchdown ---------------------------------------------------
        # The first ground sample after being airborne is the wheels arriving.
        # Its own vs has already been zeroed by the feed, so the sink rate is
        # the last airborne sample's - the rate the aircraft was descending at
        # the moment it met the runway.
        if ground and self.last_airborne and not self.landed:
            self.landed_at = now
            self.arrival = _airport(field, atis)
            self.runway = str(runway or "")
            self.landing_fpm = int(round(self.last_vs or 0.0))
            self.stopped_since = None
            self.sample(now, x, y, alt, gs, force=True)
            # Wheels down within 2.5 NM of the filed destination and the flight
            # is complete on this sample: the pilot asked for the record at the
            # touchdown, not after a taxi in that never quite stops. A bounce
            # or a touch-and-go at the destination is therefore a finished
            # flight too - the wheels were at the field the plan named. VFR is
            # different: the wheels must stop and stand still for ten seconds
            # before the circuit counts.
            if not self.vfr:
                arrival_nm = self._destination_nm(field, destination_nm)
                if arrival_nm is not None and arrival_nm <= TOUCHDOWN_FIELD_NM:
                    return self._land(now, callsign, x, y, alt, gs)

        # ---- the gate ----------------------------------------------------
        # A landing has already proved the aircraft left the ground: `landed`
        # is set only on the first ground sample after `last_airborne` was true.
        if self.landed and ground:
            limit_gs = VFR_STOP_GS if self.vfr else STOP_GS
            stopped = gs <= limit_gs and field_distance <= GATE_FIELD_NM
            if stopped:
                if self.stopped_since is None:
                    self.stopped_since = now
                else:
                    waited = now - self.stopped_since
                    if self.vfr:
                        enough = waited > VFR_STOP_HOLD_S
                    else:
                        enough = waited >= STOP_HOLD_S
                    if enough:
                        return self._land(now, callsign, x, y, alt, gs)
            else:
                # Moving again: the stop was a pause, not an arrival.
                self.stopped_since = None

        self.last_x, self.last_y = x, y
        self.last_airborne = not ground
        return None

    def _destination_nm(
        self, field: dict | None, destination_nm: float | None
    ) -> float | None:
        """Miles from the aircraft to the field its plan filed for.

        The feed names the nearest field; when that is the filed destination the
        aircraft is on it, whatever the chart's own coordinates say. Otherwise
        the tick's measured miles stand, and None means this track has no
        destination to be down at - a plan filed with an arrival the field table
        cannot place.
        """
        if not self.plan_arrival:
            return None
        at_field = str((field or {}).get("icao") or "").upper()
        if at_field and at_field == self.plan_arrival:
            return 0.0
        if destination_nm is None:
            return None
        return float(destination_nm)

    def _implausible(self) -> str | None:
        """Why this track is not a flight, or None.

        The feed is a network, and what arrives is sometimes not an aircraft
        flying: a respawn, a ground flag that flaps on its own, a sample from
        somewhere else. Those still add up to a roll, a touchdown and a stop at
        a field, so without this the album would hold flights that never
        happened - and an album with invented flights in it is not a record.
        """
        if self.jumps:
            return f"{self.jumps} jump(s) between samples"
        if self.vfr:
            # The gate above has already required a landing and a held full
            # stop. VFR does not need the IFR's twenty seconds in the air.
            return None
        airborne = self.landed_at - self.off_at
        if airborne < MIN_AIRBORNE_S:
            return f"{airborne:.0f}s off the ground"
        return None

    def _land(self, now, callsign, x, y, alt, gs) -> dict | None:
        """Close the flight: the last point, the entry, and a clean tracker."""
        self.sample(now, x, y, alt, gs, force=True)
        if not self.meridian_plan:
            self.reset()
            self.last_refusal = "no plan filed in Meridian 24"
            print(f"[album] flight refused: {self.last_refusal}")
            return None
        reason = self._implausible()
        if reason:
            self.reset()
            self.last_refusal = reason
            # Said out loud, because a refused flight leaves nothing behind: a
            # pilot who cannot see their leg in the album needs to be able to
            # read why in the log.
            print(f"[album] flight refused: {reason}")
            return None
        entry = self.finish(now, callsign)
        if not entry.get("departure") and not entry.get("arrival"):
            # No field at either end: there is no flight to journal, and an
            # album line reading "None to None" is a line the pilot cannot
            # use. The tracker still starts again clean.
            self.reset()
            return None
        self.reset()
        return entry

    # ---------------------------------------------------------------- trail
    def sample(
        self,
        now: float,
        x: float,
        y: float,
        alt: float,
        gs: float,
        *,
        force: bool = False,
    ) -> None:
        """Keep one point of the trail, at most every few seconds.

        The points are the flight's own positions in world studs, the same
        units the field table is written in, so the album can draw them with
        no second projection. A long flight is thinned rather than cut, so the
        shape of the whole flight survives the limit.
        """
        if not force and self.track_at is not None and now - self.track_at < self.track_every:
            return
        self.track_at = now
        point = [
            round(max(0.0, now - self.off_at), 1),
            round(x, 1),
            round(y, 1),
            int(round(alt)),
            int(round(gs)),
        ]
        # A quiet feed repeats the last sample; the trail is positions, not ticks.
        if self.track and point[1:] == self.track[-1][1:]:
            return
        self.track.append(point)
        if len(self.track) > TRACK_MAX:
            self.track = self.track[::2]
            self.track_every *= 2

    # -------------------------------------------------------------- finish
    def finish(self, now: float, callsign: str) -> dict:
        """The album entry for the flight that has just ended."""
        airborne = max(0.0, self.landed_at - self.off_at)
        return {
            # The airline callsign is the flight; the in-game name is the pilot.
            "callsign": self.plan_callsign or callsign,
            # The in-game callsign is the feed's name for the aircraft; the
            # player is the username behind it, and they are not the same name.
            "ingame": self.ingame or callsign,
            "player": self.player,
            "aircraft": self.aircraft,
            "type": self.type,
            "departure": self.departure,
            "arrival": self.arrival,
            "offUtc": _iso(self.off_at),
            "onUtc": _iso(now),
            "date": _date(now),
            "blockSeconds": int(round(max(0.0, now - self.off_at))),
            "airborneSeconds": int(round(airborne)),
            "landingFpm": self.landing_fpm,
            "maxAltFt": int(round(self.max_alt)),
            "maxGsKt": int(round(self.max_gs)),
            "distanceNm": round(self.distance_nm, 1),
            "runway": self.runway,
            "approaches": self.approaches,
            "track": self.track,
        }


def primary_pilot(entries: list[dict]) -> str:
    """The pilot whose album this is: the player with the most flights.

    An album can see another player's aircraft - a callsign the game gave to
    someone else, or a shared deck following more than one aeroplane. The
    pilot who flies the most is the owner; an album with no player names has
    no owner yet.
    """
    counts: dict[str, int] = {}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        player = str(entry.get("player") or "").strip()
        if player:
            counts[player] = counts.get(player, 0) + 1
    if not counts:
        return ""
    # max keeps the first name seen on a tie; entries are newest first.
    return max(counts, key=counts.get)


class Logbook:
    """One tracker per callsign, and the shelf the finished flights go on."""

    def __init__(self, save=None) -> None:
        self.trackers: dict[str, FlightTracker] = {}
        self.save = save
        self.last_entry: dict | None = None

    def update(self, callsign: str, **kwargs) -> dict | None:
        tracker = self.trackers.setdefault(callsign, FlightTracker())
        entry = tracker.update(callsign=callsign, **kwargs)
        if not entry:
            return None
        self.last_entry = entry
        if self.save:
            self.save(entry)
        return entry

    def forget(self, callsign: str) -> None:
        self.trackers.pop(callsign, None)
