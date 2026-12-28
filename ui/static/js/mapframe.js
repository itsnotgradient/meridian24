// The world frame every map draws in.
//
// The coast, the airspace and the airport charts are authored in game units -
// hundredths of a feed stud - inside the AeroNav world image box: x
// -486.855..472.316, y -457.011..458.824. That is the exact pixel-to-studs
// frame of the world tiles (scale 0.15068216, ox 7336.04, oy 6886.34 on the
// 14453 x 13800 image), so airports, fixes and terrain share one frame.

export const WORLD = Object.freeze({
  x0: -486.8552455,
  x1: 472.3160326,
  y0: -457.0109693,
  y1: 458.8240572,
});

// The drawn charts were traced from the game image a hair off the feed's own
// frame, so an aircraft, a fix or a runway strip drawn straight from the feed
// sits beside the chart it belongs to - a few studs at the departure field and
// tens of studs at the far end of a flight. Album take-offs and landings at
// IRFD, IPPH, IBTH and ITKO measure this tiny correction: scale, clockwise
// rotation and a shift in studs. The chart layers take it once, before anything
// in the feed's own coordinates is drawn on top.
export const MAP_FIT = Object.freeze({
  scale: 1.000034,
  rotateDeg: 0.0336,
  dx: -10.3102,
  dy: 16.7945,
});
const FIT_RADIANS = (MAP_FIT.rotateDeg * Math.PI) / 180;
const FIT_COS = MAP_FIT.scale * Math.cos(FIT_RADIANS);
const FIT_SIN = MAP_FIT.scale * Math.sin(FIT_RADIANS);
// SVG matrix(a b c d e f) in world units, hundredths of a feed stud.
export const MAP_FIT_TRANSFORM =
  `matrix(${FIT_COS.toFixed(9)} ${FIT_SIN.toFixed(9)} ${(-FIT_SIN).toFixed(9)} ` +
  `${FIT_COS.toFixed(9)} ${(MAP_FIT.dx / 100).toFixed(6)} ${(MAP_FIT.dy / 100).toFixed(6)})`;
