// The flight bag's flight-plan maker.
//
// The deck's OFP page files a plan; this is the tablet's own sheet for building
// one, and it is the page a pilot is expected to keep open: departure and
// arrival, the runway at each end, the level and the route, then the nav log the
// route actually produces - every leg's track, distance, time and ETA, and, once
// the plan is filed, how much of it is behind the aircraft.
//
// Filing is the game's own `/createflightplan` Discord command, built from the
// sheet and copied on FILE PLAN: the command carries the custom callsign, the
// aircraft, the rules, the two fields, the in-game callsign, the route and an
// optional in-game name. The level goes with it as a bare number - 240, not
// FL240 - because that is how the bot reads it, and the departure is named the
// way the bot names it rather than by its ICAO. The same click writes this
// app's OFP, which is what the deck's strip reads.
//
// The route is resolved here rather than on the server so the sheet can answer
// while a pilot types. It has to agree with what the server will draw, so the
// rules are the server's (server/navroute.py): the fix table decides what a
// token is, a designator is a runway only when it looks like one, and anything
// else - an airway, a SID name, a cruising level - carries no position and is
// simply not drawn. The one deliberate difference is the runway threshold: the
// server moves the route end half a runway length off the field reference
// point, and a planning sheet does not need those last 0.1 NM.

import { airlineFor } from "./airlines.js?v=7";
import { brandFor } from "./airlinebrand.js?v=7";
import { loadPhotos, photoCredit, pickPhoto } from "./aircraftphotos.js?v=10";
import { api, asset, el, esc, mins, num, pad3, toast } from "./util.js?v=21";
import { SID_PATHS } from "./sidpaths.js?v=1";
import { STAR_PATHS } from "./starpaths.js?v=1";

const STUDS_PER_NM = 3307.14286;

// Older builds mirrored the sheet into this window's storage. The sheet is the
// server's now, so the leftover copy is removed the first time this module runs
// - a plan nobody is flying should not sit on the disk under a storage key.
const LEGACY_DRAFT_KEY = "fp24.efb.draft";
try {
  localStorage.removeItem(LEGACY_DRAFT_KEY);
} catch {
  /* no storage: nothing was mirrored here */
}
// The level is picked, not typed, and the picker depends on the destination's
// ATIS transition level. A fresh sheet shows a placeholder and waits for the
// pilot to choose, rather than filing a level nobody selected.
const DEFAULT_LEVEL = "";
// The planning speed behind the nav log's leg times. The sheet no longer asks
// for one, so a route is timed at a standard cruise and the ETA says so rather
// than pretending to know the aircraft's own figure.
const DEFAULT_TAS = 250;
// The game's world is scaled down: a knot carries the aircraft one foot a
// second and a stud is 1.837 ft, so a 250 kt cruise covers about 148 NM of it.
// Miles on this sheet become minutes only after this division - the engine's
// route ETA (`_route` in app.py) and the fuel page use the same figure, and the
// nav log used to read its miles at the indicated knots, promising a third less
// time than the flight actually takes.
const NM_PER_KT_HOUR = 0.592172785;
// How far off the drawn line an aircraft may be and still be flying it. A seat
// left checked into a plan it never flew, or a sheet filed for a field it never
// went to, must not slide onto the rail as if it were halfway there.
// The game's flight-plan channel. A bridge opens this in the desktop app; a
// plain browser follows the link itself.
const DISCORD_URL = "discord:///channels/919656909563371600/919751812909781092";
// The name the game's /createflightplan expects for a departure. The bot is
// case sensitive and wants the field's own name, so the short names in the
// reference table ("Rockford", "Garry") cannot be used here: these are the
// game's, spelled and cased exactly as it prints them.
const GAME_AIRPORT_NAMES = {
  IBAR: "Barra",
  IBLT: "Boltic Airfield",
  IBRD: "Bird Island Airfield",
  IBTH: "Saint Barth\u00e9lemy",
  IDCS: "Saba",
  IGAR: "Airbase Garry",
  IHEN: "Hentsridge Airfield",
  IIAB: "McConnell AFB",
  IJAF: "Al Najaf",
  IKFL: "Keflavik",
  ILAR: "Larnaca",
  ILKL: "Lukla",
  IMLR: "Mellor",
  IPAP: "Paphos",
  IPPH: "Perth",
  IRFD: "Greater Rockford",
  ISAU: "Sauthemptona",
  ISCM: "RAF Scampton",
  ISKP: "Skopelos",
  ITEY: "Pingeyri",
  ITKO: "Tokyo",
  ITRC: "Training Centre",
  IZOL: "Izolirani",
};

/** The game's own name for a field, or its ICAO when there is none. */
// The fields in the order pilots actually fly them, busiest first: the strip
// and the plan's menus are read by a thumb, and an alphabet puts Greater
// Rockford six scrolls from the end of the list.
const AIRPORT_PRIORITY = [
  "IRFD", "IPPH", "IZOL", "ITKO", "IBRD", "ILAR", "IIAB", "IKFL", "ITEY", "IPAP",
  "ISAU", "IMLR", "IBTH", "IDCS", "ITRC", "ILKL", "IJAF", "IGAR", "ISCM", "IHEN",
  "ISKP", "IBLT", "IBAR",
];
const AIRPORT_RANK = new Map(AIRPORT_PRIORITY.map((icao, index) => [icao, index]));

/** The busiest first, and a field this build has not learned yet last, A-Z. */
export function airportOrder(a, b) {
  const rankA = AIRPORT_RANK.has(a) ? AIRPORT_RANK.get(a) : Infinity;
  const rankB = AIRPORT_RANK.has(b) ? AIRPORT_RANK.get(b) : Infinity;
  if (rankA !== rankB) return rankA - rankB;
  return String(a).localeCompare(String(b));
}

function gameAirportName(icao) {
  const code = String(icao || "").toUpperCase();
  if (!code) return "";
  return GAME_AIRPORT_NAMES[code] || code;
}

/** The digits of the game's callsign: SWA4944 files as 4944. */
function ingameNumber(value) {
  const text = String(value || "").trim();
  const digits = text.replace(/\D/g, "");
  // A callsign that is all letters is left as typed rather than sent blank.
  return digits || text;
}
// Set by the bin, cleared by the pilot's next keystroke: a sheet that was just
// emptied must not fill itself back in from the seat.
let fillLocked = false;

// Filed: the sheet is a strip until EDIT brings the form back. The moment of
// filing is what the strip times the flight from when the server has no route
// of its own yet.
let filedHere = false;
// The route the pilot has already been warned about: the first click names a
// fix with no position, the second files the route as typed.
let warnedRoute = "";
let filedAt = 0;
// WHICH FILING HAS ARRIVED. Arrival is a phase of one flight, not a
// number that can drift back above zero on the next tick: the strip
// keeps saying ARRIVED for this plan until another one is filed.
let arrivedPlan = "";
// The minute the arrival latched, so the ETA stays at the touchdown time after
// the flight is marked ARRIVED instead of drifting with the wall clock.
let arrival = { key: "", atMin: null };
// IFR arrival: wheels on the ground near the filed destination, then slowing
// through 40 kt. A parked aircraft at the wrong field is not an arrival.
const IFR_ARRIVAL_NM = 1.0;
const IFR_ARRIVAL_GS = 40;
// A local VFR flight starts and ends at the same field, so zero miles left is
// true at the gate before it has even moved. The strip waits for the aircraft
// to leave the ground and then stand still on it, the same ten seconds the
// logbook waits for.
let vfrLocal = { key: "", airborne: false, stoppedAt: 0, arrived: false };
// IFR arrival needs the same proof of flight: the aircraft must have been off
// the ground at least once. A plan filed from a field back to the same field
// used to read as ARRIVED at the gate before the takeoff roll.
let ifrAirborne = { key: "", seen: false };
const VFR_STOP_FIELD_NM = 6;
const VFR_STOP_HOLD_MS = 10000;

// The ways a route can be filed. IFR and VFR each have their own four modes:
// a VFR flight is a circuit or a free flight, not an IFR routed flight.
const ROUTE_MODES_IFR = [
  { value: "vect", label: "Vectors" },
  { value: "direct", label: "Direct" },
  { value: "advanced", label: "Advanced" },
  { value: "skyart", label: "Skyart" },
  { value: "custom", label: "Custom" },
];
const ROUTE_MODES_VFR = [
  { value: "left", label: "Left Hand Circuits" },
  { value: "right", label: "Right Hand Circuits" },
  { value: "free", label: "Free Flying" },
  { value: "skyart", label: "Skyart" },
  { value: "custom", label: "Custom" },
];
const ROUTE_MODES = [...ROUTE_MODES_IFR, ...ROUTE_MODES_VFR];
const ROUTE_MODE_VALUES = new Set(ROUTE_MODES.map((mode) => mode.value));
const FIXED_ROUTES = {
  vect: "RDR VECT",
  direct: "GPS DIRECT",
  left: "LEFT HAND CIRCUITS",
  right: "RIGHT HAND CIRCUITS",
  free: "FREE FLYING",
};

/** The four route modes the current rules allow. */
function routeModesFor(vfr) {
  return vfr ? ROUTE_MODES_VFR : ROUTE_MODES_IFR;
}

/** Literal route text for a mode that files one fixed phrase, or "". */
function fixedRoute(mode) {
  return FIXED_ROUTES[mode] || "";
}

// The pieces an advanced route is programmed from. A route is an ordered list
// of these items; each one either names a thing (a fix, a VOR/DME, an airway or
// a procedure with an optional transition) or is a leg of its own (radar
// vectors). GPS direct is its own route mode and cannot be mixed into a plan.
const PLAN_TYPES = [
  { value: "wpt", label: "Waypoint" },
  { value: "vor", label: "VOR/DME/TACAN/VORTAC" },
  { value: "awy", label: "Airway" },
  { value: "sid", label: "SID" },
  { value: "star", label: "STAR" },
  { value: "vect", label: "Vectors" },
];
const PLAN_KIND_VALUES = new Set(PLAN_TYPES.map((type) => type.value));
const PLAN_KIND_LABELS = Object.fromEntries(PLAN_TYPES.map((type) => [type.value, type.label]));

// Tokens that carry no position, copied from server/navroute.py so a route the
// tablet accepts is a route the server can draw.
const SKIP = new Set([
  "DCT",
  "DIRECT",
  "N/A",
  "NA",
  "IFR",
  "VFR",
  "SID",
  "STAR",
  "ILS",
  "RWY",
  "RUNWAY",
  "RDR",
  "VECT",
  "GPS",
]);
const RUNWAY = /^(?:RWY|RUNWAY|ILS|LOC|LDA|GLS|RNAV|RNP|VOR|NDB)?(\d{2})([LRC]?)$/;
// An airway's designator: a letter or two and a number, "T18" or "T1N". An
// airway carries the fixes inside it, so it names no position of its own.
const AIRWAY = /^[A-Z]{1,2}\d{1,3}[A-Z]?$/;
// A fix this world's table has no position for. The airway charts may name
// such a point, so the shape is what is checked: three to seven letters and up
// to two digits, "EZYDB" or "FD083".
const FIXLIKE = /^[A-Z]{3,7}\d{0,2}$/;
// The kinds of approach the chart library publishes. The title names the aid
// first - "ILS OR LOC RWY 9L", "RNAV (RNP) RWY 29", "LDA Z RWY 29" - and the
// two versions of one aid (LDA Z and LDA Y) are the same kind, because a pilot
// picks the aid and briefs both charts of it.
const APPROACH_KINDS = ["ILS", "RNAV", "LDA", "VOR", "GLS", "VISUAL"];

/** The aid a plate flies: ILS, RNAV, LDA, VOR, GLS or VISUAL. */
function approachKind(title) {
  const raw = String(title || "").toUpperCase();
  if (/VISUAL/.test(raw)) return "VISUAL";
  if (/RNAV/.test(raw)) return "RNAV";
  if (/LDA/.test(raw)) return "LDA";
  if (/\bILS\b/.test(raw) || /\bLOC\b/.test(raw)) return "ILS";
  if (/\bGLS\b/.test(raw)) return "GLS";
  if (/\bVOR\b/.test(raw) || /\bNDB\b/.test(raw)) return "VOR";
  return "";
}

/** Runway designators a plate title names: "RWY 7L/C/R" is 7L, 7C and 7R. */
function plateRunways(title) {
  const flat = String(title || "").toUpperCase().replace(/\s+/g, " ");
  const found = new Set();
  for (const match of flat.matchAll(/RWYS? (\d{1,2}[LRC]?(?:\/[A-Z0-9]+)*)/g)) {
    let number = "";
    for (const part of match[1].split("/")) {
      const digits = part.match(/^\d{1,2}/);
      if (digits) number = String(Number(digits[0]));
      const suffix = part.replace(/^\d{1,2}/, "");
      if (number) found.add(`${number}${suffix}`);
    }
  }
  return found;
}

/** Whether a plate is for this runway end, or names no runway at all. */
function plateForRunway(plate, designator) {
  const match = /^(\d{1,2})([LRC]?)$/.exec(String(designator || "").toUpperCase());
  if (!match) return true;
  const number = Number(match[1]);
  if (number < 1 || number > 36) return true;
  const named = plateRunways(plate.title);
  return !named.size || named.has(`${number}${match[2] || ""}`);
}

// GLS is a modern-field landing system: only fields with a long paved runway
// have it (IRFD and IIAB do; IBTH and IDCS do not).
const GLS_MIN_RUNWAY_M = 1000;

function modernField(meta, icao) {
  const code = String(icao || "").toUpperCase();
  const airport = (meta?.airports || []).find((item) => item.icao === code);
  for (const runway of airport?.runways || []) {
    if (/grass/i.test(String(runway.surface || ""))) continue;
    const metres = /([\d,]+)\s*m\b/i.exec(String(runway.length || ""));
    if (metres && Number(metres[1].replace(/,/g, "")) >= GLS_MIN_RUNWAY_M) return true;
  }
  return false;
}

/**
 * The approach aids for the arrival, with only the charts the field publishes
 * active. The full set stays visible so the pilot can see what is missing; an
 * aid with no chart is greyed out. VISUAL is always available - a pilot can
 * land by eye with no chart - and GLS belongs only to modern fields. With an
 * arrival runway chosen, an aid also needs a chart for that runway.
 */
function approachOptions(meta, icao, runway = "") {
  const code = String(icao || "").toUpperCase();
  const end = String(runway || "").trim().toUpperCase();
  const found = new Set();
  const forEnd = new Set();
  for (const plate of meta?.plates || []) {
    if (plate.category !== "APP" || plate.icao !== code) continue;
    // A user guide or notes page is not an approach that can be flown.
    if (/\b(GUIDE|NOTES|MINIMUMS)\b/i.test(String(plate.title || ""))) continue;
    const kind = approachKind(plate.title);
    if (!kind) continue;
    found.add(kind);
    if (!end || plateForRunway(plate, end)) forEnd.add(kind);
  }
  const seen = end ? forEnd : found;
  const gls = modernField(meta, code) && (!found.has("GLS") || !end || forEnd.has("GLS"));
  return [
    { value: "", label: "ANY", available: true },
    ...APPROACH_KINDS.map((kind) => ({
      value: kind,
      label: kind,
      available:
        kind === "VISUAL" ? true : kind === "GLS" ? gls : seen.has(kind),
    })),
  ];
}

/**
 * The approach plates that cover an arrival: the airport's charts for the
 * chosen aids and runway. A visual plate is offered only when VISUAL is picked,
 * and a GLS plate only at a modern field.
 */
export function approachCharts(meta, icao, runway = "", aids = new Set()) {
  const code = String(icao || "").toUpperCase();
  const end = String(runway || "").trim().toUpperCase();
  const chosen =
    aids instanceof Set
      ? aids
      : Array.isArray(aids)
        ? new Set(aids.map((aid) => String(aid).toUpperCase()).filter((aid) => APPROACH_KINDS.includes(aid)))
        : approachSelection(aids);
  const rows = [];
  for (const plate of meta?.plates || []) {
    if (plate.category !== "APP" || plate.icao !== code) continue;
    if (/\b(GUIDE|NOTES|MINIMUMS)\b/i.test(String(plate.title || ""))) continue;
    const kind = approachKind(plate.title);
    if (!kind) continue;
    if (kind === "VISUAL" && !chosen.has("VISUAL")) continue;
    if (kind === "GLS" && !modernField(meta, code)) continue;
    if (chosen.size && !chosen.has(kind)) continue;
    if (end && !plateForRunway(plate, end)) continue;
    rows.push(plate);
  }
  rows.sort(
    (a, b) => String(a.id).localeCompare(String(b.id)) || String(a.title).localeCompare(String(b.title))
  );
  return rows;
}

/** The one plate the map draws: the picked file, or the only candidate. */
export function chosenApproachPlate(meta, icao, runway = "", aids = new Set(), file = "") {
  const charts = approachCharts(meta, icao, runway, aids);
  const wanted = String(file || "");
  const hit = charts.find((plate) => plate.file === wanted);
  if (hit) return hit;
  return charts.length === 1 ? charts[0] : null;
}

/** The approach aids chosen on the sheet: one, several, or none for ANY. */
function approachSelection(value) {
  const chosen = new Set();
  for (const raw of String(value || "").toUpperCase().split(/[,\s]+/)) {
    if (APPROACH_KINDS.includes(raw)) chosen.add(raw);
  }
  return chosen;
}

function approachValue(selected) {
  return APPROACH_KINDS.filter((kind) => selected.has(kind)).join(",");
}

/** Draw the arrival's checkboxes, keeping the boxes already on the sheet. */
function setApproachOptions(container, options, selected) {
  const signature = options
    .map(
      (option) =>
        `${option.value}:${option.label}:${option.available === false ? 0 : 1}`
    )
    .join("|");
  if (container.dataset.signature !== signature) {
    container.dataset.signature = signature;
    container.replaceChildren(
      ...options.map((option) => {
        const id = `fpDraftAppr-${option.value || "any"}`;
        const unavailable = option.available === false;
        const box = el("input", {
          type: "checkbox",
          id,
          value: option.value,
          "data-approach": option.value,
          disabled: unavailable ? true : null,
          "aria-disabled": unavailable ? "true" : null,
        });
        return el(
          "label",
          {
            class: unavailable ? "efb-approach-opt is-off" : "efb-approach-opt",
            for: id,
            "aria-disabled": unavailable ? "true" : null,
          },
          [box, el("span", { text: option.label })]
        );
      })
    );
  }
  for (const box of container.querySelectorAll("input[data-approach]")) {
    const value = box.dataset.approach;
    box.checked =
      !box.disabled && (value === "" ? selected.size === 0 : selected.has(value));
    box.closest(".efb-approach-opt")?.classList.toggle("is-on", box.checked);
  }
}

/** The plan being built: one sheet for the session, never a saved file. */
export const Draft = readDraft();

/** Whether the Plan sheet has a filed plan on show (its filed card is up). */
export function planFiled() {
  return filedHere;
}

/** Whether the sheet is filing VFR: one airport, no approach and no level FL. */
function isVfr() {
  return String(Draft.rules || "").toUpperCase() === "VFR";
}

/** The arrival the sheet files: a VFR flight lands at the field it leaves. */
function planArrival() {
  return isVfr() ? Draft.dep : Draft.arr;
}

// The sheet lives on the server: the bag is opened by two shells - the deck's
// overlay and Meridian 24's own window - each in its own webview profile, so a
// draft kept in one window's storage belonged to whichever window typed it.
// The server also writes it to disk, so closing the window or the app does not
// lose the plan.
let draftLoaded = false;
let draftLoading = false;
let draftTimer = 0;
let latestDraftCtx = null;

/** The tablet's latest feed context, for the leave check when the bag is closed. */
export function noteDraftContext(ctx) {
  if (ctx) latestDraftCtx = ctx;
}

function pushDraft() {
  clearTimeout(draftTimer);
  if (!draftLoaded) return;
  // keepalive so the last keystrokes still land when the window is closing.
  fetch("/api/draft", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ draft: Draft }),
    keepalive: true,
  }).catch(() => {});
}

export function saveDraft() {
  if (!draftLoaded) return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(pushDraft, 200);
}

/** The sheet the last window left, unless this one already has a newer one. */
export async function loadDraft() {
  if (draftLoaded || draftLoading) return;
  draftLoading = true;
  try {
    const data = await api("/api/draft");
    const saved = data && data.draft;
    if (saved && typeof saved === "object" && !Array.isArray(saved) && Object.keys(saved).length) {
      Object.assign(Draft, saved);
    }
  } catch {
    /* server away: the sheet is whatever this window holds */
  }
  draftLoading = false;
  // The ETD belongs to this visit: stamp it now, not from the saved sheet.
  const openedAt = new Date();
  Draft.etd = `${String(openedAt.getUTCHours()).padStart(2, "0")}${String(openedAt.getUTCMinutes()).padStart(2, "0")}`;
  draftLoaded = true;
  if (view && view.ctx) sync(view.ctx);
  pushDraft();
}

// Leaving after the filed flight has arrived clears the finished plan from
// memory and from the server, so the next visit starts with a blank sheet.
function leaveDraft() {
  clearTimeout(draftTimer);
  if (!draftLoaded) return;
  if (finishArrivedDraft()) return;
  pushDraft();
}

window.addEventListener("pagehide", leaveDraft);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") leaveDraft();
});
// Not at import time: the tablet calls loadDraft() once it is mounted and can
// write the answer into the sheet.

function readDraft() {
  const base = {
    callsign: "",
    dep: "",
    arr: "",
    depRwy: "",
    arrRwy: "",
    // The arrival's approach aid - ILS, RNAV, LDA and so on - chosen from that
    // field's own charts. The pack is this aid's plates, both versions of it
    // when the library publishes two. Blank means every approach.
    appr: "",
    // The one approach chart the map draws: the plate file picked when several
    // charts cover the arrival runway, or the only one when there is just one.
    apprPlate: "",
    route: "",
    level: DEFAULT_LEVEL,
    etd: "",
    rules: "IFR",
    // Wake turbulence category: LIGHT at or below 7,000 kg, MEDIUM at or below
    // 136,000 kg, HEAVY above that, and SUPER for the A380. Filled from the
    // aircraft type's MTOW; the pilot can change it.
    wake: "",
    // What /createflightplan asks for: a custom callsign, the type flown, the
    // game's own callsign, and optionally the pilot's in-game name.
    aircraft: "",
    ingame: "",
    ingameName: "",
    // The pilot's own note on the plan. Optional, and left out of the command
    // when it is blank rather than sent as an empty remark.
    remarks: "",
    // /RMK is off until the pilot ticks its option pill; an older draft with
    // remarks text but no rmk flag opens with the box ticked.
    rmk: false,
    // The ATC pronunciation suffix, on by default: the word after /RTF comes
    // from the callsign's airline.
    rtf: true,
    rtfText: "",
    // How the route is being built: radar vectors, a direct GPS leg, the
    // advanced ordered planner, or free text.
    routeMode: "custom",
    // The advanced route's programmed items, in flight order. Each item is a
    // plain string so the server's short scalar draft can keep the list.
    plan: [],
    // Legacy procedure fields: read only when an older draft is opened, then
    // moved into the advanced plan.
    sid: "",
    sidTrans: "",
    star: "",
    starTrans: "",
    via: "",
  };
  return base;
}

// --------------------------------------------------------------- geometry
const nm = (a, b) => Math.hypot(b.x - a.x, b.y - a.y) / STUDS_PER_NM;
const track = (a, b) => (Math.atan2(b.x - a.x, -(b.y - a.y)) * 180) / Math.PI;

function airportPoint(airport) {
  return {
    id: airport.icao,
    kind: "apt",
    x: Number(airport.x),
    y: Number(airport.y),
  };
}

