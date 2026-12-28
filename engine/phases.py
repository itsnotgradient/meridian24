"""Which part of the flight the aircraft is in, with memory.

Callouts belong to phases. "Too low terrain" is an approach and enroute
protection; sounding it during a takeoff roll would be worse than useless,
because a crew that hears it when it cannot be true stops hearing it when it
can. That means the deck has to know the phase, not guess it.

One tick cannot say which phase it is. An aircraft rolling down a runway at
140 kt is taking off or landing, and the 24data feed carries no gear, flap or
airport state to break the tie - only position, altitude, speed and vertical
rate. The tracker therefore remembers the little that resolves it: the previous
phase, whether the aircraft was speeding up or slowing down on that runway, and
whether the last time it was low and airborne it was coming down or going up.
Everything else is derived from the current sample.

The same climb at 800 ft AGL is a DEPARTURE off one runway and a GO_AROUND off
another; the difference is entirely in that memory.
"""

from __future__ import annotations

# A taxi has a direction, and the direction is not guesswork: it is where the
# aircraft came from. One that has just landed is going to the gate and will not
# take off again until it has been there; one that was parked is going to the
# runway. There is no third case, because a taxi always starts at one end of a
# flight or the other - and the deck can say which without a gate, a stand or an
# airport map it does not have.
PARKED = "PARKED"
TAXI_OUT = "TAXI OUT"
TAXI_IN = "TAXI IN"
TAXI_PHASES = (TAXI_OUT, TAXI_IN)
TAKEOFF = "TAKEOFF"
DEPARTURE = "DEPARTURE"
CLIMB = "CLIMB"
CRUISE = "CRUISE"
ENROUTE = "ENROUTE"
DESCENT = "DESCENT"
APPROACH = "APPROACH"
LANDING = "LANDING"
GO_AROUND = "GO_AROUND"

GROUND_PHASES = (PARKED, TAXI_OUT, TAXI_IN, TAKEOFF, LANDING)
LOW_PHASES = (TAKEOFF, DEPARTURE, APPROACH, LANDING, GO_AROUND)
# Every phase the tracker can name, in the order a flight meets them. A verdict
# that says a phase is "known" is really saying it is one of these: a phase
# invented by arithmetic on a nonsense sample is the thing being caught.
ALL_PHASES = (
    PARKED,
    TAXI_OUT,
    TAKEOFF,
    DEPARTURE,
    CLIMB,
    CRUISE,
    ENROUTE,
    DESCENT,
    APPROACH,
    LANDING,
    GO_AROUND,
    TAXI_IN,
)

# A taxi is not a takeoff roll: 40 kt is about where a jet is committed, and a
# light aircraft that never reaches it simply stays a taxi.
TAKEOFF_GS = 40.0
TAKEOFF_ACCEL = 0.6  # kt/s over the last second
# The roll is seen before forty knots, because the band between taxi speed and
# forty is where a departure used to be called a taxi: a TAXI SPEED caution
# appeared on the runway, and the V1 and ROTATE calls armed so late that they
# were still waiting when the wheels left. A taxi holds its speed; an aircraft
# gaining three knots a second past thirty is going flying, and reading it that
# early is what makes the roll's own calls possible.
TAKEOFF_ROLL_GS = 30.0
TAKEOFF_ROLL_ACCEL = 3.0  # kt/s: takeoff thrust, not a taxi's creep
# Once a roll is seen, one quiet sample is not a taxi: the ground speed is
# quantised and a REST tick can arrive a second late, and a phase that flickered
# would arm and disarm the roll's callouts with it.
ROLL_HOLD_S = 4.0
TAXI_GS = 2.0
# The speed above which a taxi is too fast. The count behind the caution belongs
# to a taxi and not to a roll: a takeoff just rejected is braking through this
# speed on the runway, and its own count would hand the taxi that follows a
# TAXI SPEED caution before it has moved.
TAXI_FAST_GS = 35.0
# Below this, "descending" is noise rather than a descent.
VS_DEADBAND = 200.0
LOW_AGL = 3000.0
# Above this, level flight is cruise rather than enroute. The band under it is
# hysteresis, not slack: a pilot holding 18,000 ft wobbles a hundred feet either
# side of it, and a phase that flipped on every sample would arm and disarm the
# cruise's own rules forty times on one level-off (a lab flight did exactly
# that). Climbing into cruise takes the threshold; staying in it keeps the band.
CRUISE_ALT = 18000.0
CRUISE_BAND = 500.0
# A circuit is a departure that comes back round: a pattern never climbs out of
# the low band, so without this a touch and go read as a taxi. Five seconds of
# descent towards the field is what tells the two apart - a departure climbs,
# and a level-off wobbles for one sample at a time.
CIRCUIT_DESCENT_TICKS = 5
NEAR_FIELD_NM = 12.0
# A filed destination is an approach even on a long final outside the nearest
# field's radio-altitude window: the ground ahead is still the runway, and the
# terrain look-ahead must know that before it shouts at a landing aircraft.
DESTINATION_APPROACH_NM = 25.0

