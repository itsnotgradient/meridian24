"""Meridian 24 server.

One process owns the 24data socket and serves the flight bag:

  GET  /tablet                 the flight bag page the app window loads
  GET  /api/stream?token=...   server-sent events, 1 Hz
  POST /api/pilot              check an aircraft in
  GET  /api/meta               airports, charts, runways
  GET/POST /api/notes          chart notes and notepad entries
  GET/PUT  /api/notepad        the EFB's own notes page, written as it is typed
  GET/POST /api/plans          filed flight plans
  GET      /api/flights        the flight log: finished flights, newest first
  GET      /api/flights/stream server-sent events, album changes

Meridian 24 is an EFB only. It reads the 24data feed and keeps the flight
plan, charts, weather, checklists, notes, log and tools. It gives no warnings
and has no radio controls.
"""

from __future__ import annotations

import asyncio
import contextlib
import ctypes
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import traceback
import uuid
from datetime import datetime, timezone
from pathlib import Path

import aiohttp
from aiohttp import web

from . import (
    aircraft,
    airports,
    checklists,
    comms,
    deadreckon,
    evidence,
    flights,
    fuel,
    geo,
    navroute,
    navaids,
    nightlight,
    phases,
    photos,
    speech,
    store,
    voicehotkeys,
)
from . import paths
from .feed import Feed

ROOT = Path(__file__).resolve().parents[1]
# The bag's own interface: the page and modules the app window loads. They live
# inside the app (app/ui) because there is no separate web version.
UI = ROOT / "ui"
CHARTS = ROOT / "assets" / "charts" / "airports"
# The AeroNav library, written by engine/tools/fetch_aeronav.py: plates under
# ``assets/charts/aeronav`` and the list of them in ``index.json`` beside them.
PLATES = ROOT / "assets" / "charts" / "aeronav"
PLATE_INDEX = PLATES / "index.json"
# Charts from other sources: hand-added enroute and VFR charts, kept apart from
# the AeroNav library. Merged with the fetched index and never written by it.
OTHER_PLATES = ROOT / "assets" / "charts" / "other"
LOCAL_INDEX = OTHER_PLATES / "index.json"
PLATE_ROOTS = {"aeronav": PLATES, "other": OTHER_PLATES}
# Meridian 24's own port. The deck app uses 8424, so both apps can run at
# the same time. MERIDIAN24_PORT is for isolated tests of a packaged build.
PORT = int(os.environ.get("MERIDIAN24_PORT") or "8425")

MAPS = ROOT / "assets" / "maps"
# The airline banners: one SVG per ICAO designator, served as they are.
AIRLINES = ROOT / "assets" / "airlines"
# Aircraft photographs, named `<operator>_<model>_<n>` and served as they are,
# with credits.txt beside them naming whoever gave each one.
PHOTOS = ROOT / "assets" / "photos"
# Small interface sounds, served at /sounds/.
SOUNDS = ROOT / "assets" / "sounds"
PILOT_TIMEOUT = 180.0
# How long a page may stop naming an aircraft before its flight is left alone.
# The bag's own window has no seat to lose, so the callsign it asks for is the
# only thing that says whose aeroplane it is. A flight already under way is
# followed while the aircraft is still in the feed, because a landing nobody
# watched is still a flight the pilot flew.
FOLLOW_KEEP_S = 900.0
# The EFB's notes page is written by hand, so it is bounded where a page stops
# being a page: a paste of a whole manual would slow the bag down drawing it.
NOTEPAD_LIMIT = 200_000
# How old the last feed update may be before Meridian 24 stops trusting its
# aircraft list. A feed that has gone quiet cannot be used to reject anybody: it
# would take the whole app down with it.
FEED_GRACE_S = 90.0

feed = Feed()


def _iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _chart_path(icao: str) -> Path:
    return CHARTS / icao / "Airport chart.png"


_plate_cache: dict = {"stamp": None, "index": None}