function fixPoint(fix) {
  return { id: fix.id, kind: "fix", x: Number(fix.x), y: Number(fix.y) };
}

function tokenList(route) {
  return String(route || "")
    .toUpperCase()
    .replace(/[,;./-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * The procedure name behind a plate title: "ASTRO 1 RNAV DEPARTURE" is ASTRO1.
 *
 * The plates are the only procedure source the app ships, and their titles
 * carry the name and number with the word DEPARTURE or ARRIVAL. A title
 * without either is not a procedure ("TAKEOFF OBSTACLE NOTES" sits under SID
 * in the index), so it is left out rather than turned into a fake name.
 */
function procedureName(title) {
  const raw = String(title || "").toUpperCase();
  if (!/\b(DEPARTURE|ARRIVAL)\b/.test(raw)) return "";
  const words = raw
    .replace(/\b(RNAV|RNP|SID|STAR|DEPARTURE|ARRIVAL)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return words.split(" ").join("").replace(/[^A-Z0-9]/g, "");
}

/** Upper-case a text box in place, keeping the caret where it was. */
function upperBox(node) {
  const text = node.value.toUpperCase();
  if (node.value === text) return text;
  const start = node.selectionStart;
  const end = node.selectionEnd;
  node.value = text;
  if (typeof start === "number" && typeof node.setSelectionRange === "function") {
    try {
      node.setSelectionRange(start, end);
    } catch {
      /* an input type that has no text selection */
    }
  }
  return text;
}

/** A value as a route token: capitals, letters and digits only. */
function cleanPlanValue(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** One programmed item as a short string the draft can keep. */
function encodePlanItem(item) {
  const kind = String(item?.kind || "").toLowerCase();
  if (kind === "vect") return kind;
  if (!PLAN_KIND_VALUES.has(kind)) return "";
  const value = cleanPlanValue(item?.value);
  if (!value) return "";
  const trans = kind === "sid" || kind === "star" ? cleanPlanValue(item?.trans) : "";
  return trans ? `${kind}:${value}|${trans}` : `${kind}:${value}`;
}

/** One programmed item from its stored string, or null when it is not one. */
function decodePlanItem(raw) {
  if (raw && typeof raw === "object") return encodePlanItem(raw) ? raw : null;
  const text = String(raw ?? "").trim().toLowerCase();
  if (text === "vect") return { kind: text, value: "", trans: "" };
  const match = /^([a-z]+):([^|]+)(?:\|(.+))?$/.exec(text);
  if (!match) return null;
  const kind = match[1];
  if (!PLAN_KIND_VALUES.has(kind) || kind === "vect") return null;
  const value = cleanPlanValue(match[2]);
  if (!value) return null;
  const trans = kind === "sid" || kind === "star" ? cleanPlanValue(match[3]) : "";
  return { kind, value, trans };
}

/** The list of item strings the sheet works with, whatever the draft held. */
function normalizePlan(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string" && value.trim()
      ? value.split(/[;\n]+/)
      : [];
  const out = [];
  for (const raw of list) {
    const item = typeof raw === "string" ? decodePlanItem(raw) : raw;
    const encoded = encodePlanItem(item);
    if (encoded) out.push(encoded);
  }
  return out;
}

/** The advanced route as ordered item objects. */
function planItems(value = Draft.plan) {
  return normalizePlan(value).map(decodePlanItem).filter(Boolean);
}

/**
 * An item's contribution to the filed route string, in order.
 *
 * ATC24 files a SID as its name then its last fix ("ONDER1 PROBE") and a STAR
 * as its first fix then its name ("MLR MLR1"). There is no dot between them.
 */
function planItemTokens(item) {
  if (item.kind === "vect") return ["RDR", "VECT"];
  if (item.kind === "sid") return item.trans ? [item.value, item.trans] : [item.value];
  if (item.kind === "star") return item.trans ? [item.trans, item.value] : [item.value];
  return [item.value];
}

/** Whether an item begins at a fix the next item can be joined to directly. */
function planStartsAtPoint(item) {
  return item.kind === "wpt" || item.kind === "vor" || item.kind === "star";
}

/** Whether an item ends at a fix the next item can be joined to directly. */
function planEndsAtPoint(item) {
  return item.kind === "wpt" || item.kind === "vor" || item.kind === "sid" || item.kind === "star";
}

/**
 * The route text an advanced plan files: every item, in the order programmed.
 * Two fixes joined without an airway get DCT between them, as ATC24 asks.
 */
function composeAdvancedRoute() {
  const tokens = [];
  let previous = null;
  for (const item of planItems()) {
    const part = planItemTokens(item);
    if (!part.length) continue;
    if (previous && planEndsAtPoint(previous) && planStartsAtPoint(item)) {
      const last = tokens[tokens.length - 1];
      if (last !== part[0]) tokens.push("DCT");
    }
    for (const token of part) {
      if (tokens[tokens.length - 1] !== token) tokens.push(token);
    }
    previous = item;
  }
  return tokens.join(" ") || "DCT";
}

/** A fix is a VOR or DME when the table files it in the VOR group. */
function fixIsVor(fix) {
  const group = String(fix?.group || "").toLowerCase();
  const type = String(fix?.type || "").toLowerCase();
  return group === "vor" || /vor|vortac|vordme|tacan|dme/.test(type);
}

/** A fix is a TACAN-only station when the table files it as one. */
function fixIsTacan(fix) {
  return /tacan/i.test(String(fix?.type || ""));
}

/** Older SID/STAR/waypoint drafts become an advanced plan once. */
function planFromLegacy(ctx, rawMode = "") {
  const table = indexes(ctx?.meta, ctx?.fixes || []);
  const legacyWaypoint = rawMode === "waypoint";
  const items = [];
  const add = (item) => {
    const encoded = encodePlanItem(item);
    if (encoded) items.push(encoded);
  };
  if (!legacyWaypoint && Draft.sid) add({ kind: "sid", value: Draft.sid, trans: Draft.sidTrans });
  for (const token of tokenList(legacyWaypoint ? Draft.route : Draft.via)) {
    if (SKIP.has(token)) continue;
    const hit = classify(token, table);
    const fix = table.byFix.get(token) || table.byFix.get(token.replace(/\d$/, ""));
    const kind = hit.kind === "airway" ? "awy" : fixIsVor(fix) ? "vor" : "wpt";
    add({ kind, value: token });
  }
  if (!legacyWaypoint && Draft.star) add({ kind: "star", value: Draft.star, trans: Draft.starTrans });
  return items;
}

/** Remove programmed procedure items that belonged to a field that changed. */
function dropPlanKinds(kinds) {
  const drop = new Set(kinds);
  const current = normalizePlan(Draft.plan);
  const next = current.filter((raw) => {
    const item = decodePlanItem(raw);
    return item && !drop.has(item.kind);
  });
  if (next.length !== current.length) {
    Draft.plan = next;
    if (Draft.routeMode === "advanced") Draft.route = composeAdvancedRoute();
  }
}

function procedureNames(meta, icao, category) {
  const code = String(icao || "").toUpperCase();
  const names = new Set();
  for (const plate of meta?.plates || []) {
    if (plate.category !== category || plate.icao !== code) continue;
    const name = procedureName(plate.title);
    if (name) names.add(name);
  }
  return [...names].sort();
}

function indexes(meta, fixes) {
  const airports = new Map();
  for (const airport of meta?.airports || []) {
    if (Number.isFinite(airport.x) && Number.isFinite(airport.y)) airports.set(airport.icao, airport);
  }
  // Every identifier the fix answers to, so a typed AMORRD lands on MORRD's
  // position: the EFB offers both, and the server resolves both.
  const byFix = new Map();
  for (const fix of fixes || []) {
    byFix.set(fix.id, fix);
    for (const alias of fix.alias || []) byFix.set(alias, fix);
  }
  const procedures = new Set(
    (meta?.plates || [])
      .filter((plate) => plate.category === "SID" || plate.category === "STAR")
      .map((plate) => procedureName(plate.title))
      .filter(Boolean)
  );
  // The airway chains from the enroute chart, keyed by designator.
  const airways = new Map();
  for (const airway of meta?.airways || []) {
    const id = String(airway?.id || "").toUpperCase();
    const paths = (airway?.paths || [])
      .map((path) => (path || []).map((name) => String(name).toUpperCase()).filter(Boolean))
      .filter((path) => path.length);
    if (id && paths.length) airways.set(id, paths);
  }
  return { airports, byFix, procedures, airways };
}

/** The fixes an airway token stands for, in the direction of travel. */
function airwayChain(table, name, before = "", after = "") {
  const paths = table.airways?.get(String(name || "").toUpperCase()) || [];
  if (!paths.length) return [];
  const start = String(before || "").toUpperCase();
  const end = String(after || "").toUpperCase();
  const path =
    paths.find((item) => item.includes(start) && item.includes(end)) ||
    paths.find((item) => item.includes(start)) ||
    paths.find((item) => item.includes(end)) ||
    paths[0];
  const at = path.indexOf(start);
  if (at >= 0) {
    if (end && end !== start && path.includes(end)) {
      const stop = path.indexOf(end);
      return stop > at ? path.slice(at, stop + 1) : path.slice(stop, at + 1).reverse();
    }
    return at >= path.length - 1 ? path.slice().reverse() : path.slice(at);
  }
  const stop = path.indexOf(end);
  if (stop >= 0) return path.slice(0, stop + 1);
  return path.slice();
}

/** The fix table's own id for a route name, with a trailing procedure digit allowed. */
function fixIdFor(table, name) {
  const token = String(name || "").toUpperCase();
  if (!token) return "";
  const fix =
    table.byFix.get(token) ||
    (token.length > 3 && /\d$/.test(token) ? table.byFix.get(token.slice(0, -1)) : null);
  return fix ? fix.id : "";
}

/** Where a programmed plan stands: its last fix, and an airway still waiting for its exit fix. */
function planState(items, table) {
  let fix = "";
  let entry = "";
  let airway = "";
  for (const item of items) {
    if (item.kind === "sid" || item.kind === "star" || item.kind === "wpt" || item.kind === "vor") {
      airway = "";
      entry = "";
      fix = fixIdFor(table, item.value);
    } else if (item.kind === "awy") {
      airway = item.value;
      entry = fix;
      fix = "";
    }
  }
  return { fix, entry, airway };
}

/** The fixes a pilot can reach after entering an airway at one of its fixes. */
function airwayChoices(table, name, entry) {
  const paths = table.airways.get(String(name || "").toUpperCase()) || [];
  const at = String(entry || "").toUpperCase();
  const from = paths.filter((path) => !at || path.includes(at));
  const out = [];
  for (const path of from.length ? from : paths) {
    const stop = at ? path.indexOf(at) : -1;
    const order =
      stop > 0 ? [...path.slice(stop), ...path.slice(0, stop).reverse()] : path.slice();
    for (const node of order) {
      const id = fixIdFor(table, node);
      if (!id || id === at || out.includes(id)) continue;
      out.push(id);
    }
  }
  return out;
}

/** Airways with a path through the given fix. */
function airwaysThrough(table, entry) {
  const at = String(entry || "").toUpperCase();
  if (!at) return [];
  const ids = [];
  for (const [id, paths] of table.airways) {
    if (paths.some((path) => path.includes(at))) ids.push(id);
  }
  return ids.sort();
}

/**
 * What the composer offers for one item type, from where the plan stands:
 * only SID/STAR plates for the chosen field, only airways through the last
 * fix, and after an airway only fixes on that airway.
 */
function planOptions(ctx, type, items = planItems(Draft.plan)) {
  const table = indexes(ctx?.meta, ctx?.fixes || []);
  const state = planState(items, table);
  const allFixes = (ctx?.fixes || []).slice().sort((a, b) => a.id.localeCompare(b.id));
  if (type === "sid") {
    if (!Draft.dep) return { table, state, options: [], empty: "Pick a departure first" };
    const options = procedureNames(ctx?.meta, Draft.dep, "SID");
    return { table, state, options, empty: options.length ? "" : `No SID plates for ${Draft.dep}` };
  }
  if (type === "star") {
    if (!Draft.arr) return { table, state, options: [], empty: "Pick an arrival first" };
    const options = procedureNames(ctx?.meta, Draft.arr, "STAR");
    return { table, state, options, empty: options.length ? "" : `No STAR plates for ${Draft.arr}` };
  }
  if (type === "awy") {
    if (state.airway) {
      return { table, state, options: [], empty: `Add a waypoint after ${state.airway} first` };
    }
    if (!state.fix) return { table, state, options: [], empty: "Add a waypoint before an airway" };
    const options = airwaysThrough(table, state.fix);
    return {
      table,
      state,
      options,
      empty: options.length ? "" : `No airway passes ${state.fix}`,
    };
  }
  if (type === "wpt" || type === "vor") {
    // Any fix in the table: a fix on the open airway leaves it, and any other
    // fix goes direct from the entry fix instead of following the airway.
    let pool = allFixes;
    if (type === "vor") pool = pool.filter(fixIsVor);
    const options = pool.map((fix) => fix.id);
    const empty = type === "vor" && !options.length ? "No VOR/DME/TACAN/VORTAC stations on file" : "";
    return { table, state, options, empty };
  }
  return { table, state, options: [], empty: "" };
}

/** Every reason the programmed plan does not make a sensible route, in order. */
function planProblems(ctx, items = planItems(Draft.plan), { open = false } = {}) {
  const table = indexes(ctx?.meta, ctx?.fixes || []);
  const problems = [];
  const add = (index, message) => problems.push({ index, message });
  const sids = [];
  const stars = [];
  items.forEach((item, index) => {
    if (item.kind === "sid") sids.push(index);
    if (item.kind === "star") stars.push(index);
  });
  if (sids.length > 1) add(sids[1], "Only one SID is allowed");
  for (const index of sids) {
    const item = items[index];
    if (index !== 0) add(index, "SID must be the first item");
    if (!Draft.dep) add(index, `Pick a departure for SID ${item.value}`);
    else if (!procedureNames(ctx?.meta, Draft.dep, "SID").includes(item.value)) {
      add(index, `${item.value} is not a SID for ${Draft.dep}`);
    }
    if (item.trans && !fixIdFor(table, item.trans)) add(index, `Unknown transition ${item.trans}`);
  }
  if (stars.length > 1) add(stars[1], "Only one STAR is allowed");
  for (const index of stars) {
    const item = items[index];
    if (index !== items.length - 1) add(index, "STAR must be the last item");
    if (!Draft.arr) add(index, `Pick an arrival for STAR ${item.value}`);
    else if (!procedureNames(ctx?.meta, Draft.arr, "STAR").includes(item.value)) {
      add(index, `${item.value} is not a STAR for ${Draft.arr}`);
    }
    if (item.trans && !fixIdFor(table, item.trans)) add(index, `Unknown transition ${item.trans}`);
  }
  let fix = "";
  let entry = "";
  let airway = "";
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind === "wpt" || item.kind === "vor") {
      const id = fixIdFor(table, item.value);
      if (airway) {
        if (!id) add(index, `Unknown ${item.kind === "vor" ? "VOR/DME/TACAN/VORTAC" : "waypoint"} ${item.value}`);
        else if (!airwayChoices(table, airway, entry).includes(id)) {
          add(index, `${item.value} is not on airway ${airway} from ${entry}`);
        }
        airway = "";
      } else if (item.kind === "vor") {
        if (!id) add(index, `Unknown VOR/DME/TACAN/VORTAC ${item.value}`);
        else if (!fixIsVor(table.byFix.get(id))) add(index, `${item.value} is not a VOR/DME/TACAN/VORTAC`);
      } else if (!id && !table.airports.has(item.value)) {
        add(index, `Unknown waypoint ${item.value}`);
      }
      fix = id;
      entry = "";
    } else if (item.kind === "awy") {
      if (airway) {
        add(index, `Airway ${item.value} needs a waypoint after ${airway}`);
      } else if (!table.airways.has(item.value)) {
        add(index, `Unknown airway ${item.value}`);
      } else if (!fix) {
        add(index, `Airway ${item.value} needs a waypoint before it`);
      } else if (!table.airways.get(item.value).some((path) => path.includes(fix))) {
        add(index, `No airway ${item.value} passes ${fix}`);
      } else {
        airway = item.value;
        entry = fix;
      }
      fix = "";
    } else if (item.kind === "sid" || item.kind === "star") {
      if (airway) {
        add(index, `Airway ${airway} needs a waypoint after it`);
        airway = "";
      }
      fix = fixIdFor(table, item.value);
      entry = "";
    }
  }
  // A TACAN-only fix needs a TACAN receiver: military aircraft only.
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind !== "wpt" && item.kind !== "vor") continue;
    const id = fixIdFor(table, item.value);
    const fix = id ? table.byFix.get(id) : null;
    if (!fixIsTacan(fix)) continue;
    const message = tacanProblem(fix, Draft.aircraft);
    if (message) add(index, message);
  }
  // While the pilot is still building the plan, an airway at the end is a
  // step waiting for its exit waypoint, not an error. Filing checks it.
  if (airway && !open) add(items.length - 1, `Airway ${airway} needs a waypoint after it`);
  return problems;
}

/**
 * The items a new item is added to. When an airway is still open (entered from
 * a fix, no exit fix yet) and the new item is a fix off that airway, the pilot
 * is going direct instead: the unfollowed airway item is dropped, so the route
 * is the direct leg from the entry fix to the new one.
 */
function planWithDirect(items, added, table) {
  const state = planState(items, table);
  if (!state.airway || !added || (added.kind !== "wpt" && added.kind !== "vor")) {
    return { items, direct: "" };
  }
  const id = fixIdFor(table, added.value);
  if (id && airwayChoices(table, state.airway, state.entry).includes(id)) {
    return { items, direct: "" };
  }
  const next = items.slice();
  for (let index = next.length - 1; index >= 0; index -= 1) {
    if (next[index].kind === "awy") {
      next.splice(index, 1);
      break;
    }
  }
  return { items: next, direct: state.airway };
}

/**
 * What one token is. `skip` is the honest answer for an airway or a procedure:
 * it is part of the filed route, it just has no point in this world's table.
 */
function classify(token, { airports, byFix, procedures }) {
  const upper = String(token || "").toUpperCase();
  if (!upper) return { kind: "skip" };
  if (SKIP.has(upper)) return { kind: "skip" };
  const runway = RUNWAY.exec(upper);
  if (runway && 1 <= Number(runway[1]) && Number(runway[1]) <= 36) {
    return { kind: "rwy", id: `${String(Number(runway[1])).padStart(2, "0")}${runway[2]}` };
  }
  const fix = byFix.get(upper) || byFix.get(upper.replace(/\d$/, ""));
  if (fix) return { kind: "fix", point: fixPoint(fix) };
  const airport = airports.get(upper);
  if (airport) return { kind: "apt", point: airportPoint(airport) };
  // A SID or STAR name is a valid filed token even when its own geometry is
  // the transitions' waypoints rather than a single published position.
  if (procedures?.has(upper)) return { kind: "proc" };
  // An airway is filed by its designator and carries its own fixes: the route
  // names the turns, not every fix along the way.
  if (AIRWAY.test(upper)) return { kind: "airway" };
  // A fix with no position in this world. It is part of the filed route all
  // the same, so it is named as unplaced rather than as an error: the caller
  // decides whether the route can be filed as typed.
  if (FIXLIKE.test(upper)) return { kind: "unplaced" };
  return { kind: "bad" };
}

/** The chart fixes of the selected SID, up to and including its transition. */
function sidPathFor(draft, item, meta) {
  const icao = String(draft.dep || "").toUpperCase();
  const name = cleanPlanValue(item?.value);
  if (!icao || !name) return null;
  const routes = meta?.sidPaths?.[`${icao}/${name}`] || SID_PATHS[`${icao}/${name}`];
  if (!routes) return null;
  const trans = cleanPlanValue(item.trans).toUpperCase();
  return routes[trans] || routes[""] || null;
}

/** The chart fixes of the selected STAR, from its entry fix to its end. */
function starPathFor(draft, item, meta) {
  const icao = String(draft.arr || "").toUpperCase();
  const name = cleanPlanValue(item?.value);
  if (!icao || !name) return null;
  const routes = meta?.starPaths?.[`${icao}/${name}`] || STAR_PATHS[`${icao}/${name}`];
  if (!routes) return null;
  const trans = cleanPlanValue(item.trans).toUpperCase();
  return routes[trans] || routes[""] || null;
}

/**
 * The route as points: the field, the fixes that resolve, the field again.
 *
 * Departure and arrival bracket the route, exactly as the server brackets it,
 * and consecutive duplicates collapse so a route that names its own arrival
 * does not draw a zero-length leg at the end.
 */
export function planPath(draft = Draft, meta = null, fixes = []) {
  if (!meta) return [];
  // Custom is free text: it does not feed the dynamic navigation map or the
  // nav log. Unknown words are filed as typed and simply not drawn.
  if (draft.routeMode === "custom") return [];
  const table = indexes(meta, fixes);
  const points = [];
  const add = (point) => {
    if (!point) return;
    const last = points[points.length - 1];
    if (last && last.kind === point.kind && last.id === point.id) return;
    points.push(point);
  };
  const dep = table.airports.get(draft.dep);
  const arr = table.airports.get(draft.arr);
  if (dep) add(airportPoint(dep));
  let lastId = dep ? String(dep.icao) : "";
  // An advanced plan names a SID as its procedure and transition. Expand that
  // SID into the chart's own fixes so the map and the nav log follow them in
  // order instead of jumping straight from the field to the last fix.
  const sidItem =
    draft.routeMode === "advanced"
      ? planItems(draft.plan).find((item) => item.kind === "sid")
      : null;
  const sidFixes = sidItem ? sidPathFor(draft, sidItem, meta) : null;
  const sidToken = sidItem ? cleanPlanValue(sidItem.value).toUpperCase() : "";
  let sidUsed = false;
  // A STAR is the same idea in reverse: expand its procedure name into the
  // arrival fixes from the entry fix to the end of the charted route.
  const starItem =
    draft.routeMode === "advanced"
      ? planItems(draft.plan).find((item) => item.kind === "star")
      : null;
  const starFixes = starItem ? starPathFor(draft, starItem, meta) : null;
  const starToken = starItem ? cleanPlanValue(starItem.value).toUpperCase() : "";
  let starUsed = false;
  const tokens = tokenList(draft.route);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (starFixes && !starUsed && starToken && token === starToken) {
      starUsed = true;
      for (const name of starFixes) {
        const node = classify(name, table);
        if (node.kind === "fix" || node.kind === "apt") {
          add(node.point);
          lastId = String(node.point.id);
        }
      }
      continue;
    }
    if (sidFixes && !sidUsed && sidToken && token === sidToken) {
      sidUsed = true;
      for (const name of sidFixes) {
        const node = classify(name, table);
        if (node.kind === "fix" || node.kind === "apt") {
          add(node.point);
          lastId = String(node.point.id);
        }
      }
      continue;
    }
    const hit = classify(token, table);
    if (hit.kind === "airway" && table.airways.has(token)) {
      let after = "";
      for (const later of tokens.slice(index + 1)) {
        const next = classify(later, table);
        if (next.kind === "fix" || next.kind === "apt") {
          after = String(next.point.id);
          break;
        }
      }
      let chain = airwayChain(table, token, lastId, after);
      if (chain.length && chain[0] === lastId) chain = chain.slice(1);
      for (const name of chain) {
        const node = classify(name, table);
        if (node.kind === "fix" || node.kind === "apt") {
          add(node.point);
          lastId = String(node.point.id);
        }
      }
      continue;
    }
    if (hit.kind === "fix" || hit.kind === "apt") {
      add(hit.point);
      lastId = String(hit.point.id);
    }
  }
  if (arr) add(airportPoint(arr));
  return points;
}

