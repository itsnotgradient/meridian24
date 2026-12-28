// Where the moving map draws the aircraft, and whether that place is current.
//
// Meridian 24's map used to hide the icon the moment the feed stopped reporting
// the callsign - and a feed drops one for a tick or two around a respawn, a
// check-in or a slow poll. With a plan filed and the route still drawn, that
// reads as the deck having lost the aircraft. A dropped report is not a reason
// to take an aircraft off its own map, so the last known position is held for a
// short while - and marked stale, because an icon that stays put must not be
// mistaken for a position that is current.
//
// Kept apart from the tablet so the rule can be driven on its own: the page's
// DOM is not what decides where the aircraft is.
export const SHIP_HOLD_MS = 15000;

/** The last position the map is allowed to draw, or null for none. */
export function shipAt(me, last, now, holdMs = SHIP_HOLD_MS) {
  const live = Boolean(me) && Number.isFinite(Number(me.x)) && Number.isFinite(Number(me.y));
  if (live) {
    return {
      x: Number(me.x),
      y: Number(me.y),
      hdg: Number(me.hdg) || 0,
      stale: false,
    };
  }
  if (!last) return null;
  // A hold that has run out is not a position: the aircraft has been gone for
  // long enough that the deck should say so rather than draw a ghost.
  if (!(Number(now) - Number(last.at) <= holdMs)) return null;
  if (!Number.isFinite(Number(last.x)) || !Number.isFinite(Number(last.y))) return null;
  return {
    x: Number(last.x),
    y: Number(last.y),
    hdg: Number(last.hdg) || 0,
    stale: true,
  };
}