def _index_stamp(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _read_index(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        return {}
    return data if isinstance(data, dict) else {}


def plate_index() -> dict:
    """The plate list, re-read when either index on disk is rewritten.

    ``aeronav/index.json`` is AeroNav's, written whole by ``tools/fetch_aeronav.py``.
    ``other/index.json`` holds charts from other sources, merged in here so a
    re-fetch of the library cannot take them with it, and names the fetched
    entries to leave out. Each plate carries the library it is served from.
    An empty index (no fetch run yet) is a normal state, not an error: the app
    ships the ground plates and simply has nothing extra to offer.
    """
    stamp = (_index_stamp(PLATE_INDEX), _index_stamp(LOCAL_INDEX))
    if _plate_cache["stamp"] != stamp:
        index = _read_index(PLATE_INDEX)
        local = _read_index(LOCAL_INDEX)
        hidden = {str(name) for name in (local.get("hidden") or [])}
        ours = [
            {**p, "library": "other"}
            for p in (local.get("plates") or [])
            if isinstance(p, dict) and p.get("file")
        ]
        plates = [
            {**p, "library": "aeronav"}
            for p in (index.get("plates") or [])
            if isinstance(p, dict) and p.get("file") not in hidden
        ] + ours
        _plate_cache.update(
            stamp=stamp, index={**index, "plates": plates} if plates else None
        )
    return _plate_cache["index"] or {"plates": [], "source": None, "totals": {}}


def plates_for(icao: str) -> list[dict]:
    """One airport's plates, in the order a pilot reads them."""
    code = str(icao or "").upper()
    order = {"TAXI": 0, "SID": 1, "STAR": 2, "APP": 3, "REF": 4, "ENROUTE": 5}
    return sorted(
        (p for p in plate_index().get("plates", []) if p.get("icao") == code),
        key=lambda p: (order.get(p.get("category"), 9), str(p.get("id", "")), p.get("title", "")),
    )


def approach_paths() -> dict:
    """Each approach plate's fix sequence, from entry fix to the runway."""
    try:
        data = json.loads(
            (ROOT / "assets" / "data" / "approach_paths.json").read_text(encoding="utf-8")
        )
    except (OSError, ValueError):
        return {}
    return {str(k): list(v) for k, v in data.items() if isinstance(v, list)} if isinstance(data, dict) else {}


def approach_info() -> dict:
    """Chart facts printed for each approach fix: role, altitude, course, DME."""
    try:
        data = json.loads(
            (ROOT / "assets" / "data" / "approach_info.json").read_text(encoding="utf-8")
        )
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _meta() -> dict:
    airports_meta = []
    for a in airports.ALL:
        entry = dict(a)
        entry["hasChart"] = _chart_path(a["icao"]).exists()
        entry["plates"] = len(plates_for(a["icao"]))
        airports_meta.append(entry)
    return {
        "airports": airports_meta,
        # The navigation database the map and route helper draw: every fix the
        # game publishes, with the group its key selects. Sent once with the world.
        "fixes": navroute.fixes(),
        # The airway chains read from the enroute chart, so the planner and
        # the map can expand an airway into its fixes.
        "airways": navroute.airways(),
        "charts": [a["icao"] for a in airports_meta if a["hasChart"]],
        # Every field's radio channels, for the flight bag's frequency page and
        # its keyboard binds. Sent once with the world, not with every tick.
        "frequencies": comms.fields(),
        # Every voice channel the Discord bridge can switch to, for the ten
        # numbered frequency keys on the Tools page.
        "stations": comms.stations(),
        "plates": plate_index().get("plates", []),
        "plateSource": plate_index().get("source"),
        # The fix order of each approach plate, so the map can draw the chosen
        # approach: its entry fix, the waypoints, and the segments between them.
        "approachPaths": approach_paths(),
        "approachInfo": approach_info(),
        "map": {"scale": "1 SVG unit = 100 studs", "studsPerNm": geo.STUDS_PER_NM},
        "aircraftTypes": aircraft.offer(),
        "checklists": checklists.payload(),
        "generatedAt": _iso(),
    }


def _same_callsign(name: object, callsign: str) -> bool:
    """Whether a plan's callsign names the aircraft that is flying.

    The flight bag files under the crew's own label (``SWA4944``) while the feed
    - and so the deck's seat - knows the game's callsign (``4944``). They are the
    same aeroplane, so a label whose digits are exactly the game's callsign
    matches as well: that is how a crew files with the game's own command, and it
    is what lets a plan filed from the bag's own window reach the deck.

    The same is true the other way round, and that is the case the deck used to
    lose: the bag hands the *number* it typed (``8070``) while the seat is keyed
    by whatever the pilot put into the game (``Reunited-8070``), so the digits are
    compared on both sides rather than stripped from one and demanded whole of
    the other. Without it the plan never left the shelf, the route was never
    drawn, and the strip sat on DEPARTING with a bar that could not move - the
    aeroplane in the air the whole time.
    """
    left = str(name or "").strip().upper()
    right = str(callsign or "").strip().upper()
    if not left or not right:
        return False
    if left == right:
        return True
    left_digits = "".join(char for char in left if char.isdigit())
    right_digits = "".join(char for char in right if char.isdigit())
    return bool(left_digits) and left_digits == right_digits


def _above_ground(own: dict, field_elev: float, distance: float) -> float:
    """The aircraft's height above the ground under it, in feet.

    Two rules, and both of them are a callout being right or wrong:

    * on the wheels it is zero. The field's table is a chart, not a survey, and
      a chart twenty feet out - Tokyo's two strips sit 25 ft apart - would
      otherwise call "thirty" over a touchdown that has already happened;
    * within fifteen miles of the field it is measured from the ground, so a
      runway that is 42 ft above the sea gets a radio altitude of 42 on final
      instead of a hundred and something.
    """
    if own.get("ground"):
        return 0.0
    alt = float(own.get("alt") or 0.0)
    return alt - field_elev if distance < 15 else alt


def _names_seat(plan: dict, callsign: str) -> bool:
    """Whether a plan is this aeroplane's, by the rule `_plan_for` matches on.

    The plan shelf is read in two places - the route the deck flies and the
    paper the bag shows - and they used to disagree: the route was found by the
    digits (the bag files ``8070``, the seat is ``Reunited-8070``) while the
    list a pilot is shown compared the whole label, so a plan the aeroplane was
    flying was missing from the plan the pilot was reading. One rule, both
    places.
    """
    return any(
        _same_callsign(plan.get(key), callsign)
        for key in ("callsign", "pilot", "player")
    )


def _plan_for(
    callsign: str, filed: list[dict], departing: str | None = None
) -> dict | None:
    """The plan filed for this aeroplane, the newest one when several are.

    Two passes: a plan that names the seat exactly wins over one that only
    shares its number, because two crews on the same field can file ``SWA123``
    and ``BAW123`` and neither should get the other's route.

    ``departing`` is the field the aircraft is standing on, when it is on the
    ground. A sheet that holds both legs of an out-and-back is filed newest
    first, so the newest plan was handed to *every* flight the seat flew: the
    outbound leg landed at a field its plan did not name, the plan-only
    arrival rule never fired, the game's taxi never stops under a knot for the
    gate rule, and the flight the pilot flew was never logged. The leg filed
    from where the aircraft is standing is the leg it is about to fly; the
    newest plan is only the fallback for a sheet that does not say.
    """
    def names(plan: dict) -> tuple:
        # ``pilot`` is the game's callsign, filed beside the bag's own label.
        return (plan.get("callsign"), plan.get("pilot"), plan.get("player"))

    seat = str(callsign or "").strip().upper()
    where = str(departing or "").strip().upper()
    passes = [(True, True), (True, False)] if where else []
    passes += [(False, True), (False, False)]
    for from_here, exact in passes:
        for plan in filed:
            if from_here and str(plan.get("departing") or "").strip().upper() != where:
                continue
            for name in names(plan):
                text = str(name or "").strip().upper()
                if exact and text == seat:
                    return plan
                if not exact and _same_callsign(name, callsign):
                    return plan
    return None


def _plan_rules(plan: dict | None) -> str:
    """IFR or VFR, from this app's OFP or the game's flight-plan stream.

    An OFP filed here spells it ``rules``; 24data's FLIGHT_PLAN spells it
    ``flightrules``. Both are the same fact, and the deck needs one answer: the
    minimums callout belongs to an IFR landing, not to every descent.
    """
    raw = (plan or {}).get("rules") or (plan or {}).get("flightrules") or ""
    return str(raw).strip().upper()


class Meridian:
    """The flight bag's live state: pilots, flight phases and the logbook."""

    def __init__(self) -> None:
        self.pilots: dict[str, dict] = {}
        self.tick: dict = {}
        # Aircraft type chosen by callsign, so a pilot who is not in the feed
        # (or flies a type the feed does not name) is not asked on every poll.
        self.types: dict[str, str] = {}
        # One phase tracker per callsign, with memory between ticks.
        self.phases: dict[str, phases.PhaseTracker] = {}
        # The runway each aircraft is landing on, kept while it approaches or
        # rolls out so the flight log can record it.
        self.landing_runways: dict[str, dict] = {}
        # One dead-reckoning track per callsign, for smooth map movement
        # between feed samples.
        self.tracks: dict[str, deadreckon.OwnTrack] = {}
        # The flight log: a flight is written when it ends.
        self.logbook = flights.Logbook(store.flights.add)
        # Aircraft a page with no seat is showing, and when it last asked.
        self.watched: dict[str, float] = {}

    # --------------------------------------------------------------- pilots
    def register(self, callsign: str) -> dict:
        # A pilot who checks in again replaces their old record, so peers and
        # statistics do not count one aircraft twice.
        for old_token, pilot in list(self.pilots.items()):
            if pilot["callsign"].casefold() == callsign.casefold():
                self.pilots.pop(old_token, None)
        token = uuid.uuid4().hex
        self.pilots[token] = {
            "callsign": callsign,
            "type": self.types.get(callsign),
            "since": time.time(),
            "seen": time.time(),
            "token": token,
        }
        return self.pilots[token]

    def set_type(self, token: str | None, key: str | None) -> dict | None:
        """Record the type the pilot selected for this callsign."""
        pilot = self.pilots.get(token or "")
        entry = aircraft.by_key(key)
        if not pilot or not entry:
            return None
        pilot["type"] = entry["key"]
        self.types[pilot["callsign"]] = entry["key"]
        return entry

    def touch(self, token: str | None) -> dict | None:
        pilot = self.pilots.get(token or "")
        if pilot:
            pilot["seen"] = time.time()
        return pilot

    def watch(self, callsign: str | None) -> None:
        """Note the aircraft a page with no seat is showing.

        The bag's own window has no deck seat: it names the callsign it filed
        under on every poll, and that name is the only thing the server has to
        say which aeroplane the pilot is flying.
        """
        name = str(callsign or "").strip().upper()
        if name:
            self.watched[name] = time.time()

    def followed(self, live: dict) -> list[str]:
        """The aircraft whose flights are followed without a seat.

        A seat is the deck's own aeroplane and is ticked already. The bag's own
        window has none, so before this its flights were never journalled: the
        tracker that writes the album was never given a tick, and a pilot who
        flew with the bag alone found no record of the flight they made.

        The name the page asks with is its own sheet's - the crew's label - and
        the feed carries the game's callsign. The two are the same aeroplane by
        the digits, which is the rule the map and the plans already use, so the
        answer here is the feed's own name: a flight is written under the
        aircraft that flew it, never under the label somebody typed.
        """
        seats = {
            str(pilot.get("callsign") or "").upper() for pilot in self.pilots.values()
        }
        now = time.time()
        names: list[str] = []
        for asked, seen in list(self.watched.items()):
            callsign = _live_name(asked, live)
            if callsign is not None and callsign in seats:
                # The deck is flying it, so it is a seat and the seat's own
                # memory is not this loop's to clear.
                self.watched.pop(asked, None)
                continue
            tracker = self.logbook.trackers.get(callsign or "")
            flying = bool(tracker and tracker.flying)
            if (
                callsign is None
                # A flight already under way is followed while the aeroplane is
                # still in the feed, even after the page stops asking: a landing
                # nobody watched is still a flight the pilot flew.
                or (not flying and now - seen > FOLLOW_KEEP_S)
            ):
                self.watched.pop(asked, None)
                if callsign:
                    # Nobody is flying this one any more, so the memory the tick
                    # kept for it goes with the follow.
                    self.phases.pop(callsign, None)
                    self.tracks.pop(callsign, None)
                    self.landing_runways.pop(callsign, None)
                continue
            if callsign not in names:
                names.append(callsign)
        return names

    def _journal(
        self,
        *,
        callsign: str,
        own: dict,
        phase: str,
        field: dict | None,
        field_distance: float,
        atis: dict | None,
        profile: dict | None,
        runway: str | None,
        now: float,
        plan: dict | None,
        destination_nm: float | None,
        meridian_plan: bool,
    ) -> None:
        """Offer one tick to the album.

        The rules are `engine/flights.py`'s, and this is the one place the
        server hands them a tick, whether the aeroplane has a desk seat or is
        the one a page with no seat is following.
        """
        self.logbook.update(
            callsign,
            own=own,
            phase=phase,
            field=field,
            field_distance=field_distance,
            atis=atis,
            profile=profile,
            runway=runway,
            now=now,
            # The filed callsign is the flight; the feed's is the pilot.
            plan_callsign=(plan or {}).get("callsign"),
            ingame=callsign,
            player=(own.get("player") if isinstance(own, dict) else ""),
            # The plan is the tick's, not the feed's: `own` carries no plan at
            # all, and the log reads the destination out of it.
            plan=plan,
            destination_nm=destination_nm,
            meridian_plan=meridian_plan,
        )

    def prune(self) -> None:
        cutoff = time.time() - PILOT_TIMEOUT
        for token, pilot in list(self.pilots.items()):
            if pilot["seen"] < cutoff:
                self.pilots.pop(token, None)
                self.phases.pop(pilot["callsign"], None)
                self.landing_runways.pop(pilot["callsign"], None)
                self.tracks.pop(pilot["callsign"], None)
                # A pilot away this long is not going to complete a flight.
                self.logbook.forget(pilot["callsign"])

    # ----------------------------------------------------------------- tick
    def build_tick(self, now: float | None = None) -> dict:
        self.prune()
        snapshot = feed.snapshot()
        # `aircraft` is the type library module; the live picture gets its own
        # name so the two cannot be confused below.
        live = snapshot["aircraft"]
        filed = store.plans.list()
        registered: dict[str, dict] = {}
        now = time.time() if now is None else now
        # The checked-in pilots and the aircraft a page with no seat named.
        cockpits = [
            (pilot["callsign"], pilot) for pilot in self.pilots.values()
        ] + [(name, None) for name in self.followed(live)]
        for callsign, pilot in cockpits:
            own = live.get(callsign)
            if own:
                # Carry the feed sample forward so the map moves smoothly.
                track = self.tracks.setdefault(callsign, deadreckon.OwnTrack())
                own = track.present(own, feed.sample_at(callsign), now) or own
            if not own:
                continue
            feed_type = own.get("type", "")
            # The type the pilot checked in with, before the feed's own name:
            # the gate asked, and a deck that answers the question itself is a
            # deck that shows an A330 to somebody who registered an A320. The
            # feed is the fallback for a seat that never declared one.
            chosen = (pilot or {}).get("type") or self.types.get(callsign)
            profile = aircraft.by_key(chosen) if chosen else None
            profile_source = "selected" if profile else None
            if profile is None:
                profile = aircraft.resolve(feed_type)
                profile_source = "feed" if profile else None
            # The field the aircraft is flying to, not simply the closest one:
            # on final the runway is miles from the reference point, and the
            # field next door can be nearer than the one being landed at.
            field, distance = airports.field_for(own["x"], own["y"], own.get("hdg"))
            # The ground under the aircraft, not the field's reference height:
            # a field whose runways disagree (Tokyo) or a strip that climbs
            # (Lukla) is measured where the wheels are, not at the apron.
            field_elev = airports.ground_elevation(field, own["x"], own["y"])
            # The strip being landed on is the datum when it is known: at Tokyo
            # the two strips sit 25 ft apart, the nearest centreline is not
            # always the runway underneath, and every callout on the way in
            # would be out by that much.
            landing = self.landing_runways.get(callsign) or {}
            if (
                landing.get("runway")
                and distance < 15
                and str(landing.get("icao") or "") == str((field or {}).get("icao") or "")
            ):
                field_elev = airports.runway_elevation(field, landing["runway"])
            ground_elev = field_elev if distance < 12 else 0
            plan = _plan_for(
                callsign,
                filed,
                # On the ground the aircraft stands on the field it is about to
                # leave, which is the one plan on the shelf it is flying; in the
                # air the nearest field says nothing about the leg it filed.
                departing=(field or {}).get("icao") if own.get("ground") else None,
            )
            # Plans filed in game arrive on the websocket's plan stream.
            # Fall back to one so a pilot who filed in game gets a route. The
            # same field-first rule applies: the game keeps a callsign's older
            # legs, and the reverse leg was being handed to a crew standing at
            # the other end, drawing their route backwards.
            game_plan = _plan_for(
                callsign,
                snapshot["plans"],
                departing=(field or {}).get("icao") if own.get("ground") else None,
            )
            plan_source = "ofp" if plan else ("game" if game_plan else None)
            plan = plan or game_plan
            # ---- flight phase and flight log ------------------------------
            tracker = phases.tracker_for(self.phases, callsign)
            # The filed destination helps identify an approach in progress.
            destination = airports.positioned(plan.get("arriving")) if plan else None
            destination_distance = (
                geo.distance_nm(own["x"], own["y"], destination["x"], destination["y"])
                if destination
                else None
            )
            phase = tracker.update(
                own,
                distance,
                field_elev,
                now,
                destination_distance,
            )
            agl = _above_ground(own, field_elev, distance)
            glideslope = airports.approach_path(own)
            # Keep the landing runway through the flare and roll-out so the
            # flight log can record it. Drop it outside an approach or landing.
            if glideslope:
                known = self.landing_runways.get(callsign)
                # The runway is fixed for the approach, not per tick. Just
                # before the threshold its own path leaves the published
                # window while the collinear runway next door is still inside
                # it, and swapping the label in the flare is worse than a
                # slightly stale distance. A new approach (a new approach
                # number) is allowed to choose afresh.
                if (
                    known is None
                    or known["approachSeq"] != tracker.approach_seq
                    or (
                        known["icao"] == glideslope["icao"]
                        and known["runway"] == glideslope["runway"]
                    )
                ):
                    self.landing_runways[callsign] = {
                        "icao": glideslope["icao"],
                        "runway": glideslope["runway"],
                        "distanceNm": glideslope["distanceNm"],
                        "approachSeq": tracker.approach_seq,
                        # The chart's minima travel with the remembered runway,
                        # so the callout survives the path leaving its window.
                        "minimumsFt": glideslope["minimumsFt"],
                        "minimums": glideslope["minimums"],
                        # The strip travels with the remembered runway for the
                        # same reason the minima do: the touchdown estimate has
                        # to keep working in the flare, after the charted path
                        # has left its window.
                        "runwayLengthFt": glideslope.get("runwayLengthFt"),
                        "kind": glideslope.get("kind"),
                    }
            elif phase not in (phases.APPROACH, phases.LANDING):
                self.landing_runways.pop(callsign, None)

            # ---- the flight log ------------------------------------------
            # Everything an album entry needs is already known here: the phase
            # that tells a takeoff roll from a taxi, the field the aircraft is
            # at, the runway it was given, the ATIS on that field and the
            # vertical speed the wheels met the ground with. Nothing is logged
            # until the aircraft has taken off, landed and stopped.
            self._journal(
                callsign=callsign,
                own=own,
                phase=phase,
                field=field,
                field_distance=distance,
                atis=snapshot["atis"].get(field["icao"]),
                profile=profile,
                runway=(self.landing_runways.get(callsign) or {}).get("runway"),
                now=now,
                plan=plan,
                destination_nm=destination_distance,
                meridian_plan=plan_source == "ofp",
            )

            registered[callsign] = {
                "own": own,
                "field": field,
                "fieldElevation": field_elev,
                "fieldDistance": distance,
                "plan": plan,
                "planSource": plan_source,
                "phase": phase,
                "checklist": checklists.for_type(profile, feed_type),
                "landingRunway": self.landing_runways.get(callsign),
            }

        own_payloads: dict[str, dict] = {}
        for callsign, state in registered.items():
            own = state["own"]
            plan = state["plan"]
            field = state["field"]
            atis = snapshot["atis"].get(field["icao"])
            dep_icao = str((plan or {}).get("departing") or "").upper()
            arr_icao = str((plan or {}).get("arriving") or "").upper()
            dep_atis = snapshot["atis"].get(dep_icao) if dep_icao else None
            arr_atis = snapshot["atis"].get(arr_icao) if arr_icao else None
            feed_type = own.get("type", "")
            chosen = (self.pilots.get(callsign) or {}).get("type") or self.types.get(callsign)
            profile = aircraft.by_key(chosen) if chosen else None
            profile_source = "selected" if profile else None
            if profile is None:
                profile = aircraft.resolve(feed_type)
                profile_source = "feed" if profile else None
            game_plan = _plan_for(
                callsign,
                snapshot["plans"],
                departing=(field or {}).get("icao") if own.get("ground") else None,
            )
            route = _route(own, _route_plan(plan, game_plan))
            own_payloads[callsign] = {
                **own,
                "callsign": callsign,
                "phase": state["phase"],
                "nearest": {
                    "icao": field["icao"],
                    "name": field.get("name", ""),
                    "distanceNm": round(state["fieldDistance"], 1),
                    "elevation": field.get("elevation", 0),
                    "groundFt": round(state["fieldElevation"]),
                    "runways": field.get("runways", []),
                },
                "plan": plan,
                "planSource": state["planSource"],
                "flightRules": _plan_rules(plan),
                "landingRunway": state.get("landingRunway"),
                "route": route,
                "fuel": fuel.plan(profile, route),
                "aircraft": {
                    "feedType": feed_type,
                    "key": (profile or {}).get("key"),
                    "label": (profile or {}).get("label") or feed_type,
                    "source": profile_source,
                    "efb": bool(state["checklist"].get("efb")),
                    "checklist": {
                        key: state["checklist"].get(key)
                        for key in ("id", "label", "family", "design", "efb", "note")
                    },
                },
                "atis": arr_atis or atis,
                "depAtis": dep_atis,
                "arrAtis": arr_atis,
                "nearestAtis": atis,
                "runwayInUse": airports.runway_in_use(atis),
                "depRunwayInUse": airports.runway_in_use(dep_atis),
                "arrRunwayInUse": airports.runway_in_use(arr_atis),
            }

        peers = [
            {
                "callsign": p["callsign"],
                "player": (live.get(p["callsign"]) or {}).get("player", ""),
            }
            for p in self.pilots.values()
        ]
        # ---- what the REST fallback should be doing ------------------------
        # One request serves the whole picture, so the planner follows the
        # lowest airborne aircraft. A landing buys the fast cadence for
        # everyone; a taxi does not slow it down.
        def _agl(payload: dict) -> float:
            field = payload.get("nearest") or {}
            alt = float(payload.get("alt") or 0)
            if float(field.get("distanceNm") or 0) < 15:
                ground = field.get("groundFt")
                if ground is None:
                    ground = field.get("elevation") or 0
                return alt - float(ground)
            return alt

        airborne = [p for p in own_payloads.values() if not p.get("ground")]
        focus = min(airborne or list(own_payloads.values()), key=_agl, default=None)
        feed.planner.update(
            agl_ft=_agl(focus) if focus else None,
            phase=(focus or {}).get("phase", ""),
            now=now,
        )

        tick = {
            "t": _iso(),
            "epoch": time.time(),
            "source": snapshot["source"],
            "connected": snapshot["connected"],
            "lastUpdate": snapshot["lastUpdate"],
            "ingamePlans": snapshot["plans"],
            "controllers": snapshot["controllers"],
            "atis": snapshot["atis"],
            "filed": filed,
            "peers": peers,
            "own": own_payloads,
            "stats": {
                "aircraft": sum(1 for a in live.values() if not a.get("ghost")),
                "airborne": sum(1 for a in live.values() if not a["ground"] and not a.get("ghost")),
                "onGround": sum(1 for a in live.values() if a["ground"] and not a.get("ghost")),
                "controllers": sum(1 for c in snapshot["controllers"] if c.get("holder")),
                "ingamePlans": len(snapshot["plans"]),
                "filedPlans": len(filed),
                "pilots": len(self.pilots),
            },
        }
        self.tick = tick
        return tick

    async def ticker(self) -> None:
        while True:
            try:
                tick = self.build_tick()
                # The flight recorder listens here, where the pages listen: every
                # tick the API serves is a sample, on the ground or not.
                evidence_studio.sample(_evidence_sample(tick))
            except Exception as exc:  # never let one bad frame kill the ticker
                print(f"[tick] {type(exc).__name__}: {exc}")
            await asyncio.sleep(1.0)


def _route_plan(plan: dict | None, game_plan: dict | None) -> dict | None:
    """The plan whose route string should be drawn.

    An OFP filed in this app wins, but crews often type the route into the game
    and leave the OFP route as N/A. In that case borrow the websocket route and
    keep everything else from the OFP (filed level, ETD, remarks).
    """
    if not plan:
        return game_plan
    route = str(plan.get("route") or "").strip()
    if route.upper() in ("", "N/A") and game_plan:
        game_route = str(game_plan.get("route") or "").strip()
        if game_route and game_route.upper() != "N/A":
            return {**plan, "route": game_route}
    return plan


def _distance_along(path: list[dict], own: dict) -> float:
    """NM flown along the route to the point nearest own ship.

    Progress has to follow the filed legs, not the great circle: a route that
    dog-legs through three fixes is much longer than the airport-to-airport
    line, and measuring against that line makes a departure look half flown.
    """
    along = 0.0
    best_miss = float("inf")
    best_along = 0.0
    for a, b in zip(path, path[1:]):
        vx, vy = b["x"] - a["x"], b["y"] - a["y"]
        length2 = vx * vx + vy * vy
        t = 0.0
        if length2:
            t = ((own["x"] - a["x"]) * vx + (own["y"] - a["y"]) * vy) / length2
            t = max(0.0, min(1.0, t))
        miss = geo.distance_nm(own["x"], own["y"], a["x"] + vx * t, a["y"] + vy * t)
        leg = geo.distance_nm(a["x"], a["y"], b["x"], b["y"])
        if miss < best_miss:
            best_miss = miss
            best_along = along + t * leg
        along += leg
    return best_along


def _route(own: dict, plan: dict | None) -> dict | None:
    if not plan:
        return None
    dep = airports.positioned(plan.get("departing"))
    arr = airports.positioned(plan.get("arriving"))
    path = navroute.build(plan.get("route"), dep, arr)
    # Nothing to draw: no filed fixes and no two airports to bracket them.
    if len(path) < 2:
        return None
    legs = [
        geo.distance_nm(a["x"], a["y"], b["x"], b["y"])
        for a, b in zip(path, path[1:])
    ]
    total = sum(legs)
    flown = min(total, _distance_along(path, own))
    remaining = max(0.0, total - flown)
    progress = flown / total if total else 0.0
    # Real-world knots are what the world is actually scaled to for distance.
    real_speed = max(0.0, own.get("gs", 0)) * 0.592172785
    eta = round(remaining / real_speed * 60) if real_speed > 30 else None
    route_text = str(plan.get("route") or "").upper()
    mode = (
        "vect"
        if re.search(r"\bRDR\s*VECT\b", route_text)
        else "direct"
        if re.search(r"\bGPS\s*DIRECT\b", route_text)
        else ""
    )
    return {
        "totalNm": round(total, 1),
        "remainingNm": round(remaining, 1),
        "progress": round(progress, 3),
        "etaMin": eta,
        "departing": dep,
        "arriving": arr,
        "mode": mode,
        "path": path,
        "legsNm": [round(leg, 1) for leg in legs],
    }


# --------------------------------------------------------------------- HTTP
async def tablet(_: web.Request) -> web.FileResponse:
    """The flight bag page the app window loads."""
    return web.FileResponse(UI / "tablet.html")


# The world document, serialised, and the stamp of the files it was built from.
# Building it costs about 55 ms of CPU - the plate index, twenty-four airports,
# 439 fixes - and the app asks for it at launch, on the loop that is also
# serving the first 130 requests of the page. Measured in the browser that made
# it a 148-173 ms response, at the busiest moment of the boot, and the splash
# waits on it. Nothing in it changes while the app runs except the chart
# library, so the body is kept and rebuilt only when that is rewritten: a
# re-fetched library still reaches the bag on the next request, and the other 99
# launches cost 0.5 ms.
_meta_body: dict = {"stamp": None, "body": b""}


def _meta_stamp() -> tuple:
    """The files `/api/meta` is built from that can change while it runs."""
    return (_index_stamp(PLATE_INDEX), _index_stamp(LOCAL_INDEX))


def _meta_payload(fresh: bool = False) -> bytes:
    """The world document as bytes, rebuilt only when its sources change."""
    stamp = _meta_stamp()
    if fresh or not _meta_body["body"] or _meta_body["stamp"] != stamp:
        _meta_body["body"] = json.dumps(_meta(), separators=(",", ":")).encode("utf-8")
        _meta_body["stamp"] = stamp
    return _meta_body["body"]


async def meta(_: web.Request) -> web.Response:
    return web.Response(body=_meta_payload(), content_type="application/json")


class _SYSTEM_POWER_STATUS(ctypes.Structure):
    """Win32's answer about the machine's own battery."""

    _fields_ = [
        ("ACLineStatus", ctypes.c_ubyte),
        ("BatteryFlag", ctypes.c_ubyte),
        ("BatteryLifePercent", ctypes.c_ubyte),
        ("SystemStatusFlag", ctypes.c_ubyte),
        ("BatteryLifeTime", ctypes.c_uint),
        ("BatteryFullLifeTime", ctypes.c_uint),
    ]


def machine_power() -> dict:
    """The computer's battery, as the machine reports it.

    A desktop has none, and Windows says so with 255 in the percentage and the
    no-battery flag: the bag reads 100 % there, because a machine on mains is a
    machine at 100 %. A laptop reports its real charge and whether the mains is
    holding it up - which is the reading the status bar was always meant to show
    instead of the browser's own guess.
    """
    unknown = {"level": 100, "charging": True, "present": False}
    if os.name != "nt":
        return unknown
    status = _SYSTEM_POWER_STATUS()
    try:
        if not ctypes.windll.kernel32.GetSystemPowerStatus(ctypes.byref(status)):
            return unknown
    except Exception:
        return unknown
    # 255 is "unknown percentage"; 128 is "no system battery".
    if status.BatteryLifePercent == 255 or status.BatteryFlag & 128:
        return unknown
    return {
        "level": int(status.BatteryLifePercent),
        "charging": status.ACLineStatus == 1,
        "present": True,
    }


async def power(_: web.Request) -> web.Response:
    """The machine the flight bag is running on."""
    return web.json_response(machine_power())


async def night_light(_: web.Request) -> web.Response:
    """Windows Night Light state and strength, for the bag's colour shift."""
    return web.json_response(
        nightlight.read(), headers={"Cache-Control": "no-store"}
    )


async def fixes(_: web.Request) -> web.Response:
    """The fix table, for the flight bag's own route builder.

    Kept out of ``/api/meta`` because only the plan page wants it, and a fix
    list is not worth loading on every page: the tablet asks for it when it
    first opens, and keeps it for the life of the window.
    """
    return web.json_response({"fixes": navroute.fixes(), "airways": navroute.airways()})


async def atis_tts(request: web.Request) -> web.Response:
    """Offline ATIS voice: POST {text} returns one WAV read by Piper."""
    if not speech.available():
        return web.json_response(
            {"status": 503, "error": "voice not installed"}, status=503
        )
    body = await _json_body(request)
    text = str(body.get("text") or "").strip()
    if not text:
        return web.json_response({"status": 400, "error": "text required"}, status=400)
    if len(text) > 2000:
        return web.json_response({"status": 400, "error": "text too long"}, status=400)
    try:
        audio = await asyncio.to_thread(speech.synthesize, text)
    except Exception as exc:
        return web.json_response(
            {"status": 500, "error": f"{type(exc).__name__}: {exc}"}, status=500
        )
    return web.Response(body=audio, content_type="audio/wav")


async def ils_stations(_: web.Request) -> web.Response:
    """Every ILS in the world, for the MCDU's RAD NAV page.

    The whole table at once, because it is seventeen rows: a pilot tuning an
    ident does not know which field it is at, so a per-airport request would
    mean guessing before searching. It is read-only and public - a radio aid is
    not a secret, and it is the same list for every pilot.
    """
    return web.json_response(navaids.as_json())


def _own_for(own_map: dict, callsign: str) -> tuple[str, dict] | tuple[None, None]:
    """The tick's own payload for one aircraft, by the rule the plans use.

    The seat is keyed by the feed's spelling while the sheet files under the
    crew's own label - ``4944`` files, ``SWA4944`` flies - so the same digit
    rule that finds a plan has to find the aeroplane as well. An exact lookup
    was why a flight bag opened without the deck's seat drew an empty map with
    the aircraft in the air the whole time.
    """
    for name, payload in (own_map or {}).items():
        if _same_callsign(name, callsign):
            return name, payload
    return None, None


def _feed_sample_for(callsign: str) -> tuple[str, dict] | tuple[None, None]:
    """The feed's own sample for this aircraft, for a bag with no seat.

    A flight bag is a window of its own: opened without the deck beside it, it
    has no seat to adopt, and an aircraft that nobody has checked in for has no
    own payload built at all - which is why its map was empty with the
    aeroplane in the air. The sample handed out here is the feed's own - a
    position, a heading and a trail - and no warning data, because warnings
    belong to no part of the flight bag.
    """
    for name, sample in feed.aircraft.items():
        if _same_callsign(name, callsign):
            payload = dict(sample)
            payload["callsign"] = name
            return name, payload
    return None, None


def _live_name(callsign: str, live: dict) -> str | None:
    """The feed's own name for the aircraft a page is asking about.

    One aeroplane, one name on the feed: the bag asks with the label its sheet
    filed and is answered with the callsign the game is carrying, so the tick,
    the album and the map all work on the same key.
    """
    wanted = str(callsign or "").strip().upper()
    if not wanted:
        return None
    if wanted in live:
        return wanted
    for name in live:
        if _same_callsign(name, wanted):
            return name
    return None


def _tick_for(token: str | None, callsign: str | None = None) -> dict:
    """A tick trimmed to the caller.

    A pilot's bag only ever shows its own aircraft data and its own plans.
    Other pilots' plans, and the full aircraft picture, stay on the server.

    A caller with a seat is the deck, and the token names the pilot. A caller
    without one is the bag's own window, which has a sheet and no seat: it
    names the callsign it filed under instead, and is answered with that
    aircraft's own payload and that aircraft's plans - never anyone else's.
    """
    tick = meridian.tick or meridian.build_tick()
    pilot = meridian.pilots.get(token or "")
    payload = dict(tick)
    seat = (pilot or {}).get("callsign") or str(callsign or "").strip()
    if seat:
        name, own = _own_for(tick.get("own") or {}, seat)
        if not own:
            # Nobody is checked in under this callsign, but the aircraft may
            # still be flying: the bag gets the feed's sample so its map can
            # draw the aircraft the pilot is looking for.
            name, own = _feed_sample_for(seat)
        payload["own"] = {name: own} if name else {}
        payload["filed"] = [
            plan for plan in tick.get("filed") or [] if _names_seat(plan, seat)
        ]
        payload["ingamePlans"] = [
            plan
            for plan in tick.get("ingamePlans") or []
            if _names_seat(plan, seat)
        ]
    else:
        payload["own"] = {}
        payload["filed"] = []
        payload["ingamePlans"] = []
    return payload


async def state(request: web.Request) -> web.Response:
    meridian.touch(request.query.get("token"))
    # A page with no seat names the aircraft it is showing, and that name is
    # what keeps the album following the pilot's own aeroplane.
    meridian.watch(request.query.get("callsign"))
    return web.json_response(
        _tick_for(request.query.get("token"), request.query.get("callsign"))
    )


async def stream(request: web.Request) -> web.StreamResponse:
    token = request.query.get("token")
    meridian.touch(token)
    meridian.watch(request.query.get("callsign"))
    response = web.StreamResponse(
        status=200,
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-store",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
    await response.prepare(request)
    last_t = 0.0
    try:
        while True:
            meridian.touch(token)
            tick = meridian.tick
            if not tick:
                await asyncio.sleep(0.25)
                continue
            if tick["epoch"] != last_t:
                last_t = tick["epoch"]
                payload = json.dumps(
                    _tick_for(token, request.query.get("callsign")),
                    separators=(",", ":"),
                )
                await response.write(f"data: {payload}\n\n".encode())
            await asyncio.sleep(0.4)
    except (asyncio.CancelledError, ConnectionResetError):
        pass
    return response


def _type_state(callsign: str, pilot: dict | None = None) -> dict:
    """What Meridian 24 knows about this aircraft's type right now.

    The pilot's own answer wins over the feed's name. The feed fills in for a
    callsign that was never declared.
    """
    acft = feed.aircraft.get(callsign) or {}
    feed_type = acft.get("type", "")
    chosen = (pilot or {}).get("type") or meridian.types.get(callsign)
    profile = aircraft.by_key(chosen) if chosen else None
    source = "selected" if profile else None
    if profile is None:
        profile = aircraft.resolve(feed_type)
        source = "feed" if profile else None
    return {
        "feedType": feed_type,
        "typeKey": (profile or {}).get("key"),
        "typeLabel": (profile or {}).get("label") or feed_type,
        "typeSource": source,
        "needsType": profile is None,
    }


def feed_is_live(now: float | None = None) -> bool:
    """True when the 24data feed is currently answering with aircraft."""
    if not feed.aircraft:
        return False
    last = feed.last_update or 0.0
    return (time.monotonic() if now is None else now) - last < FEED_GRACE_S


def resolve_callsign(raw: str, now: float | None = None) -> tuple[str, dict | None]:
    """The check-in gate's rule: a callsign has to exist in the feed.

    A typo used to be accepted silently, and the pilot then sat on a deck that
    would never show an aircraft. Case is forgiven, because nobody remembers
    whether the game spells it "Lifthansa-9478" or "lifthansa-9478"; spelling
    is not, because a callsign that is not in the feed is not anyone.

    The rule only applies while the feed is healthy. With the feed down or not
    yet primed, refusing every pilot would take the whole app down with it, so
    the callsign is taken at its word and the deck waits for the aircraft.
    """
    callsign = " ".join(str(raw or "").split())
    if not callsign or len(callsign) > 24 or any(c in callsign for c in "<>&"):
        return "", {
            "error": "Enter your in-game callsign.",
            "code": "invalid",
        }
    wanted = callsign.casefold()
    for name in feed.aircraft:
        if name.casefold() == wanted:
            # The feed's spelling wins: everything downstream looks the aircraft
            # up by key, and a case-mismatched key finds nothing.
            return name, None
    if not feed_is_live(now):
        return callsign, None
    known = sorted(feed.aircraft)
    return "", {
        "error": (
            f"No aircraft called {callsign} is in the 24data feed. "
            "Check the spelling, or spawn in ATC 24 first."
        ),
        "code": "not_on_feed",
        "known": len(known),
    }


async def callsigns(request: web.Request) -> web.Response:
    """The callsigns the app can accept, for its autocomplete.

    Names only. Positions, altitudes and types stay on the server.
    """
    return web.json_response(
        {"callsigns": sorted(feed.aircraft)[:400], "live": feed_is_live()}
    )


async def pilot(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except ValueError:
        return web.json_response({"error": "invalid json"}, status=400)
    callsign, refusal = resolve_callsign(body.get("callsign", ""))
    if refusal:
        return web.json_response(refusal, status=400)
    record = meridian.register(callsign)
    acft = feed.aircraft.get(callsign) or {}
    return web.json_response(
        {
            "token": record["token"],
            "callsign": callsign,
            "onFeed": bool(acft),
            "player": acft.get("player", ""),
            "peers": [p["callsign"] for p in meridian.pilots.values()],
            **_type_state(callsign, record),
        }
    )


async def pilot_type(request: web.Request) -> web.Response:
    """The pilot confirmed the aircraft type the gate asked for."""
    body = await _json_body(request)
    token = str(body.get("token") or "")
    pilot = meridian.pilots.get(token)
    if not pilot:
        return web.json_response({"error": "check in first"}, status=400)
    entry = meridian.set_type(token, body.get("type"))
    if not entry:
        return web.json_response({"error": "unknown aircraft type"}, status=400)
    callsign = pilot["callsign"]
    acft = feed.aircraft.get(callsign) or {}
    return web.json_response(
        {
            "token": token,
            "callsign": callsign,
            "onFeed": bool(acft),
            "player": acft.get("player", ""),
            "peers": [p["callsign"] for p in meridian.pilots.values()],
            **_type_state(callsign, pilot),
        }
    )


async def pilot_leave(request: web.Request) -> web.Response:
    token = request.query.get("token")
    pilot = meridian.pilots.pop(token or "", None)
    if pilot:
        callsign = pilot["callsign"]
        meridian.phases.pop(callsign, None)
        meridian.landing_runways.pop(callsign, None)
    return web.json_response({"ok": True})


async def list_notes(_: web.Request) -> web.Response:
    return web.json_response(store.notes.list())


async def add_note(request: web.Request) -> web.Response:
    body = await _json_body(request)
    if "body" not in body and "title" not in body:
        return web.json_response({"error": "note needs text"}, status=400)
    note = {
        "icao": str(body.get("icao", "")).upper()[:8],
        # Which plate of that airport the pin belongs to (empty = the shipped
        # ground plate). A SID pin must not appear on the approach plate.
        "chart": str(body.get("chart", ""))[:120],
        "title": str(body.get("title", ""))[:120],
        "body": str(body.get("body", ""))[:4000],
        "color": str(body.get("color", "amber"))[:16],
        "x": _clamp(body.get("x")),
        "y": _clamp(body.get("y")),
        "callsign": str(body.get("callsign", ""))[:24],
    }
    return web.json_response(await store.notes.add(note), status=201)


async def update_note(request: web.Request) -> web.Response:
    body = await _json_body(request)
    item = await store.notes.update(request.match_info["note_id"], body)
    if not item:
        return web.json_response({"error": "not found"}, status=404)
    return web.json_response(item)


async def delete_note(request: web.Request) -> web.Response:
    ok = await store.notes.delete(request.match_info["note_id"])
    return web.json_response({"ok": ok}, status=200 if ok else 404)


async def read_notepad(_: web.Request) -> web.Response:
    return web.json_response(store.notepad.read())


async def write_notepad(request: web.Request) -> web.Response:
    body = await _json_body(request)
    text = body.get("text")
    if not isinstance(text, str):
        return web.json_response({"error": "text required"}, status=400)
    # A page is written by hand, so it is capped where a page stops being a
    # page: past this the store grows without anybody noticing and the tablet
    # slows down drawing its own notes.
    if len(text) > NOTEPAD_LIMIT:
        return web.json_response(
            {"error": f"page is over {NOTEPAD_LIMIT} characters"}, status=413
        )
    return web.json_response(await store.notepad.write(text))


# The plan sheet's draft: the fields a pilot has typed but not filed. It lives
# on the server, not in one window's storage, because the bag is opened by two
# shells with two webview profiles and the sheet has to be the same one. It is
# also written to disk, so closing the window or the app does not lose the plan.
DRAFT_FILE = paths.data_dir() / "draft.json"
DRAFT_LOCK = asyncio.Lock()
_draft: dict = {}


def _clean_draft(draft: dict) -> dict:
    """Keep the plan's known shapes: plain values, plus the ordered plan list."""
    clean: dict = {}
    for key, value in list(draft.items())[:64]:
        if not isinstance(key, str):
            continue
        if isinstance(value, bool):
            clean[key[:24]] = value
        elif isinstance(value, (int, float)):
            clean[key[:24]] = str(value)[:120]
        elif isinstance(value, str):
            clean[key[:24]] = value[:2000]
    plan = draft.get("plan")
    if isinstance(plan, list):
        clean["plan"] = [item[:128] for item in plan[:256] if isinstance(item, str)]
    elif isinstance(plan, str):
        clean["plan"] = plan[:2000]
    return clean


def _persist_draft(snapshot: dict) -> None:
    try:
        DRAFT_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = DRAFT_FILE.with_name(DRAFT_FILE.name + ".tmp")
        tmp.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(DRAFT_FILE)
    except OSError as exc:
        print(f"[draft] could not save: {exc}")


def _load_draft() -> None:
    """Restore the sheet that was left on disk before the app closed."""
    _draft.clear()
    try:
        raw = json.loads(DRAFT_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if isinstance(raw, dict):
        _draft.update(_clean_draft(raw))


async def read_draft(_: web.Request) -> web.Response:
    return web.json_response({"draft": _draft}, headers={"Cache-Control": "no-store"})


async def write_draft(request: web.Request) -> web.Response:
    """The sheet as this window has it, kept in memory and on disk."""
    body = await _json_body(request)
    draft = body.get("draft")
    if not isinstance(draft, dict):
        return web.json_response({"error": "draft must be an object"}, status=400)
    clean = _clean_draft(draft)
    async with DRAFT_LOCK:
        _draft.clear()
        _draft.update(clean)
        snapshot = dict(_draft)
        await asyncio.to_thread(_persist_draft, snapshot)
    return web.json_response({"draft": _draft})


# The Skyart picture: one image laid over the navigation map. It lives beside
# the draft, not inside it, because a picture is far larger than the sheet's
# fields and both windows must see the same one.
SKYART_FILE = paths.data_dir() / "skyart.json"
SKYART_LIMIT = 900_000


async def read_skyart(_: web.Request) -> web.Response:
    try:
        raw = json.loads(SKYART_FILE.read_text(encoding="utf-8"))
        image = raw.get("image", "") if isinstance(raw, dict) else ""
    except (OSError, ValueError):
        image = ""
    if not isinstance(image, str):
        image = ""
    return web.json_response({"image": image}, headers={"Cache-Control": "no-store"})


async def write_skyart(request: web.Request) -> web.Response:
    """Keep the Skyart image, or clear it with an empty string."""
    body = await _json_body(request)
    image = body.get("image", "")
    if not isinstance(image, str):
        return web.json_response({"error": "image must be text"}, status=400)
    if len(image) > SKYART_LIMIT:
        return web.json_response({"error": "image is too large"}, status=413)
    if image and not image.startswith("data:image/"):
        return web.json_response({"error": "image must be a data URL"}, status=400)

    def persist() -> None:
        SKYART_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = SKYART_FILE.with_name(SKYART_FILE.name + ".tmp")
        tmp.write_text(json.dumps({"image": image}), encoding="utf-8")
        tmp.replace(SKYART_FILE)

    try:
        await asyncio.to_thread(persist)
    except OSError as exc:
        return web.json_response({"error": f"could not save image: {exc}"}, status=500)
    return web.json_response({"ok": True})


async def list_plans(_: web.Request) -> web.Response:
    return web.json_response(store.plans.list())


async def add_plan(request: web.Request) -> web.Response:
    body = await _json_body(request)
    callsign = str(body.get("callsign", "")).strip()
    if not callsign:
        return web.json_response({"error": "callsign required"}, status=400)
    icaos = airports.VALID_ICAO
    departing = str(body.get("departing", "")).upper()[:4]
    arriving = str(body.get("arriving", "")).upper()[:4]
    if departing and departing not in icaos:
        return web.json_response(
            {"error": f"unknown departure {departing}"}, status=400
        )
    if arriving and arriving not in icaos:
        return web.json_response({"error": f"unknown arrival {arriving}"}, status=400)
    plan = {
        "callsign": callsign[:24],
        "aircraft": str(body.get("aircraft", ""))[:40],
        "rules": "VFR" if str(body.get("rules", "")).upper() == "VFR" else "IFR",
        "departing": departing,
        "arriving": arriving,
        "route": str(body.get("route", "N/A"))[:200] or "N/A",
        "flightlevel": str(body.get("flightlevel", ""))[:8],
        "etd": str(body.get("etd", ""))[:16],
        "remarks": str(body.get("remarks", ""))[:400],
        "pilot": str(body.get("player") or body.get("ingame") or "")[:40],
    }
    return web.json_response(await store.plans.add(plan), status=201)


async def delete_plan(request: web.Request) -> web.Response:
    ok = await store.plans.delete(request.match_info["plan_id"])
    return web.json_response({"ok": ok}, status=200 if ok else 404)


async def flights_stream(request: web.Request) -> web.StreamResponse:
    """Tell a watching Records page when the album changes.

    A flight is written on the tick itself, but the page draws it from
    `/api/flights`. A stream rather than a shorter refresh beat: a finished
    flight has to appear at once, and an idle bag should not ask for the whole
    album every second. The first line carries the current revision so a page
    that connects late still has a value to compare with.
    """
    response = web.StreamResponse(
        status=200,
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-store",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
    await response.prepare(request)
    last = store.flights.rev
    try:
        await response.write(f"data: {last}\n\n".encode())
        while True:
            await asyncio.sleep(0.2)
            rev = store.flights.rev
            if rev == last:
                continue
            last = rev
            await response.write(f"data: {rev}\n\n".encode())
    except (asyncio.CancelledError, ConnectionResetError):
        pass
    return response


async def list_flights(_: web.Request) -> web.Response:
    """The album. Read-only from the page: a flight is logged by flying it.

    The headers tell the page that this engine can push album changes, and the
    revision this list was read at so a stream line already shown needs no
    second read.
    """
    album = store.flights.list()
    # The album belongs to the pilot who flies the most in it. A callsign can
    # come back under another player; those flights are not this pilot's records.
    owner = flights.primary_pilot(album)
    if owner:
        album = [
            entry
            for entry in album
            if str(entry.get("player") or "").strip() in ("", owner)
        ]
    return web.json_response(
        album,
        headers={
            "X-Flights-Stream": "1",
            "X-Flights-Rev": str(store.flights.rev),
        },
    )


async def list_photos(_: web.Request) -> web.Response:
    """The aircraft photographs the deck may paint behind a strip.

    The folder is meant to grow - a photograph dropped in is used on the next
    refresh - so it is read from disk rather than listed in code.
    """
    if not PHOTOS.is_dir():
        return web.json_response({"photos": []})
    return web.json_response({"photos": photos.catalogue(PHOTOS)})


async def delete_flight(request: web.Request) -> web.Response:
    """Remove one entry, for the flight that should not be in the album."""
    ok = store.flights.delete(request.match_info["flight_id"])
    return web.json_response({"ok": ok}, status=200 if ok else 404)


async def write_flight_note(request: web.Request) -> web.Response:
    """The pilot's own note on a finished flight, saved as it is written.

    The note is the only part of an entry the page may write: the flight was
    logged by flying it, and nothing but this text is editable.
    """
    try:
        payload = await request.json()
    except Exception:  # a body that is not JSON is a note of nothing
        payload = {}
    text = str((payload or {}).get("note") or "")[:4000]
    entry = store.flights.note(request.match_info["flight_id"], text)
    if entry is None:
        return web.json_response({"ok": False}, status=404)
    return web.json_response({"ok": True, "note": entry.get("note", "")})


async def import_flights(request: web.Request) -> web.Response:
    """An album read back into this deck, on top of what is already here.

    The file is either the envelope the export writes or the bare list of
    flights, because one edited by hand is still worth reading. Nothing is
    replaced: the merge keeps every flight this deck already has (see
    ``store.Album.merge``), so a mistaken import is undone by deleting the
    entries it added, and no import can take a flight away.
    """
    try:
        body = await request.json()
    except Exception:  # a body that is not JSON imports nothing
        body = None
    if isinstance(body, dict):
        body = body.get("flights")
    if not isinstance(body, list):
        return web.json_response(
            {"ok": False, "error": "NO FLIGHTS IN THE FILE"}, status=400
        )
    result = store.flights.merge([entry for entry in body if isinstance(entry, dict)])
    return web.json_response({"ok": True, **result})


async def _json_body(request: web.Request) -> dict:
    try:
        body = await request.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


# ---------------------------------------------------------------- evidence
# The flight recorder's own door. One clip at a time, started and stopped from
# wherever the pilot is - the bag's Tools page is the one with the buttons - and
# every request answers with the whole status so a page never has to ask twice.
def _evidence_sample(tick: dict) -> dict:
    """One telemetry sample: the tick the pages get, plus the whole live picture.

    Nothing is filtered out of it. Every aircraft the feed carries rides along,
    on the ground included - the recorder exists for the day the radar disagrees
    with the pilot, and a file that dropped the ground contacts would have
    nothing to say about the half of the traffic that was taxiing at the time.
    """
    sample = dict(tick)
    try:
        sample["aircraft"] = feed.snapshot()["aircraft"]
    except Exception as exc:  # a sample is never worth failing the tick for
        sample["aircraftError"] = f"{type(exc).__name__}: {exc}"
    return sample


async def evidence_state(request: web.Request) -> web.Response:
    return web.json_response(evidence_studio.status())


async def evidence_start(request: web.Request) -> web.Response:
    body = await _json_body(request)
    label = str(body.get("label") or "")
    status = evidence_studio.start(label=label)
    if not status.get("recording"):
        # A recorder that cannot record says why; the page shows it in the panel.
        return web.json_response(status, status=500)
    return web.json_response(status)


async def evidence_control(request: web.Request) -> web.Response:
    body = await _json_body(request)
    action = str(body.get("action") or "").strip().lower()
    if action == "pause":
        return web.json_response(evidence_studio.pause())
    if action == "resume":
        return web.json_response(evidence_studio.resume())
    if action == "open":
        # Where the clips and the package are, opened in the system's own file
        # manager: a pilot who has just stopped a clip should not have to guess
        # at a `%LOCALAPPDATA%` path to find the file they were told about.
        opened, detail = evidence.reveal_folder(evidence_studio.folder)
        status = evidence_studio.status()
        if not opened:
            status["error"] = detail
        return web.json_response(status, status=200 if opened else 500)
    return web.json_response(
        {"ok": False, "error": "action must be pause or resume"}, status=400
    )


async def evidence_stop(request: web.Request) -> web.Response:
    status = evidence_studio.stop()
    print(
        f"[evidence] {status.get('samples')} samples, {status.get('seconds')}s, "
        f"package: {status.get('package') or 'not written'}"
    )
    return web.json_response(status)


def _clamp(value) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return round(max(0.0, min(1.0, number)), 5)


async def chart(request: web.Request) -> web.StreamResponse:
    icao = request.match_info["icao"].upper()
    path = _chart_path(icao)
    if not path.exists():
        raise web.HTTPNotFound()
    return web.FileResponse(
        path, headers={"Cache-Control": "public, max-age=86400, immutable"}
    )


def resolve_plate(name: str, root: Path | None = None) -> Path | None:
    """The file a plate URL names, or None if it is not one of ours.

    The name comes from the URL, so it is resolved against the library root and
    refused unless it stays inside it: ``../`` in a path is the whole attack,
    and this is the one route where the page gets to name a file.
    """
    root = (root or PLATES).resolve()
    try:
        path = (root / str(name)).resolve()
    except (OSError, ValueError):
        return None
    if root not in path.parents or not path.is_file():
        return None
    return path


async def plate(request: web.Request) -> web.StreamResponse:
    """One library plate: an AeroNav chart or a chart from the other folder."""
    library = "other" if request.path.startswith("/charts/other/") else "aeronav"
    root = PLATE_ROOTS.get(library)
    if root is None:
        raise web.HTTPNotFound()
    path = resolve_plate(request.match_info["file"], root)
    if path is None:
        raise web.HTTPNotFound()
    headers = {"Cache-Control": "no-cache"}
    if path.suffix.lower() == ".pdf":
        # A document, not a plate: the viewer cannot draw it, so it is inline
        # for the app's PDF reader.
        headers["Content-Disposition"] = f'inline; filename="{path.name}"'
    return web.FileResponse(path, headers=headers)


async def map_layer(request: web.Request) -> web.StreamResponse:
    name = request.match_info["name"].lower()
    if name not in {"coast", "boundaries", "00"}:
        raise web.HTTPNotFound()
    path = MAPS / f"{name}.svg"
    if not path.exists():
        raise web.HTTPNotFound()
    return web.FileResponse(
        path, headers={"Cache-Control": "public, max-age=86400", "Content-Type": "image/svg+xml"}
    )


async def airport_layer(request: web.Request) -> web.StreamResponse:
    """One airport's ground chart: runways, taxiways, apron and stands.

    The chart comes from the same library the radar client draws, and it is
    authored in the map's own coordinates, so the tablet lays it over the coast
    without a fit. The ident is checked against the aerodrome list rather than
    taken as a filename, and the only layer served is the ground one.
    """
    icao = request.match_info["icao"].upper()
    if request.match_info["name"].lower() != "ground":
        raise web.HTTPNotFound()
    if not re.fullmatch(r"[A-Z]{4}", icao):
        raise web.HTTPNotFound()
    path = MAPS / icao / "GROUND.svg"
    if not path.exists():
        raise web.HTTPNotFound()
    return web.FileResponse(
        path, headers={"Cache-Control": "public, max-age=86400", "Content-Type": "image/svg+xml"}
    )


async def health(_: web.Request) -> web.Response:
    return web.json_response(
        {
            "ok": True,
            "source": feed.source,
            "aircraft": len(feed.aircraft),
            "messages": feed.messages,
            "pilots": len(meridian.pilots),
            "tickAge": round(time.time() - meridian.tick.get("epoch", 0), 1),
            # The minute's 24data allowance, and what the fallback is doing
            # with it: the live view the smart-request note asks for.
            "requests": feed.requests.stats(),
            "polling": feed.planner.stats(
                economy=feed.requests.mode() != "normal"
            ),
        }
    )


meridian = Meridian()
# The recorder belongs to the engine: the Tools page uses this one clip.
evidence_studio = evidence.Studio()


async def _startup(app: web.Application) -> None:
    # Restore the sheet that was left on disk so a close does not lose the plan.
    _load_draft()
    app["session"] = aiohttp.ClientSession(
        headers={"User-Agent": "Meridian24/1.0 (ATC24 flight bag)"}
    )
    feed.start(app["session"])
    # The frequency keys are watched here, not in the page: the pilot uses
    # them while another window has the keyboard.
    hotkeys = voicehotkeys.VoiceHotkeys(_voice_bridge_dir() / "voice-hotkeys.json")
    loop = asyncio.get_running_loop()
    app["hotkeys"] = hotkeys
    hotkeys.start(
        lambda action: asyncio.run_coroutine_threadsafe(
            _hotkey_action(app, action), loop
        )
    )
    app["ticker"] = asyncio.create_task(meridian.ticker(), name="meridian-ticker")
    print("[server] Meridian 24 ready")


def _stop_voice_bridge() -> None:
    global _VOICE_BRIDGE_PROCESS
    proc = _VOICE_BRIDGE_PROCESS
    _VOICE_BRIDGE_PROCESS = None
    if proc is not None and proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


async def _cleanup(app: web.Application) -> None:
    app["ticker"].cancel()
    hotkeys = app.get("hotkeys")
    if hotkeys is not None:
        await asyncio.to_thread(hotkeys.stop)
    await app["session"].close()
    # The draft stays on disk and comes back on the next launch.
    await asyncio.to_thread(_stop_voice_bridge)


@web.middleware
async def no_store(request: web.Request, handler):
    """This is a local tool that is edited live: never let the app window pin an
    old module. The page itself is no-store; its code is no-cache, so
    an asset is revalidated on every load and an edited module is never run
    stale, but an unchanged one comes back as a 304 instead of its bytes.

    Sounds are the exception, and they need it: they are played through media
    elements, and a media element never sends a validator, so `no-cache`
    re-downloads the whole sound on every launch. An hour of freshness costs a
    replaced sound an hour of delay. Charts and map layers keep their own long
    cache headers."""
    response = await handler(request)
    # A failure a handler returns is never worth keeping: it would be the one
    # thing that outlives the mistake that caused it.
    if response.status >= 400:
        response.headers["Cache-Control"] = "no-store"
    elif request.path == "/tablet":
        response.headers["Cache-Control"] = "no-store"
    elif request.path.startswith("/sounds/"):
        response.headers["Cache-Control"] = "public, max-age=3600"
    elif request.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


# The Discord voice bridge on loopback. The bag asks this server instead of
# calling the bridge itself, so it works whatever origin the window was given.
# The Python bridge picks a random free port and writes it to port.json; the
# engine starts it on first use and reads the port from that file.
VOICE_BRIDGE_SCRIPT = Path(__file__).with_name("voicebridge.py")
_VOICE_BRIDGE_PROCESS: subprocess.Popen | None = None
_VOICE_BRIDGE_THREAD: threading.Thread | None = None
_BRIDGE_START_LOCKS: dict[int, asyncio.Lock] = {}


def _bridge_start_lock() -> asyncio.Lock:
    key = id(asyncio.get_running_loop())
    lock = _BRIDGE_START_LOCKS.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _BRIDGE_START_LOCKS[key] = lock
    return lock


def _voice_bridge_dir() -> Path:
    override = os.environ.get("MERIDIAN24_VOICE_BRIDGE_DIR", "").strip()
    if override:
        return Path(override)
    base = (
        os.environ.get("LOCALAPPDATA")
        or os.environ.get("XDG_CONFIG_HOME")
        or str(Path.home() / ".config")
    )
    return Path(base) / "Meridian24" / "voice-bridge"


def _voice_bridge_url() -> str | None:
    override = os.environ.get("MERIDIAN24_VOICE_BRIDGE_URL", "").strip()
    if override:
        return override.rstrip("/")
    try:
        data = json.loads(
            (_voice_bridge_dir() / "port.json").read_text(encoding="utf-8")
        )
        port = int(data.get("port") or 0)
    except (OSError, ValueError, TypeError):
        return None
    if not 0 < port < 65536:
        return None
    return f"http://127.0.0.1:{port}"


def _launch_voice_bridge() -> None:
    global _VOICE_BRIDGE_PROCESS, _VOICE_BRIDGE_THREAD
    if paths.FROZEN:
        # In the packaged app sys.executable is the app itself, not Python, so
        # the bridge runs in a thread of the engine process instead of as a
        # second Python script.
        if _VOICE_BRIDGE_THREAD is not None and _VOICE_BRIDGE_THREAD.is_alive():
            return
        folder = _voice_bridge_dir()

        def run() -> None:
            try:
                folder.mkdir(parents=True, exist_ok=True)
                from . import voicebridge

                with (folder / "bridge.log").open(
                    "a", encoding="utf-8", buffering=1
                ) as log:
                    with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
                        voicebridge.main()
            except Exception:
                try:
                    with (folder / "bridge.log").open("a", encoding="utf-8") as log:
                        log.write(traceback.format_exc())
                except OSError:
                    pass

        _VOICE_BRIDGE_THREAD = threading.Thread(
            target=run, name="meridian-voice-bridge", daemon=True
        )
        _VOICE_BRIDGE_THREAD.start()
        return
    if _VOICE_BRIDGE_PROCESS is not None and _VOICE_BRIDGE_PROCESS.poll() is None:
        return
    script = VOICE_BRIDGE_SCRIPT
    if not script.is_file():
        return
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    log = None
    try:
        folder = _voice_bridge_dir()
        folder.mkdir(parents=True, exist_ok=True)
        log = (folder / "bridge.log").open("a", encoding="utf-8", buffering=1)
    except OSError:
        log = None
    try:
        _VOICE_BRIDGE_PROCESS = subprocess.Popen(
            [sys.executable, str(script)],
            cwd=str(script.parent),
            stdin=subprocess.DEVNULL,
            stdout=log or subprocess.DEVNULL,
            stderr=log or subprocess.DEVNULL,
            close_fds=True,
            creationflags=flags,
        )
    except OSError:
        pass
    finally:
        if log is not None:
            log.close()


async def _bridge_alive(session: aiohttp.ClientSession, url: str | None) -> bool:
    if not url:
        return False
    try:
        timeout = aiohttp.ClientTimeout(total=0.5)
        async with session.get(f"{url}/", timeout=timeout) as response:
            return response.status == 200
    except Exception:
        return False


async def _voice_bridge(session: aiohttp.ClientSession) -> str | None:
    override = os.environ.get("MERIDIAN24_VOICE_BRIDGE_URL", "").strip()
    if override:
        return override.rstrip("/")
    url = _voice_bridge_url()
    if await _bridge_alive(session, url):
        return url
    async with _bridge_start_lock():
        url = _voice_bridge_url()
        if await _bridge_alive(session, url):
            return url
        _launch_voice_bridge()
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            await asyncio.sleep(0.1)
            url = _voice_bridge_url()
            if await _bridge_alive(session, url):
                return url
        return _voice_bridge_url()


async def _bridge_forward(
    session: aiohttp.ClientSession,
    path: str,
    payload: dict | None = None,
    method: str | None = None,
    timeout_s: float = 4.0,
) -> tuple[int, dict]:
    """One call to the bridge, as (code, body); no aiohttp response yet."""
    bridge_url = await _voice_bridge(session)
    if not bridge_url:
        return 503, {
            "status": 503,
            "error": "bridge offline: no port file or bridge running",
        }
    timeout = aiohttp.ClientTimeout(total=timeout_s)
    verb = method or ("GET" if payload is None else "POST")
    kwargs: dict = {"timeout": timeout}
    if payload is not None:
        kwargs["json"] = payload
    try:
        async with session.request(verb, f"{bridge_url}{path}", **kwargs) as response:
            body = await response.json(content_type=None)
    except (aiohttp.ClientError, asyncio.TimeoutError, ValueError) as error:
        return 503, {"status": 503, "error": f"bridge offline: {error}"}
    if not isinstance(body, dict):
        return 502, {"status": 502, "error": "bridge sent a bad answer"}
    code = int(body.get("status") or 502)
    return (code if 200 <= code < 600 else 502), body


async def _bridge_call(
    request: web.Request,
    path: str,
    payload: dict | None = None,
    method: str | None = None,
) -> web.Response:
    """Forward one request to the bridge; its status and answer come back as JSON."""
    session = request.app.get("session")
    if session is None:
        session = aiohttp.ClientSession()
        request.app["session"] = session
    code, body = await _bridge_forward(session, path, payload, method)
    return web.json_response(body, status=code)


def _voice_action_lock(app: web.Application) -> asyncio.Lock:
    """One voice change at a time, so fast chords finish in press order."""
    lock = app.get("voice_action_lock")
    if lock is None:
        lock = asyncio.Lock()
        app["voice_action_lock"] = lock
    return lock


async def _voice_select_frequency(
    app: web.Application, frequency: str
) -> tuple[int, dict]:
    """Join the channel for one frequency; the bridge allows up to 10 s."""
    session = app.get("session")
    if session is None:
        session = aiohttp.ClientSession()
        app["session"] = session
    async with _voice_action_lock(app):
        code, answer = await _bridge_forward(
            session,
            "/rpc/select-voice-channel",
            {"frequency": frequency},
            timeout_s=12.0,
        )
        if code == 200:
            hotkeys = app.get("hotkeys")
            if hotkeys is not None:
                hotkeys.note_selected(frequency)
        return code, answer


async def _voice_leave_channel(app: web.Application) -> tuple[int, dict]:
    """Leave the current channel; the bridge allows up to 10 s."""
    session = app.get("session")
    if session is None:
        session = aiohttp.ClientSession()
        app["session"] = session
    async with _voice_action_lock(app):
        code, answer = await _bridge_forward(
            session, "/rpc/leave-voice-channel", {}, timeout_s=12.0
        )
        if code == 200:
            hotkeys = app.get("hotkeys")
            if hotkeys is not None:
                hotkeys.note_left()
        return code, answer


async def _hotkey_action(app: web.Application, action: str) -> None:
    """Do one global chord's work: join a frequency's VC or leave voice."""
    session = app.get("session")
    if session is None or session.closed:
        return
    if action == voicehotkeys.LEAVE_EVENT:
        await _voice_leave_channel(app)
        return
    await _voice_select_frequency(app, str(action))


async def voice_status(request: web.Request) -> web.Response:
    session = request.app.get("session")
    if session is None:
        session = aiohttp.ClientSession()
        request.app["session"] = session
    code, body = await _bridge_forward(session, "/voice/status")
    if code == 200 and isinstance(body.get("data"), dict):
        hotkeys = request.app.get("hotkeys")
        if hotkeys is not None:
            body["data"]["selectedFrequency"] = hotkeys.selected
            body["data"]["leftVoice"] = hotkeys.left
    return web.json_response(body, status=code)


async def voice_select(request: web.Request) -> web.Response:
    body = await _json_body(request)
    frequency = str(body.get("frequency") or "").strip()
    if not frequency:
        return web.json_response({"status": 400, "error": "frequency required"}, status=400)
    code, answer = await _voice_select_frequency(request.app, frequency)
    return web.json_response(answer, status=code)


async def voice_leave(request: web.Request) -> web.Response:
    """Leave the current voice channel; the leave key calls this too."""
    code, answer = await _voice_leave_channel(request.app)
    return web.json_response(answer, status=code)


async def voice_hotkeys_get(request: web.Request) -> web.Response:
    """The frequency chord setup the engine watches, and whether it can."""
    hotkeys = request.app.get("hotkeys")
    if hotkeys is None:
        return web.json_response(
            {"status": 503, "error": "hotkeys offline"}, status=503
        )
    return web.json_response({"status": 200, "data": hotkeys.public()})


async def voice_hotkeys_set(request: web.Request) -> web.Response:
    """Take the page's master key and ten slots, check them and watch them."""
    hotkeys = request.app.get("hotkeys")
    if hotkeys is None:
        return web.json_response(
            {"status": 503, "error": "hotkeys offline"}, status=503
        )
    body = await _json_body(request)
    try:
        data = await asyncio.to_thread(
            hotkeys.configure,
            body.get("mods") if "mods" in body else None,
            body.get("slots") if "slots" in body else None,
            body.get("leave") if "leave" in body else None,
            body.get("paused") if "paused" in body else None,
        )
    except ValueError as error:
        return web.json_response(
            {"status": 400, "error": str(error)}, status=400
        )
    return web.json_response({"status": 200, "data": data})


async def voice_credentials(request: web.Request) -> web.Response:
    """Save the pilot's own Discord app pair for the bridge's voice sign-in."""
    body = await _json_body(request)
    client_id = str(body.get("client_id") or "").strip()
    client_secret = str(body.get("client_secret") or "").strip()
    if not client_id or not client_secret:
        return web.json_response(
            {"status": 400, "error": "client_id and client_secret required"}, status=400
        )
    return await _bridge_call(
        request,
        "/voice/credentials",
        {"client_id": client_id, "client_secret": client_secret},
    )


async def voice_credentials_clear(request: web.Request) -> web.Response:
    return await _bridge_call(request, "/voice/credentials", method="DELETE")


def create_app() -> web.Application:
    # The one document the app waits for is built here, before the port is
    # open, so the first launch finds it already assembled: 55 ms spent once at
    # startup instead of inside the boot, with the loop serving the first 130
    # requests of the page around it.
    _meta_payload(fresh=True)
    app = web.Application(middlewares=[no_store])
    app.router.add_get("/tablet", tablet)
    app.router.add_get("/api/health", health)
    app.router.add_get("/api/meta", meta)
    app.router.add_get("/api/power", power)
    app.router.add_get("/api/nightlight", night_light)
    app.router.add_get("/api/fixes", fixes)
    app.router.add_get("/api/navaids", ils_stations)
    app.router.add_get("/api/state", state)
    app.router.add_get("/api/stream", stream)
    app.router.add_get("/api/callsigns", callsigns)
    app.router.add_post("/api/pilot", pilot)
    app.router.add_post("/api/pilot/type", pilot_type)
    app.router.add_delete("/api/pilot", pilot_leave)
    app.router.add_get("/api/voice/status", voice_status)
    app.router.add_post("/api/voice/select", voice_select)
    app.router.add_post("/api/voice/leave", voice_leave)
    app.router.add_get("/api/voice/hotkeys", voice_hotkeys_get)
    app.router.add_post("/api/voice/hotkeys", voice_hotkeys_set)
    app.router.add_post("/api/voice/credentials", voice_credentials)
    app.router.add_delete("/api/voice/credentials", voice_credentials_clear)

    app.router.add_get("/api/notes", list_notes)
    app.router.add_post("/api/notes", add_note)
    app.router.add_patch("/api/notes/{note_id}", update_note)
    app.router.add_delete("/api/notes/{note_id}", delete_note)
    app.router.add_get("/api/notepad", read_notepad)
    app.router.add_put("/api/notepad", write_notepad)
    app.router.add_put("/api/flights/{flight_id}/note", write_flight_note)
    app.router.add_get("/api/draft", read_draft)
    app.router.add_put("/api/draft", write_draft)
    app.router.add_get("/api/skyart", read_skyart)
    app.router.add_put("/api/skyart", write_skyart)
    app.router.add_get("/api/plans", list_plans)
    app.router.add_post("/api/plans", add_plan)
    app.router.add_delete("/api/plans/{plan_id}", delete_plan)
    app.router.add_get("/api/flights", list_flights)
    app.router.add_get("/api/flights/stream", flights_stream)
    app.router.add_post("/api/flights/import", import_flights)
    app.router.add_delete("/api/flights/{flight_id}", delete_flight)
    app.router.add_get("/api/evidence", evidence_state)
    app.router.add_post("/api/evidence", evidence_start)
    app.router.add_patch("/api/evidence", evidence_control)
    app.router.add_delete("/api/evidence", evidence_stop)
    app.router.add_get("/api/photos", list_photos)
    app.router.add_post("/api/tts", atis_tts)
    app.router.add_get("/charts/{icao}.png", chart)
    app.router.add_get("/charts/aeronav/{file:.+}", plate)
    app.router.add_get("/charts/other/{file:.+}", plate)
    app.router.add_get("/map/{name}.svg", map_layer)
    app.router.add_get("/map/{icao}/{name}.svg", airport_layer)
    app.router.add_static("/static/", UI / "static", show_index=False)
    app.router.add_static("/sounds/", SOUNDS, show_index=False)
    app.router.add_static("/airlines/", AIRLINES, show_index=False)
    # Absent when no photographs have been added: the strips just keep their
    # own trail, and the album still draws.
    if PHOTOS.is_dir():
        app.router.add_static("/photos/", PHOTOS, show_index=False)
    app.on_startup.append(_startup)
    app.on_cleanup.append(_cleanup)
    return app


def port_in_use(port: int = PORT) -> bool:
    """True when something already answers on the loopback port.

    Windows lets a second socket bind a port that is in use unless the flag is
    set, so a bind failure arrives as a traceback at startup. Asking first
    turns a double launch into a single line instead.
    """
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.25)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def _in_use_message() -> None:
    print(f"[server] port {PORT} is in use - Meridian 24 may already be running")
    print("[server] stop it with: python meridian24.pyw --stop")


def serve_in_thread(stop_event: threading.Event) -> None:
    """Run the server until stop_event is set, for the frozen desktop shell."""
    if port_in_use():
        _in_use_message()
        return

    async def run() -> None:
        app = create_app()
        runner = web.AppRunner(app)
        await runner.setup()
        try:
            site = web.TCPSite(runner, "127.0.0.1", PORT)
            await site.start()
            while not stop_event.is_set():
                await asyncio.sleep(0.25)
        finally:
            await runner.cleanup()

    try:
        asyncio.run(run())
    except OSError as exc:
        if exc.errno in (48, 98, 10048) or getattr(exc, "winerror", None) == 10048:
            _in_use_message()
            return
        raise


def main() -> None:
    if port_in_use():
        _in_use_message()
        return
    app = create_app()
    try:
        web.run_app(app, host="127.0.0.1", port=PORT, print=lambda *a, **k: None)
    except OSError as exc:
        # Lost the race between the probe and the bind, or the port was taken
        # by another program: same answer, no traceback.
        if exc.errno in (48, 98, 10048) or getattr(exc, "winerror", None) == 10048:
            _in_use_message()
            return
        raise


if __name__ == "__main__":
    main()