/** Every leg of the route with its track, distance, time and ETA. */
function navLog(draft, meta, fixes) {
  const points = planPath(draft, meta, fixes);
  const tas = DEFAULT_TAS;
  // Miles a minute at that cruise, in the world's own miles: the leg times and
  // the total are the same division, so the column and the foot cannot disagree.
  const perMinute = (tas * NM_PER_KT_HOUR) / 60;
  const start = nowMinutes();
  const legs = [];
  let total = 0;
  points.forEach((point, index) => {
    if (!index) {
      legs.push({ ...point, dist: null, trk: null, ete: null, eta: start });
      return;
    }
    const previous = points[index - 1];
    const dist = nm(previous, point);
    total += dist;
    legs.push({
      ...point,
      dist,
      trk: (track(previous, point) + 360) % 360,
      ete: dist / perMinute,
      eta: start === null ? null : start + total / perMinute,
    });
  });
  return { points, legs, total, ete: total / perMinute, tas };
}

/** The clock as minutes past midnight UTC: where the nav log's ETAs start. */
function nowMinutes() {
  const now = new Date();
  return now.getUTCHours() * 60 + now.getUTCMinutes();
}

function clockLabel(minutes) {
  if (minutes === null || minutes === undefined) return "--:--";
  const wrapped = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
}

// ------------------------------------------------------------------- view
let view = null;
// The open bin menu, if any. One document listener closes it wherever the
// sheet is rebuilt, instead of adding a pair of listeners on every build.
let trashCloser = null;
document.addEventListener("click", (event) => {
  if (trashCloser) trashCloser(event);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && trashCloser) trashCloser(event);
});
// The aircraft options the box suggests, refreshed from each meta feed.
let aircraftOptions = [];
// The wake category last filled from the aircraft type: a pilot's own pick
// wins, but a different aircraft fills the category again.
let wakeAuto = "";

export function renderPlan(body, ctx) {
  if (!view || !body.contains(view.root)) build(body, ctx);
  // The page outlives a render: the fix table arrives after the first one, and
  // the plan's own fields are wired once, so the handlers read the newest feed
  // through this instead of the one they were built with.
  view.ctx = ctx;
  sync(ctx);
}

