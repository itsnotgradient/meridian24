# Airline tail art

The tail liveries in this folder are not this project's work. They are the
airline tail designs from the following openly licensed collections, copied
here so the deck can draw a real fin instead of a painted stand-in:

* **abby's airline-tails** - https://github.com/abbyfour/airline-tails
  Licensed Apache-2.0, tails matched by the airline's ICAO designator.
* **ste-vg/airline-tails** - https://github.com/ste-vg/airline-tails
  Licensed MIT. Used for the fins abby's collection does not carry: Emirates,
  Etihad, Flybe, Jet2, Singapore Airlines and Virgin Atlantic.
* **Soaring Symbols** - https://github.com/soaring-symbols/soaring-symbols
  Licensed MIT. Used for EVA Air and Icelandair.

Airline names and tail liveries remain the trademarks of their owners; they
are used here as identification, not as an endorsement.

50 tails are installed. The twelve below were searched for again on 11 November
2026 - abby's collection (143 airlines, matched by name as well as by code),
ste-vg (39 fins), Soaring Symbols, gilbabara/logos, Simple Icons, VectorLogoZone
and Wikimedia Commons - and none of them carries a fin for any of the twelve, so
there is nothing to install under an open licence. Simple Icons (CC0-1.0) does
carry the marks for Aeroflot, DHL, FedEx, IndiGo, Pegasus and Yeti, which is the
kind of thing the stand-in already paints, not a tail livery.

Twelve airlines still have no openly licensed fin -
Asiana, Aeroflot, DHL Air, FedEx, IndiGo, Korean Air, LATAM, Yeti, Pan Am,
Philippine Airlines, Pegasus and Thai - and those are drawn by `web/static/js/efblog.js`
from their own mark on a fin in the livery colours. `sandbox/tmp/fetch_airhex_tails.py`
fills that gap from the AirHex tail endpoint when `AIRHEX_API_KEY` is set, and
`sandbox/tmp/fetch_missing_tails.py` re-runs the openly licensed search.
