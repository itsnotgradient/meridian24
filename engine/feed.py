"""Live 24data feed.

The browser can never talk to 24data directly (CORS), and the docs ask third
party servers to keep one connection and fan out to their own clients. So this
module owns exactly one WebSocket to ``wss://24data.ptfs.app/wss`` (with no
Origin header, as required), enriches the aircraft snapshot with vertical
speed and track history, and exposes a plain dict for the HTTP layer.

If the socket is unavailable for a while it falls back to the documented REST
polling rates until the socket comes back.
"""

from __future__ import annotations

import asyncio
import json
import math
import time
from collections import deque
from datetime import datetime, timezone

import aiohttp

from . import budget as request_budget
from . import geo, polling, weather

WS_URL = "wss://24data.ptfs.app/wss"
REST_BASE = "https://24data.ptfs.app"
TRAIL_POINTS = 30
PLAN_HISTORY = 120
# A callsign that misses one snapshot is usually a respawn, a game server hop
# or a dropped websocket frame, not an aircraft that ceased to exist. Holding
# the last known state for a few seconds keeps the instruments, the phase and
# the alarms alive through those gaps instead of blanking the deck.
AIRCRAFT_HOLD_S = 8.0
# When the socket itself is down the feed is expected to be thin, and REST may
# not have the callsign either. Hold longer through the outage so a reconnect
# does not take the deck down with it, then release normally once it is back.
OUTAGE_HOLD_S = 25.0
# How long a quiet socket may go without an ACFT_DATA frame before REST takes
# over. How often REST is then polled is not a constant any more: it comes from
# polling.cadence, through the request budget, so an approach gets a request a
# second and a cruise gets one every six.
WS_QUIET_S = 5.0
ATIS_POLL_S = 60.0


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Feed:
    def __init__(self) -> None:
        self._aircraft: dict[str, dict] = {}
        # Synthetic aircraft played by the lab (see engine/labfeed.py). They are
        # part of the picture but not of the feed: nothing here is written by
        # 24data, and a lab run never reaches the album.
        self.lab: dict[str, dict] = {}
        self.plans: deque[dict] = deque(maxlen=PLAN_HISTORY)
        self.plan_keys: dict[str, float] = {}
        self.controllers: list[dict] = []
        self.atis: dict[str, dict] = {}
        self.source = "connecting"
        self.connected = False
        self.last_update: float = 0.0
        self.last_aircraft_at: float = 0.0
        self.last_message_iso: str | None = None
        self.messages = 0
        self._prev: dict[str, tuple[float, float, float]] = {}
        self._trails: dict[str, deque] = {}
        # The last position each aircraft was seen at, with the speed drawn from
        # the step before it: the deck's ground speed in the air is measured
        # from the track it is shown, not taken from the report.
        self._track: dict[str, tuple[float, float, float, float, bool]] = {}
        self._last_seen: dict[str, float] = {}
        self._last_state: dict[str, dict] = {}
        self._last_atis_poll = 0.0
        self._last_aircraft_poll = 0.0
        # The REST allowance and the cadence it is spent at. Both are exported
        # in snapshot() so the health endpoint and the deck can show what the
        # minute looks like without reading the server's stdout.
        self.requests = request_budget.ApiBudget()
        self.planner = polling.Planner()
        self._burst = False
        self._last_mode = "normal"
        self._task: asyncio.Task | None = None
        self._rest_task: asyncio.Task | None = None
        self._session: aiohttp.ClientSession | None = None

    # ------------------------------------------------------------------ run
    def start(self, session: aiohttp.ClientSession) -> None:
        self._session = session
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._run(), name="24data-feed")
        # The REST poller is independent of the socket: it fills a gap while
        # the socket reconnects and it also covers a socket that is up but has
        # stopped carrying aircraft data, which the receive timeout cannot see
        # when other event types keep arriving.
        if self._rest_task is None or self._rest_task.done():
            self._rest_task = asyncio.create_task(self._rest_loop(), name="24data-rest")

    async def _run(self) -> None:
        backoff = 2.0
        while True:
            try:
                await self._ws_loop()
                backoff = 2.0
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # network hiccup, server restart, ...
                self.connected = False
                self.source = "reconnecting"
                print(f"[feed] socket error: {type(exc).__name__}: {exc}")
            await asyncio.sleep(backoff)
            backoff = min(backoff * 1.6, 20.0)

    async def _ws_loop(self) -> None:
        assert self._session is not None
        async with self._session.ws_connect(
            WS_URL, heartbeat=25, timeout=aiohttp.ClientWSTimeout(ws_close=10)
        ) as ws:
            self.connected = True
            self.source = "websocket"
            print("[feed] connected to 24data websocket")
            await self._prime_rest()
            last_seen = time.monotonic()
            while True:
                try:
                    msg = await asyncio.wait_for(ws.receive(), timeout=65)
                except asyncio.TimeoutError:
                    self.connected = False
                    self.source = "reconnecting"
                    raise RuntimeError("websocket silence timeout")
                if msg.type in (
                    aiohttp.WSMsgType.CLOSED,
                    aiohttp.WSMsgType.CLOSE,
                    aiohttp.WSMsgType.ERROR,
                ):
                    self.connected = False
                    self.source = "reconnecting"
                    return
                if msg.type != aiohttp.WSMsgType.TEXT:
                    continue
                last_seen = time.monotonic()
                try:
                    payload = json.loads(msg.data)
                except ValueError:
                    continue
                self._handle(payload)

    def _handle(self, payload: dict) -> None:
        kind = payload.get("t")
        data = payload.get("d")
        stamp = payload.get("s") or _utc_now()
        if kind == "ACFT_DATA" and isinstance(data, dict):
            self._apply_aircraft(data)
            self.last_message_iso = stamp
            self.source = "websocket"
        elif kind == "EVENT_ACFT_DATA":
            # Event server traffic is not part of the main scope.
            return
        elif kind == "FLIGHT_PLAN" and isinstance(data, dict):
            self._add_plan(data)
        elif kind == "CONTROLLERS" and isinstance(data, list):
            self.controllers = data
        elif kind == "ATIS" and isinstance(data, dict):
            if data.get("airport"):
                self.atis[data["airport"]] = weather.enrich(data) or data

    def _add_plan(self, plan: dict) -> None:
        callsign = str(plan.get("callsign") or "").strip()
        if not callsign:
            return
        key = "|".join(
            str(plan.get(k, ""))
            for k in ("callsign", "aircraft", "departing", "arriving", "flightlevel")
        )
        now = time.time()
        if now - self.plan_keys.get(key, 0) < 45:
            return
        self.plan_keys[key] = now
        record = {**plan, "receivedAt": _utc_now(), "source": "game"}
        self.plans.appendleft(record)
        # Keep the dedupe map from growing forever.
        if len(self.plan_keys) > 500:
            cutoff = now - 900
            self.plan_keys = {k: v for k, v in self.plan_keys.items() if v > cutoff}

    # ------------------------------------------------------------- requests
    def burst(self) -> None:
        """Ask for the next aircraft snapshot now, budget allowing.

        The planner calls this when the picture has just turned critical - a
        new resolution advisory, a warning-level alert - and the REST fallback
        is the only source. It does not pre-empt a healthy socket: that is
        already carrying the traffic a second at a time.
        """
        self._burst = True

    @property
    def aircraft(self) -> dict[str, dict]:
        """The picture the deck sees: the live feed, plus anything the lab flies.

        A property rather than two dicts read side by side: every rule that
        asks the feed where an aircraft is asks it in one place, and a synthetic
        flight is indistinguishable from a reported one until something looks at
        where it came from.
        """
        if not self.lab:
            return self._aircraft
        return {**self._aircraft, **self.lab}

    @aircraft.setter
    def aircraft(self, value: dict[str, dict]) -> None:
        self._aircraft = dict(value or {})

    def sample_at(self, callsign: str) -> float | None:
        """When this aircraft's state was last received, monotonic.

        The dead-reckoning layer anchors its prediction here; ``None`` means
        the feed has never carried this callsign (a practice fixture, or a
        test that filled ``aircraft`` directly), and nothing is predicted.

        The feed keeps monotonic stamps (they cannot jump when the wall clock
        is corrected); the tick works in wall time. The age is what matters to
        the predictor, so it is converted here rather than dragging a second
        clock through the tick.
        """
        seen = self._last_seen.get(callsign)
        if seen is None:
            return None
        return time.time() - (time.monotonic() - seen)

    # ------------------------------------------------------------ enriching
    def _apply_aircraft(self, raw: dict, now: float | None = None) -> None:
        now = time.monotonic() if now is None else now
        enriched: dict[str, dict] = {}
        for callsign, acft in raw.items():
            if not isinstance(acft, dict):
                continue
            pos = acft.get("position") or {}
            x = float(pos.get("x", 0) or 0)
            y = float(pos.get("y", 0) or 0)
            alt = float(acft.get("altitude", 0) or 0)
            gs = float(acft.get("groundSpeed", acft.get("speed", 0)) or 0)
            ground = bool(acft.get("isOnGround"))
            if "isOnGround" not in acft and alt < 40 and gs < 45:
                ground = True

            # On the wheels the reported ground speed is the distance the
            # aircraft really makes good, so it is the figure the deck shows.
            # In the air it is not: the game slows every aircraft above 2,000 ft
            # to stretch the cruise and reports the slowed number as
            # groundSpeed (see assets/reference/HOWTOUSEAPI.txt), which would
            # have the ND making good two thirds of what the map shows it
            # covering. So the airspeed-less leg of the flight is measured from
            # the positions the feed sends, and the report is only the fallback
            # for the first sample - the one with no track behind it yet.
            track = self._track.get(callsign)
            if track is not None and not ground and not track[4]:
                dt = now - track[0]
                if 0.3 <= dt <= 8.0:
                    made_good = math.hypot(x - track[1], y - track[2]) / dt
                    measured = made_good / geo.KT_TO_STUDS_PER_S
                    # A position rounded to a stud is almost no noise, and the
                    # report is one a second: most of the new measurement, some
                    # of the old one, so a single bad frame cannot throw the
                    # figure while a real acceleration still arrives within a
                    # couple of samples.
                    gs = track[3] * 0.35 + measured * 0.65
            self._track[callsign] = (now, x, y, gs, ground)

            vs = 0.0
            prev = self._prev.get(callsign)
            if prev is not None:
                prev_t, prev_alt, _ = prev
                dt = now - prev_t
                if 0.2 < dt < 12:
                    vs_raw = (alt - prev_alt) / dt * 60.0
                    vs_smooth = prev[2] * 0.55 + vs_raw * 0.45
                    vs = max(-9000.0, min(9000.0, vs_smooth))
            self._prev[callsign] = (now, alt, vs)
            if ground:
                vs = 0.0

            trail = self._trails.setdefault(callsign, deque(maxlen=TRAIL_POINTS))
            if not trail or math.hypot(trail[-1][0] - x, trail[-1][1] - y) > 20:
                trail.append((round(x), round(y)))

            speed = float(acft.get("speed", 0) or 0)
            ias = round(max(0.0, speed))
            tas = round(ias if ground else geo.tas_from_ias(ias, alt))
            entry = {
                "cs": callsign,
                "player": acft.get("playerName", ""),
                "type": acft.get("aircraftType", ""),
                "alt": round(alt),
                "hdg": round(float(acft.get("heading", 0) or 0)) % 360,
                "gs": round(gs),
                # The airspeed, exactly as the game reports it: one number,
                # in the knots the game's own HUD shows and its own
                # aerodynamics use, so the tape agrees with the instrument on
                # the glass. It used to be scaled by the game-to-real ratio,
                # which is a fact about the map's scale rather than about the
                # aircraft: the tape then read 59% of the pilot's airspeed,
                # which is a stall horn in level flight at 240 kt and no
                # overspeed warning past VNE.
                "ias": ias,
                # True airspeed is a different number, so it is derived here
                # once for the whole deck rather than printed again under a
                # second label: the same indicated airspeed in thinner air is
                # a faster aircraft.
                "tas": tas,
                # The air this aircraft is actually in: the standard atmosphere
                # at its height, and that air heated by the speed through it.
                # Derived, not measured - the feed has no thermometer - and
                # derived once here so every screen printing a temperature
                # prints the same one instead of a dash.
                "sat": round(geo.sat_c(alt)),
                "tat": round(geo.tat_c(alt, tas)),
                "vs": round(vs / 10) * 10,
                "x": round(x, 1),
                "y": round(y, 1),
                "ground": ground,
                "emergency": bool(acft.get("isEmergencyOccuring")),
                "wind": acft.get("wind", ""),
                "trail": [list(p) for p in trail][-12:],
            }
            enriched[callsign] = entry
            self._last_state[callsign] = entry
            self._last_seen[callsign] = now

        # A snapshot is complete, not incremental: a missing callsign means it
        # is not there *this second*. Keep it for a short grace period so a
        # respawn or a single lost frame does not blank the pilot's deck, and
        # let go once the absence is long enough to be real.
        for callsign, entry in list(self._last_state.items()):
            if callsign in enriched:
                continue
            age = now - self._last_seen.get(callsign, now)
            limit = AIRCRAFT_HOLD_S if self.connected else OUTAGE_HOLD_S
            if age <= limit:
                held = dict(entry)
                held["stale"] = True
                held["staleAge"] = round(age, 1)
                enriched[callsign] = held
            else:
                self._last_state.pop(callsign, None)
                self._last_seen.pop(callsign, None)
                self._prev.pop(callsign, None)
                self._trails.pop(callsign, None)
                self._track.pop(callsign, None)

        self._aircraft = enriched
        self.last_update = now
        self.last_aircraft_at = now
        self.messages += 1

    # ---------------------------------------------------------------- REST
    async def _prime_rest(self) -> None:
        """Warm up controllers/ATIS after a (re)connect; failures are benign."""
        if not self._session:
            return
        for path, target, route in (
            ("/controllers", "controllers", request_budget.CONTROLLERS),
            ("/atis", "atis", request_budget.ATIS),
        ):
            if not self.requests.spend(route):
                continue
            try:
                async with self._session.get(
                    REST_BASE + path, timeout=aiohttp.ClientTimeout(total=10)
                ) as resp:
                    if resp.status != 200:
                        continue
                    data = await resp.json(content_type=None)
                if target == "controllers" and isinstance(data, list) and data:
                    self.controllers = data
                elif target == "atis" and isinstance(data, list):
                    for item in data:
                        if item.get("airport"):
                            self.atis[item["airport"]] = weather.enrich(item) or item
                    self._last_atis_poll = time.monotonic()
            except Exception as exc:
                print(f"[feed] prime {path} failed: {type(exc).__name__}: {exc}")
        if not self.aircraft:
            await self._poll_aircraft()

    async def _poll_aircraft(self) -> None:
        """One REST aircraft snapshot. Failures are expected and benign."""
        if not self._session:
            return
        now = time.monotonic()
        # The attempt is dated even when the budget refuses it: otherwise the
        # loop would ask again on every wake-up and count refusals instead of
        # waiting for the window to make room.
        self._last_aircraft_poll = now
        # The budget is the promise to 24data, so the request is accounted for
        # before it is made: a request that times out was still a request.
        if not self.requests.spend(request_budget.AIRCRAFT, now):
            return
        try:
            async with self._session.get(
                REST_BASE + "/acft-data", timeout=aiohttp.ClientTimeout(total=12)
            ) as resp:
                if resp.status != 200:
                    return
                data = await resp.json(content_type=None)
            if isinstance(data, dict):
                if not self.connected:
                    self.source = "rest"
                self._apply_aircraft(data)
                self.last_message_iso = _utc_now()
        except Exception as exc:
            print(f"[feed] rest aircraft failed: {type(exc).__name__}: {exc}")

    async def _poll_atis(self) -> None:
        if not self._session:
            return
        if not self.requests.spend(request_budget.ATIS):
            # Try again in a few seconds rather than on every wake-up while the
            # aircraft route is being economised.
            self._last_atis_poll = time.monotonic() - ATIS_POLL_S + 5.0
            return
        try:
            async with self._session.get(
                REST_BASE + "/atis", timeout=aiohttp.ClientTimeout(total=10)
            ) as resp:
                if resp.status != 200:
                    return
                data = await resp.json(content_type=None)
            if isinstance(data, list):
                for item in data:
                    if item.get("airport"):
                        self.atis[item["airport"]] = weather.enrich(item) or item
                self._last_atis_poll = time.monotonic()
        except Exception as exc:
            print(f"[feed] rest atis failed: {type(exc).__name__}: {exc}")

    async def _rest_loop(self) -> None:
        """Poll REST only when the socket is not already carrying the data.

        The cadence comes from polling.cadence: a second below 1000 ft, two
        below 2000, three in the 2000-3000 band, six above it, eight in the
        taxi, and never more than ten when the minute is being economised (see
        server/budget.py). A new resolution advisory sets ``_burst`` and gets
        its request immediately instead of waiting out a cruise interval.
        """
        while True:
            try:
                now = time.monotonic()
                economy = self.requests.mode(now) != "normal"
                interval = self.planner.interval(economy=economy)
                quiet_for = now - self.last_aircraft_at
                stale_source = not self.connected or quiet_for > WS_QUIET_S
                due = (
                    self._last_aircraft_poll == 0
                    or now - self._last_aircraft_poll >= interval
                )
                if stale_source and (due or self._burst):
                    await self._poll_aircraft()
                self._burst = False
                if now - self._last_atis_poll > ATIS_POLL_S:
                    await self._poll_atis()
                self._note_budget(now)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                print(f"[feed] rest loop: {type(exc).__name__}: {exc}")
            # Wake once a second so a quiet socket, a new burst and a budget
            # mode change are all noticed promptly without spinning.
            await asyncio.sleep(1.0)

    def _note_budget(self, now: float) -> None:
        """Say when the minute has moved into or out of economy mode."""
        mode = self.requests.mode(now)
        if mode == self._last_mode:
            return
        self._last_mode = mode
        stats = self.requests.stats(now)
        interval = self.planner.interval(economy=mode != "normal")
        print(
            f"[budget] {mode}: {stats['used']}/{stats['limit']} used in "
            f"{stats['windowSec']}s, aircraft poll every {interval:.0f}s"
        )

    # -------------------------------------------------------------- exports
    def snapshot(self) -> dict:
        return {
            "aircraft": self.aircraft,
            "plans": list(self.plans)[:40],
            "controllers": self.controllers,
            "atis": self.atis,
            "source": self.source,
            "connected": self.connected,
            "lastUpdate": self.last_message_iso or _utc_now(),
            "lastAircraftAt": self.last_aircraft_at,
            "messages": self.messages,
            "requests": self.requests.stats(),
            "polling": self.planner.stats(
                economy=self.requests.mode() != "normal"
            ),
        }