function build(body, ctx) {
  body.innerHTML = "";
  const root = el("div", { class: "efb-plan" });

  // --- the sheet -------------------------------------------------------
  const form = el("div", { class: "efb-plan-form" });

  const depSelect = selectField("dep");
  const depRwy = selectField("depRwy");
  const arrSelect = selectField("arr");
  const arrRwy = selectField("arrRwy");
  // The arrival's approach: one fixed row of aids, with only the arrival's
  // own charts active. A missing chart greys the aid out; the row stays.
  const arrAppr = el("div", {
    class: "efb-approach-list",
    id: "fpDraft-arrAppr",
    role: "group",
    "aria-label": "Arrival approach",
  });
  // When more than one chart covers the chosen runway (Perth 29 has LDA Z and
  // LDA Y), the pilot picks which chart the map draws before the approach is
  // plotted.
  const arrPlate = el("select", {
    id: "fpDraft-arrPlate",
    "aria-label": "Approach chart",
    title: "Pick the approach chart to draw",
  });
  // The wrapper around each airport box is kept so the sheet can hide the
  // arrival field in VFR mode and relabel the single one it leaves.
  const depField = field("Departure", depSelect);
  const depRwyField = field("Runway", depRwy);
  const arrField = field("Arrival", arrSelect);
  const arrRwyField = field("Runway", arrRwy);

  // The callsign the crew files with is their own label; the in-game callsign
  // is the one the controller will see on the scope, and only the feed knows
  // how the game spells it. The flight callsign stays a text box; the in-game
  // callsign is picked from the live list the tablet refreshes every second.
  const callsign = el("input", {
    id: "fpDraftCallsign",
    placeholder: "Callsign",
    autocomplete: "off",
    spellcheck: "false",
    autocapitalize: "characters",
  });
  const ingame = el("select", {
    id: "fpDraftIngame",
    "aria-label": "In-game callsign",
    title: "Pick the callsign the game shows for your aircraft",
  });
  const aircraftInput = el("input", {
    id: "fpDraftAircraft",
    placeholder: "AIRCRAFT ICAO CODE",
    autocomplete: "off",
    spellcheck: "false",
    role: "combobox",
    "aria-autocomplete": "list",
    "aria-expanded": "false",
    "aria-controls": "fpDraftAircraftList",
  });
  // The ICAO code suggestions are drawn in the page, not in the browser's
  // tiny datalist popup, so they match the tablet's type and size.
  const aircraftMenu = el("div", {
    id: "fpDraftAircraftList",
    class: "efb-aircraft-menu",
    role: "listbox",
    "aria-label": "Aircraft ICAO codes",
    hidden: true,
  });
  const aircraftBox = el("div", { class: "efb-aircraft-wrap" }, [aircraftInput, aircraftMenu]);
  // The level is typed, not picked: a pilot cleared to anything from 2,000 ft
  // to FL410 writes it the way the controller said it, and the sheet keeps it
  // for the OFP rather than handing it to a bot that files its own.
  const levelInput = el("input", {
    id: "fpDraftLevel",
    placeholder: "FL240",
    autocomplete: "off",
    spellcheck: "false",
  });
  const levelField = field("Flight level", levelInput);
  const ingameName = el("input", {
    id: "fpDraftIngameName",
    placeholder: "Optional",
    autocomplete: "off",
    spellcheck: "false",
  });
  const remarksInput = el("input", {
    id: "fpDraftRemarks",
    placeholder: "Optional",
    autocomplete: "off",
    spellcheck: "false",
    disabled: !rmkRequested(),
  });
  // The /RTF and /RMK suffixes are option pills like the approach aids. Each
  // has its own line and text box, both always on the sheet. An unticked option
  // greys its box and stops typing there, so the pilot can see what will not
  // be added before filing.
  const rtfTextInput = el("input", {
    id: "fpDraftRtfText",
    placeholder: autoRtf(Draft.callsign, Draft.ingame) || "Optional",
    autocomplete: "off",
    spellcheck: "false",
    disabled: !rtfRequested(),
  });
  const rtfBox = el("input", { id: "fpDraftRtf", type: "checkbox" });
  rtfBox.checked = rtfRequested();
  const rmkBox = el("input", { id: "fpDraftRmk", type: "checkbox" });
  rmkBox.checked = rmkRequested();
  const rtfToggle = el("label", { class: "efb-approach-opt", for: "fpDraftRtf" }, [
    rtfBox,
    el("span", { text: "RTF" }),
  ]);
  const rmkToggle = el("label", { class: "efb-approach-opt", for: "fpDraftRmk" }, [
    rmkBox,
    el("span", { text: "RMK" }),
  ]);
  const rtfToggleField = el("div", { class: "efb-field is-options-pills" }, [
    el("div", { class: "efb-approach-list efb-command-options", role: "group", "aria-label": "RTF option" }, [rtfToggle]),
  ]);
  const rmkToggleField = el("div", { class: "efb-field is-options-pills" }, [
    el("div", { class: "efb-approach-list efb-command-options", role: "group", "aria-label": "Remarks option" }, [rmkToggle]),
  ]);
  const rtfField = field("Pronunciation", rtfTextInput, "is-rtf-text");
  const remarksField = field("Remarks", remarksInput, "is-remarks");
  const rtfRow = el("div", { class: "efb-row is-option-row" }, [rtfToggleField, rtfField]);
  const rmkRow = el("div", { class: "efb-row is-option-row" }, [rmkToggleField, remarksField]);
  // There is no ETD box any more: the OFP's ETD is the time the sheet was
  // opened, stamped on this visit rather than frozen at the first one.
  const openedAt = new Date();
  Draft.etd = `${String(openedAt.getUTCHours()).padStart(2, "0")}${String(openedAt.getUTCMinutes()).padStart(2, "0")}`;
  saveDraft();
  const rules = el("select", { id: "fpDraftRules" }, [
    el("option", { value: "IFR", text: "IFR" }),
    el("option", { value: "VFR", text: "VFR" }),
  ]);
  const wake = el("select", {
    id: "fpDraftWake",
    title: "Wake category: Light at or below 7,000 kg, Medium at or below 136,000 kg, Heavy above 136,000 kg, Super for the A380",
  }, [
    el("option", { value: "LIGHT", text: "LIGHT" }),
    el("option", { value: "MEDIUM", text: "MEDIUM" }),
    el("option", { value: "HEAVY", text: "HEAVY" }),
    el("option", { value: "SUPER", text: "SUPER" }),
  ]);

  const routeInput = el("input", {
    id: "fpDraftRoute",
    class: "efb-route",
    placeholder: "DCT NOONU TALIS",
    autocomplete: "off",
    spellcheck: "false",
  });
  const aircraftList = el("datalist", { id: "fpDraftAircraft" });

  // --- the route -------------------------------------------------------
  // The command takes one route string, so the sheet builds that string from
  // one of six ways of flying it. Radar vectors and a GPS direct leg are not
  // fixes at all; a procedure is named, then its transition; advanced files
  // that procedure, the fixes and airways between, and the arrival procedure;
  // a waypoint route is an ordered list of the map's own fixes; custom is free
  // text.
  // Every mode stays on the sheet: on a tablet a route type is one tap, not
  // a menu that hides the other five options.
  const routeMode = el("div", {
    id: "fpDraftRouteMode",
    class: "efb-route-modes",
    role: "group",
    "aria-label": "Route type",
  });
  const routeLine = el("div", { class: "efb-route-line" }, [routeInput]);
  const routeNote = el("p", { class: "efb-route-warn efb-route-note", hidden: true });
  // --- the advanced planner -------------------------------------------
  // The route is programmed as an ordered list of items. The type keys say
  // what is being added, the value box names it, and ADD puts it at the end of
  // the list; every item can then be moved or removed in the list.
  const planKinds = el(
    "div",
    { class: "efb-plan-types", role: "group", "aria-label": "Route item type" },
    PLAN_TYPES.map((type) =>
      el("button", {
        class: "efb-plan-type",
        type: "button",
        "data-kind": type.value,
        text: type.label,
        title: `Add a ${type.label.toLowerCase()} to the route`,
      })
    )
  );
  const planValue = el("input", {
    id: "fpPlanValue",
    class: "efb-route",
    placeholder: "LOGAN",
    autocomplete: "off",
    spellcheck: "false",
    role: "combobox",
    "aria-autocomplete": "list",
    "aria-expanded": "false",
    "aria-controls": "fpPlanSuggest",
  });
  const planTrans = el("input", {
    id: "fpPlanTrans",
    class: "efb-route",
    placeholder: "TRANS",
    autocomplete: "off",
    spellcheck: "false",
  });
  const planAdd = el("button", {
    class: "efb-btn",
    type: "button",
    text: "Add",
    title: "Add this item to the route",
  });
  const planSuggest = el("div", {
    id: "fpPlanSuggest",
    class: "efb-aircraft-menu efb-plan-suggest",
    role: "listbox",
    "aria-label": "Route item suggestions",
    hidden: true,
  });
  const planValueField = field("Waypoint", planValue, "is-plan-value");
  planValueField.append(planSuggest);
  const planTransField = field("Transition", planTrans, "is-tight");
  const planComposer = el("div", { class: "efb-plan-composer" }, [
    planValueField,
    planTransField,
    planAdd,
  ]);
  const planList = el("ol", { class: "efb-plan-list", "aria-label": "Programmed route" });
  const planEmpty = el("p", {
    class: "efb-plan-empty",
    text: "No route items. Add a waypoint, VOR/DME/TACAN/VORTAC, airway, SID, STAR or vectors.",
  });
  const planPreview = el("code", { class: "efb-plan-preview" });
  const planPreviewRow = el("div", { class: "efb-plan-preview-row" }, [
    el("span", { text: "Route" }),
    planPreview,
  ]);
  // A fix this world has no position for still files, but it is named: a typo
  // in a fix that looks like one must not reach a plan without a word.
  const planWarn = el("p", { class: "efb-route-warn", hidden: true });
  const planNote = el("p", { class: "efb-route-warn efb-plan-note", hidden: true });
  const planBuilder = el("div", { class: "efb-plan-advanced", hidden: true }, [
    planKinds,
    planComposer,
    planNote,
    planList,
    planEmpty,
    planPreviewRow,
    planWarn,
  ]);
  // The arrival's approach aid sits under the two fields: the row is shown
  // for IFR and every aid without a chart is greyed out.
  const apprRow = el("div", { class: "efb-row is-appr", hidden: true }, [
    field("Arrival approach", arrAppr),
    field("Approach chart", arrPlate),
  ]);
  const waypointList = el("datalist", { id: "fpDraftWaypoints" });
  const vorList = el("datalist", { id: "fpDraftVors" });
  const airwayList = el("datalist", { id: "fpDraftAirways" });
  const sidList = el("datalist", { id: "fpDraftSids" });
  const starList = el("datalist", { id: "fpDraftStars" });

  const clearAllBtn = el("button", {
    type: "button",
    class: "efb-icon-btn",
    title: "Delete plan data",
    "aria-label": "Delete plan data",
    "aria-haspopup": "menu",
    "aria-expanded": "false",
  });
  // A bin, drawn rather than typed: it opens a small red menu for deleting
  // the whole sheet or only the route navigation.
  clearAllBtn.innerHTML =
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" ' +
    'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M3 4.6h10M6.4 4.6V3.1h3.2v1.5M4.5 4.6l.6 8.2h5.8l.6-8.2M6.8 7v3.6M9.2 7v3.6"/>' +
    "</svg>";
  const exportBtn = el("button", {
    type: "button",
    class: "efb-plan-tool",
    text: "Export",
    title: "Export the plan as a JSON file",
  });
  const importBtn = el("button", {
    type: "button",
    class: "efb-plan-tool",
    text: "Import",
    title: "Import a plan from a JSON file",
  });
  const importFile = el("input", {
    type: "file",
    accept: ".json,application/json",
    hidden: true,
  });
  const trashMenu = el("div", { class: "efb-trash-menu", role: "menu", hidden: true }, [
    el("button", {
      type: "button",
      class: "efb-trash-item",
      role: "menuitem",
      "data-trash": "all",
      text: "Delete everything",
    }),
    el("button", {
      type: "button",
      class: "efb-trash-item",
      role: "menuitem",
      "data-trash": "route",
      text: "Delete route",
    }),
  ]);
  const trashWrap = el("div", { class: "efb-trash-wrap" }, [clearAllBtn, trashMenu]);
  const planActions = el("div", { class: "efb-plan-actions" }, [
    exportBtn,
    importBtn,
    importFile,
    trashWrap,
  ]);
  const fileBtn = el("button", { class: "efb-btn is-primary", text: "File plan" });
  const discordCmd = el("code", { class: "efb-discord-cmd" });
  const copyBtn = el("button", { class: "efb-btn", text: "Copy", title: "Copy the command" });
  const discordOpen = el("a", {
    class: "efb-btn efb-discord-open",
    href: DISCORD_URL,
    target: "_blank",
    rel: "noopener",
    text: "Open Discord",
    title: "Open the flight-plan channel in Discord",
  });


  // --- filed: the strip, once the plan is filed -------------------------
  // Filing is not copying. The command is there for COPY; what a pilot needs
  // after filing is the flight as it stands - the clock at one end of a line,
  // the ETA at the other, and the aircraft where the flight has actually got
  // to: the server's miles along the filed route, and the departure until the
  // aeroplane has flown any of them.
  const liveNow = el("b", { class: "efb-live-clock", text: "--:--Z" });
  const liveEta = el("b", { class: "efb-live-clock", text: "--:--Z" });
  const liveFill = el("i", { class: "efb-live-fill" });
  const livePlane = el("i", { class: "efb-live-plane", text: "\u2708" });
  const liveTo = el("b", { text: "\u2014" });
  const liveRoute = el("b", { text: "\u2014" });
  // The airline's banner: the one picture on the strip, named by the ICAO
  // code a callsign starts with. A private callsign has none, and the strip
  // keeps its own sky.
  // The aeroplane photograph behind the strip, the same picture the record
  // ticket carries, and whoever gave it printed at the foot.
  const livePhoto = el("img", { class: "efb-live-photo", alt: "", decoding: "async" });
  livePhoto.hidden = true;
  const liveCredit = el("span", { class: "efb-live-credit", text: "" });
  liveCredit.hidden = true;
  const liveBrand = el("img", { class: "efb-live-brand", alt: "", decoding: "async" });
  liveBrand.hidden = true;
  const liveTitle = el("b", { class: "efb-live-callsign", text: "\u2014" });
  const liveAirline = el("b", { text: "\u2014" });
  const liveRemaining = el("span", { class: "efb-live-remaining", text: "" });
  const editBtn = el("button", {
    type: "button",
    class: "efb-btn",
    text: "Edit",
    title: "Back to the sheet",
  });
  const livePanel = el("div", { class: "efb-panel efb-live" }, [
    livePhoto,
    liveCredit,
    el("div", { class: "efb-panel-title" }, [
      el("div", { class: "efb-live-ident" }, [liveBrand, liveTitle]),
      editBtn,
    ]),
    el("div", { class: "efb-live-row" }, [
      el("div", { class: "efb-live-end" }, [el("span", { text: "Now" }), liveNow]),
      el("div", { class: "efb-live-track" }, [
        el("div", { class: "efb-live-rail" }, [liveFill]),
        livePlane,
      ]),
      el("div", { class: "efb-live-end is-right" }, [el("span", { text: "ETA" }), liveEta]),
    ]),
    liveRemaining,
    el("div", { class: "efb-live-meta" }, [
      el("div", { class: "efb-live-cell" }, [el("span", { text: "To" }), liveTo]),
      el("div", { class: "efb-live-cell" }, [el("span", { text: "Airline" }), liveAirline]),
      el("div", { class: "efb-live-cell is-route" }, [el("span", { text: "Route" }), liveRoute]),
    ]),
  ]);
  livePanel.hidden = true;

  // --- the nav log -----------------------------------------------------
  const logBody = el("tbody");
  const logFoot = el("div", { class: "efb-navlog-foot" });
  const logHead = el("div", { class: "efb-navlog-head" }, [
    el("b", { text: "Nav log" }),
    el("span", { id: "fpLogSummary", text: "" }),
  ]);
  const progressWrap = el("div", { class: "efb-navlog-progress" });
  const log = el("div", { class: "efb-navlog" }, [
    logHead,
    el("div", { class: "efb-navlog-scroll" }, [
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "Fix" }),
            el("th", { text: "TRK" }),
            el("th", { text: "DIST" }),
            el("th", { text: "ETE" }),
            el("th", { text: "ETA" }),
          ]),
        ]),
        logBody,
      ]),
    ]),
    progressWrap,
    logFoot,
  ]);

  const endsRow = el("div", { class: "efb-row is-ends" }, [depField, depRwyField, arrField, arrRwyField]);
  const numbersRow = el("div", { class: "efb-row is-numbers" }, [
    levelField,
    field("Wake category", wake),
    field("In-game name", ingameName),
  ]);
  const sectionHead = (title) =>
    el("div", { class: "efb-plan-section-head" }, [el("span", { text: title })]);

  const flightSection = el("section", { class: "efb-plan-section is-flight" }, [
    el("div", { class: "efb-plan-section-head has-actions" }, [
      el("span", { text: "Flight Plan" }),
      planActions,
    ]),
    el("div", { class: "efb-row is-ident" }, [
      field("Callsign", callsign),
      field("In-game callsign", ingame),
      field("Aircraft", aircraftBox),
      field("Rules", rules),
    ]),
    numbersRow,
  ]);
  const routeSection = el("section", { class: "efb-plan-section is-route" }, [
    sectionHead("Route"),
    endsRow,
    apprRow,
    el("div", { class: "efb-field efb-route-field" }, [
      routeMode,
      routeLine,
      routeNote,
      planBuilder,
      aircraftList,
      waypointList,
      vorList,
      airwayList,
      sidList,
      starList,
    ]),
  ]);
  const optionsSection = el("section", { class: "efb-plan-section is-options" }, [
    sectionHead("Options"),
    el("div", { class: "efb-plan-options-grid" }, [rtfRow, rmkRow]),
  ]);
  // The nav log is part of the plan, directly under the route it times,
  // and refresh() redraws it whenever the route or the fields change.
  const logSection = el("section", { class: "efb-plan-section is-log" }, [log]);
  // The command a pilot pastes into Discord is part of the sheet, not a
  // page of its own: it is built from these fields and it sits under them.
  const dispatchSection = el("section", { class: "efb-plan-section is-dispatch" }, [
    sectionHead("Dispatch"),
    el("div", { class: "efb-discord efb-discord-plan" }, [
      discordCmd,
      el("div", { class: "efb-row" }, [
        el("div", { class: "efb-btns" }, [copyBtn, discordOpen]),
        el("div", { class: "efb-btns", style: "margin-left:auto" }, [fileBtn]),
      ]),
    ]),
  ]);
  form.append(
    el("div", { class: "efb-panel efb-plan-creator" }, [
      flightSection,
      optionsSection,
      routeSection,
      logSection,
      dispatchSection,
    ])
  );

  // At the top of the sheet: once filed, this is what the pilot looks at.
  form.prepend(livePanel);

  root.append(form);
  body.append(root);
  for (const select of root.querySelectorAll("select")) enhanceSelect(select);

  // The nav log's ETAs follow the clock, so the sheet keeps answering when the
  // page is not being re-rendered from the feed.
  if (!clockTimer) {
    clockTimer = setInterval(() => {
      if (view && view.ctx && document.body.contains(view.root)) {
        syncLog(view.ctx);
        syncFiled(view.ctx);
      }
    }, 10000);
  }

  view = {
    root,
    form,
    depSelect,
    arrSelect,
    depRwy,
    arrRwy,
    arrAppr,
    arrPlate,
    apprRow,
    depField,
    depRwyField,
    arrField,
    arrRwyField,
    endsRow,
    levelField,
    callsign,
    ingame,
    aircraftInput,
    ingameName,
    remarksInput,
    remarksField,
    rtfTextInput,
    rtfBox,
    rtfToggle,
    rmkBox,
    rmkToggle,
    levelInput,
    rules,
    wake,
    routeInput,
    routeMode,
    routeLine,
    routeNote,
    planType: "wpt",
    planGrab: null,
    planKinds,
    planValue,
    planValueField,
    planSuggest,
    planTrans,
    planTransField,
    planAdd,
    planList,
    planEmpty,
    planPreview,
    planWarn,
    planNote,
    planBuilder,
    aircraftList,
    waypointList,
    vorList,
    airwayList,
    sidList,
    starList,
    livePanel,
    livePhoto,
    liveCredit,
    liveNow,
    liveEta,
    liveFill,
    livePlane,
    liveTo,
    liveRoute,
    liveTitle,
    liveBrand,
    liveAirline,
    liveRemaining,
    discordCmd,
    logBody,
    logFoot,
    logHead,
    logSummary: logHead.querySelector("#fpLogSummary"),
    progressWrap,
  };

  // --- wiring ----------------------------------------------------------
  const live = () => view.ctx;
  const pick = (key) => (event) => {
    const value = String(event.target.value ?? "").toUpperCase();
    if (event.target.value !== value) event.target.value = value;
    Draft[key] = value;
    if (key === "wake") wakeAuto = "";
    if (key === "rules" && isVfr()) {
      // VFR is a local flight at one field: the single airport fills both ends
      // and the arrival-side choices belong to an IFR plan.
      Draft.arr = Draft.dep;
      Draft.arrRwy = "";
      Draft.star = "";
      Draft.starTrans = "";
      Draft.appr = "";
      Draft.apprPlate = "";
      dropPlanKinds(["star"]);
    }
    if (key === "dep" || key === "arr") {
      // A runway belongs to the field it was picked for: keeping 25L when the
      // arrival changes to a field that has no 25L would file a lie. The same
      // goes for a SID or STAR: procedures belong to an airport.
      Draft[key === "dep" ? "depRwy" : "arrRwy"] = "";
      view[key === "dep" ? "depRwy" : "arrRwy"].value = "";
      if (key === "dep") {
        Draft.sid = "";
        Draft.sidTrans = "";
        dropPlanKinds(["sid"]);
      } else {
        Draft.star = "";
        Draft.starTrans = "";
        // The approach belonged to the field it was picked for.
        Draft.appr = "";
        Draft.apprPlate = "";
        dropPlanKinds(["star"]);
      }
      if (isVfr() && key === "dep") Draft.arr = Draft.dep;
    }
    saveDraft();
    refresh(live());
  };
  depSelect.addEventListener("change", pick("dep"));
  arrSelect.addEventListener("change", pick("arr"));
  depRwy.addEventListener("change", pick("depRwy"));
  arrRwy.addEventListener("change", pick("arrRwy"));
  arrAppr.addEventListener("change", (event) => {
    const box = event.target;
    if (!box?.matches?.("input[data-approach]") || box.disabled) return;
    const selected = approachSelection(Draft.appr);
    const aid = box.dataset.approach;
    if (!aid) selected.clear();
    else if (box.checked) selected.add(aid);
    else selected.delete(aid);
    Draft.appr = approachValue(selected);
    saveDraft();
    refresh(live(), { keepFocus: true });
  });
  arrPlate.addEventListener("change", () => {
    Draft.apprPlate = arrPlate.value;
    saveDraft();
    refresh(live(), { keepFocus: true });
  });
  rules.addEventListener("change", pick("rules"));
  wake.addEventListener("change", pick("wake"));

  for (const [node, key] of [
    [callsign, "callsign"],
    [aircraftInput, "aircraft"],
    [remarksInput, "remarks"],
    [rtfTextInput, "rtfText"],
  ]) {
    node.addEventListener("input", () => {
      upperBox(node);
      Draft[key] = node.value;
      saveDraft();
      // The clock and the legs follow the numbers as they are typed; nothing
      // else on the sheet depends on them, so the caret stays where it is.
      refresh(live(), { keepFocus: true });
    });
  }
  aircraftInput.addEventListener("change", () => {
    const shown = aircraftShown(Draft.aircraft, Draft.wake);
    if (shown && Draft.aircraft !== shown) {
      Draft.aircraft = shown;
      saveDraft();
    }
    if (shown && aircraftInput.value !== shown) aircraftInput.value = shown;
    refresh(live(), { keepFocus: true });
  });
  // Aircraft suggestions: type to narrow the ICAO codes, arrows move through
  // them, Enter or a click picks one. The list is drawn by the sheet itself,
  // because the browser's datalist popup cannot take the tablet's type size.
  let aircraftActive = -1;
  const aircraftItems = () => [...aircraftMenu.querySelectorAll(".efb-aircraft-option")];
  const closeAircraftMenu = () => {
    aircraftMenu.hidden = true;
    aircraftInput.setAttribute("aria-expanded", "false");
    aircraftInput.removeAttribute("aria-activedescendant");
    aircraftActive = -1;
  };
  const markAircraftActive = () => {
    const items = aircraftItems();
    if (aircraftActive < 0 || aircraftActive >= items.length) aircraftActive = items.length ? 0 : -1;
    items.forEach((item, index) => {
      const on = index === aircraftActive;
      item.classList.toggle("is-active", on);
      item.setAttribute("aria-selected", String(on));
      if (!on) return;
      aircraftInput.setAttribute("aria-activedescendant", item.id);
      item.scrollIntoView?.({ block: "nearest" });
    });
  };
  const paintAircraftMenu = () => {
    const query = aircraftInput.value.trim().toUpperCase();
    const words = query.split(/\s+/).filter(Boolean);
    const matches = aircraftOptions.filter((option) =>
      words.every((word) => option.search.includes(word))
    );
    matches.sort((a, b) => {
      const aCode = a.code.startsWith(query) ? 0 : a.code.includes(query) ? 1 : 2;
      const bCode = b.code.startsWith(query) ? 0 : b.code.includes(query) ? 1 : 2;
      return aCode - bCode || a.code.localeCompare(b.code);
    });
    if (!matches.length) {
      closeAircraftMenu();
      return;
    }
    aircraftMenu.replaceChildren(
      ...matches.slice(0, 120).map((option, index) =>
        el(
          "button",
          {
            type: "button",
            class: "efb-aircraft-option",
            id: `fpDraftAircraftOpt-${index}`,
            role: "option",
            tabindex: "-1",
            "aria-selected": "false",
            "data-code": option.code,
          },
          [
            el("span", { class: "efb-aircraft-code", text: option.code }),
            option.detail
              ? el("span", { class: "efb-aircraft-detail", text: option.detail })
              : null,
          ]
        )
      )
    );
    aircraftActive = 0;
    aircraftMenu.hidden = false;
    aircraftInput.setAttribute("aria-expanded", "true");
    markAircraftActive();
  };
  const chooseAircraft = (code) => {
    if (!code) return;
    aircraftInput.value = code;
    Draft.aircraft = code;
    closeAircraftMenu();
    saveDraft();
    refresh(live(), { keepFocus: true });
    const shown = aircraftShown(Draft.aircraft, Draft.wake);
    if (shown && Draft.aircraft !== shown) {
      Draft.aircraft = shown;
      aircraftInput.value = shown;
      saveDraft();
    }
  };
  aircraftInput.addEventListener("focus", paintAircraftMenu);
  aircraftInput.addEventListener("click", paintAircraftMenu);
  aircraftInput.addEventListener("input", paintAircraftMenu);
  aircraftInput.addEventListener("keydown", (event) => {
    const items = aircraftItems();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (aircraftMenu.hidden) {
        paintAircraftMenu();
      } else if (items.length) {
        const step = event.key === "ArrowDown" ? 1 : -1;
        aircraftActive = (aircraftActive + step + items.length) % items.length;
        markAircraftActive();
      }
    } else if ((event.key === "Enter" || event.key === "Tab") && !aircraftMenu.hidden && aircraftActive >= 0) {
      if (event.key === "Enter") event.preventDefault();
      chooseAircraft(items[aircraftActive]?.dataset.code || "");
    } else if (event.key === "Escape" && !aircraftMenu.hidden) {
      event.preventDefault();
      closeAircraftMenu();
    } else if (event.key === "Tab") {
      closeAircraftMenu();
    }
  });
  aircraftMenu.addEventListener("mousedown", (event) => event.preventDefault());
  aircraftMenu.addEventListener("click", (event) => {
    const item = event.target.closest?.(".efb-aircraft-option");
    if (item) chooseAircraft(item.dataset.code || "");
  });
  aircraftInput.addEventListener("blur", () =>
    setTimeout(() => {
      if (document.activeElement !== aircraftInput && !aircraftMenu.contains(document.activeElement)) {
        closeAircraftMenu();
      }
    }, 120)
  );

  // The in-game name is the pilot's own name: keep every letter and digit
  // exactly as typed, upper or lower case, like the in-game callsign box.
  ingameName.addEventListener("input", () => {
    Draft.ingameName = ingameName.value;
    saveDraft();
    refresh(live(), { keepFocus: true });
  });
  const filedPlanRecord = () => ({
    callsign: Draft.callsign.trim().toUpperCase(),
    aircraft: aircraftFiledName(Draft.aircraft, Draft.wake),
    rules: Draft.rules,
    departing: Draft.dep,
    arriving: planArrival(),
    route: routeWithRunways(Draft.route).toUpperCase(),
    flightlevel: Draft.level.trim().toUpperCase(),
    etd: Draft.etd.trim(),
    remarks: rmkRequested() ? Draft.remarks.trim().toUpperCase() : "",
    // The game's callsign, so a sheet filed from this window attaches to
    // the aeroplane the deck is flying: the seat is keyed by the game's
    // callsign, not by the crew's own label.
    player: ingameNumber(Draft.ingame || Draft.callsign),
  });
  const refilePlan = async () => {
    if (!Draft.callsign.trim()) return;
    try {
      let should = filedHere;
      if (!should) {
        // After a reload the sheet no longer knows it was filed, so look for
        // the plan on the shelf: the same flight under the corrected seat
        // must be re-filed even when the bag was reopened.
        const response = await fetch("/api/plans", { cache: "no-store" });
        const plans = response.ok ? await response.json() : [];
        const wanted = Draft.callsign.trim().toUpperCase();
        const dep = String(Draft.dep || "").toUpperCase();
        const arr = String(planArrival() || "").toUpperCase();
        const match = Array.isArray(plans)
          ? plans.find(
              (plan) =>
                String(plan.callsign || "").trim().toUpperCase() === wanted &&
                (!dep || String(plan.departing || "").toUpperCase() === dep) &&
                (!arr || String(plan.arriving || "").toUpperCase() === arr)
            )
          : null;
        const player = ingameNumber(Draft.ingame || Draft.callsign);
        should = Boolean(
          match &&
            String(match.player || "") !== player &&
            String(match.pilot || "").trim().toUpperCase() !==
              String(Draft.ingame || "").trim().toUpperCase()
        );
      }
      if (!should) return;
      await api("/api/plans", {
        method: "POST",
        body: JSON.stringify(filedPlanRecord()),
      });
      refresh(live(), { keepFocus: true });
    } catch {
      /* keep the old plan if the server cannot take the update */
    }
  };
  ingame.addEventListener("change", async () => {
    // The callsign box is the pilot's own label: picking the in-game callsign
    // never copies it across.
    Draft.ingame = ingame.value;
    ingame.classList.toggle("is-placeholder", !ingame.value);
    saveDraft();
    refresh(live(), { keepFocus: true });
    // A plan already filed under the old in-game callsign must follow the
    // corrected seat, or the tick and Magic Fill can no longer find it.
    await refilePlan();
  });

  levelInput.addEventListener("input", () => {
    // Written the way the controller said it; the sheet only upper-cases it.
    Draft.level = upperBox(levelInput);
    saveDraft();
    refresh(live(), { keepFocus: true });
  });

  routeInput.addEventListener("input", () => {
    Draft.route = upperBox(routeInput);
    saveDraft();
    refresh(live(), { keepFocus: true });
  });

  const focusRouteMode = (mode) => {
    routeMode.querySelector(`.efb-route-mode[data-mode="${mode}"]`)?.focus();
  };
  const applyRouteMode = (mode, options = {}) => {
    const allowed = new Set(routeModesFor(isVfr()).map((item) => item.value));
    const next = allowed.has(mode) ? mode : "custom";
    if (Draft.routeMode === next) return;
    view.planGrab = null;
    Draft.routeMode = next;
    const fixed = fixedRoute(next);
    if (fixed) Draft.route = fixed;
    else if (next === "advanced") Draft.route = composeAdvancedRoute();
    saveDraft();
    refresh(live(), options.keepFocus ? { keepFocus: true } : {});
  };
  routeMode.addEventListener("click", (event) => {
    const button = event.target.closest?.(".efb-route-mode");
    if (!button || !routeMode.contains(button)) return;
    applyRouteMode(button.dataset.mode);
  });
  routeMode.addEventListener("keydown", (event) => {
    const button = event.target.closest?.(".efb-route-mode");
    if (!button) return;
    const modes = routeModesFor(isVfr());
    const at = modes.findIndex((item) => item.value === Draft.routeMode);
    if (at < 0) return;
    const go = (step) => {
      event.preventDefault();
      const next = modes[(at + step + modes.length) % modes.length];
      applyRouteMode(next.value, { keepFocus: true });
      focusRouteMode(next.value);
    };
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") go(-1);
    else if (event.key === "ArrowRight") go(1);
    else if (event.key === "ArrowDown") {
      if (Draft.routeMode === "advanced") {
        event.preventDefault();
        view.planGrab = null;
        const items = planItems(Draft.plan);
        if (items.length) focusPlanItem(0);
        else planValue.focus();
      } else {
        go(1);
      }
    }
  });

  for (const button of planKinds.querySelectorAll(".efb-plan-type")) {
    button.addEventListener("click", () => {
      const kind = PLAN_KIND_VALUES.has(button.dataset.kind) ? button.dataset.kind : "wpt";
      if (view.planType === kind) return;
      view.planType = kind;
      refresh(live(), { keepFocus: true });
    });
  }

  // The composer's suggestion list follows the aircraft box: type a name and
  // the matching fixes, stations, airways or procedures filter in place. Enter
  // or Tab fills the value and moves to ADD; a second Enter files the item.
  let planActive = -1;
  const planSuggestionItems = () => [...planSuggest.querySelectorAll(".efb-plan-option")];
  const closePlanSuggest = () => {
    if (planSuggest.hidden) return;
    planSuggest.hidden = true;
    planValue.setAttribute("aria-expanded", "false");
    planValue.removeAttribute("aria-activedescendant");
    planActive = -1;
  };
  const markPlanActive = () => {
    const rows = planSuggestionItems();
    rows.forEach((item, index) => {
      const on = index === planActive;
      item.classList.toggle("is-active", on);
      item.setAttribute("aria-selected", String(on));
      if (!on) return;
      planValue.setAttribute("aria-activedescendant", item.id);
      item.scrollIntoView?.({ block: "nearest" });
    });
  };
  const paintPlanSuggest = () => {
    if (Draft.routeMode !== "advanced") {
      closePlanSuggest();
      return;
    }
    const type = PLAN_KIND_VALUES.has(view.planType) ? view.planType : "wpt";
    if (type === "vect") {
      closePlanSuggest();
      return;
    }
    const now = live() || ctx;
    const table = indexes(now?.meta, now?.fixes || []);
    const advice = planOptions(now, type, planItems(Draft.plan));
    const query = planValue.value.trim().toUpperCase();
    const words = query.split(/\s+/).filter(Boolean);
    const seen = new Set();
    const options = [];
    for (const value of advice.options) {
      const key = String(value || "").toUpperCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      let detail = PLAN_KIND_LABELS[type] || type.toUpperCase();
      const fix = table.byFix.get(key);
      if (fix?.type) detail = String(fix.type).toUpperCase();
      else if (type === "awy") detail = "AIRWAY";
      options.push({ value: key, detail, search: `${key} ${detail}`.toUpperCase() });
    }
    const matches = options.filter((option) => words.every((word) => option.search.includes(word)));
    matches.sort((a, b) => {
      const aCode = a.value.startsWith(query) ? 0 : a.value.includes(query) ? 1 : 2;
      const bCode = b.value.startsWith(query) ? 0 : b.value.includes(query) ? 1 : 2;
      return aCode - bCode || a.value.localeCompare(b.value);
    });
    if (!matches.length) {
      closePlanSuggest();
      return;
    }
    planSuggest.replaceChildren(
      ...matches.slice(0, 120).map((option, index) =>
        el(
          "button",
          {
            type: "button",
            class: "efb-aircraft-option efb-plan-option",
            id: `fpPlanOption-${index}`,
            role: "option",
            tabindex: "-1",
            "aria-selected": "false",
            "data-value": option.value,
          },
          [
            el("span", { class: "efb-aircraft-code", text: option.value }),
            el("span", { class: "efb-aircraft-detail", text: option.detail }),
          ]
        )
      )
    );
    planActive = 0;
    planSuggest.hidden = false;
    planValue.setAttribute("aria-expanded", "true");
    markPlanActive();
  };
  const choosePlanOption = (value) => {
    if (!value) return;
    planValue.value = value;
    upperBox(planValue);
    closePlanSuggest();
    planAdd.focus();
  };
  planSuggest.addEventListener("mousedown", (event) => event.preventDefault());
  planSuggest.addEventListener("click", (event) => {
    const item = event.target.closest?.(".efb-plan-option");
    if (item) choosePlanOption(item.dataset.value || "");
  });
  planValue.addEventListener("focus", paintPlanSuggest);
  planValue.addEventListener("click", paintPlanSuggest);
  planValue.addEventListener("input", paintPlanSuggest);
  planValue.addEventListener("blur", () =>
    setTimeout(() => {
      if (document.activeElement !== planValue && !planSuggest.contains(document.activeElement)) {
        closePlanSuggest();
      }
    }, 120)
  );
  planValue.addEventListener("keydown", (event) => {
    const rows = planSuggestionItems();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!planSuggest.hidden) {
        event.preventDefault();
        if (rows.length) {
          const step = event.key === "ArrowDown" ? 1 : -1;
          planActive = (planActive + step + rows.length) % rows.length;
          markPlanActive();
        }
      } else if (event.key === "ArrowDown") {
        paintPlanSuggest();
      }
    } else if ((event.key === "Enter" || event.key === "Tab") && !planSuggest.hidden && planActive >= 0) {
      event.preventDefault();
      choosePlanOption(rows[planActive]?.dataset.value || "");
    } else if (event.key === "Escape" && !planSuggest.hidden) {
      event.preventDefault();
      closePlanSuggest();
    } else if (event.key === "Enter") {
      event.preventDefault();
      addPlanItem();
    }
  });

  // One item is programmed at a time: the type key picks what is being added,
  // the value names it and the transition is optional for a SID or STAR. A
  // procedure typed as ASTRO1.DINER or "ASTRO1 DINER" in the value box is split
  // into its two parts as a convenience.
  const addPlanItem = () => {
    const kind = PLAN_KIND_VALUES.has(view.planType) ? view.planType : "wpt";
    let value = "";
    let trans = "";
    if (kind === "sid" || kind === "star") {
      const typed = planValue.value.toUpperCase().split(/[.\s]+/).filter(Boolean);
      if (kind === "star") {
        // A STAR is filed first fix then name: "SILVA TALIS2".
        trans = cleanPlanValue(planTrans.value) || cleanPlanValue(typed[0] || "");
        value = cleanPlanValue(typed[1] || typed[0] || "");
      } else {
        // A SID is filed name then last fix: "ONDER1 PROBE".
        value = cleanPlanValue(typed.shift() || "");
        trans = cleanPlanValue(planTrans.value) || cleanPlanValue(typed.shift() || "");
      }
    } else if (kind === "wpt" || kind === "vor" || kind === "awy") {
      value = cleanPlanValue(planValue.value);
    }
    const token = encodePlanItem({ kind, value, trans });
    if (!token) {
      setPlanNote(
        kind === "sid" || kind === "star"
          ? `Choose a ${PLAN_KIND_LABELS[kind]}`
          : kind === "awy"
            ? "Choose an airway"
            : "Enter a waypoint",
        true
      );
      return;
    }
    // The handlers outlive the build: read the newest fix feed from the sheet.
    const now = live() || ctx;
    const added = decodePlanItem(token);
    const table = indexes(now?.meta, now?.fixes || []);
    const { items: before } = planWithDirect(planItems(Draft.plan), added, table);
    const seen = new Set(planProblems(now, before, { open: true }).map((p) => `${p.index}|${p.message}`));
    const fresh = planProblems(now, [...before, added], { open: true }).filter(
      (p) => !seen.has(`${p.index}|${p.message}`)
    );
    if (fresh.length) {
      setPlanNote(fresh[0].message, true);
      return;
    }
    Draft.plan = [...normalizePlan(before), token];
    Draft.route = composeAdvancedRoute();
    planValue.value = "";
    planTrans.value = "";
    if (added?.kind === "awy") view.planType = "wpt";
    saveDraft();
    refresh(live(), { keepFocus: true });
    if (added?.kind === "awy") view.planValue.focus();
  };
  planAdd.addEventListener("click", addPlanItem);
  planValue.addEventListener("input", () => upperBox(planValue));
  planTrans.addEventListener("input", () => upperBox(planTrans));
  planTrans.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      addPlanItem();
    }
  });

  const focusPlanItem = (index) => {
    planList.querySelector(`.efb-plan-item[data-index="${index}"]`)?.focus();
  };
  // Reordering and removal act on the ordered list itself; the route string is
  // rebuilt every time so the map and the filed command stay in step.
  planList.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-plan-act]");
    if (!button || !planList.contains(button)) return;
    const current = normalizePlan(Draft.plan);
    const index = Number(button.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= current.length) return;
    const action = button.dataset.planAct;
    if (action === "remove") current.splice(index, 1);
    else if (action === "up" && index > 0) {
      [current[index - 1], current[index]] = [current[index], current[index - 1]];
    } else if (action === "down" && index < current.length - 1) {
      [current[index + 1], current[index]] = [current[index], current[index + 1]];
    } else {
      return;
    }
    Draft.plan = current;
    Draft.route = composeAdvancedRoute();
    saveDraft();
    refresh(live());
  });
  // Keyboard reordering: arrow keys walk the route, Enter picks an item up,
  // up/down move it and Enter drops it in its new place.
  planList.addEventListener("keydown", (event) => {
    if (event.target.closest?.(".efb-plan-key")) return;
    const row = event.target.closest?.(".efb-plan-item");
    if (!row || !planList.contains(row)) return;
    const index = Number(row.dataset.index);
    const current = normalizePlan(Draft.plan);
    if (!Number.isInteger(index) || index < 0 || index >= current.length) return;
    if (event.key === "Enter") {
      event.preventDefault();
      view.planGrab = view.planGrab === index ? null : index;
      refresh(live(), { keepFocus: true });
      focusPlanItem(index);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      if (view.planGrab === null || view.planGrab === undefined) {
        const next = index + step;
        if (next < 0) {
          focusRouteMode(Draft.routeMode);
        } else if (next >= current.length) {
          planValue.focus();
        } else {
          focusPlanItem(next);
        }
        return;
      }
      const from = current.findIndex((item, at) => at === view.planGrab);
      const to = from + step;
      if (from < 0 || to < 0 || to >= current.length) return;
      [current[from], current[to]] = [current[to], current[from]];
      view.planGrab = to;
      Draft.plan = current;
      Draft.route = composeAdvancedRoute();
      saveDraft();
      refresh(live(), { keepFocus: true });
      focusPlanItem(to);
    } else if (event.key === "Escape" && view.planGrab !== null && view.planGrab !== undefined) {
      event.preventDefault();
      view.planGrab = null;
      refresh(live(), { keepFocus: true });
      focusPlanItem(index);
    }
  });


  rtfBox.addEventListener("change", () => {
    Draft.rtf = rtfBox.checked;
    rtfToggle.classList.toggle("is-on", rtfBox.checked);
    saveDraft();
    refresh(live(), { keepFocus: true });
    if (rtfBox.checked && !rtfTextInput.value) rtfTextInput.focus();
  });
  rmkBox.addEventListener("change", () => {
    Draft.rmk = rmkBox.checked;
    rmkToggle.classList.toggle("is-on", rmkBox.checked);
    saveDraft();
    refresh(live(), { keepFocus: true });
    if (rmkBox.checked && !remarksInput.value) remarksInput.focus();
  });

  const closeTrashMenu = () => {
    trashMenu.hidden = true;
    clearAllBtn.setAttribute("aria-expanded", "false");
  };
  trashCloser = (event) => {
    if (event.type === "keydown" || !trashWrap.contains(event.target)) closeTrashMenu();
  };
  clearAllBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = trashMenu.hidden;
    trashMenu.hidden = !open;
    clearAllBtn.setAttribute("aria-expanded", String(open));
  });

  const saveReset = () => {
    fillLocked = true;
    wakeAuto = "";
    filedHere = false;
    warnedRoute = "";
    view.planType = "wpt";
    planValue.value = "";
    planTrans.value = "";
    sync(live());
    pushDraft();
  };

  // Delete everything: a fresh sheet. The seat's own facts are not filled back
  // in until the pilot types or imports a plan.
  const resetEverything = () => {
    const etd = Draft.etd;
    Object.assign(Draft, readDraft(), { etd });
    saveReset();
  };

  // Delete route: clear only the route navigation, keeping the flight's fields.
  const deleteRoute = () => {
    Object.assign(Draft, {
      route: "",
      routeMode: "custom",
      plan: [],
      sid: "",
      sidTrans: "",
      star: "",
      starTrans: "",
      via: "",
    });
    saveReset();
  };
  trashMenu.addEventListener("click", (event) => {
    const item = event.target.closest?.(".efb-trash-item");
    if (!item) return;
    closeTrashMenu();
    if (item.dataset.trash === "route") deleteRoute();
    else resetEverything();
  });

  // Import and export carry the whole sheet as JSON: only .json files are
  // accepted, and a bad file changes nothing.
  const exportPlan = () => {
    const blob = new Blob([JSON.stringify(Draft, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const tag =
      String(Draft.callsign || Draft.ingame || "plan")
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]+/g, "-") || "PLAN";
    const link = document.createElement("a");
    link.href = url;
    link.download = `meridian24-${tag}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast("PLAN EXPORTED", "good");
  };
  const draftBool = (value, fallback) => {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    if (typeof value === "string") {
      const text = value.trim().toLowerCase();
      if (["true", "1", "on", "yes"].includes(text)) return true;
      if (["false", "0", "off", "no", ""].includes(text)) return false;
    }
    return fallback;
  };
  const importPlan = (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const fresh = readDraft();
    const keys = Object.keys(fresh);
    if (!keys.some((key) => key in raw)) return false;
    const next = { ...fresh };
    for (const key of keys) {
      if (key === "plan" || key === "rmk" || key === "rtf" || key === "etd") continue;
      if (key in raw && raw[key] !== null && raw[key] !== undefined) {
        next[key] = String(raw[key]).slice(0, 2000);
      }
    }
    next.etd = Draft.etd || fresh.etd;
    next.rules = String(next.rules).trim().toUpperCase() === "VFR" ? "VFR" : "IFR";
    const wakeText = String(next.wake || "").trim().toUpperCase();
    next.wake = ["LIGHT", "MEDIUM", "HEAVY", "SUPER"].includes(wakeText) ? wakeText : "";
    next.rmk = draftBool(raw.rmk, fresh.rmk);
    next.rtf = draftBool(raw.rtf, fresh.rtf);
    next.plan = Array.isArray(raw.plan)
      ? raw.plan.filter((item) => typeof item === "string").slice(0, 256).map((item) => item.slice(0, 128))
      : [];
    Object.assign(Draft, next);
    saveReset();
    return true;
  };
  exportBtn.addEventListener("click", exportPlan);
  importBtn.addEventListener("click", () => {
    importFile.value = "";
    importFile.click();
  });
  importFile.addEventListener("change", async () => {
    const file = importFile.files?.[0];
    importFile.value = "";
    if (!file) return;
    if (!/\.json$/i.test(file.name)) {
      toast("ONLY .JSON FILES CAN BE IMPORTED", "bad");
      return;
    }
    try {
      const raw = JSON.parse(await file.text());
      if (!importPlan(raw)) {
        toast("INVALID JSON PLAN FILE", "bad");
        return;
      }
      toast("PLAN IMPORTED", "good");
    } catch {
      toast("COULD NOT READ JSON FILE", "bad");
    }
  });
  for (const event of ["input", "change"]) {
    form.addEventListener(event, () => {
      fillLocked = false;
    });
  }

  editBtn.addEventListener("click", () => {
    filedHere = false;
    sync(live());
  });

  discordOpen.addEventListener("click", async (event) => {
    // The desktop shell can hand a custom URI to Windows directly. In a plain
    // browser there is no bridge, so the anchor is left to do its own thing.
    const bridge = window.pywebview?.api?.open_discord;
    if (typeof bridge !== "function") return;
    event.preventDefault();
    try {
      const result = await bridge();
      if (!result?.opened) window.location.href = DISCORD_URL;
    } catch {
      window.location.href = DISCORD_URL;
    }
  });

  copyBtn.addEventListener("click", async () => {
    const copied = await copyText(discordCommand(live()));
    toast(copied ? "Command copied" : "Copy failed \u00b7 select the command", copied ? "good" : "bad");
  });

  fileBtn.addEventListener("click", async () => {
    const check = validate(live());
    if (check) {
      toast(check, "bad");
      return;
    }
    // A fix with no position is filed as typed - ADVANCED exists for routes
    // this world's table does not carry - but it takes a second click, so a typo
    // is seen before it leaves the bag.
    const lost = unplacedFixes(live());
    if (lost.length && warnedRoute !== Draft.route) {
      warnedRoute = Draft.route;
      toast(`NO POSITION: ${lost.join(" ")} \u00b7 FILE AGAIN TO SEND AS TYPED`, "bad");
      return;
    }
    fileBtn.disabled = true;
    try {
      // The Discord command is the plan the controller files; this app's OFP
      // is what the deck's strip and route monitoring read. Both are the same
      // facts, so both are written on one click.
      await api("/api/plans", {
        method: "POST",
        body: JSON.stringify(filedPlanRecord()),
      });
      // Filing is not copying: the command is the sheet's to hand over with
      // COPY, and what the pilot wants now is the flight itself.
      filedAt = Date.now();
      filedHere = true;
      warnedRoute = "";
      toast("Plan filed", "good");
      refresh(live());
    } catch (error) {
      toast(`FILING FAILED: ${error.message}`, "bad");
    } finally {
      fileBtn.disabled = false;
    }
  });
}

function field(label, input, extra = "") {
  return el("div", { class: `efb-field ${extra}`.trim() }, [el("span", { text: label }), input]);
}

function selectField(key) {
  return el("select", { id: `fpDraft-${key}` });
}

/** Give a native select the sheet's own list: the options open in the same
 *  in-page menu the aircraft and route boxes use, not the browser's popup.
 *  The select stays in the page as the value holder, so every handler that
 *  reads or sets it keeps working. */
export function enhanceSelect(select) {
  if (select.dataset.sheetSelect === "1") return;
  select.dataset.sheetSelect = "1";
  const menu = el("div", {
    class: "efb-aircraft-menu efb-select-menu",
    role: "listbox",
    hidden: true,
  });
  const wrap = el("div", { class: "efb-select-wrap" });
  select.replaceWith(wrap);
  wrap.append(select, menu);
  select.setAttribute("aria-haspopup", "listbox");
  select.setAttribute("aria-expanded", "false");
  let active = -1;
  const items = () => [...menu.querySelectorAll(".efb-aircraft-option")];
  const close = () => {
    if (menu.hidden) return;
    menu.hidden = true;
    select.setAttribute("aria-expanded", "false");
    select.removeAttribute("aria-activedescendant");
    active = -1;
  };
  const markActive = () => {
    const rows = items();
    rows.forEach((row, index) => {
      const on = index === active;
      row.classList.toggle("is-active", on);
      row.setAttribute("aria-selected", String(on));
      if (!on) return;
      select.setAttribute("aria-activedescendant", row.id);
      row.scrollIntoView?.({ block: "nearest" });
    });
  };
  const open = () => {
    if (select.disabled) return;
    const usable = (option) =>
      option.tagName === "OPTION" && !option.hidden && !option.disabled;
    const rows = [];
    const nodes = [];
    const tag = select.id || "select";
    const addOption = (option) => {
      const index = rows.length;
      const row = { value: option.value, label: option.textContent || "" };
      rows.push(row);
      nodes.push(
        el(
          "button",
          {
            type: "button",
            class: "efb-aircraft-option",
            id: `fpSel-${tag}-${index}`,
            role: "option",
            tabindex: "-1",
            "aria-selected": "false",
            "data-value": row.value,
          },
          [el("span", { class: "efb-aircraft-code", text: row.label })]
        )
      );
    };
    for (const child of select.children) {
      if (child.tagName === "OPTGROUP") {
        const members = [...child.children].filter(usable);
        if (!members.length) continue;
        nodes.push(
          el("div", {
            class: "efb-select-group",
            role: "presentation",
            text: child.label || "",
          })
        );
        for (const option of members) addOption(option);
      } else if (usable(child)) {
        addOption(child);
      }
    }
    if (!rows.length) {
      close();
      return;
    }
    menu.replaceChildren(...nodes);
    active = rows.findIndex((row) => row.value === select.value);
    if (active < 0) active = 0;
    menu.hidden = false;
    select.setAttribute("aria-expanded", "true");
    markActive();
  };
  const choose = (value) => {
    const changed = select.value !== value;
    select.value = value;
    close();
    if (changed) select.dispatchEvent(new Event("change", { bubbles: true }));
    select.focus();
  };
  // A press on the select never opens the browser's own popup: it toggles the
  // sheet's list instead.
  select.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    select.focus();
    if (menu.hidden) open();
    else close();
  });
  select.addEventListener("keydown", (event) => {
    const rows = items();
    if (event.key === "Escape" && !menu.hidden) {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Tab") {
      close();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (menu.hidden) {
        open();
        return;
      }
      if (!rows.length) return;
      if (event.key === "Enter" && active >= 0) {
        choose(rows[active]?.dataset.value ?? "");
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const step = event.key === "ArrowDown" ? 1 : -1;
        active = (active + step + rows.length) % rows.length;
        markActive();
      }
    }
  });
  menu.addEventListener("mousedown", (event) => event.preventDefault());
  menu.addEventListener("click", (event) => {
    const item = event.target.closest?.(".efb-aircraft-option");
    if (item) choose(item.dataset.value ?? "");
  });
  document.addEventListener("click", (event) => {
    if (menu.hidden) return;
    if (wrap.contains(event.target)) return;
    close();
  });
}

/** A select's options are replaced only when the list itself changed. */
function setOptions(select, options, value) {
  const signature = options
    .map((option) => `${option.value}:${option.label}:${option.placeholder ? 1 : 0}`)
    .join("|");
  if (select.dataset.signature !== signature) {
    select.innerHTML = "";
    for (const option of options) {
      select.append(
        el("option", {
          value: option.value,
          text: option.label,
          // A placeholder shows in the closed field but is not a choice in the
          // menu: picking nothing must not look like picking a field or a level.
          disabled: option.placeholder ? true : null,
          hidden: option.placeholder ? true : null,
        })
      );
    }
    select.dataset.signature = signature;
  }
  const current = value ?? "";
  if (select.value !== current) select.value = current;
  select.classList.toggle("is-placeholder", !current && options.some((option) => option.placeholder));
}

/** A datalist's options are rewritten only when the list itself changed. */
/** The short message under the advanced composer, or hidden when it is empty. */
function setPlanNote(text = "", warn = false) {
  if (!view || !view.planNote) return;
  view.planNote.hidden = !text;
  view.planNote.textContent = text ? String(text).toUpperCase() : "";
  view.planNote.classList.toggle("is-warn", Boolean(warn));
}

function setDatalist(list, items) {
  const signature = items.join("|");
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.innerHTML = items.map((item) => `<option value="${esc(item)}"></option>`).join("");
}

function airportOptions(meta) {
  return (meta?.airports || [])
    .filter((airport) => Number.isFinite(airport.x) && Number.isFinite(airport.y))
    .slice()
    .sort((a, b) => airportOrder(a.icao, b.icao))
    // Named the way the game names a field, so what the sheet shows is what
    // the Discord command will say.
    .map((airport) => ({ value: airport.icao, label: gameAirportName(airport.icao) }));
}

/** Runway ends in one list: 07C, 07L, 07R together, then 25C, 25L, 25R. */
function runwayOrder(a, b) {
  const parse = (text) => {
    const match = /^(\d{1,2})([A-Z]*)$/.exec(text);
    return match ? [Number(match[1]), match[2]] : [999, text];
  };
  const [numberA, suffixA] = parse(a);
  const [numberB, suffixB] = parse(b);
  return numberA - numberB || suffixA.localeCompare(suffixB);
}

function runwayOptions(meta, icao) {
  const airport = (meta?.airports || []).find((item) => item.icao === icao);
  const ends = [];
  for (const runway of airport?.runways || []) {
    for (const end of String(runway.runway || "").split("/")) {
      const designator = end.trim().toUpperCase();
      if (designator) ends.push(designator);
    }
  }
  ends.sort(runwayOrder);
  const out = [{ value: "", label: "RWY", placeholder: true }];
  const seen = new Set();
  for (const designator of ends) {
    if (seen.has(designator)) continue;
    seen.add(designator);
    out.push({ value: designator, label: designator });
  }
  return out;
}

// Each aircraft the game flies, with the ICAO type designator the sheet puts
// in its aircraft box and the short family name the game's flight-plan command
// files. A variant named in the feed wins over the family default: an A350-900
// is A359 and an A350-1000 is A35K, while both file to the game as A350.
const AIRCRAFT_TABLE = [
  ["BCS1", "A220", "Airbus A220", "a220", "A220ico"],
  ["BCS1", "A220", "A220-100"],
  ["BCS3", "A220", "A220-300"],
  ["A320", "A320", "Airbus A320", "32WHITE"],
  ["A318", "A320", "A318-100"],
  ["A319", "A320", "A319-100"],
  ["A19N", "A320", "A319neo"],
  ["A20N", "A320", "A320neo"],
  ["A21N", "A320", "A321neo"],
  ["A332", "A330", "Airbus A330", "a330", "BLANK33"],
  ["A332", "A330", "A330-200", "A330 MRTT"],
  ["A333", "A330", "A330-300"],
  ["A338", "A330", "A330-800neo"],
  ["A339", "A330", "A330-900"],
  ["A345", "A340", "Airbus A340", "a340", "A340w"],
  ["A342", "A340", "A340-200"],
  ["A343", "A340", "A340-300"],
  ["A345", "A340", "A340-500"],
  ["A346", "A340", "A340-600"],
  ["A359", "A350", "Airbus A350", "a350", "A350w"],
  ["A359", "A350", "A350-900"],
  ["A35K", "A350", "A350-1000"],
  ["A388", "A380", "Airbus A380", "a380", "WhiteA380"],
  ["A388", "A380", "A380-800"],
  ["B701", "B727", "707-120"],
  ["B703", "B727", "707-320", "707-420"],
  ["B720", "B727", "720"],
  ["B721", "B727", "727-100"],
  ["B722", "B727", "Boeing 727", "b727", "727", "727white", "727whiteCARGO"],
  ["B722", "B727", "727-200"],
  ["B731", "B737", "737-100"],
  ["B732", "B737", "737-200"],
  ["B733", "B737", "737-300"],
  ["B734", "B737", "737-400"],
  ["B735", "B737", "737-500"],
  ["B736", "B737", "737-600"],
  ["B738", "B737", "Boeing 737", "b737", "737", "72WH"],
  ["B737", "B737", "737-700"],
  ["B738", "B737", "737-800"],
  ["B37M", "B737", "737 MAX 7"],
  ["B38M", "B737", "737 MAX 8", "737 MAX"],
  ["B39M", "B737", "737 MAX 9"],
  ["B3XM", "B737", "737 MAX 10"],
  ["B741", "B747", "747-100"],
  ["B742", "B747", "747-200", "VC-25A"],
  ["B743", "B747", "747-300"],
  ["B744", "B747", "Boeing 747", "b747", "747", "CARGW"],
  ["B744", "B747", "747-400", "747F"],
  ["B748", "B747", "747-8"],
  ["B74S", "B747", "747SP"],
  ["B74R", "B747", "747SR"],
  ["BSCA", "B747", "747 SCA"],
  ["B752", "B757", "Boeing 757", "b757", "757", "757CargoW", "BLANK75"],
  ["B752", "B757", "757-200"],
  ["B753", "B757", "757-300"],
  ["B763", "B767", "Boeing 767", "b767", "767", "767CARGOW", "76WH"],
  ["B763", "B767", "767-300"],
  ["B762", "B767", "KC-767", "767-200"],
  ["B764", "B767", "767-400"],
  ["B77W", "B777", "Boeing 777", "b777", "777", "777WC", "77W"],
  ["B772", "B777", "777-200", "777-200ER"],
  ["B77W", "B777", "777-300", "777-300ER"],
  ["B77L", "B777", "777-200LR", "777F"],
  ["B778", "B777", "777-8"],
  ["B779", "B777", "777-9"],
  ["B789", "B787", "Boeing 787", "b787", "787", "78W"],
  ["B788", "B787", "787-8"],
  ["B789", "B787", "787-9"],
  ["B78X", "B787", "787-10"],
  ["DC10", "MD11", "DC-10", "DC-10-10", "DC-10-30"],
  ["MD11", "MD11", "McDonnell Douglas MD-11", "MD11W", "MD11WC"],
  ["MD90", "MD90", "McDonnell Douglas MD-90", "MD90W"],
  ["AT43", "ATR72", "ATR 42-300"],
  ["AT45", "ATR72", "ATR 42-500"],
  ["AT46", "ATR72", "ATR 42-600"],
  ["AT72", "ATR72", "ATR 72-200"],
  ["AT73", "ATR72", "ATR 72-211", "ATR 72-212"],
  ["AT75", "ATR72", "ATR 72-500"],
  ["AT76", "ATR72", "ATR 72", "ATR72F", "ATR 72-600"],
  ["DH8A", "Q400", "Dash 8-100"],
  ["DH8B", "Q400", "Dash 8-200"],
  ["DH8C", "Q400", "Dash 8-300"],
  ["DH8D", "Q400", "Bombardier Q400", "q400", "Q4w", "Dash 8", "Dash 8-400"],
  ["E190", "E190", "Embraer E190", "E190-E2", "E195"],
  ["CRJ1", "CRJ700", "CRJ100"],
  ["CRJ2", "CRJ700", "CRJ200"],
  ["CRJ7", "CRJ700", "Bombardier CRJ700", "crj700", "CRJW"],
  ["CRJ9", "CRJ700", "CRJ900"],
  ["CRJX", "CRJ700", "CRJ1000"],
  ["DHC6", "DHC6", "DHC-6 Twin Otter", "Twin Otter", "TOB"],
  ["C208", "CARAVAN", "Cessna Caravan", "caravan", "CessnaCar", "CaravanCargoicon", "Caravanicon", "Skydiveicon", "Cessna 208"],
  ["C402", "C402", "Cessna 402", "402", "402w"],
  ["C172", "C172", "Cessna 172 Skyhawk", "Cessna 172", "172", "172icon"],
  ["C172", "C172", "Cessna 172 Amphibian", "c172-float", "172Watericon", "172 Amphibian", "C172 Amphibian"],
  ["C182", "C182", "Cessna 182 Skylane", "Cessna 182", "182", "182icon"],
  ["C182", "C182", "Cessna 182 Amphibian", "c182-float", "182Watericon", "182 Amphibian", "C182 Amphibian"],
  ["P28A", "PA28", "Piper PA-28 Cherokee", "pa28", "Piper PA-28", "Cherokee", "Piper Cherokee"],
  ["J3", "CUB", "Piper Cub", "cub", "Piper J-3", "J-3 Cub", "Piper", "CIB"],
  ["E300", "EXTRA300", "Extra 300S", "extra300", "Extra"],
  ["SF50", "SF50", "Cirrus Vision SF50", "Cirrus SF50", "Vision Jet", "13349278477"],
  ["LJ45", "LJ45", "Bombardier Learjet 45", "learjet", "Learjet 45", "Leajetw", "LEAJET"],
  ["C17", "C17", "Boeing C-17 Globemaster III", "Boeing C-17", "Globemaster"],
  ["C130", "C130", "Lockheed C-130 Hercules", "Lockheed C-130", "C130 Preview", "Hercules"],
  ["C30J", "C130", "KC-130J"],
  ["P8", "P8", "Boeing P-8 Poseidon", "Boeing P-8", "P-8 Poseidon", "P-8 Posedion", "Poseidon"],
  ["E3TF", "E3", "E-3 Sentry AWACS", "e3", "E-3 Sentry", "AWACS", "Sentry"],
  ["C135", "EC18", "EC-18B ARIA", "ec18", "Bignose", "ARIA"],
  ["B2", "B2", "B-2 Spirit", "Spirit"],
  ["F14", "F14", "F-14 Tomcat", "F14SP", "Tomcat"],
  ["F15", "F15", "F-15E Strike Eagle", "F-15E", "Strike Eagle"],
  ["F16", "F16", "F-16 Fighting Falcon", "Fighting Falcon", "Viper"],
  ["F18S", "F18", "F/A-18 Super Hornet", "fa18", "F18", "Super Hornet", "Standardf18"],
  ["F22", "F22", "F-22 Raptor", "Raptor"],
  ["F35", "F35", "F-35B Lightning II", "Lightning II", "Defaultf35"],
  ["EUFI", "EUFI", "Eurofighter Typhoon", "eurofighter", "Typhoon", "EurofighterPreview"],
  ["SU27", "SU27", "Sukhoi Su-27", "Flanker"],
  ["SU57", "SU57", "Sukhoi Su-57", "Felon", "SU-57 Grey Splinter"],
  ["HAWK", "HAWK", "Hawk T1", "T1B", "Red Arrows"],
  ["A10", "A10", "A-10 Warthog", "Warthog", "Thunderbolt II"],
  ["F4", "F4", "F-4 Phantom II", "F-4 Phantom", "Phantom"],
  ["LTNG", "EEL", "English Electric Lightning", "eel", "Lightning", "EELsilver"],
  ["VULC", "VULCAN", "Avro Vulcan", "vulcan", "AVROV"],
  ["HAR", "HARRIER", "Hawker Harrier", "harrier"],
  ["SR71", "SR71", "Lockheed SR-71 Blackbird", "Blackbird"],
  ["MG15", "MIG15", "MiG-15", "MiGSilver", "MiG"],
  ["DR1", "DR1", "Fokker Dr.I", "Fokker Dr1", "Fokker", "Triplane"],
  ["ZERO", "A6M", "A6M Zero", "a6m"],
  ["HURI", "HURRICANE", "Hawker Hurricane", "hurricane"],
  ["P51", "P51", "P-51 Mustang", "Mustang"],
  ["CORS", "F4U", "F4U Corsair", "f4u", "Corsair"],
  ["P38", "P38", "P-38 Lightning", "P38NeoSil"],
  ["B29", "B29", "Boeing B-29 Superfortress", "B-29 Superfortress", "Superfortress"],
  ["WF", "WRIGHT", "Wright Flyer", "wright", "Wright Brothers Plane"],
  ["CONC", "CONCORDE", "Concorde", "CWN1"],
  ["A3ST", "BELUGA", "Airbus BelugaXL", "beluga", "BelugaXL", "Beluga1"],
  ["BLCF", "DREAMLIFTER", "Boeing Dreamlifter", "dreamlifter"],
  ["A225", "AN225", "Antonov An-225", "an225", "AN-225SelectionIcon", "Mriya"],
  ["AN22", "AN22", "Antonov An-22", "AN22 PTFS", "Antei"],
];

// TACAN is a military navigation aid. Civil aircraft can use the VOR/DME
// part of a VORTAC, but they cannot use a TACAN-only station.
const TACAN_AIRCRAFT = new Set([
  "C17", "C130", "C30J", "P8", "E3TF", "C135", "B2", "F14", "F15", "F16",
  "F18S", "F22", "F35", "EUFI", "SU27", "SU57", "HAWK", "A10", "F4", "LTNG",
  "VULC", "HAR", "SR71",
]);

const AIRCRAFT_BY_NAME = new Map();
// Every designator the box can offer, with the names and variants it answers
// to. One code can appear on several rows (B738 is both "Boeing 737" and
// "737-800"), so the rows are joined under one option.
const AIRCRAFT_MENU_OPTIONS = [];
const AIRCRAFT_MENU_BY_CODE = new Map();
const AIRCRAFT_FAMILY_NAMES = new Map();
for (const [icao, game, ...names] of AIRCRAFT_TABLE) {
  AIRCRAFT_BY_NAME.set(aircraftKey(icao), { icao, game });
  for (const name of names) AIRCRAFT_BY_NAME.set(aircraftKey(name), { icao, game });
  if (!AIRCRAFT_FAMILY_NAMES.has(game)) AIRCRAFT_FAMILY_NAMES.set(game, []);
  const family = AIRCRAFT_FAMILY_NAMES.get(game);
  let option = AIRCRAFT_MENU_BY_CODE.get(icao);
  if (!option) {
    option = { code: icao, game, names: [] };
    AIRCRAFT_MENU_BY_CODE.set(icao, option);
    AIRCRAFT_MENU_OPTIONS.push(option);
  }
  for (const name of names) {
    const text = String(name || "").trim();
    if (!text) continue;
    if (!option.names.includes(text)) option.names.push(text);
    if (!family.includes(text)) family.push(text);
  }
}
const humanAircraftName = (name) => {
  if (!name || /(icon|preview)$/i.test(name)) return false;
  if (/^[a-z0-9]+$/.test(name)) return false;
  return /[a-z]/.test(name) || /-/.test(name);
};
const AIRCRAFT_FAMILY_LABEL = new Map();
for (const [game, names] of AIRCRAFT_FAMILY_NAMES) {
  const human = names.filter(humanAircraftName);
  AIRCRAFT_FAMILY_LABEL.set(
    game,
    human.find((name) => / /.test(name)) || human[0] || game
  );
}
for (const option of AIRCRAFT_MENU_OPTIONS) {
  const family = AIRCRAFT_FAMILY_NAMES.get(option.game) || [];
  const familyLabel = AIRCRAFT_FAMILY_LABEL.get(option.game) || "";
  // Human names for display: the family label plus this code's own variants.
  const shown = option.names.filter((name) => humanAircraftName(name) && name !== familyLabel);
  option.detail = [familyLabel, ...shown].filter(Boolean).join(" / ");
  option.search = [option.code, ...family, ...option.names].join(" ").toUpperCase();
}

/** Split the trailing /WTC from an aircraft box value: C172/L gives C172. */
function aircraftBase(value) {
  return String(value ?? "").trim().replace(/\s*\/\s*[LMHJS]\s*$/i, "").trim();
}

/** The wake letter typed after the slash, if the value carries one. */
function aircraftWakeCode(value) {
  const match = String(value ?? "").trim().match(/\/\s*([LMHJS])\s*$/i);
  return match ? match[1].toUpperCase() : "";
}

function aircraftKey(value) {
  return aircraftBase(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// The makers the game and the feed put in front of a model name: "Airbus
// A350-1000" and "Boeing 737-800" name the same variants as "A350-1000" and
// "737-800", and the maker is not part of the ICAO code.
const AIRCRAFT_MAKERS = [
  "mcdonnelldouglas", "bombardier", "lockheed", "antonov", "embraer",
  "sukhoi", "hawker", "cessna", "fokker", "douglas", "airbus", "boeing",
  "piper", "atr",
];

/** The ICAO code and the game's family name for one type name or code. */
function aircraftTypeInfo(value) {
  const key = aircraftKey(value);
  if (!key) return null;
  const exact = AIRCRAFT_BY_NAME.get(key);
  if (exact) return exact;
  for (const maker of AIRCRAFT_MAKERS) {
    if (!key.startsWith(maker) || key.length <= maker.length) continue;
    const model = AIRCRAFT_BY_NAME.get(key.slice(maker.length));
    if (model) return model;
  }
  return null;
}

/** The message for a TACAN fix when the selected aircraft cannot use it. */
function tacanProblem(fix, value) {
  const info = aircraftTypeInfo(value);
  if (info && TACAN_AIRCRAFT.has(info.icao)) return "";
  const id = String(fix?.id || "").toUpperCase();
  const name = aircraftBase(value);
  if (!name) return `${id} is a TACAN. Pick a military aircraft to use TACAN.`;
  return `${id} is a TACAN. ${name} cannot use TACAN. Pick a military aircraft or a VORTAC.`;
}

/** The sheet's own aircraft: its ICAO code, with the variant when it is known. */
function aircraftAutofill(ctx) {
  const own = ctx.me?.aircraft || {};
  for (const name of [own.feedType, own.label, own.key, ctx.me?.type]) {
    const info = aircraftTypeInfo(name);
    if (info) return info.icao;
  }
  return String(own.label || ctx.me?.type || "").trim().toUpperCase();
}

/** The type shown in the Aircraft box: the ICAO designator only. */
function aircraftShown(value) {
  const base = aircraftBase(value);
  if (!base) return "";
  return (aircraftTypeInfo(base)?.icao || base).toUpperCase();
}

/** The aircraft filed in the command: the ICAO type code plus WTC (B77W/M). */
function aircraftFiledName(value, wake) {
  const raw = aircraftBase(value).replace(/\s+/g, " ").toUpperCase();
  if (!raw) return "";
  const name = aircraftTypeInfo(raw)?.icao || raw;
  const letter = wakeLetter(wake) || aircraftWakeCode(value);
  return letter ? `${name}/${letter}` : name;
}

/** Whether an aircraft name or code is the aeroplane in the feed. */
function aircraftMatches(value, own) {
  if (!own) return false;
  const wanted = aircraftKey(value);
  if (!wanted) return false;
  const info = aircraftTypeInfo(value);
  return [own.feedType, own.label, own.key].some((name) => {
    if (aircraftKey(name) === wanted) return true;
    const other = aircraftTypeInfo(name);
    return Boolean(info && other && info.icao === other.icao);
  });
}

// MTOW in kilograms by the game's short aircraft family, for the wake category:
// Light at or below 7,000 kg, Medium at or below 136,000 kg, Heavy above that.
// The A380 is the Super category whatever its weight prints.
const WAKE_MTOW_KG = {
  A10: 23000, A220: 70900, A320: 78000, A330: 242000, A340: 380000, A350: 319000,
  A380: 575000, A6M: 2950, AN22: 250000, AN225: 640000, ATR72: 23000, B2: 168600,
  B29: 63000, B727: 95000, B737: 79000, B747: 447700, B757: 115700, B767: 186900,
  B777: 351500, B787: 254000, BELUGA: 155000, C130: 70300, C17: 265350, C172: 1111,
  C182: 1406, C402: 3175, CARAVAN: 3970, CONCORDE: 185000, CRJ700: 34000, CUB: 599,
  DHC6: 5670, DR1: 586, DREAMLIFTER: 364000, E190: 51800, E3: 156000, EC18: 152000,
  EEL: 18000, EUFI: 23500, EXTRA300: 950, F14: 33700, F15: 36700, F16: 19200,
  F18: 29900, F22: 38000, F35: 31800, F4: 28000, F4U: 6650, HARRIER: 11800,
  HAWK: 5700, HURRICANE: 3950, LJ45: 9752, MD11: 286000, MD90: 72600, MIG15: 5130,
  P38: 7940, P51: 5490, P8: 85800, PA28: 1157, Q400: 29500, SF50: 2722,
  SR71: 78000, SU27: 30450, SU57: 35000, VULCAN: 100000, WRIGHT: 338,
};

/** The ICAO wake turbulence letter: L, M, H and J for Super (the A380). */
function wakeLetter(category) {
  const kind = String(category || "").trim().toUpperCase();
  if (kind === "LIGHT") return "L";
  if (kind === "MEDIUM") return "M";
  if (kind === "HEAVY") return "H";
  if (kind === "SUPER") return "J";
  return "";
}

/** The wake category for an aircraft name or ICAO code, from its MTOW. */
function wakeCategoryFor(value) {
  const info = aircraftTypeInfo(value);
  if (!info) return "";
  if (info.game === "A380") return "SUPER";
  const mtow = WAKE_MTOW_KG[info.game] ?? WAKE_MTOW_KG[info.icao];
  if (!mtow) return "";
  if (mtow <= 7000) return "LIGHT";
  if (mtow <= 136000) return "MEDIUM";
  return "HEAVY";
}

// ------------------------------------------------------- levels & discord

/**
 * The route as the game is given it: departure runway, the route, arrival
 * runway - "25L NOONU TALIS 08".
 *
 * The sheet keeps each runway in its own box, but the game reads the runway
 * off the route: the line it draws starts at that threshold rather than at the
 * field. A runway the route already names is not repeated.
 */
function routeWithRunways(route) {
  const tokens = tokenList(route);
  const dep = String(Draft.depRwy || "").trim().toUpperCase();
  const arr = String((isVfr() ? "" : Draft.arrRwy) || "").trim().toUpperCase();
  if (dep && !tokens.includes(dep)) tokens.unshift(dep);
  if (arr && arr !== dep && !tokens.includes(arr)) tokens.push(arr);
  return tokens.join(" ") || "DCT";
}

/** The whole route as the nav log reads it: both fields, runways and every token. */
function liveRouteText() {
  const dep = String(Draft.dep || "").trim().toUpperCase();
  const arr = String(planArrival() || "").trim().toUpperCase();
  const route = routeWithRunways(Draft.route).trim().toUpperCase();
  return [dep, route, arr].filter(Boolean).join(" ") || "\u2014";
}

/** The radio word of the airline behind the callsign, when the table knows it. */
function autoRtf(callsign, ingame) {
  const raw = String(callsign || "").trim().toUpperCase();
  // NTR callsigns are pronounced NITRO, even though no airline table entry
  // carries that designator.
  if (raw.startsWith("NTR")) return "NITRO";
  const squashed = raw.replace(/\s+/g, "");
  const airline =
    (raw ? airlineFor(raw) || (squashed !== raw ? airlineFor(squashed) : null) : null) ||
    airlineFor(ingame);
  return String(airline?.telephony || "").replace(/\s+/g, " ").trim().toUpperCase();
}

/**
 * Whether the sheet should add the `/RTF` suffix. The server turns a saved
 * draft's booleans into strings, so both `true` and "true" mean the box is on.
 */
function rtfRequested() {
  const value = Draft.rtf;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["false", "0", "off", "no", ""].includes(text)) return false;
    if (["true", "1", "on", "yes"].includes(text)) return true;
  }
  return value === undefined ? true : Boolean(value);
}

/** Whether the sheet should add the `/RMK` suffix with the remarks text. */
function rmkRequested() {
  const value = Draft.rmk;
  if (value === undefined) return Boolean(String(Draft.remarks || "").trim());
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["false", "0", "off", "no", ""].includes(text)) return false;
    if (["true", "1", "on", "yes"].includes(text)) return true;
  }
  return Boolean(value);
}

/** The pronunciation sent after /RTF: the airline's word for the callsign. */
function rtfValue() {
  return String(Draft.rtfText || "").trim().toUpperCase() || autoRtf(Draft.callsign, Draft.ingame);
}

/**
 * The exact string a pilot pastes into Discord.
 *
 * The order is the bot's own: callsign, aircraft, rules, the two fields, the
 * level, the in-game callsign, the route and the optional in-game name. Both
 * fields are the game's names, not their ICAOs, and an empty optional field is
 * left out rather than sent as a blank.
 */
function discordCommand(ctx) {
  const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  const upper = (value) => clean(value).toUpperCase();
  // Remarks go on the end of the route as RMK/"text", not as a remarks:
  // option: that is the form the game reads. RTF/"word" carries the callsign
  // pronunciation when the box is ticked, so a controller can say an unusual
  // airline word aloud. A double quote inside the text would end the quoted
  // part early, so it is dropped.
  const remarks = rmkRequested() ? upper(Draft.remarks).replace(/"/g, "") : "";
  const rtf = rtfRequested() ? upper(rtfValue()).replace(/"/g, "") : "";
  let route = upper(routeWithRunways(Draft.route));
  if (remarks) route = `${route} RMK/"${remarks}"`;
  if (rtf) route = `${route} RTF/"${rtf}"`;
  const options = [
    ["callsign", upper(Draft.callsign)],
    ["aircraft", aircraftFiledName(Draft.aircraft, Draft.wake)],
    ["flightrules", upper(Draft.rules)],
    // The bot is case sensitive: keep the game's own field names as cased
    // in GAME_AIRPORT_NAMES instead of turning them into capitals.
    ["departing", clean(gameAirportName(Draft.dep))],
    ["arriving", clean(gameAirportName(planArrival()))],
    ["flightlevel", levelNumber(Draft.level)],
    ["ingamecallsign", ingameNumber(Draft.ingame)],
    ["route", route],
    // The in-game name keeps its case and its characters exactly as typed.
    ["ingamename", clean(Draft.ingameName)],
  ];
  const parts = [];
  for (const [key, raw] of options) {
    const value = clean(raw);
    if (!value) continue;
    parts.push(`${key}:${value}`);
  }
  return `/createflightplan ${parts.join(" ")}`.trim();
}

/** The digits of a level: the pilot types FL240 or 240, the bot reads 240. */
function levelNumber(value) {
  // Said the way a controller says it - FL240, fl 240, 240 - and filed the way
  // the bot wants it: the number alone, with no flight-level prefix in front.
  return String(value ?? "")
    .toUpperCase()
    .replace(/^FL\s*/, "")
    .replace(/\s+/g, "")
    .replace(/[^0-9]/g, "");
}

/** Clipboard, with the old selection trick for webviews that withhold the API. */
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the textarea */
  }
  try {
    const holder = el("textarea", { style: "position:fixed;left:-9999px;top:0;opacity:0" });
    holder.value = text;
    document.body.append(holder);
    holder.select();
    const copied = document.execCommand("copy");
    holder.remove();
    return copied;
  } catch {
    return false;
  }
}

let clockTimer = 0;

/** Everything that depends on the draft, redrawn from it. */
function refresh(ctx, options = {}) {
  if (!view) return;
  syncInputs(ctx, options);
  syncLog(ctx);
  syncFiled(ctx);
  syncDiscord(ctx);
}

function sync(ctx) {
  if (!view) return;
  syncInputs(ctx, {});
  syncLog(ctx);
  syncFiled(ctx);
  syncDiscord(ctx);
}

function syncInputs(ctx, { keepFocus = false } = {}) {
  const meta = ctx.meta;
  const vfr = isVfr();
  // A VFR flight is one airport: the single field fills both ends, and the
  // arrival side of an IFR sheet does not leak into the command.
  const vfrPlanStar = vfr && planItems(Draft.plan).some((item) => item.kind === "star");
  if (vfr && (Draft.arr !== Draft.dep || Draft.arrRwy || Draft.appr || Draft.apprPlate || Draft.star || Draft.starTrans || vfrPlanStar)) {
    Draft.arr = Draft.dep;
    Draft.arrRwy = "";
    Draft.appr = "";
    Draft.apprPlate = "";
    Draft.star = "";
    Draft.starTrans = "";
    dropPlanKinds(["star"]);
    saveDraft();
  }
  view.depField.querySelector("span").textContent = vfr ? "Airport" : "Departure";
  view.arrField.hidden = vfr;
  view.arrRwyField.hidden = vfr;
  view.endsRow.classList.toggle("is-vfr", vfr);
  view.levelField.querySelector("span").textContent = vfr ? "VFR altitude" : "Flight level";
  view.levelInput.placeholder = vfr ? "020" : "FL240";
  setOptions(
    view.depSelect,
    [{ value: "", label: vfr ? "Airport" : "Departure", placeholder: true }, ...airportOptions(meta)],
    Draft.dep
  );
  setOptions(
    view.arrSelect,
    [{ value: "", label: "Arrival", placeholder: true }, ...airportOptions(meta)],
    Draft.arr
  );
  setOptions(view.depRwy, runwayOptions(meta, Draft.dep), Draft.depRwy);
  setOptions(view.arrRwy, runwayOptions(meta, Draft.arr), Draft.arrRwy);
  const noArrival = !String(Draft.arr || "").trim();
  const apprOptions = approachOptions(meta, Draft.arr, Draft.arrRwy);
  // No arrival airport yet: every aid and the row's title are greyed out and
  // nothing can be picked until the pilot chooses where the flight lands.
  if (noArrival) for (const option of apprOptions) option.available = false;
  const availableAids = new Set(
    apprOptions
      .filter((option) => option.available !== false)
      .map((option) => option.value)
      .filter(Boolean)
  );
  const pickedAids = new Set(
    [...approachSelection(Draft.appr)].filter((kind) => availableAids.has(kind))
  );
  // A choice that belongs to the field that has just gone is not kept: the list
  // is the arrival's, so every selected aid has to be one of its own.
  const pickedValue = approachValue(pickedAids);
  if (Draft.appr !== pickedValue) {
    Draft.appr = pickedValue;
    saveDraft();
  }
  // The row stays visible for IFR: the aids the field does not publish stay
  // visible but greyed out and disabled. VFR has no approach charts: the pack
  // holds the ground chart and the VFR chart, so the row is hidden there.
  view.apprRow.hidden = vfr;
  view.apprRow.classList.toggle("is-idle", noArrival);
  setApproachOptions(view.arrAppr, apprOptions, pickedAids);
  // The chart choice: one chart is taken on its own, several ask the pilot.
  const charts = vfr ? [] : approachCharts(meta, Draft.arr, Draft.arrRwy, pickedAids);
  let plateValue = String(Draft.apprPlate || "");
  if (!charts.some((plate) => plate.file === plateValue)) {
    plateValue = charts.length === 1 ? charts[0].file : "";
    if (Draft.apprPlate !== plateValue) {
      Draft.apprPlate = plateValue;
      saveDraft();
    }
  }
  const plateField = view.arrPlate.closest(".efb-field");
  if (plateField) plateField.hidden = vfr || charts.length <= 1;
  setOptions(
    view.arrPlate,
    [
      { value: "", label: "Choose chart", placeholder: true },
      ...charts.map((plate) => ({ value: plate.file, label: `${plate.title} (${plate.id})` })),
    ],
    plateValue
  );
  if (view.rules.value !== Draft.rules) view.rules.value = Draft.rules;
  const wakeValue = String(Draft.wake || "").trim().toUpperCase();
  if (Draft.wake !== wakeValue) Draft.wake = wakeValue;

  // A blank sheet fills itself in from what the app already knows: the pilot's
  // in-game callsign, the type in the feed and the name on the aircraft. The
  // flight callsign is the pilot's own label and is never copied from it.
  // Anything the pilot has typed wins; these are only a starting point.
  if (!fillLocked) {
    let filled = false;
    if (!Draft.ingame && ctx.callsign) {
      Draft.ingame = ctx.callsign;
      filled = true;
    }
    if (!Draft.aircraft) {
      const code = aircraftAutofill(ctx);
      if (code) {
        Draft.aircraft = code;
        filled = true;
      }
    }
    const wakeShip = Draft.aircraft || aircraftAutofill(ctx) || "";
    const autoWake = wakeCategoryFor(wakeShip);
    if (autoWake && (!Draft.wake || Draft.wake === wakeAuto)) {
      if (Draft.wake !== autoWake) {
        Draft.wake = autoWake;
        filled = true;
      }
      wakeAuto = autoWake;
    }
    if (!Draft.ingameName && ctx.me?.player) {
      Draft.ingameName = String(ctx.me.player);
      filled = true;
    }
    if (filled) saveDraft();
  }
  const wakeShown = String(Draft.wake || "").trim().toUpperCase();
  if (view.wake.value !== wakeShown) view.wake.value = wakeShown;
  // The Aircraft box is the ICAO designator only; the wake category lives in
  // its own picker and is added to the filed command as TYPE/WTC.
  if (document.activeElement !== view.aircraftInput) {
    const shownAircraft = aircraftShown(Draft.aircraft, Draft.wake);
    if (shownAircraft && Draft.aircraft !== shownAircraft) {
      Draft.aircraft = shownAircraft;
      saveDraft();
    }
  }

  const pairs = [
    [view.callsign, "callsign"],
    [view.ingame, "ingame"],
    [view.aircraftInput, "aircraft"],
    [view.ingameName, "ingameName"],
    [view.remarksInput, "remarks"],
    [view.rtfTextInput, "rtfText"],
    [view.levelInput, "level"],
    [view.routeInput, "route"],
  ];
  let normalised = false;
  for (const [node, key] of pairs) {
    let value = String(Draft[key] ?? "");
    // Everything on the sheet is in capitals except the two game names.
    if (key !== "ingame" && key !== "ingameName") {
      const upperValue = value.toUpperCase();
      if (upperValue !== value) {
        Draft[key] = upperValue;
        value = upperValue;
        normalised = true;
      }
    }
    // Never fight the pilot for the caret: the field being typed in is already
    // showing what the draft holds.
    if (node === document.activeElement) continue;
    if (node.value !== value) node.value = value;
  }
  if (normalised) saveDraft();
  const rtfOn = rtfRequested();
  if (view.rtfBox.checked !== rtfOn) view.rtfBox.checked = rtfOn;
  view.rtfToggle.classList.toggle("is-on", rtfOn);
  view.rtfTextInput.disabled = !rtfOn;
  view.rtfTextInput.placeholder = autoRtf(Draft.callsign, Draft.ingame) || "Optional";
  const rmkOn = rmkRequested();
  if (view.rmkBox.checked !== rmkOn) view.rmkBox.checked = rmkOn;
  view.rmkToggle.classList.toggle("is-on", rmkOn);
  view.remarksInput.disabled = !rmkOn;
  syncRoute(ctx);
  if (!keepFocus) syncDatalist(ctx);
}

/**
 * The route line: four modes, and only the controls that mode needs.
 *
 * RDR VECT and GPS DIRECT are literal filings; CUSTOM is the free-text box;
 * ADVANCED is the ordered planner whose programmed items compose the route.
 */
function syncRoute(ctx) {
  // The suggestion list is not closed here: a feed tick redraws the sheet
  // while the pilot types, and closing it here made the list vanish with
  // every blink. Its own handlers close it on blur, pick, Escape or pick-up.
  const vfr = isVfr();
  const modes = routeModesFor(vfr);
  const allowed = new Set(modes.map((item) => item.value));
  const rawMode = String(Draft.routeMode || "");
  let mode = allowed.has(rawMode) ? rawMode : "";
  if (!mode && !vfr && (rawMode === "proc" || rawMode === "waypoint")) mode = "advanced";
  if (!mode) {
    // Changing rules changes the set of route types. Fall to the first VFR
    // mode or to custom IFR, and drop the literal route of the other rules.
    if (vfr) Draft.route = "LEFT HAND CIRCUITS";
    else if (fixedRoute(rawMode)) Draft.route = "";
    mode = vfr ? "left" : "custom";
    Draft.routeMode = mode;
    saveDraft();
  } else if (Draft.routeMode !== mode) {
    Draft.routeMode = mode;
    saveDraft();
  }
  const signature = modes.map((item) => item.value).join("|");
  if (view.routeMode.dataset.signature !== signature) {
    view.routeMode.innerHTML = "";
    view.routeMode.append(
      ...modes.map((item) =>
        el("button", {
          type: "button",
          class: "efb-route-mode",
          "data-mode": item.value,
          text: item.label,
          title: `File the route as ${item.label}`,
        })
      )
    );
    view.routeMode.dataset.signature = signature;
  }
  for (const button of view.routeMode.querySelectorAll(".efb-route-mode")) {
    const on = button.dataset.mode === mode;
    button.classList.toggle("is-on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  }

  // An older procedure or waypoint draft becomes an advanced plan once. The
  // legacy fields are cleared afterwards so deleting every item leaves an empty
  // plan rather than bringing the old route back on the next sync.
  if (mode === "advanced") {
    const current = normalizePlan(Draft.plan);
    const legacyMode = rawMode === "proc" || rawMode === "waypoint";
    const legacyFields = Boolean(
      Draft.sid || Draft.sidTrans || Draft.star || Draft.starTrans || String(Draft.via || "").trim()
    );
    if (legacyMode || (!current.length && legacyFields)) {
      const seeded = planFromLegacy(ctx, rawMode);
      Draft.plan = seeded.length ? seeded : current;
      Draft.sid = "";
      Draft.sidTrans = "";
      Draft.star = "";
      Draft.starTrans = "";
      Draft.via = "";
      saveDraft();
    } else {
      let changed = false;
      if (legacyFields) {
        Draft.sid = "";
        Draft.sidTrans = "";
        Draft.star = "";
        Draft.starTrans = "";
        Draft.via = "";
        changed = true;
      }
      if (JSON.stringify(Draft.plan) !== JSON.stringify(current)) {
        Draft.plan = current;
        changed = true;
      }
      if (changed) saveDraft();
    }
  }

  // Each mode owns its route string. A field or plan change has already built
  // it; this keeps a reopened sheet honest.
  const literal = fixedRoute(mode);
  if (literal && Draft.route !== literal) {
    Draft.route = literal;
    saveDraft();
  } else if (mode === "advanced") {
    const composed = composeAdvancedRoute();
    if (Draft.route !== composed) {
      Draft.route = composed;
      saveDraft();
    }
  }

  const custom = mode === "custom";
  const skyart = mode === "skyart";
  const freeText = custom || skyart;
  const advanced = mode === "advanced";
  const customRoute = custom && String(Draft.route || "").trim() !== "";
  view.routeInput.hidden = !freeText;
  view.routeLine.hidden = !freeText;
  view.routeNote.hidden = skyart ? false : !customRoute;
  view.routeNote.textContent = skyart
    ? "SKYART ROUTE: ADD, MOVE, RESIZE AND SET THE OPACITY OF AN IMAGE ON THE NAVIGATION PAGE. NO MAGIC FILL."
    : customRoute
      ? "CUSTOM ROUTE: UNKNOWN FIXES ARE IGNORED. NOT SHOWN ON THE NAVIGATION MAP."
      : "";
  view.planBuilder.hidden = !advanced;
  if (freeText && document.activeElement !== view.routeInput && view.routeInput.value !== Draft.route) {
    view.routeInput.value = Draft.route;
  }

  if (advanced) {
    const type = PLAN_KIND_VALUES.has(view.planType) ? view.planType : "wpt";
    view.planType = type;
    for (const button of view.planKinds.querySelectorAll(".efb-plan-type")) {
      const on = button.dataset.kind === type;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    }
    const named = type !== "vect" && type !== "direct";
    const needsTrans = type === "sid" || type === "star";
    view.planValueField.hidden = !named;
    view.planTransField.hidden = !needsTrans;
    view.planValueField.querySelector("span").textContent = PLAN_KIND_LABELS[type] || "IDENT";
    view.planTrans.placeholder = type === "star" ? "SEEKS" : "DINER";
    // The suggestions are drawn in the page, not in the browser's native
    // datalist popup: a native list opens over it and fights the mouse. The
    // value box never takes a list attribute, the same as the aircraft box.
    view.planValue.removeAttribute("list");
    view.planTrans.removeAttribute("list");
    view.planAdd.textContent = "ADD";
    view.planAdd.title =
      type === "vect"
        ? "Add RDR VECT to the route"
        : type === "direct"
          ? "Add GPS DIRECT to the route"
          : `Add this ${(PLAN_KIND_LABELS[type] || "item").toLowerCase()} to the route`;

    const table = indexes(ctx.meta, ctx.fixes || []);
    const items = planItems(Draft.plan);
    // Suggestions follow the plan: SID and STAR plates for the chosen field,
    // airways through the last fix, and fixes on the airway just entered.
    const advice = planOptions(ctx, type, items);
    const planStep = planState(items, indexes(ctx.meta, ctx.fixes || []));
    const allFixes = (ctx.fixes || []).slice().sort((a, b) => a.id.localeCompare(b.id));
    setDatalist(view.sidList, procedureNames(ctx.meta, Draft.dep, "SID"));
    setDatalist(view.starList, procedureNames(ctx.meta, Draft.arr, "STAR"));
    setDatalist(
      view.waypointList,
      type === "wpt" ? advice.options : allFixes.map((fix) => fix.id)
    );
    setDatalist(
      view.vorList,
      type === "vor" ? advice.options : allFixes.filter(fixIsVor).map((fix) => fix.id)
    );
    setDatalist(view.airwayList, type === "awy" ? advice.options : [...table.airways.keys()].sort());
    const placeholders = { wpt: "LOGAN", vor: "ROCK", awy: "T18", sid: "ASTRO1", star: "DINER1" };
    view.planValue.placeholder = advice.options[0] || placeholders[type] || "";
    if (type === "sid" || type === "star") view.planTrans.placeholder = type === "star" ? "SEEKS" : "DINER";
    if (advice.empty) setPlanNote(advice.empty, true);
    else if (planStep.airway) {
      setPlanNote(
        `Airway ${planStep.airway} added. Add a fix on it to leave it, or any other fix to go direct.`,
        false
      );
    } else setPlanNote("", false);
    const lost = new Set();
    view.planList.replaceChildren(
      ...items.map((item, index) => {
        const grabbed = view.planGrab === index;
        for (const token of tokenList(planItemTokens(item).join(" "))) {
          if (SKIP.has(token)) continue;
          if (classify(token, table).kind === "unplaced") lost.add(token);
        }
        const label = PLAN_KIND_LABELS[item.kind] || item.kind.toUpperCase();
        const shown =
          item.kind === "sid" || item.kind === "star"
            ? item.trans
              ? planItemTokens(item).join(" ")
              : item.value
            : item.value;
        return el("li", {
          class: `efb-plan-item${grabbed ? " is-grabbed" : ""}`,
          "data-plan-kind": item.kind,
          "data-index": String(index),
          tabindex: "0",
          "aria-grabbed": String(grabbed),
        }, [
          el("b", { class: "efb-plan-kind", text: label }),
          el("span", { class: "efb-plan-value", text: shown }),
          el("div", { class: "efb-plan-keys" }, [
            el("button", {
              class: "efb-plan-key",
              type: "button",
              text: "\u2191",
              title: `Move ${label.toLowerCase()} earlier`,
              "aria-label": `Move ${label.toLowerCase()} earlier`,
              "data-plan-act": "up",
              "data-index": String(index),
              disabled: index === 0 ? "" : null,
            }),
            el("button", {
              class: "efb-plan-key",
              type: "button",
              text: "\u2193",
              title: `Move ${label.toLowerCase()} later`,
              "aria-label": `Move ${label.toLowerCase()} later`,
              "data-plan-act": "down",
              "data-index": String(index),
              disabled: index === items.length - 1 ? "" : null,
            }),
            el("button", {
              class: "efb-plan-key is-remove",
              type: "button",
              text: "\u00d7",
              title: `Remove ${label.toLowerCase()}`,
              "aria-label": `Remove ${label.toLowerCase()}`,
              "data-plan-act": "remove",
              "data-index": String(index),
            }),
          ]),
        ]);
      })
    );
    view.planEmpty.hidden = items.length > 0;
    view.planPreview.textContent = Draft.route || "DCT";
    const notes = [
      ...planProblems(ctx, items, { open: true }).map((problem) => problem.message.toUpperCase()),
      lost.size ? `NO POSITION ON THE MAP: ${[...lost].join(" ")}. CHECK THE SPELLING.` : "",
    ].filter(Boolean);
    view.planWarn.hidden = !notes.length;
    view.planWarn.textContent = notes.join(" \u00b7 ");
  } else {
    view.planWarn.hidden = true;
    view.planWarn.textContent = "";
    setPlanNote("", false);
  }
}

function syncDatalist(ctx) {
  // The live callsign list is a picker, not a text box. A callsign already in
  // the draft stays an option even if the feed has not listed it yet.
  const selected = String(Draft.ingame || "");
  const callsigns = [
    ...new Set((ctx.callsigns || []).map((name) => String(name || "")).filter(Boolean)),
  ];
  if (selected && !callsigns.includes(selected)) callsigns.unshift(selected);
  const callsignKey = callsigns.join("|");
  if (view.ingame.dataset.key !== callsignKey) {
    view.ingame.dataset.key = callsignKey;
    view.ingame.innerHTML = [
      `<option value="" disabled hidden${selected ? "" : " selected"}>Select callsign</option>`,
      ...callsigns.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`),
    ].join("");
  }
  if (view.ingame.value !== selected) view.ingame.value = selected;
  view.ingame.classList.toggle("is-placeholder", !selected);

  const seenTypes = new Set();
  const types = (ctx.meta?.aircraftTypes || [])
    .map((type) => aircraftTypeInfo(type.label)?.icao || String(type.label || "").trim().toUpperCase())
    .filter((label) => {
      if (!label || seenTypes.has(label)) return false;
      seenTypes.add(label);
      return true;
    });
  aircraftOptions = [...AIRCRAFT_MENU_OPTIONS];
  for (const code of types) {
    if (!AIRCRAFT_MENU_BY_CODE.has(code)) {
      aircraftOptions.push({ code, detail: "", search: code });
    }
  }
  if (view.aircraftList.dataset.count !== String(aircraftOptions.length)) {
    view.aircraftList.dataset.count = String(aircraftOptions.length);
    view.aircraftList.innerHTML = aircraftOptions.map((option) => `<option value="${esc(option.code)}"></option>`).join("");
  }
}

