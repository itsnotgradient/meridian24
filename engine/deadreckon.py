"""Dead reckoning between 24data samples.

The websocket carries a new picture about once a second. That is fast enough
for most of the deck, but not for the radio-altitude ladder: on a 1200 ft/min
final the aircraft loses 20 ft per sample, so a ladder that only looks at the
samples jumps 70 -> 50 -> 30 and never says 40. Worse, the REST fallback is
deliberately slow when the minute's budget is tight (see polling.py), and a
deck that simply repeats the last sample through a two-second gap has a
staircase where the approach should be.

An aircraft does not move in steps. Between samples this module carries the
last position forward with the reported vertical rate, ground speed and
heading, and when the next sample disagrees it *slews* the picture to the
measurement over a couple of seconds instead of snapping. That gives the
ladder the intermediate heights it needs, and it keeps the horizon honest when
a slow poll has to be lived with.

What it is not: a second source of truth. The sample is always the anchor, the
prediction is capped at a few seconds, and a correction larger than a plausible
jump is snapped rather than animated - a respawn should look like a respawn,
not like an aircraft drifting across the map.
"""

from __future__ import annotations

import math

from . import geo

# Beyond this the prediction is a guess, not a position. The aircraft may have
# turned, levelled off or been teleported; carrying the last rate forward for
# longer is how a deck invents a descent.
MAX_PREDICT_S = 6.0
# How long a correction takes to blend out. Long enough to be seen as movement,
# short enough that the picture is the truth again within a tick or two.
SETTLE_S = 2.0
# A sample younger than this is the truth; predicting inside it adds noise.
FRESH_S = 0.35
# A correction bigger than this is a respawn or a bad frame, not a movement.
# Snap to it - animating a 3000 ft jump would show a descent that never
# happened and could sound a terrain warning because of it.
MAX_BIAS_FT = 600.0
MAX_BIAS_STUDS = geo.STUDS_PER_NM * 1.0


def project(entry: dict, seconds: float) -> dict:
    """The entry carried forward by ``seconds`` at its reported rates.

    ``seconds`` is capped at the prediction horizon: a caller that hands in a
    ten-minute-old sample gets six seconds of flight, not a position in which
    the aircraft has flown through the ground.
    """
    out = dict(entry)
    seconds = max(0.0, min(MAX_PREDICT_S, seconds))
    if seconds <= 0 or entry.get("ground"):
        return out
    vs = float(entry.get("vs") or 0.0)
    alt = float(entry.get("alt") or 0.0)
    out["alt"] = round(max(0.0, alt + vs * seconds / 60.0))
    vx, vy = geo.velocity(
        float(entry.get("hdg") or 0.0), float(entry.get("gs") or 0.0)
    )
    out["x"] = round(float(entry.get("x") or 0.0) + vx * seconds, 1)
    out["y"] = round(float(entry.get("y") or 0.0) + vy * seconds, 1)
    return out


def _correction(previous: float, measured: float, limit: float) -> float:
    """How much of a join to animate, or nothing when it is not a movement.

    A correction inside the limit is the sample disagreeing with the rate by a
    little - a bump, a one-tick lag - and is blended. A correction beyond it
    is a respawn, a teleport or a bad frame: that is snapped, because animating
    it would draw a descent that never happened.
    """
    delta = float(previous) - float(measured)
    return delta if abs(delta) <= limit else 0.0


class OwnTrack:
    """One aircraft's smooth picture between samples.

    ``present(entry, at, now)`` is called once a tick. ``entry`` is the feed's
    latest sample and ``at`` is the monotonic time it was received; ``now`` is
    the tick's time. The same sample object may be presented repeatedly - the
    result is the sample advanced to ``now``, plus any correction still
    blending out from the sample before it.
    """

    def __init__(self) -> None:
        self.entry: dict | None = None
        self.at: float = 0.0
        self.bias_alt = 0.0
        self.bias_x = 0.0
        self.bias_y = 0.0
        self.bias_at = 0.0
        self._last: dict | None = None
        self._last_at: float = 0.0
        # The stamp of the sample the picture is anchored on, which is what a
        # new sample is compared against. ``_last_at`` is a tick, and a tick
        # runs at a different rate: comparing a sample with it says "out of
        # order" for most samples and throws the correction away.
        self.sample_at: float = 0.0
        self.samples = 0

    # ---------------------------------------------------------------- samples
    def _observe(self, entry: dict, at: float) -> None:
        """Take a new sample, keeping the picture continuous across the join."""
        if self.entry is not None and at >= self.sample_at:
            # Where the *sample* said the aircraft would be when this new one
            # was taken: the anchor carried forward, not the picture on screen.
            # The picture carries its own correction, and projecting that would
            # feed the correction back into the next one - a little further off
            # every second until the deck snaps back from a mile away.
            elapsed = max(0.0, min(MAX_PREDICT_S, at - self.at))
            previous = project(self.entry, elapsed)
            self.bias_alt = _correction(
                previous.get("alt") or 0.0, entry.get("alt") or 0.0, MAX_BIAS_FT
            )
            self.bias_x = _correction(
                previous.get("x") or 0.0, entry.get("x") or 0.0, MAX_BIAS_STUDS
            )
            self.bias_y = _correction(
                previous.get("y") or 0.0, entry.get("y") or 0.0, MAX_BIAS_STUDS
            )
            self.bias_at = at
        else:
            self.bias_alt = self.bias_x = self.bias_y = 0.0
            self.bias_at = at
        if entry.get("ground"):
            # On the ground there is nothing to extrapolate and no reason to
            # animate: the wheels are on the runway, so the sample is exact.
            self.bias_alt = self.bias_x = self.bias_y = 0.0
        self.entry = entry
        self.at = at
        self.sample_at = at
        self.samples += 1

    # -------------------------------------------------------------- presenting
    def _weight(self, now: float) -> float:
        if not self.bias_at:
            return 0.0
        age = max(0.0, now - self.bias_at)
        return math.exp(-age / SETTLE_S)

    def _present_at(self, entry: dict, at: float, now: float) -> dict:
        dt = max(0.0, min(MAX_PREDICT_S, now - at))
        out = project(entry, dt)
        out["predicted"] = bool(dt > FRESH_S)
        out["sampleAgeSec"] = round(max(0.0, now - at), 1)
        weight = self._weight(now)
        if weight > 0.001 and not entry.get("ground"):
            out["alt"] = round(
                max(0.0, float(out.get("alt") or 0.0) + self.bias_alt * weight)
            )
            out["x"] = round(float(out.get("x") or 0.0) + self.bias_x * weight, 1)
            out["y"] = round(float(out.get("y") or 0.0) + self.bias_y * weight, 1)
        return out

    def present(self, entry: dict | None, at: float | None, now: float) -> dict | None:
        """The picture for this tick, or None when there is no sample yet."""
        if entry is None:
            return None
        if at is not None and entry is not self.entry:
            self._observe(entry, at)
        if self.entry is None:
            # No sample time was supplied (a test fixture, or a feed that has
            # never carried this aircraft): report the sample as it stands.
            return dict(entry)
        if at is None:
            # The entry changed but we have no clock for it; accept it without
            # inventing a prediction.
            self.entry = entry
            self.at = now
            self.sample_at = now
            self.bias_alt = self.bias_x = self.bias_y = 0.0
            self.bias_at = now
            return dict(entry)
        out = self._present_at(self.entry, self.at, now)
        self._last = out
        self._last_at = now
        return out

    def reset(self) -> None:
        self.__init__()