# Configuration inferred from the phase. The feed carries no gear or flap
# position, so this is the honest inference: a takeoff climbs with gear down
# and takeoff flaps, an approach flies with gear down and landing flaps, and
# everything in between is clean.
CONFIG = {
    PARKED: "GROUND",
    TAXI_OUT: "GROUND",
    TAXI_IN: "GROUND",
    TAKEOFF: "TAKEOFF",
    DEPARTURE: "TAKEOFF",
    APPROACH: "LANDING",
    LANDING: "LANDING",
    GO_AROUND: "LANDING",
    CLIMB: "CLEAN",
    CRUISE: "CLEAN",
    ENROUTE: "CLEAN",
    DESCENT: "CLEAN",
}


def config(phase: str) -> str:
    """The aircraft configuration a phase implies."""
    return CONFIG.get(phase, "CLEAN")


class PhaseTracker:
    """Per-aircraft phase, updated once per tick.

    One instance per callsign; ``update`` is pure with respect to the tracker's
    own memory, so a test can drive it a second at a time and assert the whole
    sequence.
    """

    def __init__(self) -> None:
        self.phase = PARKED
        self.config = "GROUND"
        self.since = 0.0
        self.changed_by = "start"
        self.at = 0.0
        # Counts the approaches this aircraft has started, so anything that
        # happens once per approach (a failure being rolled, a callout being
        # armed) can key off the number instead of a wall clock or a guess.
        self.approach_seq = 0
        # Whether the aircraft has landed and not taken off since. It is the
        # whole of the taxi-in inference; a takeoff clears it.
        self.arrived = False
        self._gs = 0.0
        # When takeoff thrust was last seen, so a roll survives a sample that
        # came in flat instead of dropping back to a taxi between two knots.
        self._roll_at = 0.0
        # How many samples in a row the aircraft has held roughly this height.
        # An altitude that is not moving is a level-off; a level-off at the
        # wrong level is the only thing a plan deviation is about, and a
        # descent passing through that level is not.
        self.level_ticks = 0
        self._held_alt: float | None = None
        # How many samples in a row the aircraft has been on the ground above
        # taxi speed. A caution about a taxi that is too fast has to be about a
        # taxi, and a roll passes through that speed in a second or two - the
        # memory belongs here, because the tick's own state is rebuilt every
        # pass and remembers nothing.
        self.fast_ticks = 0
        # Consecutive samples descending: a pattern's base leg, as opposed to the
        # climb a departure is doing.
        self.descend_ticks = 0

    # ------------------------------------------------------------------ state
    def snapshot(self) -> dict:
        return {
            "phase": self.phase,
            "config": self.config,
            "since": round(self.since, 1),
            "changedBy": self.changed_by,
            "approachSeq": self.approach_seq,
            "taxiFast": self.fast_ticks,
            "levelTicks": self.level_ticks,
        }

    # ----------------------------------------------------------------- update
    def update(
        self,
        own: dict,
        field_distance_nm: float,
        field_elevation_ft: float,
        now: float,
        destination_distance_nm: float | None = None,
    ) -> str:
        gs = float(own.get("gs") or 0)
        alt = float(own.get("alt") or 0)
        vs = float(own.get("vs") or 0)
        ground = bool(own.get("ground"))
        # Radio altitude only means something near a field: the published
        # elevations are the only ground reference this feed has.
        agl = alt - field_elevation_ft if field_distance_nm < NEAR_FIELD_NM else alt
        elapsed = now - self.at if self.at else 1.0
        accel = (gs - self._gs) / max(elapsed, 0.2)

        # Counted against the height the aircraft was holding, not against the
        # previous sample: a steady descent moves thirty feet a second, which is
        # under sixty, and comparing neighbours would call a descent level.
        if self._held_alt is None or abs(alt - self._held_alt) > 60:
            self._held_alt = alt
            self.level_ticks = 0
        else:
            self.level_ticks += 1
        self.descend_ticks = self.descend_ticks + 1 if vs < -VS_DEADBAND else 0
        if ground:
            phase = self._on_ground(gs, accel, now)
        else:
            phase = self._airborne(
                alt, vs, agl, field_distance_nm, destination_distance_nm
            )
        # A taxi is too fast when it is *moving* too fast: an aircraft braking
        # down through this speed is stopping, and the roll it is stopping from
        # is not a taxi at all. Counting the braking samples is what used to put
        # a TAXI SPEED caution on the runway after a rejected takeoff.
        self.fast_ticks = (
            self.fast_ticks + 1
            if ground and gs > TAXI_FAST_GS and accel > -1.0
            else 0
        )

        if phase != self.phase:
            self.changed_by = f"{self.phase}>{phase}"
            self.phase = phase
            self.since = now
            if phase == APPROACH:
                self.approach_seq += 1
        # The direction of the next taxi is decided here, not in the taxi
        # branch: a roll-out is a landing, and by the time the aircraft is slow
        # enough to taxi the landing is already in the past.
        if phase == LANDING:
            self.arrived = True
        elif phase in (TAKEOFF, DEPARTURE):
            self.arrived = False
        self.config = config(phase)
        self._gs = gs
        self.at = now
        return phase

    # ------------------------------------------------------------------ rules
    def _on_ground(self, gs: float, accel: float, now: float) -> str:
        if gs <= TAXI_GS:
            return PARKED
        # A landing stays a landing for the whole roll-out: the next time the
        # speed drops through taxi speed it becomes a parked aircraft, not a
        # taxiing one - the flight is over.
        if self.phase in (APPROACH, GO_AROUND, LANDING):
            return LANDING
        # The roll, from the first knots of it. A taxi holds its speed; an
        # aircraft with the thrust up is gaining knots from the moment it moves,
        # and a ground aircraft doing that is a departure whatever the strip
        # under it is called. This is what keeps TAXI SPEED off a runway and
        # lets the V speeds arm while there is still runway to hear them on.
        if accel > TAKEOFF_ROLL_ACCEL and gs >= TAKEOFF_ROLL_GS:
            self._roll_at = now
            return TAKEOFF
        if self.phase == TAKEOFF:
            # Already committed: above forty knots it is a roll whatever the last
            # sample said, and just below it a roll that is not slowing down is
            # still fresh.
            if gs >= TAKEOFF_GS:
                return TAKEOFF
            # And a roll that is *braking* is still the roll until it is slow
            # enough to be a taxi. Handing the aircraft back to the taxi on the
            # first decelerating sample took the roll's arming with it, and a
            # rejected takeoff from forty-five knots - peak 47, forty kt a second
            # later - could never be called: the words are said on the brakes,
            # and the brakes were being applied in a phase the page had already
            # closed. The window is the same four seconds; only the floor moved,
            # from the commitment speed down to taxi speed.
            if (
                self._roll_at
                and now - self._roll_at <= ROLL_HOLD_S
                and (accel > -1.0 or gs > TAXI_FAST_GS)
            ):
                return TAKEOFF
        return TAXI_IN if self.arrived else TAXI_OUT

    def _airborne(
        self,
        alt: float,
        vs: float,
        agl: float,
        field_distance_nm: float,
        destination_distance_nm: float | None = None,
    ) -> str:
        climbing = vs > VS_DEADBAND
        descending = vs < -VS_DEADBAND
        near_field = field_distance_nm < NEAR_FIELD_NM or (
            destination_distance_nm is not None
            and destination_distance_nm < DESTINATION_APPROACH_NM
        )

        if agl < LOW_AGL:
            # Coming up off the runway we were taking off from is a departure;
            # coming up off an approach is a go-around. Only the last ground
            # phase can tell them apart - and a go-around has to stay one while
            # it climbs out, or the deck would call it a departure.
            if self.phase in (APPROACH, LANDING, GO_AROUND):
                return GO_AROUND if climbing else APPROACH
            if self.phase in (TAKEOFF, DEPARTURE):
                # A traffic pattern is flown below this band from the moment it
                # leaves the runway, so a departure that has been descending
                # towards the field for a few seconds is on an approach - and
                # the wheels-down after it is a landing, not a taxi.
                if self.descend_ticks >= CIRCUIT_DESCENT_TICKS:
                    return APPROACH
                return DEPARTURE
            # A descent that is going somewhere: any field within 12 NM counts,
            # not only the filed destination, because the nearest field is what
            # the radio altitude is measured against.
            if descending and near_field:
                return APPROACH

        # Entering cruise takes the threshold; leaving it takes the band under
        # it, so a level-off held within a few hundred feet stays one phase.
        cruise_floor = CRUISE_ALT - CRUISE_BAND if self.phase == CRUISE else CRUISE_ALT
        if alt > cruise_floor and abs(vs) < 400:
            return CRUISE
        if climbing:
            return CLIMB
        if descending:
            return DESCENT
        return ENROUTE


def tracker_for(store: dict, callsign: str) -> PhaseTracker:
    """The tracker for a callsign, created on first sight."""
    tracker = store.get(callsign)
    if tracker is None:
        tracker = PhaseTracker()
        store[callsign] = tracker
    return tracker