/**
 * Which part of the flight the strip is watching.
 *
 * The last couple of miles before the destination are still DEPARTING's
 * opposite: a flight is departing while it has flowed less than two miles
 * and it is enroute once it is under way. Arrival latches to the filed
 * plan, so a late or stale tick cannot take the word back.
 */
function flightPhase(remaining, total, { localVfr = null, arrived = false } = {}) {
  if (localVfr) {
    // A local VFR flight starts and ends at the same field, so zero miles left
    // is where it begins. Wait for the aircraft to fly and then stand still.
    if (localVfr.arrived) return "arrived";
    return localVfr.airborne ? "local" : "departing";
  }
  if (arrived) return "arrived";
  if (total >= 1 && remaining >= total - 2) return "departing";
  return "enroute";
}

/**
 * Miles from the aircraft to the filed destination field, or null when the
 * sheet cannot place either end. The destination's own position is preferred;
 * the nearest-field distance is the fallback when the meta table has no point.
 */
function destinationNm(ctx) {
  const me = ctx?.me;
  if (!me) return null;
  const wanted = String(planArrival() || "").toUpperCase();
  if (!wanted) return null;
  const airport = (ctx?.meta?.airports || []).find(
    (item) => String(item?.icao || "").toUpperCase() === wanted
  );
  if (
    airport &&
    Number.isFinite(Number(airport.x)) &&
    Number.isFinite(Number(airport.y)) &&
    Number.isFinite(Number(me.x)) &&
    Number.isFinite(Number(me.y))
  ) {
    return nm({ x: Number(me.x), y: Number(me.y) }, airportPoint(airport));
  }
  const near = me.nearest;
  if (
    near &&
    String(near.icao || "").toUpperCase() === wanted &&
    Number.isFinite(Number(near.distanceNm))
  ) {
    return Number(near.distanceNm);
  }
  return null;
}

