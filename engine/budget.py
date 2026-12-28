"""Request budgets for the 24data REST API.

The API allows 75 ``GET /acft-data`` requests a minute and asks third parties to
poll it at 20 (one every three seconds). The websocket is the primary source
and costs nothing here, but the fallback, the warm-up after a reconnect, ATIS
and the controller list all spend from a budget that has to last the minute
whether the socket is healthy or not.

Three rules, and the reason for each:

* A sliding window, not a fixed one. A fixed counter that resets on the minute
  lets a burst at 0:59 and another at 1:00 put 150 requests into two seconds,
  which is exactly the pattern a rate limiter is built to catch.
* A reserve. The one moment the fallback must work is the moment the socket has
  just dropped; a budget spent to the last request cannot cover it.
* Priority. Aircraft data is the safety data - position, height, the TCAS
  picture. Weather and the controller list are context, and when the minute is
  running out they are the first thing to stop. Deferring a stale ATIS for a
  few seconds costs nothing; missing an aircraft's climb does.

``economy`` is the mode this file's thresholds ask for: when 20 requests or
fewer are left in the window, the poller stretches its cadence (polling.py) and
these low-priority routes wait for the window to refill.
"""

from __future__ import annotations

import time
from collections import deque

WINDOW_S = 60.0
AIRCRAFT_LIMIT = 75
ATIS_LIMIT = 45
CONTROLLERS_LIMIT = 45
# Held back from every window for the reconnect or the manual check nobody
# planned for.
RESERVE = 4
# "if you have only 20 requests left" - below this the minute is counted.
ECONOMY_AT = 20

AIRCRAFT = "acft-data"
ATIS = "atis"
CONTROLLERS = "controllers"
# Routes that can wait for the aircraft data to be paid for.
LOW_PRIORITY = (ATIS, CONTROLLERS)


class RateBudget:
    """One route's allowance, spent from a sliding window."""

    def __init__(
        self,
        limit: int,
        *,
        name: str = "",
        window: float = WINDOW_S,
        reserve: int = RESERVE,
        economy_at: int = ECONOMY_AT,
        clock=time.monotonic,
    ) -> None:
        self.name = name or "requests"
        self.limit = int(limit)
        self.window = float(window)
        self.reserve = int(reserve)
        self.economy_at = int(economy_at)
        self.clock = clock
        self._spent: deque[float] = deque()
        # The clock's epoch, so a test can start it anywhere.
        self.spent_total = 0
        self.refused = 0
        self.deferred = 0

    # ------------------------------------------------------------- accounting
    def _prune(self, now: float) -> None:
        cutoff = now - self.window
        while self._spent and self._spent[0] <= cutoff:
            self._spent.popleft()

    def used(self, now: float | None = None) -> int:
        now = self.clock() if now is None else now
        self._prune(now)
        return len(self._spent)

    def remaining(self, now: float | None = None) -> int:
        """Requests that may still be spent this window, reserve excluded."""
        return max(0, self.limit - self.reserve - self.used(now))

    def can_spend(self, cost: int = 1, now: float | None = None) -> bool:
        return self.remaining(now) >= cost

    def spend(self, cost: int = 1, now: float | None = None) -> bool:
        """Record a request if the window allows it; say whether it did."""
        now = self.clock() if now is None else now
        self._prune(now)
        if self.remaining(now) < cost:
            self.refused += 1
            return False
        for _ in range(max(1, cost)):
            self._spent.append(now)
        self.spent_total += max(1, cost)
        return True

    def retry_in(self, now: float | None = None, cost: int = 1) -> float:
        """Seconds until ``cost`` requests fit in the window again."""
        now = self.clock() if now is None else now
        self._prune(now)
        need = cost - self.remaining(now)
        if need <= 0:
            return 0.0
        # Each slot frees exactly ``window`` after the request that took it.
        index = min(need - 1, len(self._spent) - 1)
        if index < 0:
            return 0.0
        return max(0.0, self.window - (now - self._spent[index]))

    def mode(self, now: float | None = None) -> str:
        left = self.remaining(now)
        if left <= 0:
            return "blocked"
        if left <= self.economy_at:
            return "economy"
        return "normal"

    def stats(self, now: float | None = None) -> dict:
        now = self.clock() if now is None else now
        return {
            "route": self.name,
            "limit": self.limit,
            "windowSec": round(self.window),
            "used": self.used(now),
            "remaining": self.remaining(now),
            "mode": self.mode(now),
            "spentTotal": self.spent_total,
            "refused": self.refused,
            "deferred": self.deferred,
        }


class ApiBudget:
    """The three routes this app uses, with the aircraft data first.

    Callers ask for a route; the budget decides whether the request may go now,
    whether it has to be stretched (the window has no room), or whether it has
    to wait behind the aircraft data (economy). A caller that does not get a
    yes simply keeps its last value - on this deck that is what dead reckoning
    is for.
    """

    def __init__(self, **kwargs) -> None:
        self.routes: dict[str, RateBudget] = {
            AIRCRAFT: RateBudget(AIRCRAFT_LIMIT, name=AIRCRAFT, **kwargs),
            ATIS: RateBudget(ATIS_LIMIT, name=ATIS, **kwargs),
            CONTROLLERS: RateBudget(
                CONTROLLERS_LIMIT, name=CONTROLLERS, **kwargs
            ),
        }
        # Counted separately from the route's own refusals: a low-priority
        # route that was never asked to spend did not hit the limit.
        self.deferred = {route: 0 for route in LOW_PRIORITY}

    def route(self, name: str) -> RateBudget | None:
        return self.routes.get(name)

    def mode(self, now: float | None = None) -> str:
        return self.routes[AIRCRAFT].mode(now)

    def spend(self, name: str, now: float | None = None, cost: int = 1) -> bool:
        budget = self.routes.get(name)
        if budget is None:
            return False
        if name in LOW_PRIORITY and self.mode(now) != "normal":
            # Weather and controllers wait while the safety data is being
            # economised. They are polled again when the window refills.
            self.deferred[name] += 1
            budget.deferred += 1
            return False
        return budget.spend(cost, now)

    def retry_in(self, now: float | None = None) -> float:
        return self.routes[AIRCRAFT].retry_in(now)

    def stats(self, now: float | None = None) -> dict:
        aircraft = self.routes[AIRCRAFT].stats(now)
        return {
            **aircraft,
            "mode": self.mode(now),
            "deferred": dict(self.deferred),
            "routes": {
                name: route.stats(now) for name, route in self.routes.items()
            },
        }