/** The one line under the route: a phase, or the miles still to fly. */
function phaseLabel(phase, remaining) {
  if (phase === "arrived") return "ARRIVED";
  if (phase === "local") return "LOCAL FLIGHT";
  if (phase === "departing") return "DEPARTING";
  // Filed, but the server is not watching this aeroplane fly the plan, so
  // there are no miles to report. The strip says so rather than opening on
  // DEPARTING and staying there through the cruise.
  if (phase === "noroute") return "No route";
  return `${num(remaining, 1)} NM REMAINING`;
}

/**
 * The aircraft's place along a drawn route: miles flown to the point nearest
 * own ship, the route's own length, and the miles left.
 *
 * Progress follows the legs, not the field-to-field line: a route that dog-legs
 * through three fixes is longer than the straight line between its airports,
 * and measuring against that line makes a departure look half flown.
 */
function alongRoute(path, me) {
  const x = Number(me?.x);
  const y = Number(me?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const points = (path || []).filter(
    (point) => Number.isFinite(Number(point?.x)) && Number.isFinite(Number(point?.y))
  );
  if (points.length < 2) return null;
  let along = 0;
  let miss = Infinity;
  let flown = 0;
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1];
    const b = points[index];
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const length2 = vx * vx + vy * vy;
    const leg = nm(a, b);
    let t = 0;
    if (length2) {
      t = ((x - a.x) * vx + (y - a.y) * vy) / length2;
      t = Math.max(0, Math.min(1, t));
    }
    const off = nm({ x, y }, { x: a.x + vx * t, y: a.y + vy * t });
    if (off < miss) {
      miss = off;
      flown = along + t * leg;
    }
    along += leg;
  }
  // Off to one side is not off the flight: the miles flown are the miles to
  // the nearest point on the line, which is how the engine measures it too.
  // Refusing to place an aircraft that was more than 20 NM out is what left the
  // strip at 0% for a whole flight on the short hops this world is full of.
  return { flown, total: along, remaining: Math.max(0, along - flown) };
}

/**
 * Where the flight has got to, as this sheet can see it.
 *
 * Two sources, and the plan the seat is flying wins: the engine measures the
 * filed route against the same tick this sheet reads, so its line is the
 * flight. The sheet's own drawing stands in when the server is watching nothing
 * - a plan filed here that no seat has picked up. Walking the drawing first is
 * what parked the aeroplane at the departure for the whole flight: a sheet
 * whose line had drifted from the filed plan, or an aircraft off it, left the
 * strip reading 0% with the engine's own miles going unread beside it.
 *
 * `etaMin` is null when the aircraft is not making way. A stopped aeroplane has
 * no time to run, and the caller uses the plan's own arrival time instead.
 */
function liveProgress(ctx, log) {
  const me = ctx?.me;
  const attached = me?.route;
  // The attached route belongs to this sheet only when it is the same flight:
  // the same departure and the same arrival. A stale plan on the shelf - an
  // older leg, or one filed under a different in-game callsign - used to hand
  // the strip a reversed or tiny route, so the bar jumped to the far end with a
  // few tenths of a mile left while the aeroplane was still at the gate.
  const dep = String(Draft.dep || "").toUpperCase();
  const arr = String(planArrival() || "").toUpperCase();
  const sameEnds =
    Boolean(attached) &&
    String(attached.departing?.icao || "").toUpperCase() === dep &&
    String(attached.arriving?.icao || "").toUpperCase() === arr;
  const mine = sameEnds ? attached : null;
  if (!me && !mine) return null;
  const key = `${Draft.callsign}|${Draft.dep}|${Draft.arr}|${filedAt}`;
  if (arrival.key !== key) arrival = { key, atMin: null };
  if (arrivedPlan && arrivedPlan !== key) arrivedPlan = "";
  const localVfr =
    isVfr() &&
    String(Draft.dep || "").toUpperCase() === String(Draft.arr || "").toUpperCase();
  if (localVfr) {
    if (vfrLocal.key !== key) {
      vfrLocal = { key, airborne: false, stoppedAt: 0, arrived: false };
    }
    const clock = Number(ctx?.tick?.epoch) * 1000 || Date.now();
    if (me) {
      if (!me.ground) {
        vfrLocal.airborne = true;
        vfrLocal.stoppedAt = 0;
        vfrLocal.arrived = false;
      } else if (vfrLocal.airborne) {
        const nearest = me.nearest || {};
        const atField =
          String(nearest.icao || "").toUpperCase() === String(Draft.dep || "").toUpperCase() &&
          Number(nearest.distanceNm ?? 0) <= VFR_STOP_FIELD_NM;
        if ((Number(me.gs) || 0) <= 0 && atField) {
          if (!vfrLocal.stoppedAt) vfrLocal.stoppedAt = clock;
          if (clock - vfrLocal.stoppedAt > VFR_STOP_HOLD_MS) {
            vfrLocal.arrived = true;
            if (arrival.atMin === null) arrival.atMin = nowMinutes();
          }
        } else {
          vfrLocal.stoppedAt = 0;
        }
      }
    }
  }
  const destNm = destinationNm(ctx);
  // IFR arrival is about touchdown at the filed field: on the ground within a
  // mile of the destination, and slowing through 40 kt at least once. A route
  // left a tenth of a mile short after the landing used to keep the flight
  // from ever saying ARRIVED. VFR keeps its own full-stop rule.
  if (!isVfr() && me) {
    if (ifrAirborne.key !== key) ifrAirborne = { key, seen: false };
    if (!me.ground) ifrAirborne.seen = true;
    const ground = Boolean(me.ground);
    const gs = Number(me.gs) || 0;
    if (ifrAirborne.seen && ground && destNm !== null && destNm <= IFR_ARRIVAL_NM && gs < IFR_ARRIVAL_GS) {
      arrivedPlan = key;
      if (arrival.atMin === null) arrival.atMin = nowMinutes();
    }
  }
  const filed = Array.isArray(mine?.path) && mine.path.length > 1 ? mine.path : null;
  const drawn = planPath(Draft, ctx?.meta, ctx?.fixes);
  const walked = alongRoute(filed || (drawn.length > 1 ? drawn : mine?.path || []), me);
  let percent = 0;
  let remaining = log.total;
  let hasRoute = true;
  if (walked) {
    percent = walked.total ? walked.flown / walked.total : 0;
    remaining = walked.remaining;
  } else if (mine) {
    percent = Number(mine.progress) || 0;
    remaining = Number.isFinite(Number(mine.remainingNm))
      ? Number(mine.remainingNm)
      : Math.max(0, log.total * (1 - percent));
  } else if (localVfr) {
    // A local VFR flight has no field-to-field line to measure: the strip
    // watches the aircraft instead of a route that begins where it ends.
    percent = 0;
    remaining = 0;
  } else {
    // On the feed, but no line to walk and no route from the engine.
    hasRoute = false;
  }
  percent = Math.max(0, Math.min(1, percent));
  // A non-local VFR flight still closes on the remaining-miles rule; the new
  // touchdown rule is for IFR only.
  if (hasRoute && isVfr() && !localVfr && arrivedPlan !== key) {
    const left = Number(remaining);
    if (Number.isFinite(left) && left <= 0.05) {
      arrivedPlan = key;
      if (arrival.atMin === null) arrival.atMin = nowMinutes();
    }
  }
  const arrived = arrivedPlan === key;
  const phase = hasRoute
    ? flightPhase(remaining, log.total, { localVfr: localVfr ? vfrLocal : null, arrived })
    : arrived
      ? "arrived"
      : "noroute";
  // ETA is the time to touchdown at the destination field: the aircraft's
  // distance to that field over the speed it is making now. Once the flight is
  // ARRIVED, the clock stops at the minute the arrival latched.
  const speed = Math.max(0, Number(me?.gs) || 0) * NM_PER_KT_HOUR;
  const ground = Boolean(me?.ground);
  const touchdownNm = destNm !== null ? Math.max(0, destNm) : Math.max(0, remaining);
  let etaMin = null;
  if (phase === "arrived") {
    etaMin = arrival.atMin !== null ? arrival.atMin - nowMinutes() : 0;
  } else if (me && ground && !isVfr() && ifrAirborne.seen && destNm !== null && destNm <= IFR_ARRIVAL_NM) {
    etaMin = 0;
  } else if (me && !ground && speed > 0) {
    etaMin = (touchdownNm / speed) * 60;
  }
  return { percent, remaining, etaMin, phase };
}

// The photographs are read once, when a plan is first filed. 0 is not read,
// 1 is reading, 2 is read; the strip is painted again when they arrive.
let livePhotoRead = 0;

/** The flight the filed strip pictures: its callsign, operator and aeroplane. */
function planPhotoEntry(ctx) {
  const aircraft = String(Draft.aircraft || "").trim();
  const listed = aircraft
    ? (ctx?.meta?.aircraftTypes || []).find(
        (type) =>
          String(type?.label || "").trim().toLowerCase() === aircraft.toLowerCase() ||
          aircraftMatches(aircraft, { label: type?.label, key: type?.key })
      )
    : null;
  const own = ctx?.me?.aircraft;
  const ownMatches = aircraftMatches(aircraft, own);
  return {
    callsign: Draft.callsign,
    ingame: Draft.ingame,
    type: listed?.key || (own && (!aircraft || ownMatches) ? own.key : ""),
    aircraft: aircraft || (own && !aircraft ? own.label || "" : ""),
  };
}

/** Paint the photograph and its credit behind the filed strip. */
function paintLivePhoto(ctx) {
  if (!view) return;
  const photo = pickPhoto(planPhotoEntry(ctx));
  view.livePhoto.hidden = !photo;
  if (!photo) {
    view.livePhoto.removeAttribute("src");
    view.livePhoto.removeAttribute("data-src");
  } else if (view.livePhoto.dataset.src !== photo) {
    view.livePhoto.dataset.src = photo;
    view.livePhoto.src = photo;
  }
  const credit = photo ? photoCredit(photo) : "";
  view.liveCredit.hidden = !credit;
  view.liveCredit.textContent = credit ? `PHOTO ${credit}` : "";
}

/** Read the photograph folder once, then keep the strip in step with it. */
function refreshLivePhoto(ctx) {
  if (livePhotoRead === 0) {
    livePhotoRead = 1;
    loadPhotos().then(() => {
      livePhotoRead = 2;
      if (view) paintLivePhoto(view.ctx || ctx);
    });
    return;
  }
  if (livePhotoRead === 2) paintLivePhoto(ctx);
}

/** The filed strip: where the flight is, and where it is going. */
function syncFiled(ctx) {
  if (!view) return;
  view.form.classList.toggle("is-filed", filedHere);
  view.livePanel.hidden = !filedHere;
  if (!filedHere) return;
  refreshLivePhoto(ctx);
  const now = new Date();
  const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const log = navLog(Draft, ctx?.meta, ctx?.fixes);
  const filed = filedAt ? new Date(filedAt) : null;
  // The sheet's own arrival time: filed plus the planned time en route. It is
  // an ETA only, never progress - the clock is not what the aeroplane crosses.
  const plannedEta = filed ? filed.getUTCHours() * 60 + filed.getUTCMinutes() + log.ete : null;
  const live = liveProgress(ctx, log);
  const percent = live ? live.percent : 0;
  const remaining = live ? live.remaining : log.total;
  // The ETA is a prediction from the speed on the dial and the miles left, not
  // the plan's own cruise: an aeroplane holding 190 kt arrives later than one
  // at 250, and the strip has to say so. Stopped, there is no time to run and
  // the sheet's own plan stands in.
  const eta = live && live.etaMin !== null ? nowMin + live.etaMin : plannedEta;
  view.liveNow.textContent = `${clockLabel(nowMin)}Z`;
  view.liveEta.textContent = eta === null ? "--:--Z" : `${clockLabel(eta)}Z`;
  view.livePlane.style.left = `${(percent * 100).toFixed(2)}%`;
  view.liveFill.style.width = `${(percent * 100).toFixed(2)}%`;
  view.liveTo.textContent = gameAirportName(planArrival()) || "\u2014";
  view.liveRoute.textContent = liveRouteText();
  // The title is the callsign now: one glance says whose flight this is,
  // and the meta row keeps the facts the callsign cannot carry.
  view.liveTitle.textContent = Draft.callsign || "\u2014";
  const airline = airlineFor(Draft.callsign) || airlineFor(Draft.ingame);
  view.liveAirline.textContent = airline ? airline.name : "\u2014";
  // The airline's own sky: the gradient is mixed from the two colours the
  // banner is drawn in, so a Qatar flight is maroon to magenta and a Spirit
  // flight is yellow over ink. Without a banner the CSS defaults stand.
  const brand = brandFor(Draft.callsign) || brandFor(Draft.ingame);
  view.liveBrand.hidden = !brand;
  if (brand) {
    if (view.liveBrand.dataset.code !== brand.code) {
      view.liveBrand.dataset.code = brand.code;
      view.liveBrand.src = asset(`/airlines/${brand.logo}`);
      view.liveBrand.alt = airline ? airline.name : brand.code;
      view.liveBrand.classList.toggle("is-plate", brand.plate);
    }
    view.livePanel.style.setProperty("--t-live-a", brand.a);
    view.livePanel.style.setProperty("--t-live-b", brand.b);
    view.livePanel.style.setProperty("--t-live-c", brand.c);
    view.livePanel.style.setProperty("--t-live-glow", brand.glow);
  } else {
    view.liveBrand.removeAttribute("src");
    view.liveBrand.removeAttribute("data-code");
    for (const token of ["--t-live-a", "--t-live-b", "--t-live-c", "--t-live-glow"]) {
      view.livePanel.style.removeProperty(token);
    }
  }
  // The phase is read from the server's route when there is one, and named as
  // missing when there is not: a strip that cannot see the aeroplane has no
  // business calling it departed.
  const phase = live ? live.phase : "noroute";
  view.liveRemaining.textContent = phaseLabel(phase, remaining);
  view.liveRemaining.classList.toggle("is-arrived", phase === "arrived");
  view.liveRemaining.classList.toggle("is-departing", phase === "departing");
}

/** The Discord command the sheet copies. */
function syncDiscord(ctx) {
  view.discordCmd.textContent = discordCommand(ctx);
}

function syncLog(ctx) {
  const log = navLog(Draft, ctx.meta, ctx.fixes);
  const mine = ctx.me?.route;
  const filed = Boolean(mine) && mine.departing?.icao === Draft.dep && mine.arriving?.icao === Draft.arr;
  const rows = [];
  log.legs.forEach((leg) => {
    const cells = [
      el("td", { class: leg.kind === "fix" ? "is-fix" : "", text: leg.id }),
      el("td", { text: leg.trk === null ? "\u2014" : `${pad3(leg.trk)}\u00b0` }),
      el("td", { text: leg.dist === null ? "\u2014" : num(leg.dist, 1) }),
      el("td", { text: leg.ete === null ? "\u2014" : mins(leg.ete) }),
      el("td", { text: clockLabel(leg.eta) }),
    ];
    rows.push(el("tr", {}, cells));
  });
  if (!rows.length) {
    rows.push(
      el("tr", {}, [
        el("td", {
          colspan: "5",
          text:
            Draft.routeMode === "custom" && String(Draft.route || "").trim()
              ? "Custom route: navigation not shown"
              : Draft.dep || Draft.arr
                ? "No route yet"
                : "Pick a departure and an arrival",
          style: "text-align:center;color:var(--t-sub)",
        }),
      ])
    );
  }
  view.logBody.replaceChildren(...rows);

  // The nav log is the planned sheet: while editing or after the bin it must
  // read the plan's own legs and times, not where the aeroplane is now.
  const showLive = filedHere && filed;
  view.logSummary.textContent = showLive ? "Live" : "Planned";
  view.logFoot.innerHTML = `
    <span>Total <b>${num(log.total, 1)} NM</b></span>
    <span>ETE <b>${mins(Math.round(log.ete))}</b></span>
    <span>ETA <b>${clockLabel(log.legs.at(-1)?.eta ?? null)}</b></span>`;

  // Only a filed plan shows live progress; editing a sheet, or clearing it
  // with the bin, keeps the planned ETE and ETA.
  view.progressWrap.innerHTML = "";
  const liveLog = showLive ? liveProgress(ctx, log) : null;
  if (liveLog && liveLog.phase !== "noroute") {
    // The nav log reads the same numbers as the strip above it: one page, one
    // truth, or the pilot has two arrival times for the same flight.
    const percent = Math.round(liveLog.percent * 100);
    const eta = liveLog.etaMin === null ? null : nowMinutes() + liveLog.etaMin;
    view.progressWrap.append(
      el("div", { class: "efb-panel-title" }, [
        el("span", {
          class:
            liveLog.phase === "arrived" ? "is-arrived" : liveLog.phase === "departing" ? "is-departing" : "",
          text: phaseLabel(liveLog.phase, liveLog.remaining),
        }),
        el("span", { text: eta === null ? "\u2014" : `ETA ${clockLabel(eta)}Z` }),
      ]),
      el("div", { class: "efb-progress" }, [el("i", { style: `width:${percent}%` })])
    );
  }
}


/** The fixes in the route this map has no position for, in the order filed. */
function unplacedFixes(ctx) {
  if (Draft.routeMode === "custom" || Draft.routeMode === "skyart" || isVfr()) return [];
  const table = indexes(ctx?.meta, ctx?.fixes || []);
  return tokenList(Draft.route).filter((token) => classify(token, table).kind === "unplaced");
}

/** The reason this sheet cannot be filed, or "" when it can. */
function validate(ctx) {
  // Every option of /createflightplan except the in-game name is required;
  // the sheet refuses to hand over a command the bot will reject.
  if (!Draft.callsign.trim()) return "Callsign required";
  if (!Draft.ingame.trim()) return "In-game callsign required";
  if (!Draft.aircraft.trim()) return "Aircraft required";
  const vfr = isVfr();
  if (vfr) {
    if (!Draft.dep) return "Airport required";
  } else if (!Draft.dep || !Draft.arr) {
    return "Departure and arrival required";
  }
  // A VFR circuit is a flight: the single airport is both ends of it, and its
  // altitude box is the VFR ALT rather than an IFR flight level.
  if (!Draft.level.trim()) return vfr ? "VFR altitude required" : "Flight level required";
  const table = indexes(ctx.meta, ctx.fixes);
  if (Draft.routeMode === "advanced") {
    const items = planItems(Draft.plan);
    if (!items.length) return "Add a route item";
    const problem = planProblems(ctx, items)[0];
    if (problem) return problem.message;
  } else if (!vfr) {
    // A free-text route can also name a TACAN station.
    for (const token of tokenList(Draft.route)) {
      const id = fixIdFor(table, token);
      const fix = id ? table.byFix.get(id) : null;
      if (!fixIsTacan(fix)) continue;
      const message = tacanProblem(fix, Draft.aircraft);
      if (message) return message;
    }
  }
  // CUSTOM and SKYART are free text and VFR modes file fixed phrases: their
  // words are not fixes, so do not refuse them as unknown. ADVANCED files the
  // route as typed and is checked by its own planner above.
  if (
    Draft.routeMode !== "custom" &&
    Draft.routeMode !== "skyart" &&
    Draft.routeMode !== "advanced" &&
    !vfr
  ) {
    const unknown = tokenList(Draft.route).filter((token) => {
      const kind = classify(token, table).kind;
      return kind === "bad" || kind === "unplaced";
    });
    if (unknown.length) return `Unknown ${unknown[0]}`;
  }
  return "";
}

/**
 * The airway that links the route's last point to a new waypoint.
 *
 * `from` is the last fix on the route, or the departure airport when no fix is
 * on it yet. Only an airway whose path runs through the new waypoint and has
 * other fixes between the two ends counts; the fixes are returned in the order
 * to insert them before the waypoint.
 */
export function airwaySuggestion(ctx, targetId, fromId = "") {
  const now = ctx || view?.ctx || null;
  const table = indexes(now?.meta, now?.fixes || []);
  const targetRaw = cleanPlanValue(targetId);
  const toId = (fixIdFor(table, targetRaw) || targetRaw).toUpperCase();
  if (!toId) return null;
  const state = planState(planItems(Draft.plan), table);
  if (state.airway) return null;
  const fromRaw = cleanPlanValue(fromId) || cleanPlanValue(state.fix || Draft.dep);
  const from = (fixIdFor(table, fromRaw) || fromRaw).toUpperCase();
  if (!from || from === toId) return null;
  const fromPoint = table.byFix.get(from) || table.airports.get(from) || null;
  const toPoint = table.byFix.get(toId) || table.airports.get(toId) || null;
  const best = [];
  for (const [airway, paths] of table.airways) {
    let choice = null;
    let connected = false;
    for (const path of paths) {
      const at = path.findIndex((node) => (fixIdFor(table, node) || node).toUpperCase() === toId);
      if (at < 0) continue;
      let fixes = [];
      const start = path.findIndex((node) => (fixIdFor(table, node) || node).toUpperCase() === from);
      if (start >= 0) connected = true;
      if (start >= 0) {
        const step = start < at ? 1 : -1;
        for (let i = start + step; i !== at; i += step) {
          const id = (fixIdFor(table, path[i]) || path[i]).toUpperCase();
          if (id && !fixes.includes(id)) fixes.push(id);
        }
      } else if (fromPoint && toPoint) {
        const vx = Number(toPoint.x) - Number(fromPoint.x);
        const vy = Number(toPoint.y) - Number(fromPoint.y);
        const len2 = vx * vx + vy * vy;
        const len = Math.sqrt(len2);
        if (!len2 || !Number.isFinite(len2)) continue;
        const along = [];
        for (const node of path) {
          const id = (fixIdFor(table, node) || node).toUpperCase();
          if (!id || id === toId) continue;
          const fix = table.byFix.get(id);
          if (!fix) continue;
          const rx = Number(fix.x) - Number(fromPoint.x);
          const ry = Number(fix.y) - Number(fromPoint.y);
          if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
          const t = (rx * vx + ry * vy) / len2;
          const cross = Math.abs(vx * ry - vy * rx) / len;
          if (t > 0.02 && t < 0.98 && cross < len * 0.25) along.push({ id, t });
        }
        along.sort((a, b) => a.t - b.t);
        fixes = along.map((item) => item.id).filter((id, i, list) => list.indexOf(id) === i);
      }
      if (!fixes.length) continue;
      if (!choice) choice = { airway, fixes };
    }
    if (choice) best.push({ ...choice, connected });
  }
  if (!best.length) return null;
  // An airway both points already sit on beats one that only passes nearby.
  best.sort(
    (a, b) =>
      Number(b.connected) - Number(a.connected) ||
      a.fixes.length - b.fixes.length ||
      a.airway.localeCompare(b.airway)
  );
  return { airway: best[0].airway, fixes: best[0].fixes };
}

/**
 * Where the programmed route stands, for the navigation map's picker: the last
 * fix, an airway still waiting for its exit fix, and the airways leaving that
 * fix. The map offers only what the Plan sheet's own composer would accept.
 */
export function draftRouteStep(ctx) {
  const table = indexes(ctx?.meta, ctx?.fixes || []);
  const items = planItems(Draft.plan);
  const step = planState(items, table);
  return {
    fix: step.fix,
    entry: step.entry,
    airway: step.airway,
    vfr: isVfr(),
    airways: step.fix && !step.airway ? airwaysThrough(table, step.fix) : [],
    onAirway: step.airway
      ? airwayChoices(table, step.airway, step.entry).map((id) => id.toUpperCase())
      : [],
    // The fixes already on the programmed route, so the map can remove one.
    fixes:
      Draft.routeMode === "advanced"
        ? items
            .filter((item) => item.kind === "wpt" || item.kind === "vor")
            .map((item) => (fixIdFor(table, item.value) || cleanPlanValue(item.value)).toUpperCase())
            .filter(Boolean)
        : [],
  };
}

/** Drop any airway that has no entry fix or no valid exit fix around it. */
function pruneAirways(items, table) {
  const out = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind !== "awy") {
      out.push(item);
      continue;
    }
    const entry = planState(out, table).fix;
    const after = items
      .slice(index + 1)
      .find((next) => next.kind === "wpt" || next.kind === "vor" || next.kind === "sid" || next.kind === "star");
    const exit = after ? fixIdFor(table, after.value) : "";
    if (
      !entry ||
      !exit ||
      !table.airways.has(item.value) ||
      !airwayChoices(table, item.value, entry).includes(exit)
    ) {
      continue;
    }
    out.push(item);
  }
  return out;
}

/** Remove a fix (waypoint or VOR/DME) from the map's route card. */
export function removeDraftFix(id, ctx) {
  const now = ctx || view?.ctx || null;
  if (Draft.routeMode !== "advanced") return { ok: false, message: `${id} is not on the route` };
  const table = indexes(now?.meta, now?.fixes || []);
  const target = (fixIdFor(table, id) || cleanPlanValue(id)).toUpperCase();
  const items = planItems(Draft.plan);
  // Take the last match: a fix flown twice loses its latest use first.
  let at = -1;
  items.forEach((item, index) => {
    if (item.kind !== "wpt" && item.kind !== "vor") return;
    const key = (fixIdFor(table, item.value) || cleanPlanValue(item.value)).toUpperCase();
    if (key === target) at = index;
  });
  if (at < 0) return { ok: false, message: `${id} is not on the route` };
  items.splice(at, 1);
  Draft.plan = normalizePlan(pruneAirways(items, table));
  Draft.route = composeAdvancedRoute();
  saveDraft();
  if (view && (now || view.ctx)) refresh(now || view.ctx, { keepFocus: true });
  return { ok: true };
}

/** Remove an airway (usually the open one) from the map's route card. */
export function removeDraftAirway(name, ctx) {
  const now = ctx || view?.ctx || null;
  if (Draft.routeMode !== "advanced") return { ok: false, message: `${name} is not on the route` };
  const wanted = cleanPlanValue(name);
  const items = planItems(Draft.plan);
  let at = -1;
  items.forEach((item, index) => {
    if (item.kind === "awy" && item.value === wanted) at = index;
  });
  if (at < 0) return { ok: false, message: `${name} is not on the route` };
  items.splice(at, 1);
  const table = indexes(now?.meta, now?.fixes || []);
  Draft.plan = normalizePlan(pruneAirways(items, table));
  Draft.route = composeAdvancedRoute();
  saveDraft();
  if (view && (now || view.ctx)) refresh(now || view.ctx, { keepFocus: true });
  return { ok: true };
}

/** Add one route item from the map, with the Plan sheet's own checks. */
export function addDraftItem(item, ctx) {
  const now = ctx || view?.ctx || null;
  const encoded = encodePlanItem(item);
  const added = decodePlanItem(encoded);
  if (!added) return { ok: false, message: "Nothing to add" };
  if (isVfr()) return { ok: false, message: "Set rules to IFR to add a route" };
  const table = indexes(now?.meta, now?.fixes || []);
  const planned = planWithDirect(planItems(Draft.plan), added, table);
  const before = planned.items;
  const seen = new Set(
    planProblems(now, before, { open: true }).map((item) => `${item.index}|${item.message}`)
  );
  const fresh = planProblems(now, [...before, added], { open: true }).filter(
    (item) => !seen.has(`${item.index}|${item.message}`)
  );
  if (fresh.length) return { ok: false, message: fresh[0].message };
  // A route item belongs to the programmed planner: adding one from the map
  // moves the sheet to it, so the Plan page shows the list the map just built.
  if (Draft.routeMode !== "advanced") Draft.routeMode = "advanced";
  Draft.plan = [...normalizePlan(before), encoded];
  Draft.route = composeAdvancedRoute();
  saveDraft();
  if (view && (now || view.ctx)) refresh(now || view.ctx, { keepFocus: true });
  return { ok: true, item: added, direct: planned.direct };
}

/** Add a map fix to the route, filed as the kind its table entry says. */
export function addDraftFix(id, ctx) {
  const table = indexes(ctx?.meta, ctx?.fixes || []);
  const token = cleanPlanValue(id);
  const fix = table.byFix.get(token) || table.byFix.get(token.replace(/\d$/, ""));
  const value = fix ? fix.id : token;
  return addDraftItem({ kind: fixIsVor(fix) ? "vor" : "wpt", value }, ctx);
}

/**
 * Add the new waypoint by its airway: every fix on the airway between the
 * route's last point and the waypoint goes in first, then the waypoint.
 */
export function addDraftFixViaAirway(id, airway, ctx) {
  const now = ctx || view?.ctx || null;
  if (isVfr()) return { ok: false, message: "Set rules to IFR to add a route" };
  const suggestion = airwaySuggestion(now, id);
  const wanted = cleanPlanValue(airway);
  if (!suggestion || (wanted && suggestion.airway !== wanted)) {
    return { ok: false, message: `No airway links the route to ${cleanPlanValue(id)}` };
  }
  const table = indexes(now?.meta, now?.fixes || []);
  const targetToken = cleanPlanValue(id);
  const targetFix = table.byFix.get(targetToken) || table.byFix.get(targetToken.replace(/\d$/, ""));
  const targetValue = targetFix ? targetFix.id : targetToken;
  const additions = suggestion.fixes.map((name) => {
    const found = table.byFix.get(name) || table.byFix.get(String(name).replace(/\d$/, ""));
    return { kind: fixIsVor(found) ? "vor" : "wpt", value: found ? found.id : name };
  });
  additions.push({ kind: fixIsVor(targetFix) ? "vor" : "wpt", value: targetValue });
  let base = planItems(Draft.plan);
  let direct = "";
  for (const raw of additions) {
    const added = decodePlanItem(encodePlanItem(raw));
    if (!added) return { ok: false, message: "Nothing to add" };
    const planned = planWithDirect(base, added, table);
    const before = planned.items;
    const seen = new Set(
      planProblems(now, before, { open: true }).map((item) => `${item.index}|${item.message}`)
    );
    const fresh = planProblems(now, [...before, added], { open: true }).filter(
      (item) => !seen.has(`${item.index}|${item.message}`)
    );
    if (fresh.length) return { ok: false, message: fresh[0].message };
    base = [...normalizePlan(before), encodePlanItem(added)];
    direct = planned.direct;
  }
  if (Draft.routeMode !== "advanced") Draft.routeMode = "advanced";
  Draft.plan = normalizePlan(base);
  Draft.route = composeAdvancedRoute();
  saveDraft();
  if (view && (now || view.ctx)) refresh(now || view.ctx, { keepFocus: true });
  return { ok: true, airway: suggestion.airway, fixes: suggestion.fixes, direct };
}

/** The draft as points, for the tablet's map, before it is filed. */
export function draftPath(meta, fixes) {
  return planPath(Draft, meta, fixes);
}

/**
 * Whether the live strip for this plan says the flight has arrived.
 *
 * The weather page reads the same progress as the plan strip, so the two
 * airport ATIS entries can leave when the plan says ARRIVED and not before.
 */
export function planArrived(ctx) {
  const log = navLog(Draft, ctx?.meta, ctx?.fixes);
  const live = liveProgress(ctx, log);
  return Boolean(live && live.phase === "arrived");
}

/** Whether the current draft is the filed plan the aircraft has finished. */
function planIsFinished(ctx) {
  if (!ctx || !planArrived(ctx)) return false;
  if (filedHere) return true;
  const mine = ctx.me?.route;
  if (!mine) return false;
  const dep = String(mine.departing?.icao || "").toUpperCase();
  const arr = String(mine.arriving?.icao || "").toUpperCase();
  return (
    dep === String(Draft.dep || "").toUpperCase() &&
    arr === String(planArrival() || "").toUpperCase()
  );
}

/** Delete the finished plan and its in-game callsign for the next visit. */
export function finishArrivedDraft(ctx = latestDraftCtx || view?.ctx) {
  if (!draftLoaded || !planIsFinished(ctx)) return false;
  clearTimeout(draftTimer);
  Object.assign(Draft, readDraft());
  fillLocked = true;
  wakeAuto = "";
  filedHere = false;
  filedAt = 0;
  warnedRoute = "";
  arrivedPlan = "";
  arrival = { key: "", atMin: null };
  vfrLocal = { key: "", airborne: false, stoppedAt: 0, arrived: false };
  ifrAirborne = { key: "", seen: false };
  try {
    localStorage.removeItem("fp24.callsign");
    window.dispatchEvent(new Event("fp24:draft-cleared"));
  } catch {
    /* no storage: the server draft is still cleared */
  }
  if (view) {
    view.planType = "wpt";
    view.planValue.value = "";
    view.planTrans.value = "";
  }
  fetch("/api/draft", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ draft: {} }),
    keepalive: true,
  }).catch(() => {});
  return true;
}

/** A field picked elsewhere on the tablet becomes one end of the plan. */
export function setDraftEnd(which, icao) {
  if (which !== "dep" && which !== "arr") return;
  if (isVfr()) {
    // A VFR circuit has one airport: picking either end fills the single field.
    const code = String(icao || "").toUpperCase();
    Draft.dep = code;
    Draft.arr = code;
    Draft.depRwy = "";
    Draft.arrRwy = "";
    Draft.sid = "";
    Draft.sidTrans = "";
    Draft.star = "";
    Draft.starTrans = "";
    Draft.appr = "";
    Draft.apprPlate = "";
    dropPlanKinds(["sid", "star"]);
    saveDraft();
    return;
  }
  Draft[which] = String(icao || "").toUpperCase();
  // The runway and the procedure belonged to the field that was there before.
  Draft[which === "dep" ? "depRwy" : "arrRwy"] = "";
  if (which === "dep") {
    Draft.sid = "";
    Draft.sidTrans = "";
    dropPlanKinds(["sid"]);
  } else {
    Draft.star = "";
    Draft.starTrans = "";
    Draft.appr = "";
    Draft.apprPlate = "";
    dropPlanKinds(["star"]);
  }
  saveDraft();
}

/** The runway ends of a field, for the map's airport card. */
export function draftRunways(meta, icao) {
  return runwayOptions(meta, icao)
    .filter((option) => option.value)
    .map((option) => option.value);
}

/** The greyed-in-or-out approach aids of a field and runway, for the map card. */
export function draftApproachOptions(meta, icao, runway = "") {
  return approachOptions(meta, icao, runway).filter((option) => option.value);
}

/** The approach charts that cover an arrival, for the map card. */
export function draftApproachCharts(meta, icao, runway = "", aids = new Set()) {
  return approachCharts(meta, icao, runway, aids);
}

/** Keep only the aids and chart that still belong to the arrival and runway. */
function settleApproach(meta) {
  if (!meta) return;
  const allowed = new Set(
    approachOptions(meta, Draft.arr, Draft.arrRwy)
      .filter((option) => option.available !== false)
      .map((option) => option.value)
      .filter(Boolean)
  );
  const picked = new Set([...approachSelection(Draft.appr)].filter((kind) => allowed.has(kind)));
  Draft.appr = approachValue(picked);
  const charts = approachCharts(meta, Draft.arr, Draft.arrRwy, picked);
  if (!charts.some((plate) => plate.file === Draft.apprPlate)) {
    Draft.apprPlate = charts.length === 1 ? charts[0].file : "";
  }
}

/** Pick a runway end from the map's airport card. */
export function setDraftRunway(which, designator, ctx) {
  if (which !== "dep" && which !== "arr") return;
  const code = String(designator || "").toUpperCase();
  if (which === "dep") {
    Draft.depRwy = code;
  } else {
    Draft.arrRwy = code;
    settleApproach((ctx || view?.ctx)?.meta);
  }
  saveDraft();
  if (view?.ctx) refresh(view.ctx, { keepFocus: true });
}

/** Tick or untick one approach aid from the map's airport card. */
export function toggleDraftApproach(kind, on, ctx) {
  const aid = String(kind || "").toUpperCase();
  if (aid && !APPROACH_KINDS.includes(aid)) return;
  const selected = approachSelection(Draft.appr);
  if (!aid) selected.clear();
  else if (on) selected.add(aid);
  else selected.delete(aid);
  Draft.appr = approachValue(selected);
  settleApproach((ctx || view?.ctx)?.meta);
  saveDraft();
  if (view?.ctx) refresh(view.ctx, { keepFocus: true });
}

/** Pick the approach chart from the map's airport card. */
export function setDraftPlate(file, ctx) {
  Draft.apprPlate = String(file || "");
  settleApproach((ctx || view?.ctx)?.meta);
  saveDraft();
  if (view?.ctx) refresh(view.ctx, { keepFocus: true });
}
