// Meridian 24 - the pilot's flight bag.
//
// It is the flight bag, drawn in the cockpit's own language:
// instrument black, white hairline structure, mono for every number, sans caps
// for every label, square corners, and amber or red only when something is
// actually wrong. The instruments are the aircraft's displays, not app chrome,
// so they keep their own look; the bag around them is app chrome, and it looks
// like its app. The name is the app's, the way ForeFlight or Jeppesen
// FliteDeck carry theirs; "EFB" is the category, not the product, so it is not
// in the title.
//
// Eight pages: PLAN (the flight plan maker and its nav log), CHARTS (the
// airport plates), MAP (the world under the plan: a chart you drag and zoom,
// with each airport's ground chart laid on the coast and the route drawn as a
// purple preview), WX (ATIS and runway), CHECKS (the flows, ticked one
// line at a time), NOTES (one page of the pilot's own writing, saved as it is
// typed), LOG (the album of finished flights) and TOOLS (the timer, the
// descent and crosswind sums, the nearest fields).
//
// The module builds its DOM once and then updates only what changed, so the
// slide animation and the scroll position survive the 1 Hz feed.

import { asset, el, esc, num, toast } from "./util.js?v=21";
import { guardInputs } from "./moderation.js?v=2";
import { initNightLight } from "./nightlight.js?v=1";
import { MAP_FIT_TRANSFORM, WORLD } from "./mapframe.js?v=2";
import { APPROACH_PATHS } from "./approachpaths.js?v=4";
import { APPROACH_INFO } from "./approachinfo.js?v=3";
import { SHIP_HOLD_MS, shipAt } from "./mapship.js?v=1";
import {
  Draft,
  addDraftFix,
  addDraftFixViaAirway,
  addDraftItem,
  airwaySuggestion,
  airportOrder,
  chosenApproachPlate,
  draftApproachCharts,
  draftApproachOptions,
  draftPath,
  draftRouteStep,
  draftRunways,
  finishArrivedDraft,
  loadDraft,
  noteDraftContext,
  planArrived,
  removeDraftAirway,
  removeDraftFix,
  renderPlan,
  saveDraft,
  setDraftEnd,
  setDraftPlate,
  setDraftRunway,
  toggleDraftApproach,
} from "./efbplan.js?v=128";
import { renderTools } from "./efbtools.js?v=52";
import { renderChecklists } from "./efbcheck.js?v=7";
import { renderRotor } from "./efbroter.js?v=1";
import { renderTanker } from "./efbtanker.js?v=1";
import { renderNotes } from "./efbnotes.js?v=3";
import { renderLog } from "./efblog.js?v=64";
import { listen as listenAtis, stop as stopAtis } from "./atisvoice.js?v=9";
import {
  THEMES,
  initTheme,
  onThemeChange,
  resolvedTheme,
  setTheme,
  themeMode,
  themeStatus,
} from "./theme.js?v=1";

guardInputs();

// A button press in the bag sounds like a finger on an iPad. The clip is
// lifted in the file; the volume here keeps it under the rest of the sound,
// a soft tap in the background rather than a click over the cockpit.
const TAP_SRC = "/sounds/tap.wav?v=2";
const TAP_VOLUME = 0.45;
// Loaded when the bag opens, not on the first press: a clip fetched after the
// click arrives a moment late, which reads as a delayed tap.
const tapPlayer = new Audio(TAP_SRC);
tapPlayer.preload = "auto";
tapPlayer.volume = TAP_VOLUME;
tapPlayer.load();
let tapWired = false;
let lastTapAt = 0;

function playTap() {
  try {
    // One player, rewound: rapid presses restart the clip instead of stacking
    // voices over each other.
    tapPlayer.currentTime = 0;
    const started = tapPlayer.play();
    if (started?.catch) started.catch(() => {});
  } catch {
    /* no audio device: the click still does its work */
  }
}

// One press is one tap: a label and its checkbox both raise a click, and the
// change that follows is the same press again.
function tapNow() {
  const now = performance.now();
  if (now - lastTapAt < 60) return;
  lastTapAt = now;
  playTap();
}

const TAP_TARGET =
  "button, a[href], label, summary, input[type='checkbox'], input[type='radio'], " +
  "[role='button'], [role='tab'], [role='radio'], [role='option'], [role='checkbox'], [role='menuitem']";

function isTapControl(node) {
  const control = node?.closest?.(TAP_TARGET);
  if (!control) return null;
  if (control.disabled || control.getAttribute?.("aria-disabled") === "true") return null;
  return control;
}

/** Buttons, list rows and picked options tap when they are pressed. */
function wireTap() {
  if (tapWired) return;
  tapWired = true;
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target;
      // A select plays when a value is chosen, not when the list opens.
      if (target?.closest?.("select")) return;
      if (isTapControl(target)) tapNow();
    },
    true
  );
  // A picker changed without a press of its own: a dropdown, a datalist pick,
  // a checkbox or a radio moved by the keyboard.
  document.addEventListener(
    "change",
    (event) => {
      const target = event.target;
      if (!target?.matches) return;
      if (!target.matches("select, input[list], input[type='checkbox'], input[type='radio']")) return;
      if (target.disabled || target.getAttribute("aria-disabled") === "true") return;
      tapNow();
    },
    true
  );
}

wireTap();

const APP_NAME = "Meridian";
const APP_TAG = "24";

// Whether this session has already been greeted. It is module state and not a
// storage key, because a session is one page load: closing the bag and opening
// it again is not a start, while closing the app and launching it again is.

const OPEN_KEY = "fp24.efb.open";
const TAB_KEY = "fp24.efb.tab";
const CHART_KEY = "fp24.efb.chart";
const PLATE_KEY = "fp24.efb.plate";
const BRIEF_KEY = "fp24.efb.brief";
const STUDS_PER_NM = 3307.14286;
// One game stud is this many real feet - the scale the runway strips on the
// map are measured in.
const FT_PER_STUD = 6076.12 / STUDS_PER_NM;

const PAGES = {
  plan: { label: "Plan" },
  chart: { label: "Charts" },
  map: { label: "Navigation" },
  wx: { label: "Weather" },
  checks: { label: "Checklist" },
  notes: { label: "Notes" },
  log: { label: "Records" },
  tools: { label: "Tools" },
};

// Two pages belong to the airframe rather than to the app: a tanker plans an
// offload, a helicopter plans a hover. They appear in the tab row only when
// the aircraft in the chair asks for them, and go away with it.
const AUX_PAGES = {
  tanker: { label: "Tanker" },
  rotor: { label: "Rotor" },
};

function efbKind() {
  return data.tick?.own?.[data.callsign]?.aircraft?.checklist?.efb || "";
}

/** The tab row for this airframe, in reading order. */
function currentPages() {
  const kind = efbKind();
  const pages = { plan: PAGES.plan, chart: PAGES.chart, map: PAGES.map, wx: PAGES.wx, checks: PAGES.checks };
  if (AUX_PAGES[kind]) pages[kind] = AUX_PAGES[kind];
  pages.notes = PAGES.notes;
  pages.log = PAGES.log;
  pages.tools = PAGES.tools;
  return pages;
}

// The settings glyph: one disc, half of it filled - the bag's two appearances
// in one mark. Square geometry like everything else here; no cog teeth.
const GEAR_GLYPH =
  '<svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" ' +
  'stroke-width="1.1"><circle cx="6.5" cy="6.5" r="4.9"/>' +
  '<path d="M6.5 1.6a4.9 4.9 0 0 1 0 9.8z" fill="currentColor" stroke="none"/></svg>';

// The report glyph: a flag on a pole, for the bug report panel.
const FLAG_GLYPH =
  '<svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" ' +
  'stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M2.6 12V1.3"/><path d="M2.6 1.8h7.8L8.2 4.3l2.2 2.5H2.6"/></svg>';

// The credits glyph: the copyright mark, a C inside a ring.
const CREDIT_GLYPH =
  '<svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" ' +
  'stroke-width="1.1"><circle cx="6.5" cy="6.5" r="4.9"/>' +
  '<path d="M8.3 5.2a2.3 2.3 0 1 0 0 2.6" stroke-linecap="round"/></svg>';

const WIFI_GLYPH =
  '<svg width="13" height="10" viewBox="0 0 13 10" fill="none" stroke="currentColor" ' +
  'stroke-width="1.6" stroke-linecap="round"><path d="M1.2 3.4a8 8 0 0 1 10.6 0"/>' +
  '<path d="M3.3 5.9a5 5 0 0 1 6.4 0"/><circle cx="6.5" cy="8.3" r="1" fill="currentColor" ' +
  'stroke="none"/></svg>';

// The same mark with the link cut through it. A computer with no network has no
// 24data either, and a wifi glyph left lit over that is the one thing this
// tablet must not draw: the slash is struck across the arcs rather than set
// beside them, so the two states read as one icon rather than as two.
const WIFI_OFF_GLYPH =
  '<svg width="13" height="10" viewBox="0 0 13 10" fill="none" stroke="currentColor" ' +
  'stroke-width="1.6" stroke-linecap="round"><path d="M1.2 3.4a8 8 0 0 1 10.6 0"/>' +
  '<path d="M3.3 5.9a5 5 0 0 1 6.4 0"/><circle cx="6.5" cy="8.3" r="1" fill="currentColor" ' +
  'stroke="none"/><path d="M1.8 1.2 11.2 8.9" stroke-width="1.4"/></svg>';

// The mark itself, kept so the browser's own online/offline events can repaint
// it without rebuilding the status bar under the pilot.
let wifiMark = null;

export const Tablet = {
  open: read(OPEN_KEY, "0") === "1",
  tab: read(TAB_KEY, "plan"),
  chart: read(CHART_KEY, ""),
  // Which plate of that airport: "" is the ground plate this project ships,
  // anything else is an AeroNav file. Remembered per airport, because a pilot
  // who reads the SID at IRFD wants the SID again next time, not the ground.
  plate: read(PLATE_KEY, ""),
  // The briefing pack: the charts this plan needs, instead of the library.
  brief: read(BRIEF_KEY, "0") === "1",
  wx: read("fp24.efb.wx", ""),
};

const CATEGORY_ORDER = { TAXI: 0, SID: 1, STAR: 2, APP: 3, REF: 4, ENROUTE: 5, VFR: 6 };

// Sheets that belong to no field keep a name of their own in the list.
const LOOSE_NAMES = { ENROUTE: "Enroute chart", VFR: "VFR chart" };

function platesFor(icao) {
  return (data.meta?.plates || [])
    .filter((p) => p.icao === String(icao || "").toUpperCase())
    .sort((a, b) =>
      (CATEGORY_ORDER[a.category] ?? 9) - (CATEGORY_ORDER[b.category] ?? 9) ||
      String(a.id).localeCompare(String(b.id)) ||
      String(a.title).localeCompare(String(b.title))
    );
}

function selectedPlate() {
  return platesFor(Tablet.chart).find((p) => p.file === Tablet.plate) || null;
}

/** Identifiers compared the way the charts print them: CAMEL 2 is CAMEL2. */
function plateKey(text) {
  return String(text || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Runway designators a title names: "RWY 7L/C/R" is 7L, 7C and 7R. */
function runwaysIn(text) {
  const flat = String(text || "").toUpperCase().replace(/\s+/g, " ");
  const found = new Set();
  for (const match of flat.matchAll(/RWY (\d{1,2}[LRC]?(?:\/[A-Z0-9]+)*)/g)) {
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

/** Whether a plate's title names this runway ("ILS RWY 9", "RNAV RWY 07L"). */
function plateRunway(plate, designator) {
  const match = /^(\d{1,2})([LRC]?)$/.exec(String(designator || "").toUpperCase());
  if (!match) return false;
  const number = Number(match[1]);
  if (number < 1 || number > 36) return false;
  const wanted = `${number}${match[2] || ""}`;
  return [plate?.title, plate?.id].some((text) => runwaysIn(text).has(wanted));
}

/**
 * The charts a plan actually needs, in the order it meets them.
 *
 * A pilot briefs a departure: the ground chart, the taxi diagram and the SID
 * they filed. Then the enroute sheet if there is a route to follow. Then the
 * arrival: STAR, the approach for the runway in use, and the ground chart they
 * will be taxiing on. Nothing else is in the pack - the point of it is to hand
 * over the handful of sheets that will be read instead of the whole library.
 * When the plan names no runway the pack cannot know which approach is coming,
 * so it carries them all and says so on the card.
 */
function briefingPack(me) {
  const plan = planEndpoints(me);
  const path = me?.route?.path || [];
  // The pack is the charts of the plan that has been filed. Before a plan is
  // filed the draft has no pack: the pilot is still choosing the flight, and
  // the sheet's fields must not put charts in the pack on their own.
  if (!me?.plan) {
    return { pack: [], dep: "", arr: "", depRwy: "", arrRwy: "", filed: false, everyApproach: false };
  }
  const filed = path.length > 1;
  const start = filed && path[0]?.kind === "runway" ? path[0].id : "";
  const end = filed && path[path.length - 1]?.kind === "runway" ? path[path.length - 1].id : "";
  const dep = plan.dep || String(Draft.dep || "").toUpperCase();
  const arr = plan.arr || String(Draft.arr || "").toUpperCase();
  const rules = String(me?.plan?.rules || me?.plan?.flightrules || me?.flightRules || Draft.rules || "").toUpperCase();
  const vfr = rules === "VFR";
  const depRwy = (start || String(Draft.depRwy || "")).toUpperCase();
  const arrRwy = (end || String(Draft.arrRwy || "")).toUpperCase();
  const shipped = new Set(data.meta?.charts || []);
  const pack = [];
  const seen = new Set();
  const push = (role, icao, plate) => {
    const id = `${icao}|${plate ? plate.file : ""}`;
    if (seen.has(id)) return;
    seen.add(id);
    pack.push({ role, icao, plate });
  };
  const of = (icao, category) => platesFor(icao).filter((plate) => plate.category === category);
  // One airport diagram per field: the ground plate this project ships, or the
  // library's own 10-9 when it ships none. The takeoff minimums and the parking
  // notes in the same category are not what a briefing is for.
  const diagram = (role, icao) => {
    if (shipped.has(icao)) {
      push(role, icao, null);
      return;
    }
    const base = of(icao, "TAXI").find((plate) => /^10-9$/i.test(String(plate.id)));
    if (base) push(role, icao, base);
  };

  if (dep) {
    diagram("DEP", dep);
    if (!vfr) {
      const sid = plateKey(Draft.sid);
      if (sid) {
        for (const plate of of(dep, "SID")) {
          if (plateKey(plate.title).includes(sid) || plateKey(plate.id).includes(sid)) push("DEP", dep, plate);
        }
      }
    }
  }

  // The VFR chart belongs to a VFR flight only: an IFR pack never shows it.
  if (vfr) {
    for (const plate of (data.meta?.plates || []).filter((p) => p.category === "VFR")) {
      push("VFR", plate.icao, plate);
    }
  }

  const route = String(Draft.route || "").trim();
  const routed = filed
    ? path.length > 2
    : Boolean(route) && !/^(RDR ?VECT|GPS ?DIRECT|DCT)$/i.test(route);
  // Every enroute sheet on file, not just the first: the FIR is printed twice,
  // once for the routes and once for the airways, and a pack carrying one would
  // hide the other.
  if (!vfr && routed) {
    for (const plate of (data.meta?.plates || []).filter((p) => p.category === "ENROUTE")) {
      push("ENR", plate.icao, plate);
    }
  }

  // VFR is a local flight: ground chart and VFR chart, no STAR or approach.
  let everyApproach = false;
  if (!vfr && arr) {
    const star = plateKey(Draft.star);
    if (star) {
      for (const plate of of(arr, "STAR")) {
        if (plateKey(plate.title).includes(star) || plateKey(plate.id).includes(star)) push("ARR", arr, plate);
      }
    }
    // The aids chosen on the sheet narrow the pack to their charts; both
    // versions of one aid - LDA Z and LDA Y - come as a pair, exactly as the
    // library has them. No aid chosen means ANY approach at the field.
    const aids = new Set(
      String(Draft.appr || "")
        .toUpperCase()
        .split(/[,\s]+/)
        .filter(Boolean)
    );
    const approaches = of(arr, "APP").filter(
      (plate) => !aids.size || aids.has(approachKind(plate.title))
    );
    const byRunway = arrRwy ? approaches.filter((plate) => plateRunway(plate, arrRwy)) : [];
    // With no runway chosen the pack cannot know which approach is coming, so
    // it carries every one that names a runway - not the PRM user guide.
    const named = approaches.filter((plate) => /RWY/i.test(String(plate.title)));
    const chosen = byRunway.length ? byRunway : (named.length ? named : approaches);
    everyApproach = !arrRwy && chosen.length > 1;
    for (const plate of chosen) push("ARR", arr, plate);
    diagram("ARR", arr);
  }

  return { pack, dep, arr, depRwy, arrRwy, filed, everyApproach };
}

/** The mode row: the whole library, or the plan's pack. */
function chartModes(total, shown) {
  const row = el("div", { class: "efb-chart-modes" });
  const button = (on, label, count, apply) => {
    const node = el("button", { class: `efb-mode${on ? " is-on" : ""}`, type: "button" }, [
      el("span", { text: label }),
      el("b", { text: String(count) }),
    ]);
    node.addEventListener("click", apply);
    row.append(node);
  };
  button(!Tablet.brief, "ALL", total, () => setBrief(false));
  button(Tablet.brief, "PACK", shown, () => setBrief(true));
  return row;
}

window.__probe = { briefingPack, plateRunway, platesFor, Draft, openBrief };

function setBrief(on) {
  Tablet.brief = !!on;
  write(BRIEF_KEY, Tablet.brief ? "1" : "0");
  refs.chartKey = "";
  renderCharts();
  syncTitle();
}

/** The plan's own charts, opened from the plan page: no browsing the library. */
function openBrief() {
  Tablet.brief = true;
  write(BRIEF_KEY, "1");
  refs.chartKey = "";
  setTab("chart");
}

/** The address of a chart image: a ground plate, an AeroNav plate or another chart. */
function chartSource(icao, file) {
  if (file) {
    // A replaced plate keeps the same file name, so its content hash rides on
    // the address: the browser then reads the new sheet, not yesterday's copy.
    const plate = (data.meta?.plates || []).find(
      (p) => p.file === file && (!icao || String(p.icao).toUpperCase() === String(icao).toUpperCase())
    );
    const version = plate?.sha256 || plate?.stored || "";
    const query = version ? `?v=${encodeURIComponent(version)}` : "";
    const library = plate?.library === "other" ? "other" : "aeronav";
    return asset(`/charts/${library}/${String(file).split("/").map(encodeURIComponent).join("/")}${query}`);
  }
  return asset(`/charts/${encodeURIComponent(String(icao || "").toUpperCase())}.png`);
}

// Charts are fetched into blobs only when the chart page is used, not all at
// startup: the full library is tens of megabytes. A blob is kept instead of
// its bytes over and over in the page cache. The next plate is decoded before
// the swap; the plate on screen stays put until then, so cycling shows no
// blank frame or fade.
const chartBlobUrls = new Map();
const chartBlobPending = new Map();
const decodedCharts = new Map();

function chartBlobUrl(url) {
  if (chartBlobUrls.has(url)) return Promise.resolve(chartBlobUrls.get(url));
  if (chartBlobPending.has(url)) return chartBlobPending.get(url);
  const pending = fetch(url)
    .then((response) => {
      if (!response.ok) return null;
      return response.blob();
    })
    .then((blob) => {
      if (!blob) return null;
      const objectUrl = URL.createObjectURL(blob);
      chartBlobUrls.set(url, objectUrl);
      return objectUrl;
    })
    .catch(() => null)
    .finally(() => chartBlobPending.delete(url));
  chartBlobPending.set(url, pending);
  return pending;
}

/** Decode one chart image, keeping only the last few decoded bitmaps. */
async function prepareChart(url) {
  const source = (await chartBlobUrl(url)) || url;
  if (decodedCharts.has(url)) {
    const held = decodedCharts.get(url);
    decodedCharts.delete(url);
    decodedCharts.set(url, held);
    return source;
  }
  const image = new Image();
  image.decoding = "async";
  image.src = source;
  try {
    await image.decode();
  } catch {
    /* the browser will show it when the image viewer asks */
  }
  decodedCharts.set(url, image);
  while (decodedCharts.size > 6) decodedCharts.delete(decodedCharts.keys().next().value);
  return source;
}

/** Fetch the shown sheet's next and previous plates into the blob cache. */
function warmChartNeighbours(icao, file) {
  const plates = platesFor(icao).filter((p) => p.kind !== "pdf");
  const entries = [...(data.meta?.charts || []).includes(icao) ? [""] : [], ...plates.map((p) => p.file)];
  const index = entries.indexOf(file || "");
  if (index < 0) return;
  for (const i of [index - 1, index + 1]) {
    if (i < 0 || i >= entries.length) continue;
    const url = chartSource(icao, entries[i]);
    if (!chartBlobUrls.has(url) && !chartBlobPending.has(url)) chartBlobUrl(url);
  }
}

/** Show one sheet: its airport and its file ("" is the shipped ground plate). */
let plateSwap = 0;
async function showPlate(icao, file) {
  const token = (plateSwap += 1);
  const plate = platesFor(icao).find((p) => p.file === file);
  if (entryIsImage(plate)) await prepareChart(chartSource(icao, file));
  if (token !== plateSwap) return;
  Tablet.chart = icao;
  Tablet.plate = file;
  write(CHART_KEY, icao);
  write(PLATE_KEY, file);
  refs.chartKey = "";
  renderCharts();
  syncTitle();
}

function entryIsImage(plate) {
  return plate ? plate.kind !== "pdf" : true;
}

let refs = null;
let layers = null;
let resizeBound = false;
let clockTimer = 0;
let fixes = null;
let callsigns = [];
// When the list was last read. The feed's callsigns come and go while the bag
// is open - a pilot spawns after the window was first drawn - so the list is
// read again every second, which keeps the plan sheet's picker current.
let callsignsAt = 0;
const CALLSIGNS_EVERY_MS = 1000;
let data = { tick: null, meta: null, callsign: "" };

/**
 * The host owns the shape of the app window: the same rectangle all the time,
 * cut down to the rail while the bag is away. Opening and closing therefore
 * only ask the host to give the sheet its whole window back, or to take it away
 * again - they never move it.
 */
// Nothing in the bag moves or resizes the window, and that is the design: the
// bag is pinned by the host to the desktop's bottom-left corner, and the page is
// only ever a page. It used to own a set of resize grips, which made two owners
// of one rectangle - the page asking for a size while the host put the window
// back where it belonged - and that argument is what the pilot saw as a window
// that jumped and buttons that would not click. One owner now, so there is
// nothing to argue about: opening asks the host for the tablet's width, and the
// host keeps the edge the bag hangs from.
function hostCall(name, ...args) {
  try {
    window.pywebview?.api?.[name]?.(...args);
  } catch {
    /* no host window: the tablet is just a page */
  }
}


function read(key, fallback) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* no storage: the choice just does not survive a reload */
  }
}

function airportsWithCharts() {
  const charts = new Set(data.meta?.charts || []);
  const plates = new Set((data.meta?.plates || []).map((p) => p.icao));
  const known = (data.meta?.airports || []).filter(
    (airport) => charts.has(airport.icao) || plates.has(airport.icao)
  );
  // A whole-FIR sheet belongs to no field, so plates filed under an ident that
  // is not an airport (ENROUTE) lead the list, marked so the list can rule them
  // off from the fields below instead of running the two kinds together.
  const loose = [...plates]
    .filter((icao) => icao && !known.some((airport) => airport.icao === icao))
    .sort()
    .map((icao) => ({ icao, name: LOOSE_NAMES[icao] || `${icao} chart`, loose: true }));
  return [...loose, ...known];
}

function own() {
  const callsign = data.callsign;
  if (!callsign) return null;
  const table = data.tick?.own || {};
  if (table[callsign]) return table[callsign];
  // The seat and the feed can spell the same aircraft differently (case, or
  // the crew's label against the game's callsign): the server trims the tick to
  // one aircraft, so finding it by name rather than by key costs nothing and
  // stops an icon disappearing over a spelling.
  const wanted = String(callsign).trim().toUpperCase();
  for (const [name, payload] of Object.entries(table)) {
    if (String(name).trim().toUpperCase() === wanted) return payload;
  }
  return null;
}

function nearestWithChart() {
  const me = own();
  // Only fields have a position on the map: the sheet above them is opened by
  // hand, and a landing with nothing checked out still lands on an airport.
  const list = airportsWithCharts().filter((airport) => !airport.loose);
  if (!me || !list.length) return list[0] || null;
  let best = null;
  for (const airport of list) {
    const range = Math.hypot(airport.x - me.x, airport.y - me.y);
    if (!best || range < best.range) best = { airport, range };
  }
  return best?.airport || null;
}

function atisFor(icao) {
  return (data.tick?.atis || {})[icao] || null;
}

// ------------------------------------------------------------------- mount
export function mountTablet(host, tick, meta, callsign, options = {}) {
  data = { tick, meta, callsign: callsign || "" };
  // Read the sheet on the first mount so the plan opens on the last draft.
  loadDraft();
  noteDraftContext(context());
  // The app window opens as a parked edge. This is an initial state only: the
  // page is re-mounted on every poll, and forcing it closed each time would
  // slam the sheet shut four seconds after the pilot pulled it out.
  if (options.open !== undefined && !refs) Tablet.open = options.open === true;
  if (!host) return;
  // The bag's appearance is older than its DOM: settle it before the first
  // paint, or a light bag would flash black on opening.
  initTheme(host);
  initNightLight();
  if (!refs || !host.contains(refs.root)) build(host);
  syncOpen();
  render();
}

/**
 * The bag's settings: one question, four answers.
 *
 * It is a panel and not a page: appearance is the only thing the bag asks the
 * pilot to choose, and a sixth tab for one radio list would cost the five that
 * matter a sixth of the row. The choice is stored by theme.js.
 */
function buildPrefs() {
  const mode = el("b", { class: "efb-prefs-mode", text: "Auto" });
  const status = el("div", { class: "efb-prefs-foot" });
  const rows = THEMES.map((option) => {
    const row = el(
      "button",
      {
        class: "efb-prefs-row",
        type: "button",
        role: "radio",
        "aria-checked": "false",
        "data-mode": option.id,
      },
      [
        el("i"),
        el("span", {}, [
          el("b", { text: option.label }),
          option.hint ? el("em", { text: option.hint }) : null,
        ]),
      ]
    );
    row.addEventListener("click", () => {
      setTheme(option.id);
      row.focus();
    });
    return row;
  });
  const panel = el(
    "div",
    {
      class: "efb-prefs",
      role: "dialog",
      "aria-label": "Settings",
      hidden: true,
    },
    [
      el("div", { class: "efb-prefs-head" }, [
        el("span", { text: "Appearance" }),
        mode,
      ]),
      el(
        "div",
        { class: "efb-prefs-list", role: "radiogroup", "aria-label": "Appearance" },
        rows
      ),
      el(
        "button",
        {
          class: "efb-prefs-row is-action",
          type: "button",
          title: "Move and resize the flight bag",
          "aria-label": "Move and resize",
          "aria-pressed": "false",
        },
        [
          el("i", { "aria-hidden": "true", html: RESIZE_GLYPH }),
          el("span", {}, [
            el("b", { text: "Move & resize" }),
            el("em", { text: "Move and resize the flight bag" }),
          ]),
        ]
      ),
      status,
    ]
  );
  const manage = panel.querySelector(".is-action");
  const gear = el("button", {
    class: "efb-gear",
    type: "button",
    title: "Settings",
    "aria-label": "Settings",
    "aria-haspopup": "dialog",
    "aria-expanded": "false",
    html: GEAR_GLYPH,
  });
  return { panel, rows, mode, status, gear, manage };
}

/** Paint the panel from what is actually in force, not from a local guess. */
function syncPrefs() {
  if (!refs?.prefs) return;
  const chosen = themeMode();
  const resolved = resolvedTheme(chosen);
  for (const row of refs.prefs.rows) {
    const on = row.dataset.mode === chosen;
    row.classList.toggle("is-on", on);
    row.setAttribute("aria-checked", String(on));
  }
  refs.prefs.mode.textContent = chosen.charAt(0).toUpperCase() + chosen.slice(1);
  refs.prefs.status.textContent = themeStatus(chosen, resolved);
}

// Everything the bag borrowed: the typefaces, the airline tails, the
// photographs, the world data and the libraries it runs on.
const CREDITS = [
  {
    title: "Application",
    items: [
      {
        name: "Meridian 24",
        what: "This flight bag app, in rc-candidate v1.0.",
        by: "Meridian 24",
        license: "GNU GPL v3.0",
        href: "https://www.gnu.org/licenses/gpl-3.0.html",
      },
    ],
    note:
      "Meridian 24 is free software under the GNU General Public License, " +
      "version 3. It comes with no warranty. The full text is in the LICENSE file.",
  },
  {
    title: "Charts and world data",
    items: [
      {
        name: "PTFS ground charts",
        what: "The airport ground charts of every field.",
        by: "AutumnHTDG and MJ-Gaming",
      },
      {
        name: "AeroNav charts",
        what: "The SID, STAR, approach and field plates.",
        by: "sweet_kid",
        href: "https://aeronav.space",
      },
      {
        name: "Enroute chart",
        what: "The regular enroute chart.",
        by: "formicacidgd",
      },
      {
        name: "Enroute chart (airways)",
        what: "The enroute chart with the airways.",
        by: "WilleK10",
      },
      {
        name: "VFR traffic pattern",
        what: "The circuit diagram, from the FAA AIM (4-3-2).",
        by: "FAA (public domain)",
        href: "https://commons.wikimedia.org/wiki/File:Airport_Traffic_Pattern_from_AIM_4-3-2.svg",
      },
      {
        name: "ptfst-db",
        what: "The PTFS database package.",
        by: "awdev and formicacid",
        href: "https://www.npmjs.com/package/ptfst-db",
      },
    ],
    note:
      "Airports, radio frequencies, charts and procedure plates come from " +
      "Pilot Training Flight Simulator. All rights stay with their owners.",
  },
  {
    title: "Fonts",
    items: [
      {
        name: "Inter",
        what: "The tablet's interface type (Meridian Sans).",
        by: "The Inter Project Authors",
        license: "SIL Open Font License 1.1",
        href: "https://github.com/rsms/inter",
      },
      {
        name: "FBW Display-EIS",
        what: "The display type of the instrument screens.",
        by: "FlyByWire Simulations, A32NX",
        license: "GNU GPL v3.0",
        href: "https://github.com/flybywiresim/aircraft",
      },
    ],
  },
  {
    title: "Sound effects",
    items: [
      {
        name: "tap.wav",
        what: "The button tap sound.",
        by: "101soundboards.com",
        href: "https://101soundboards.com/",
      },
    ],
  },
  {
    title: "Airline tail art",
    items: [
      {
        name: "abby's airline-tails",
        license: "Apache License 2.0",
        href: "https://github.com/abbyfour/airline-tails",
      },
      {
        name: "ste-vg/airline-tails",
        license: "MIT",
        href: "https://github.com/ste-vg/airline-tails",
      },
      {
        name: "Soaring Symbols",
        license: "MIT",
        href: "https://github.com/soaring-symbols/soaring-symbols",
      },
    ],
    note:
      "Airline names and tail liveries stay the trademarks of their owners. " +
      "They mark the airline; they do not mean the airline approves of this app.",
  },
  {
    title: "Aircraft photographs",
    note:
      "Photographs from the Pilot Training Flight Simulator community. " +
      "The name on each photograph is the contributor who gave it.",
    people:
      "aesirarcticairlines, uronguard, seal01018, offlbloc, stijns46_racing, " +
      "adorablealpha, boubouslogo12, huddr_32775, laojjd_, stackingnostalgia, " +
      "PTFS Wiki, benji009339, iam_living, pete_ofeelia, berilly, hexx_553, " +
      "shnp72scratch_10200, tomtheflagnerd, maxvers1appen, microceratus2013, " +
      "yeetboygamez_15748, shopderf.com, braie_62, thinkaboutyourlife, gabbe789, " +
      "modrobulvus, akif_20121212, blue_guy5714, sulyshoes_41765, rig__fl, " +
      "dino7410tfn, dylanflight1, worldsssq, snicker_noodle, cloneju, " +
      "delta.executive, jaidonsana, fallenmando., its_josh35, mm9mm_27326, " +
      "spider574, ilovetoplay_roblox, bloxforlife_, bus3431, sly7132, opol297, " +
      "andygabriel714, whatumean1, matt.d1, idunnomanaskhim, yeonky.",
  },
  {
    title: "Built with",
    items: [
      { name: "Python", license: "PSF License", href: "https://www.python.org/" },
      { name: "aiohttp", license: "Apache License 2.0", href: "https://github.com/aio-libs/aiohttp" },
      { name: "pywebview", license: "BSD 3-Clause", href: "https://github.com/r0x0r/pywebview" },
      { name: "sounddevice", license: "MIT", href: "https://github.com/spatialaudio/python-sounddevice" },
      { name: "mss", license: "MIT", href: "https://github.com/BoboTiG/python-mss" },
      { name: "imageio-ffmpeg", license: "BSD 2-Clause", href: "https://github.com/imageio/imageio-ffmpeg" },
    ],
  },
  {
    title: "Thanks",
    thanks:
      "Big thanks to Awdev, Skyess, AutumnHTDG and other people that helped " +
      "me to support this project.",
  },
];

/**
 * Who owns the chart on show: the shipped PTFS ground plate, a hand-added
 * chart with its own credit, or an AeroNav plate (sweet_kid).
 */
function chartCredit(entry) {
  if (!entry) return "AutumnHTDG and MJ-Gaming";
  if (entry.credit) return entry.credit;
  return "sweet_kid";
}

/** The credits panel and the button that opens it. */
function buildCredits() {
  const body = el("div", { class: "efb-credits-body", tabindex: "0" });
  for (const group of CREDITS) {
    const isThanks = Boolean(group.thanks);
    const sec = el("section", {
      class: `efb-credits-sec${isThanks ? " is-thanks" : ""}`,
    }, [el("h2", { text: group.title })]);
    for (const item of group.items || []) {
      const head = el("div", { class: "efb-credits-item-head" }, [
        el("b", { text: item.name }),
        item.license ? el("span", { class: "efb-credits-lic", text: item.license }) : null,
      ]);
      const parts = [head];
      if (item.what) parts.push(el("span", { class: "efb-credits-what", text: item.what }));
      const meta = el("div", { class: "efb-credits-meta" });
      if (item.by) meta.append(el("span", { class: "efb-credits-by", text: `by ${item.by}` }));
      if (item.href) {
        meta.append(
          el("a", {
            href: item.href,
            target: "_blank",
            rel: "noopener noreferrer",
            text: item.href.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""),
          })
        );
      }
      if (meta.childNodes.length) parts.push(meta);
      sec.append(el("div", { class: "efb-credits-item" }, parts));
    }
    if (group.people) {
      const chips = el("div", { class: "efb-credits-people" });
      for (const name of group.people.split(",")) {
        const text = name.trim();
        if (text) chips.append(el("span", { class: "efb-credits-person", text }));
      }
      sec.append(chips);
    }
    if (group.note) sec.append(el("p", { class: "efb-credits-note", text: group.note }));
    if (group.thanks) sec.append(el("p", { class: "efb-credits-thanks", text: group.thanks }));
    body.append(sec);
  }
  const panel = el(
    "div",
    { class: "efb-credits", role: "dialog", "aria-label": "Credits", hidden: true },
    [
      el("div", { class: "efb-credits-head" }, [
        el("b", { text: "Credits" }),
        el("span", { text: "rc-candidate v1.0 \u00b7 GNU GPL v3.0" }),
      ]),
      body,
      el("div", { class: "efb-credits-foot", text: "\u00a9 2026 Meridian 24" }),
    ]
  );
  const button = el("button", {
    class: "efb-credits-btn",
    type: "button",
    title: "Credits",
    "aria-label": "Credits",
    "aria-haspopup": "dialog",
    "aria-expanded": "false",
    html: CREDIT_GLYPH,
  });
  return { panel, button };
}

// The Discord webhook the bug reports go to. Kept in the page: the app has no
// account system, and the reports are public bug notes.
const REPORT_WEBHOOK =
  "https://discord.com/api/webhooks/1586642611966447827/M5NCRp4JNiGkYtcLJTiTyQj9-mWASke2B2Ky8u56Hq3_eYnVHEGztVhCI3PCffPjOlQh";
const REPORT_TYPES = ["Bug", "Visual / UI", "Map and charts", "Radio and frequencies", "Performance", "Other"];
// Anti-spam: one report per 30 seconds, kept across reloads in this window.
const REPORT_COOLDOWN_MS = 30000;
const REPORT_COOLDOWN_KEY = "fp24.report.last";

/** Strip control characters and tidy the ends of a report field. */
function cleanReportText(value) {
  return String(value || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
}

/** What is wrong with a report, or "" when it can go.
 *
 * The protection filters stop empty notes, space-only text, one repeated
 * character, links and very short words before anything reaches the webhook.
 */
function reportProblem(title, text) {
  if (!title) return "Write a subject.";
  if (!text) return "Write what happened.";
  if (!/[a-z0-9]/i.test(title)) return "The subject needs letters or numbers.";
  if (!/[a-z0-9]/i.test(text)) return "The details need letters or numbers.";
  if (title.length < 3) return "The subject is too short.";
  if (text.length < 10) return "The details are too short.";
  if (/(.)\1{5,}/i.test(title) || /(.)\1{9,}/i.test(text)) return "Do not repeat one character.";
  if (/https?:\/\/|www\./i.test(title) || /https?:\/\/|www\./i.test(text)) {
    return "Links are not allowed in a report.";
  }
  return "";
}

/** Milliseconds left before another report may be sent. */
function reportWaitMs() {
  let at = 0;
  try {
    at = Number(localStorage.getItem(REPORT_COOLDOWN_KEY) || 0);
  } catch {
    at = 0;
  }
  if (!(at > 0)) return 0;
  return Math.max(0, at + REPORT_COOLDOWN_MS - Date.now());
}

function markReportSent() {
  try {
    localStorage.setItem(REPORT_COOLDOWN_KEY, String(Date.now()));
  } catch {
    /* no storage: the wait lasts this window only */
  }
}

/** Post one bug report to the webhook; true when it went out. */
async function sendReport(payload) {
  const init = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  };
  try {
    const res = await fetch(REPORT_WEBHOOK, init);
    return res.ok || res.type === "opaque";
  } catch {
    // A CORS refusal still sends the report when the request is opaque.
    try {
      await fetch(REPORT_WEBHOOK, { ...init, mode: "no-cors" });
      return true;
    } catch {
      return false;
    }
  }
}

/** The Report panel: a subject, a type list and the details, sent as one embed. */
function buildReport() {
  const subject = el("input", {
    id: "efbReportSubject",
    class: "efb-report-input",
    type: "text",
    maxlength: "50",
    autocomplete: "off",
    placeholder: "Short title of the bug",
  });
  const subjectCount = el("span", { class: "efb-report-count", text: "0 / 50" });
  const type = el("select", { id: "efbReportType", class: "efb-report-input efb-report-select" });
  for (const name of REPORT_TYPES) type.append(el("option", { value: name, text: name }));
  const details = el("textarea", {
    id: "efbReportBody",
    class: "efb-report-input efb-report-area",
    rows: "6",
    maxlength: "1000",
    placeholder: "What happened, and what did you do just before it?",
  });
  const detailsCount = el("span", { class: "efb-report-count", text: "0 / 1000" });
  const message = el("p", { class: "efb-report-msg", "aria-live": "polite", text: "" });
  const send = el("button", { class: "efb-btn is-primary efb-report-send", type: "submit", text: "Send report" });
  const close = el("button", {
    class: "efb-report-close",
    type: "button",
    title: "Close",
    "aria-label": "Close report panel",
    text: "\u2715",
  });
  let sending = false;
  let ticker = 0;
  // While the 30 second wait runs the key is off and the line counts down.
  function paintCooldown() {
    const waitMs = reportWaitMs();
    if (waitMs > 0) {
      const seconds = Math.ceil(waitMs / 1000);
      send.disabled = true;
      message.textContent = `Wait ${seconds} s before the next report.`;
      message.dataset.state = "bad";
      if (!ticker) ticker = setInterval(paintCooldown, 1000);
      return;
    }
    if (ticker) {
      clearInterval(ticker);
      ticker = 0;
    }
    send.disabled = sending;
    if (message.dataset.state === "bad" && /^Wait \d+ s/.test(message.textContent)) {
      message.textContent = "";
      message.dataset.state = "";
    }
  }
  subject.addEventListener("input", () => {
    subjectCount.textContent = `${subject.value.length} / 50`;
  });
  details.addEventListener("input", () => {
    detailsCount.textContent = `${details.value.length} / 1000`;
  });
  const form = el("form", { class: "efb-report-form", novalidate: "novalidate" }, [
    el("label", { class: "efb-report-label", for: "efbReportSubject" }, [
      el("span", { text: "Subject" }),
      subjectCount,
    ]),
    subject,
    el("label", { class: "efb-report-label", for: "efbReportType" }, [el("span", { text: "Type" })]),
    type,
    el("label", { class: "efb-report-label", for: "efbReportBody" }, [
      el("span", { text: "Details" }),
      detailsCount,
    ]),
    details,
    el("div", { class: "efb-report-foot" }, [message, send]),
  ]);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (sending) return;
    if (reportWaitMs() > 0) {
      paintCooldown();
      return;
    }
    const title = cleanReportText(subject.value);
    const text = cleanReportText(details.value);
    const problem = reportProblem(title, text);
    if (problem) {
      message.textContent = problem;
      message.dataset.state = "bad";
      if (/subject/i.test(problem) || problem === "Write a subject.") subject.focus();
      else details.focus();
      return;
    }
    sending = true;
    send.disabled = true;
    message.textContent = "Sending...";
    message.dataset.state = "";
    const ok = await sendReport({
      username: "Meridian 24 Report",
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: title.slice(0, 50),
          description: text.slice(0, 1000),
          color: 0xf0a020,
          fields: [{ name: "Type", value: type.value || "Bug", inline: true }],
          footer: { text: "Meridian 24 rc-candidate v1.0" },
          timestamp: new Date().toISOString(),
        },
      ],
    });
    sending = false;
    if (!ok) {
      send.disabled = false;
      message.textContent = "Could not send. Try again later.";
      message.dataset.state = "bad";
      return;
    }
    markReportSent();
    subject.value = "";
    details.value = "";
    subjectCount.textContent = "0 / 50";
    detailsCount.textContent = "0 / 1000";
    paintCooldown();
  });
  const panel = el(
    "div",
    { class: "efb-report", role: "dialog", "aria-label": "Report a bug", hidden: true },
    [
      el("div", { class: "efb-report-head" }, [el("b", { text: "Report a bug" }), close]),
      form,
    ]
  );
  const button = el("button", {
    class: "efb-report-btn",
    type: "button",
    title: "Report a bug",
    "aria-label": "Report a bug",
    "aria-haspopup": "dialog",
    "aria-expanded": "false",
    html: FLAG_GLYPH,
  });
  return { panel, button, close, subject, cooldown: paintCooldown };
}

/**
 * The glyph on the button that takes the pin out: a screen, and an arrow pulling
 * its corner. The same idea as the mode itself - the window is a window.
 */
const RESIZE_GLYPH = `
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
    <rect x="1.6" y="3.2" width="12.8" height="9.6" rx="1.7"
      stroke="currentColor" stroke-width="1.25"/>
    <path d="M9.2 7.1l3.6 3.6M12.8 8.1v2.6h-2.6" stroke="currentColor"
      stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;

/**
 * The rectangle a drag is asking for, in the page's own pixels.
 *
 * Measured from the screen coordinates of the mouse rather than from its
 * position in the page, because the window moves under the cursor while it is
 * being dragged: a delta measured inside the page would be measured against a
 * target that moves with it, and the tablet would crawl away from the hand.
 * The floors are the host's, so an edge stops where the layout would fold
 * rather than at the mouse.
 */
function measured(drag, dx, dy, min) {
  const { from } = drag;
  let { x, y, w, h } = from;
  const edge = drag.left || drag.right || drag.top || drag.bottom;
  if (!edge) return { x: Math.round(x + dx), y: Math.round(y + dy), w, h };
  if (drag.left) {
    x += dx;
    w -= dx;
  } else if (drag.right) {
    w += dx;
  }
  if (drag.top) {
    y += dy;
    h -= dy;
  } else if (drag.bottom) {
    h += dy;
  }
  if (w < min.w) {
    // The far edge stays put: a window that shrank past its floor and snapped
    // back would jump out from under the cursor.
    if (drag.left) x = from.x + from.w - min.w;
    w = min.w;
  }
  if (h < min.h) {
    if (drag.top) y = from.y + from.h - min.h;
    h = min.h;
  }
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/**
 * The one mode in which the tablet's window follows the mouse.
 *
 * Everywhere else the bag is pinned: the host refuses every drag Windows offers
 * it, because a tablet a stray click can pick up and put down is not a thing to
 * plan a flight on. But a pinned window with no way to move it is a window the
 * pilot cannot put where they want it, so this is the exception they ask for
 * explicitly - a button, a grey bag, eight edges that say what they do, and the
 * pin back the moment they are done. The window is moved by the host, not by the
 * browser: the page measures the drag, the host is the one thing that knows
 * where the window is, and nothing else about the bag changes.
 */
function wireManage(root, button) {
  const edges = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
  const zones = edges.map((name) =>
    el("i", { class: `efb-manage-zone is-${name}`, "data-edge": name })
  );
  const done = el("button", { class: "efb-manage-done", type: "button", text: "Done" });
  const plate = el("div", { class: "efb-manage-plate" }, [
    el("span", { class: "efb-manage-hint", text: "Move \u00b7 Resize" }),
    done,
  ]);
  const layer = el("div", { class: "efb-manage-layer" }, [
    el("div", { class: "efb-manage-frame" }),
    ...zones,
    plate,
  ]);
  root.append(layer);

  let on = false;
  let box = null; // where the window is, in the page's pixels
  let scale = 1; // physical pixels per CSS pixel of the last monitor answered
  let min = { w: 560, h: 400 };
  let drag = null;
  let queued = 0;
  let wanted = null;

  /** Ask the host something and wait for the answer, if there is a host. */
  async function ask(name, ...args) {
    const api = window.pywebview?.api;
    if (!api || typeof api[name] !== "function") return null;
    try {
      return await api[name](...args);
    } catch {
      return null;
    }
  }

  /** What the browser thinks, for a page that is not in an overlay at all. */
  function localBox() {
    return {
      x: Number(window.screenX) || 0,
      y: Number(window.screenY) || 0,
      w: window.innerWidth,
      h: window.innerHeight,
    };
  }

  /** Take the window rectangle the host settled on, after any edge snap. */
  function remember(reply) {
    if (!reply || !Array.isArray(reply.box) || reply.box.length !== 4) return;
    box = { x: reply.box[0], y: reply.box[1], w: reply.box[2], h: reply.box[3] };
    if (Number(reply.scale) > 0) scale = Number(reply.scale);
  }

  /** Ask for one rectangle. The edge is passed so a resize snaps its own edge
   *  while a move snaps the whole window; the pointer lets a move snap to the
   *  corner the mouse reaches, on whichever monitor that is. */
  function request(rect, edge = "", pointer = null) {
    const args = [rect.x, rect.y, rect.w, rect.h, edge || ""];
    if (pointer) args.push(pointer.x, pointer.y, scale);
    return ask("frame", ...args).then(remember);
  }

  /** One request per painted frame: a drag asks for dozens of rectangles a
   *  second, and the host only has to answer the last of them. */
  function send(rect, edge = "", pointer = null) {
    wanted = { rect, edge, pointer };
    if (queued) return;
    queued = requestAnimationFrame(() => {
      queued = 0;
      const next = wanted;
      wanted = null;
      if (next) request(next.rect, next.edge, next.pointer);
    });
  }

  /** Send the last rectangle now, before the host takes the placement mode. */
  function flush() {
    if (queued) cancelAnimationFrame(queued);
    queued = 0;
    const next = wanted;
    wanted = null;
    return next ? request(next.rect, next.edge, next.pointer) : Promise.resolve(null);
  }

  function enter() {
    if (on) return;
    on = true;
    box = localBox();
    root.classList.add("is-managing");
    button.classList.add("is-open");
    button.setAttribute("aria-pressed", "true");
    // The host answers with the window as it is: until it does, a drag from the
    // browser's own idea of where the window sits would be a guess.
    ask("manage", true).then((reply) => {
      if (!on || !reply?.geometry) return;
      const geometry = reply.geometry;
      box = { x: geometry.x, y: geometry.y, w: geometry.w, h: geometry.h };
      if (Number(geometry.scale) > 0) scale = Number(geometry.scale);
      if (Array.isArray(geometry.min) && geometry.min[0] > 0) {
        min = { w: geometry.min[0], h: geometry.min[1] };
      }
    });
    document.addEventListener("keydown", onKey, true);
  }

  function leave() {
    if (!on) return;
    on = false;
    drag = null;
    if (queued) cancelAnimationFrame(queued);
    queued = 0;
    root.classList.remove("is-managing");
    button.classList.remove("is-open");
    button.setAttribute("aria-pressed", "false");
    document.removeEventListener("keydown", onKey, true);
    // Stop where the pilot put it: the host keeps that placement instead of
    // sending the tablet back to its old corner.
    flush();
    ask("frame_end");
    ask("manage", false);
    button.focus();
  }

  function onKey(event) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    leave();
  }

  button.addEventListener("click", () => (on ? leave() : enter()));
  done.addEventListener("click", leave);

  layer.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    // The plate is the way out, not a handle: a press on it is just a press.
    if (event.target.closest(".efb-manage-plate")) return;
    const edge = event.target.dataset?.edge || "";
    drag = {
      id: event.pointerId,
      sx: event.screenX,
      sy: event.screenY,
      ox: event.clientX,
      oy: event.clientY,
      edge,
      from: box || localBox(),
      left: edge.includes("w"),
      right: edge.includes("e"),
      top: edge.includes("n"),
      bottom: edge.includes("s"),
    };
    // The host follows the physical pointer from here, so crossing a monitor
    // with another display scale keeps the pointer and the size in step.
    ask("frame_begin", edge);
    try {
      // Without capture a fast drag leaves the window behind at the first mouse
      // event outside the page.
      layer.setPointerCapture(event.pointerId);
    } catch {
      /* no capture: the drag still works, it just stops at the window edge */
    }
    layer.classList.add("is-dragging");
    event.preventDefault();
  });

  layer.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.screenX - drag.sx;
    const dy = event.screenY - drag.sy;
    box = measured(drag, dx, dy, min);
    send(box, drag.edge, {
      x: drag.from.x + drag.ox + dx,
      y: drag.from.y + drag.oy + dy,
    });
  });

  function stop(event) {
    if (!drag) return;
    const id = drag.id;
    const last = drag;
    drag = null;
    layer.classList.remove("is-dragging");
    try {
      layer.releasePointerCapture(id);
    } catch {
      /* the browser already released it */
    }
    if (wanted && event && Number.isFinite(event.screenX) && Number.isFinite(event.screenY)) {
      wanted.pointer = {
        x: last.from.x + last.ox + (event.screenX - last.sx),
        y: last.from.y + last.oy + (event.screenY - last.sy),
      };
    }
    // The last mouse position is the placement the pilot meant, so it goes to
    // the host even if the painted frame had not sent it yet.
    flush();
    ask("frame_end");
    if (event?.pointerId === id) event.preventDefault();
  }

  layer.addEventListener("pointerup", stop);
  layer.addEventListener("pointercancel", stop);
}

/**
 * Hand the keyboard to the window when a field asks for it.
 *
 * The bag is shown without being activated, which is what keeps the game flying
 * while the tablet sits over it - and which also means that a press inside the
 * bag does not, by itself, route the keys anywhere. Pressing into a field is the
 * moment they have to change hands, so that press is what tells the host, and
 * only that press: a button must never cost the game its keyboard.
 */
function wireKeyboard(root) {
  const FIELD = "input, textarea, select, [contenteditable], [contenteditable] *";
  let last = 0;
  const hand = (event) => {
    if (!event.target?.closest?.(FIELD)) return;
    // One press, one call: the bridge is a phone to another process and a drag
    // across a field would ring it on every frame.
    const now = Date.now();
    if (now - last < 250) return;
    last = now;
    hostCall("grab");
  };
  // Only the press, never the focus that follows it. Asking on `focusin` means
  // asking *after* the field has the caret, and the host's answer is a focus of
  // its own - which drops the field a moment after it was clicked, the caret
  // blinking on nothing. The press happens before the caret does, and that is
  // early enough to matter.
  root.addEventListener("pointerdown", hand, true);
}

function build(host) {
  host.innerHTML = "";
  const root = el("div", { class: "efb-root" });
  const prefs = buildPrefs();
  const credits = buildCredits();
  const report = buildReport();

  const edge = el("button", {
    class: "efb-edge",
    title: "Open the flight bag",
    "aria-expanded": String(Tablet.open),
    "aria-controls": "efbScreen",
  }, [
    el("span", { class: "efb-edge-mark", text: APP_NAME }),
    el("span", { class: "efb-edge-hint", text: "Open" }),
  ]);
  // The sheet is always laid out at the tablet's width, even while the host
  // parks the window at the 30 px rail. Opening only widens the window around a
  // page that is already the right size, so nothing reflows on the way out.
  let lastSheet = 740;
  const applySheetWidth = (width) => {
    const next = Math.round(Number(width));
    if (!(next > 0)) return;
    lastSheet = next;
    if (refs?.screen) refs.screen.style.width = `${next}px`;
  };
  window.addEventListener("resize", () => {
    // Only the open bag says what size the sheet is. While closing, the window
    // narrows to the rail and the parked layout width must stay as it was.
    if (Tablet.open && window.innerWidth > 100) {
      applySheetWidth(window.innerWidth - 30);
    }
  });
  const askSheet = () => {
    const api = window.pywebview?.api;
    if (!api || typeof api.resize !== "function") return;
    Promise.resolve(api.resize(0, 0))
      .then((reply) => {
        const width = Number(reply?.size?.[0]);
        if (width > 30) applySheetWidth(width - 30);
      })
      .catch(() => {
        /* a page without a host keeps the default tablet width */
      });
  };
  window.addEventListener("pywebviewready", askSheet);

  edge.addEventListener("click", () => {
    // No opening or closing animation: the window changes width at once and the
    // page is already drawn at its final size.
    if (Tablet.open) {
      finishArrivedDraft(context());
      setOpen(false);
      hostCall("collapse");
      return;
    }
    setOpen(true);
    hostCall("expand");
  });

  // Status bar: UTC because that is the clock a pilot reads, and the state of
  // the 24data link because that is the one thing this tablet must be honest
  // about.
  // The Z is the UTC marker, not part of the number, so it keeps its own
  // colour and the digits stay white.
  const clock = el("span", { class: "z", html: "--:--<i>Z</i>" });
  const day = el("span", { class: "day", text: "" });
  const linkText = el("b", { text: "24DATA" });
  const link = el("span", { class: "efb-link" }, [el("i"), linkText]);
  // The marks are two different facts and are drawn as two: the wifi is whether
  // this computer is on a network at all, the link beside it whether 24data is
  // answering. One without the other is a real state - a quiet feed over a
  // working network - and the bar says which is which.
  wifiMark = el("span", { class: "efb-wifi", html: WIFI_GLYPH, title: "24data link" });
  const battFill = el("b");
  const batt = el("span", { class: "efb-batt", title: "Battery" }, [battFill]);
  battFill.setAttribute("style", "width:78%");

  const status = el("div", { class: "efb-status" }, [
    clock,
    day,
    el("span", { class: "right" }, [
      link,
      wifiMark,
      batt,
    ]),
  ]);

  // A machine that loses its network while the bag is open has to say so
  // without being reopened, so the mark follows the two events the browser
  // raises for exactly that.
  window.addEventListener("online", paintWifi);
  window.addEventListener("offline", paintWifi);
  paintWifi();

  const titleEl = el("h1", { text: PAGES.chart.label });
  const navEl = el("nav", {
    class: "efb-seg",
    role: "tablist",
    "aria-label": "Pages",
    "aria-orientation": "horizontal",
  });
  // The underline under the chosen tab: one mark that slides from tab to tab
  // instead of switching on and off under each name.
  const tabInk = el("span", { class: "efb-tab-ink", "aria-hidden": "true" });
  navEl.append(tabInk);

  const screen = el("div", { class: "efb-screen", id: "efbScreen" }, [
    el("div", { class: "efb-app" }, [
      status,
      // The page's title rides in the header and the product's name in the tab
      // row: two lines of chrome, not four. The sheet is where the charts and
      // the plan are read, so every line of chrome is a line of chart lost.
      el("header", { class: "efb-head" }, [
        el("div", { class: "efb-title" }, [titleEl]),
        report.button,
        credits.button,
        prefs.gear,
        el("button", { class: "efb-shut", title: "Close the flight bag", text: "\u2715", "aria-label": "Close" }),
      ]),
      // The tab row is the pages and nothing else. The product's name lives on
      // the ring that opens the bag, and a second copy here spent a line of
      // chart on saying what the window is already called.
      el("div", { class: "efb-navrow" }, [navEl]),
      // The pages the tabs switch between: one panel, renamed by whichever tab
      // is chosen, and a tab stop of its own so a reader can scroll the page
      // without tabbing through every control on it first.
      el("div", { class: "efb-body", id: "efbPanel", role: "tabpanel", tabindex: "0" }),
      prefs.panel,
      credits.panel,
      report.panel,
    ]),
  ]);
  screen.style.width = `${lastSheet}px`;
  root.append(edge, screen);
  wireManage(root, prefs.manage);
  wireKeyboard(root);
  host.append(root);

  screen.querySelector(".efb-shut").addEventListener("click", () => {
    finishArrivedDraft(context());
    setOpen(false);
    hostCall("collapse");
  });

  // The settings panel opens under the gear and closes on a second click, on
  // Escape, or on a click anywhere else on the bag.
  function toggleReport(open) {
    const show = open ?? report.panel.hidden;
    if (show) {
      togglePrefs(false);
      toggleCredits(false);
    }
    report.panel.toggleAttribute("hidden", !show);
    report.button.classList.toggle("is-open", show);
    report.button.setAttribute("aria-expanded", String(show));
    if (show) {
      report.cooldown();
      report.subject.focus();
    } else report.button.focus();
  }
  function toggleCredits(open) {
    const show = open ?? credits.panel.hidden;
    if (show) {
      togglePrefs(false);
      toggleReport(false);
    }
    credits.panel.toggleAttribute("hidden", !show);
    credits.button.classList.toggle("is-open", show);
    credits.button.setAttribute("aria-expanded", String(show));
    credits.button.focus();
  }
  function togglePrefs(open) {
    const show = open ?? prefs.panel.hidden;
    if (show) {
      syncPrefs();
      toggleCredits(false);
      toggleReport(false);
    }
    prefs.panel.toggleAttribute("hidden", !show);
    prefs.gear.classList.toggle("is-open", show);
    prefs.gear.setAttribute("aria-expanded", String(show));
    const target = show
      ? prefs.rows.find((row) => row.classList.contains("is-on")) || prefs.rows[0]
      : prefs.gear;
    target?.focus();
  }
  prefs.gear.addEventListener("click", () => togglePrefs());
  // The move and resize mode is a Settings action: the panel folds away as
  // the manage frame comes up, so the bag is all that is on show.
  prefs.manage.addEventListener("click", () => togglePrefs(false));
  credits.button.addEventListener("click", () => toggleCredits());
  report.button.addEventListener("click", () => toggleReport());
  report.close.addEventListener("click", () => toggleReport(false));
  // A tab row is one stop in the tab order and the arrows move inside it, the
  // same way the appearance radios in settings already work. Chosen tabs are
  // selected as they are reached, which is what the row looks like it does.
  navEl.addEventListener("keydown", (event) => {
    const list = refs?.tabButtons || [];
    if (list.length < 2) return;
    const index = list.indexOf(document.activeElement);
    if (index === -1) return;
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % list.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + list.length) % list.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = list.length - 1;
    if (next === -1) return;
    event.preventDefault();
    setTab(list[next].dataset.tab, { focus: true });
  });
  screen.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !report.panel.hidden) {
      event.preventDefault();
      toggleReport(false);
      return;
    }
    if (event.key === "Escape" && !credits.panel.hidden) {
      event.preventDefault();
      toggleCredits(false);
      return;
    }
    if (prefs.panel.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      togglePrefs(false);
      return;
    }
    // A radio group is one stop in the tab order and four arrows inside it.
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step) {
      event.preventDefault();
      const index = prefs.rows.indexOf(document.activeElement);
      const from = index === -1 ? 0 : index;
      prefs.rows[(from + step + prefs.rows.length) % prefs.rows.length].click();
    }
  });
  document.addEventListener("click", (event) => {
    if (prefs.panel.hidden) return;
    if (prefs.panel.contains(event.target) || prefs.gear.contains(event.target)) return;
    togglePrefs(false);
  });
  document.addEventListener("click", (event) => {
    if (credits.panel.hidden) return;
    if (credits.panel.contains(event.target) || credits.button.contains(event.target)) return;
    toggleCredits(false);
  });
  document.addEventListener("click", (event) => {
    if (report.panel.hidden) return;
    if (report.panel.contains(event.target) || report.button.contains(event.target)) return;
    toggleReport(false);
  });
  onThemeChange(() => syncPrefs());

  refs = {
    root,
    host,
    edge,
    screen,
    body: screen.querySelector(".efb-body"),
    clock,
    day,
    link,
    linkText,
    batt,
    battFill,
    titleEl,
    nav: navEl,
    tabInk,
    navKey: "",
    tools: null,
    page: null,
    map: null,
    mapKey: "",
    chartKey: "",
    wxKey: "",
    tabButtons: [],
    prefs,
  };
  syncPrefs();
  askSheet();

  paintClock();
  clearInterval(clockTimer);
  clockTimer = setInterval(paintClock, 5000);
  watchBattery();
  loadFixes();
  loadCallsigns(true);
  setInterval(() => loadCallsigns(true), CALLSIGNS_EVERY_MS);
}

/**
 * The callsigns currently in the game, for the plan sheet's in-game picker.
 *
 * The game spells a callsign its own way ("Oantas-6522"), and a typed guess is
 * a plan the controller cannot match to an aircraft. The list is therefore the
 * feed's own keys, refreshed every second so a newly spawned callsign appears
 * in the picker without reopening the bag.
 */
async function loadCallsigns(force = false) {
  if (!force && Date.now() - callsignsAt < CALLSIGNS_EVERY_MS) return callsigns;
  callsignsAt = Date.now();
  const before = callsigns.join("|");
  try {
    const response = await fetch("/api/callsigns");
    if (response.ok) {
      const body = await response.json();
      callsigns = Array.isArray(body?.callsigns) ? body.callsigns : [];
    }
  } catch {
    /* no list: the picker keeps the choices it already has */
  }
  // A new aircraft is worth a redraw of the sheet that suggests it. The plan
  // page keeps its DOM while the pilot types, so its picker can update even
  // while a field has focus; on another page wait for the hand to leave.
  if (refs && callsigns.join("|") !== before) {
    const typing = refs.body?.contains(document.activeElement);
    if (!typing || Tablet.tab === "plan") render(true);
  }
  return callsigns;
}

/**
 * The fix table, once per window.
 *
 * The plan page builds a route before it is filed, so the tablet needs the
 * same positions the server resolves against; the map draws the draft with
 * them too. A failure here is not fatal - a plan can still be filed field to
 * field - so it is caught and remembered as an empty table.
 */
async function loadFixes() {
  if (fixes) return fixes;
  fixes = [];
  try {
    const response = await fetch("/api/fixes");
    if (response.ok) {
      const body = await response.json();
      fixes = Array.isArray(body?.fixes) ? body.fixes : [];
    }
  } catch {
    /* no fix table: the plan page falls back to the fields it can place */
  }
  if (!refs) return fixes;
  mapView.key = "";
  render(true);
  return fixes;
}

/** Everything the tablet's pages need from the live feed, in one place. */
function context() {
  return {
    meta: data.meta,
    tick: data.tick,
    me: own(),
    fixes: fixes || [],
    // The plan sheet's own numbers, so the tools can do their sums before the
    // plan is filed and before there is an aircraft in the feed to fly it.
    draftArr: Draft.arr,
    draftLevel: Draft.level,
    draftTas: Draft.tas,
    // A callsign the pilot has checked in with, and the ones the game is
    // currently using, for the plan sheet's filing box.
    callsign: data.callsign,
    callsigns,
    // The charts this plan needs, and the way to open them, for the plan
    // sheet's briefing button.
    pack: briefingPack(own()).pack,
    openBrief,
    openPlate,
    planEnd,
  };
}

/** A plate for a field, opened from anywhere on the tablet. */
function openPlate(icao, category) {
  const plates = (data.meta?.plates || []).filter(
    (plate) => plate.icao === icao && (!category || plate.category === category)
  );
  Tablet.chart = icao;
  Tablet.plate = plates[0]?.file || "";
  write(CHART_KEY, Tablet.chart);
  write(PLATE_KEY, Tablet.plate);
  if (refs) refs.chartKey = "";
  setTab("chart");
}

/** A field picked elsewhere on the tablet (the tools page) becomes the plan's. */
function planEnd(which, icao) {
  setDraftEnd(which, icao);
  setTab("plan");
}

function tabButton(key, label) {
  const button = el("button", {
    class: `efb-tab-btn${Tablet.tab === key ? " is-on" : ""}`,
    id: `efbTab-${key}`,
    text: label,
    "data-tab": key,
    role: "tab",
    "aria-selected": String(Tablet.tab === key),
    "aria-controls": "efbPanel",
    // Roving tabindex: the chosen tab is the row's one stop and the arrows
    // move from it, so a keyboard is not six presses away from the page.
    tabindex: Tablet.tab === key ? "0" : "-1",
  });
  button.addEventListener("click", () => setTab(key));
  return button;
}

/** Say which tab is chosen, to the eye and to a reader, in one place. */
function syncTabState({ focus = false } = {}) {
  if (!refs) return;
  for (const button of refs.tabButtons) {
    const on = button.dataset.tab === Tablet.tab;
    button.classList.toggle("is-on", on);
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = on ? 0 : -1;
    if (!on) continue;
    // The panel takes its name from the tab that opened it, so a reader
    // announces "Plan, panel" rather than an unnamed region.
    refs.body.setAttribute("aria-labelledby", button.id);
    if (focus) button.focus();
  }
  placeTabInk();
}

/** Put the tab underline under the chosen tab; it glides there on a switch. */
function placeTabInk(snap = false) {
  const ink = refs?.tabInk;
  if (!ink) return;
  const active = (refs.tabButtons || []).find((button) => button.classList.contains("is-on"));
  if (!active || !active.offsetWidth) {
    ink.style.opacity = "0";
    return;
  }
  const inset = 6;
  const left = active.offsetLeft + inset;
  const width = Math.max(0, active.offsetWidth - inset * 2);
  if (snap) ink.classList.remove("is-live");
  ink.style.opacity = "1";
  ink.style.width = `${width}px`;
  ink.style.transform = `translateX(${left}px)`;
  if (snap) {
    void ink.offsetWidth;
    ink.classList.add("is-live");
  }
}

export function setOpen(open) {
  Tablet.open = !!open;
  // Closing the sheet clears the remembered viewpoint: the window narrows to
  // the rail while it goes, and a scale fitted to that rail must not come back
  // on the next open as a chart the size of a stamp.
  if (!Tablet.open) chartView = null;
  write(OPEN_KEY, Tablet.open ? "1" : "0");
  syncOpen();
  // Opening must draw at once: the feed may be quiet, and an empty tablet
  // that fills in on the next tick looks broken.
  render(true);
}

export function toggleTablet() {
  setOpen(!Tablet.open);
}

function setTab(key, { focus = false } = {}) {
  // Leaving the weather page ends the broadcast: a controller still reading an
  // ATIS while the pilot is briefing the approach is just noise, and the pilot
  // did not ask for it twice.
  if (Tablet.tab === "wx" && key !== "wx") stopAtis();
  Tablet.tab = key;
  write(TAB_KEY, key);
  syncTabState({ focus });
  render(true);
}

// Watching the row itself, bound once; the row is rebuilt whenever the
// airframe changes the pages, the watch is not.
let tabsFitObserver = null;
let tabsFitWidth = 0;

/**
 * Size the tab row's type to fill the room the row has.
 *
 * The stylesheet sets the size from the window; this keeps it in that range
 * and shrinks it when ten tabs must share a narrow frame. It never grows the
 * type past 11px: the rest of the bag's labels are 9.5 to 10.5px, and a wider
 * window used to blow the tab row up to 16px. The CSS ellipsis is the last
 * resort rather than the first.
 */
function fitTabs() {
  if (!refs || !refs.tabButtons.length) return;
  const nav = refs.nav;
  const buttons = refs.tabButtons;
  tabsFitWidth = nav.clientWidth;
  nav.style.removeProperty("--tab-size");
  const base = parseFloat(getComputedStyle(buttons[0]).fontSize) || 11;
  const minSize = 8.5;
  const maxSize = 11;
  const fits = (size) => {
    nav.style.setProperty("--tab-size", `${size}px`);
    return buttons.every((button) => button.scrollWidth <= button.clientWidth);
  };
  let size = base;
  if (fits(size)) {
    while (size < maxSize) {
      const next = Math.min(maxSize, size + 0.5);
      if (!fits(next)) {
        fits(size);
        break;
      }
      size = next;
    }
  } else {
    while (size > minSize) {
      size = Math.max(minSize, size - 0.25);
      if (fits(size)) break;
    }
  }
}

/** Rebuild the tab row when the airframe changes the pages on offer. */
function syncNav() {
  if (!refs) return;
  const pages = currentPages();
  const key = Object.keys(pages).join(",");
  if (key === refs.navKey) return;
  refs.navKey = key;
  refs.nav.replaceChildren(
    ...Object.entries(pages).map(([id, page]) => tabButton(id, page.label)),
    refs.tabInk
  );
  refs.tabButtons = [...refs.nav.querySelectorAll("button")];
  fitTabs();
  placeTabInk(true);
  // The window can be dragged narrower than the row was measured for, and the
  // overlay is as wide as whatever the pilot left it. Bound once: a listener
  // per rebuild would keep a page that no longer exists alive.
  if (!tabsFitObserver) {
    // The row's own width, not the window's: the bag is a frame the pilot can
    // resize, so its side is the measurement that matters. A resize event can
    // also arrive before the layout it announces, which measured the old width.
    tabsFitObserver = new ResizeObserver(() => {
      // Only a width change needs a new fit; the height follows the type.
      if (refs.nav.clientWidth === tabsFitWidth) return;
      fitTabs();
    });
    tabsFitObserver.observe(refs.nav);
    // The first measurement is taken in the fallback face, which is narrower
    // than the one the page ships. Measure again once the real font is in, or
    // the row keeps a size that only fitted the stand-in.
    document.fonts?.ready.then(() => fitTabs());
  }
  if (!pages[Tablet.tab]) {
    // The pilot was reading the tanker page; the aircraft was swapped for a
    // light aircraft. The page is gone, so the bag goes back to the plan.
    Tablet.tab = "plan";
    write(TAB_KEY, Tablet.tab);
  }
  syncTabState();
}

function syncOpen() {
  if (!refs) return;
  refs.root.classList.toggle("is-open", Tablet.open);
  requestAnimationFrame(() => placeTabInk(true));
  refs.edge.setAttribute("aria-expanded", String(Tablet.open));
  // The same sliver opens and closes, so it says which one it will do.
  const words = Tablet.open ? "Close the flight bag" : "Open the flight bag";
  refs.edge.setAttribute("aria-label", words);
  refs.edge.setAttribute("title", words);
  const hint = refs.edge.querySelector(".efb-edge-hint");
  if (hint) hint.textContent = Tablet.open ? "CLOSE" : "OPEN";
}

// ------------------------------------------------------------------ chrome
function paintClock() {
  if (!refs) return;
  const now = new Date();
  refs.clock.innerHTML =
    `${String(now.getUTCHours()).padStart(2, "0")}:` +
    `${String(now.getUTCMinutes()).padStart(2, "0")}<i>Z</i>`;
  refs.day.textContent = now
    .toLocaleDateString("en-GB", { weekday: "short", day: "2-digit", month: "short", timeZone: "UTC" })
    .toUpperCase();
}

async function watchBattery() {
  const paint = (level, charging) => {
    if (!refs) return;
    const shown = Math.round(Number(level) || 0);
    refs.battFill.style.width = `${Math.max(4, Math.min(100, shown))}%`;
    refs.batt.classList.toggle("is-charging", Boolean(charging));
    refs.batt.title = `Battery ${shown}%${charging ? " - charging" : ""}`;
  };
  // The machine's own battery, read by the engine: a laptop reports its charge,
  // a desktop on mains reads 100 %, and neither is the browser guessing. The
  // Battery Status API is the fallback for a page opened without the engine.
  const fromServer = async () => {
    try {
      const response = await fetch("/api/power", { cache: "no-store" });
      const reading = await response.json();
      if (Number.isFinite(Number(reading?.level))) {
        paint(reading.level, reading.charging !== false);
        return true;
      }
    } catch {
      /* the engine is not there: ask the browser instead */
    }
    return false;
  };
  if (await fromServer()) {
    // Ten seconds. A charge moves slowly, but whether the machine is on the
    // mains does not: pulling the plug has to grey the bar while the pilot is
    // still looking at it, and a request every ten seconds costs nothing.
    setInterval(fromServer, 10000);
    // And read it again the moment the window comes back, so a bag left behind
    // another window is not still showing the plug it went away with.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) fromServer();
    });
    return;
  }
  try {
    const battery = await navigator.getBattery?.();
    if (!battery) return;
    const once = () => paint((battery.level ?? 1) * 100, battery.charging);
    once();
    battery.addEventListener?.("levelchange", once);
    battery.addEventListener?.("chargingchange", once);
  } catch {
    /* no battery api: the bar keeps its resting level */
  }
}

/**
 * The wifi mark, as this computer's own network stands.
 *
 * `navigator.onLine` is the browser's answer about the machine, never about the
 * feed: a feed that has gone quiet still has a network under it, and that is
 * what the link beside this mark reports. The two are painted together, so the
 * bar can never show a lit link beside a cut one.
 */
function paintWifi() {
  if (!wifiMark) return;
  const offline = navigator.onLine === false;
  wifiMark.innerHTML = offline ? WIFI_OFF_GLYPH : WIFI_GLYPH;
  wifiMark.classList.toggle("is-off", offline);
  wifiMark.title = offline ? "No network on this computer" : "24data link";
}

function paintLink() {
  if (!refs) return;
  paintWifi();
  const live = data.tick?.connected === true;
  refs.link.classList.toggle("is-live", live);
  refs.linkText.textContent = live ? "24DATA" : "NO LINK";
  refs.link.title = live
    ? "Connected to the 24data feed"
    : `Feed ${data.tick?.source || "offline"}`;
}

// Where each page was scrolled to. A closed sheet drops its page and the next
// open builds it from the top; the saved position puts the pilot back where
// they were, on this page and on any tab they come back to.
const scrollMemory = new Map();

function nodePath(node) {
  const path = [];
  for (let n = node; n && n !== refs.body; n = n.parentElement) {
    const parent = n.parentElement;
    if (!parent) break;
    path.unshift([...parent.children].indexOf(n));
  }
  return path.join(".");
}

function rememberScroll() {
  if (!refs?.page) return;
  const saved = [];
  for (const node of refs.body.querySelectorAll("*")) {
    if (node.scrollTop > 0 || node.scrollLeft > 0) {
      saved.push([nodePath(node), node.scrollTop, node.scrollLeft]);
    }
  }
  scrollMemory.set(refs.page, saved);
}

function restoreScroll() {
  const saved = scrollMemory.get(refs.page);
  if (!saved?.length) return;
  for (const [path, top, left] of saved) {
    let node = refs.body;
    for (const index of path.split(".").filter(Boolean).map(Number)) {
      node = node?.children?.[index];
      if (!node) break;
    }
    if (!node || node === refs.body) continue;
    node.scrollTop = top;
    if (left) node.scrollLeft = left;
  }
}

function dropPage() {
  if (!refs) return;
  rememberScroll();
  refs.body.innerHTML = "";
  refs.chartKey = "";
  refs.wxKey = "";
  refs.page = null;
  refs.map = null;
  refs.svg = null;
  refs.ground = null;
  refs.body_apt = null;
  refs.pick = null;
  refs.mapPick = null;
  refs.ship = null;
  refs.route = null;
  refs.fixes = null;
  refs.scaleBar = null;
  refs.scaleDist = null;
  refs.skyartPanel = null;
  refs.skyartWrap = null;
  refs.skyartImg = null;
  refs.skyartRange = null;
  refs.skyartPct = null;
  refs.skyartRemove = null;
  refs.skyartLock = null;
  refs.skyartUpload = null;
  refs.skyartUploadText = null;
  refs.skyartOpen = null;
  refs.skyartEmpty = null;
}

/** The large title is the page's name; each tab shows only its name. */
function syncTitle() {
  if (!refs) return;
  const pages = currentPages();
  const page = pages[Tablet.tab] || pages.chart;
  refs.titleEl.textContent = page.label;
}

// ------------------------------------------------------------------ render
function render(force = false) {
  if (!refs) return;
  paintLink();
  if (!Tablet.open && !force) {
    // A closed tablet still shows its edge; nothing else needs drawing.
    chartView = null;
    dropPage();
    return;
  }
  // The airframe may have changed the pages on offer; settle that before the
  // body decides which page it holds.
  syncNav();
  const rebuilt = refs.page !== Tablet.tab;
  if (rebuilt) {
    // The body holds one page at a time. Coming back to a page has to draw it
    // again: its cached DOM went with the body that was replaced.
    dropPage();
    refs.page = Tablet.tab;
  }
  const me = own();
  if (Tablet.tab === "plan") renderPlan(refs.body, context());
  else if (Tablet.tab === "chart") renderCharts();
  else if (Tablet.tab === "map") renderMap(me);
  else if (Tablet.tab === "checks") renderChecklists(refs.body, context());
  else if (Tablet.tab === "tanker") renderTanker(refs.body, context());
  else if (Tablet.tab === "rotor") renderRotor(refs.body, context());
  else if (Tablet.tab === "notes") renderNotes(refs.body, context());
  else if (Tablet.tab === "log") renderLog(refs.body, context());
  else if (Tablet.tab === "tools") renderTools(refs.body, context());
  else renderWx(me);
  if (rebuilt) restoreScroll();
  syncTitle();
}

// The plate viewer's remembered viewpoint. A pilot who zoomed into a taxi
// chart and stepped over to the weather page should come back to the same
// corner of the same paper, so the state outlives the page's DOM.
let chartView = null;

/**
 * A chart plate you can move, zoom and turn.
 *
 * The plates are portrait A4 scans in a landscape window: fitted whole they
 * are about 150 px wide, which is not a chart a pilot can read. The default is
 * therefore fit-to-width - the plate fills the window and the rest is one drag
 * away - with buttons for the cases a thumb or a trackpad cannot express:
 * zoom in and out, a quarter turn, and a fit-the-whole-page reset.
 */
function plateViewer(src, alt, key) {
  const viewport = el("div", {
    class: "efb-plate-view",
    tabindex: "0",
    role: "group",
    "aria-label": "Airport chart. Drag to pan, scroll or use the buttons to zoom.",
  });
  const image = el("img", {
    class: "efb-plate-img",
    src,
    alt,
    draggable: "false",
    loading: "eager",
  });
  viewport.append(image);

  const state =
    chartView && chartView.key === key
      ? { ...chartView }
      : { key, deg: 0, scale: 0, panX: 0, panY: 0, mode: "width" };
  // A width or page fit is measured in pixels, so a scale from another
  // window size is not a zoom the pilot chose: measure it again.
  if (state.mode !== "custom") state.scale = 0;
  chartView = state;

  const size = () => ({ w: viewport.clientWidth, h: viewport.clientHeight });
  const page = () => {
    const turned = state.deg % 180 !== 0;
    return turned
      ? { w: image.naturalHeight, h: image.naturalWidth }
      : { w: image.naturalWidth, h: image.naturalHeight };
  };
  const clamp = (value) => Math.min(4, Math.max(0.02, value));
  const fitScale = (mode) => {
    const view = size();
    const sheet = page();
    if (!view.w || !view.h || !sheet.w || !sheet.h) return 0;
    return mode === "page"
      ? Math.min(view.w / sheet.w, view.h / sheet.h)
      : view.w / sheet.w;
  };

  const zoomLabel = el("span", { class: "efb-chart-zoom", text: "\u2014" });

  function apply() {
    image.style.transform =
      `translate(-50%, -50%) translate(${state.panX}px, ${state.panY}px) ` +
      `rotate(${state.deg}deg) scale(${state.scale})`;
    image.classList.add("is-ready");
    const base = fitScale("width");
    zoomLabel.textContent =
      base && state.scale ? `${Math.round((state.scale / base) * 100)}%` : "\u2014";
  }

  function fit(mode = "width") {
    const view = size();
    const scale = fitScale(mode);
    if (!scale) return;
    const sheet = page();
    state.scale = scale;
    state.mode = mode;
    state.panX = 0;
    // Fit-width starts at the top of the plate, where its title and legend
    // are; a page that fits whole is centred instead.
    state.panY = mode === "width" ? Math.max(0, (sheet.h * scale - view.h) / 2) : 0;
    apply();
  }

  function zoomBy(factor, cx = size().w / 2, cy = size().h / 2) {
    if (!state.scale) return;
    const next = clamp(state.scale * factor);
    if (next === state.scale) return;
    // Keep the point under the cursor (or the centre of the window) fixed.
    const view = size();
    const k = next / state.scale;
    const dx = cx - view.w / 2;
    const dy = cy - view.h / 2;
    state.panX = dx - (dx - state.panX) * k;
    state.panY = dy - (dy - state.panY) * k;
    state.scale = next;
    state.mode = "custom";
    apply();
  }

  function rotate() {
    state.deg = (state.deg + 90) % 360;
    fit("width");
  }

  const button = (label, title, handler, text = false) => {
    const control = el("button", {
      class: `efb-chart-btn${text ? " is-text" : ""}`,
      type: "button",
      title,
      "aria-label": title,
      text: label,
    });
    control.addEventListener("click", handler);
    return control;
  };

  const controls = [
    button("\u2212", "Zoom out", () => zoomBy(0.8)),
    zoomLabel,
    button("+", "Zoom in", () => zoomBy(1.25)),
    button("90\u00b0", "Rotate 90 degrees", rotate, true),
    button("FIT", "Fit the whole plate", () => fit("page"), true),
  ];

  // --- wheel zoom, around the pointer ----------------------------------
  viewport.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      zoomBy(
        Math.exp(-event.deltaY * 0.0015),
        event.clientX - rect.left,
        event.clientY - rect.top
      );
    },
    { passive: false }
  );

  // --- drag to pan, pinch to zoom --------------------------------------
  const pointers = new Map();
  let drag = null;
  let pinch = null;
  // How far the hand may travel before a press is a drag. Under this it is a
  // click, and the page under it gets its click: a trackpad's few pixels of
  // drift used to turn every button into a pan.
  const PAN_SLOP = 4;

  const release = (event) => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) {
      const only = [...pointers.values()][0];
      drag = { x: only.x, y: only.y };
    } else if (!pointers.size) {
      drag = null;
      viewport.classList.remove("is-grabbing");
    }
  };

  viewport.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // A press on something that takes a click or a keystroke belongs to that
    // thing, not to the map. The viewport used to capture the pointer and grab
    // the focus on every press, which is why a field could not be typed in and
    // why a button only answered a mouse that never moved between down and up.
    if (
      event.target?.closest?.(
        "button, a, input, select, textarea, label, summary, [contenteditable], [role=button], [role=textbox]"
      )
    ) {
      return;
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 1) {
      // Armed, not dragging: the pan begins below, once the hand has moved.
      drag = { x: event.clientX, y: event.clientY, moved: false };
    } else {
      drag = null;
      const [a, b] = [...pointers.values()];
      pinch = {
        distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        scale: state.scale,
        panX: state.panX,
        panY: state.panY,
      };
    }
  });

  viewport.addEventListener("pointermove", (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointers.size >= 2 && pinch) {
      const [a, b] = [...pointers.values()];
      const distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const rect = viewport.getBoundingClientRect();
      const next = clamp(pinch.scale * (distance / pinch.distance));
      const k = next / pinch.scale;
      const dx = mid.x - rect.left - rect.width / 2;
      const dy = mid.y - rect.top - rect.height / 2;
      const fromX = pinch.mid.x - rect.left - rect.width / 2;
      const fromY = pinch.mid.y - rect.top - rect.height / 2;
      state.scale = next;
      state.panX = dx - (fromX - pinch.panX) * k;
      state.panY = dy - (fromY - pinch.panY) * k;
      apply();
    } else if (drag) {
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved) {
        // The first few pixels are the hand's, not the map's.
        if (Math.abs(dx) < PAN_SLOP && Math.abs(dy) < PAN_SLOP) return;
        drag.moved = true;
        // Captured only now, when this really is a pan: a capture taken on the
        // press is exactly what swallowed the click.
        try {
          viewport.setPointerCapture(event.pointerId);
        } catch {
          /* no pointer to capture */
        }
        viewport.focus({ preventScroll: true });
        viewport.classList.add("is-grabbing");
      }
      state.panX += dx;
      state.panY += dy;
      drag = { x: event.clientX, y: event.clientY, moved: true };
      apply();
    }
  });

  viewport.addEventListener("pointerup", release);
  viewport.addEventListener("pointercancel", release);
  viewport.addEventListener("lostpointercapture", release);

  // --- keyboard: the same moves without a mouse ------------------------
  viewport.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 80 : 30;
    if (event.key === "ArrowLeft") state.panX += step;
    else if (event.key === "ArrowRight") state.panX -= step;
    else if (event.key === "ArrowUp") state.panY += step;
    else if (event.key === "ArrowDown") state.panY -= step;
    else if (event.key === "+" || event.key === "=") zoomBy(1.25);
    else if (event.key === "-" || event.key === "_") zoomBy(0.8);
    else if (event.key.toLowerCase() === "r") rotate();
    else if (event.key === "0") fit("page");
    else return;
    event.preventDefault();
    apply();
  });

  // Double-click toggles between whole plate and readable width.
  viewport.addEventListener("dblclick", () => {
    const whole = Math.abs(state.scale - fitScale("page")) < 0.001;
    fit(whole ? "width" : "page");
  });

  const start = () => {
    if (!image.naturalWidth) return;
    // A fitted sheet is always measured again at the size it opens in; only a
    // zoom the pilot set is kept as it was. Fit now, and again after the layout
    // settles, so a hidden or late frame cannot leave a stale fit on screen.
    if (state.mode === "custom" && state.scale) {
      apply();
      return;
    }
    fit(state.mode || "width");
    requestAnimationFrame(() => requestAnimationFrame(() => fit(state.mode || "width")));
  };
  // The tablet is laid out afresh when its window changes size, and the fit
  // measured before that reflow would leave the plate half-size. Refit a
  // width- or page-fit sheet whenever the view changes; a pilot's own zoom
  // is left exactly where they put it.
  let lastWidth = 0;
  let lastHeight = 0;
  const observer = new ResizeObserver(() => {
    const view = size();
    if (!image.naturalWidth || !view.w || !view.h) return;
    if (view.w === lastWidth && view.h === lastHeight) return;
    const wasWidth = lastWidth;
    lastWidth = view.w;
    lastHeight = view.h;
    if (state.mode !== "custom" || !state.scale || !wasWidth) {
      if (state.mode !== "custom") fit(state.mode);
      else apply();
      return;
    }
    // A pilot's own zoom keeps its percentage, and the piece of the plate in
    // the middle of the window stays in the middle as the window changes.
    const sheet = page();
    const k = (view.w / sheet.w) / (wasWidth / sheet.w);
    state.scale *= k;
    state.panX *= k;
    state.panY *= k;
    apply();
  });
  observer.observe(viewport);

  if (image.complete && image.naturalWidth) start();
  else image.addEventListener("load", start, { once: true });

  return { node: viewport, controls };
}

/** The box of the chosen row in a list, for the sliding mark to start from. */
function slideBox(list, selector) {
  const node = list?.querySelector(selector);
  if (!node || !node.offsetWidth) return null;
  return { x: node.offsetLeft, y: node.offsetTop, w: node.offsetWidth, h: node.offsetHeight };
}

/** One tinted pill that slides behind the chosen row of a list: the charts
 *  library, the plate row, the mode keys and the brief rows. When the list is
 *  rebuilt the pill starts at the old row and glides to the new one. */
function slidePill(list, selector, from = null) {
  const node = list?.querySelector(selector);
  if (!node || !node.offsetWidth) return;
  const to = { x: node.offsetLeft, y: node.offsetTop, w: node.offsetWidth, h: node.offsetHeight };
  const pill = el("span", { class: "efb-slide-pill", "aria-hidden": "true" });
  list.insertBefore(pill, list.firstChild);
  if (from) {
    pill.style.transform = `translate(${from.x}px, ${from.y}px)`;
    pill.style.width = `${from.w}px`;
    pill.style.height = `${from.h}px`;
    void pill.offsetWidth;
    pill.classList.add("is-live");
  }
  pill.style.transform = `translate(${to.x}px, ${to.y}px)`;
  pill.style.width = `${to.w}px`;
  pill.style.height = `${to.h}px`;
}

function renderCharts() {
  const list = airportsWithCharts();
  if (!list.length) {
    refs.body.innerHTML = `<div class="efb-empty">No charts on file</div>`;
    return;
  }
  if (!list.some((airport) => airport.icao === Tablet.chart)) {
    Tablet.chart = nearestWithChart()?.icao || list[0].icao;
    write(CHART_KEY, Tablet.chart);
  }
  // The pack is the plan's own handful of sheets. With it on, the library is
  // replaced by that list and the glass shows whichever sheet the pilot taps;
  // with it off, the airport library and the airport's plates come back.
  const pack = briefingPack(own());
  if (Tablet.brief && pack.pack.length) {
    const inside = pack.pack.some(
      (item) => item.icao === Tablet.chart && (item.plate ? item.plate.file : "") === (Tablet.plate || "")
    );
    // Landing in the pack always lands on its first sheet: the departure
    // ground chart is where a briefing starts.
    if (!inside) {
      const first = pack.pack[0];
      Tablet.chart = first.icao;
      Tablet.plate = first.plate ? first.plate.file : "";
      write(CHART_KEY, Tablet.chart);
      write(PLATE_KEY, Tablet.plate);
    }
  }
  const plates = platesFor(Tablet.chart);
  if (Tablet.plate && !plates.some((p) => p.file === Tablet.plate)) {
    Tablet.plate = "";
    write(PLATE_KEY, "");
  }
  const entry = selectedPlate();
  const packKey = Tablet.brief
    ? pack.pack.map((item) => `${item.role}:${item.icao}:${item.plate ? item.plate.file : ""}`).join(",")
    : "all";
  const key = `${Tablet.chart}|${list.length}|${Tablet.plate}|${plates.length}|${packKey}`;
  if (key === refs.chartKey) return;
  refs.chartKey = key;

  // The page is rebuilt for each pick, so keep the library and plate row where
  // the pilot left them: a new selection must not move the scrollbar.
  const oldStrip = refs.body.querySelector(".efb-chart-list");
  const oldPicker = refs.body.querySelector(".efb-plate-list");
  const keepStrip = oldStrip ? oldStrip.scrollTop : null;
  const keepPicker = oldPicker ? oldPicker.scrollLeft : null;
  // Where the chosen rows sit before the rebuild, so each sliding mark can
  // start there and glide to the new row instead of appearing under it.
  const oldMarks = {
    library: slideBox(oldStrip, ".efb-chart-pick.is-on"),
    plate: slideBox(oldPicker, ".efb-plate-pick.is-on"),
    modes: slideBox(refs.body.querySelector(".efb-chart-modes"), ".efb-mode.is-on"),
    brief: slideBox(refs.body.querySelector(".efb-brief"), ".efb-brief-row.is-on"),
  };
  refs.body.innerHTML = "";
  const page = el("div", { class: `efb-chart${Tablet.brief ? " is-brief" : ""}` });
  const strip = el("div", { class: "efb-chart-list" });
  strip.append(chartModes(list.length, pack.pack.length));
  list.forEach((airport, index) => {
    // The sheet above is not a field: a rule says so, so the list reads as two
    // kinds rather than one long run of places.
    if (index && airport.loose !== list[index - 1].loose) {
      strip.append(el("div", { class: "efb-chart-sep", role: "separator" }));
    }
    const button = el("button", {
      class: `efb-chart-pick${airport.icao === Tablet.chart ? " is-on" : ""}`,
      title: airport.name,
    }, [
      el("b", { text: airport.icao }),
      el("span", { text: airport.name }),
    ]);
    button.addEventListener("click", () => {
      // An airport opens on the ground plate the app ships; a sheet with none
      // (the enroute chart) opens on its first plate rather than a file that is
      // not there.
      const ground = (data.meta?.charts || []).includes(airport.icao);
      showPlate(airport.icao, ground ? "" : platesFor(airport.icao)[0]?.file || "");
    });
    strip.append(button);
  });

  // The plate row: the ground plate the app ships, then every AeroNav plate for
  // this airport on one scrollable line.
  const picker = el("div", { class: "efb-plate-list" });
  const choose = (file) => showPlate(Tablet.chart, file);
  const entries = [...(data.meta?.charts || []).includes(Tablet.chart) ? [null] : [], ...plates];
  for (const pick of entries) {
    const on = (pick ? pick.file : "") === (entry ? entry.file : "");
    const button = el(
      "button",
      { class: `efb-plate-pick${on ? " is-on" : ""}`, title: pick ? `${pick.title}${pick.kind === "pdf" ? " (document)" : ""}` : "Ground plate" },
      [
        el("b", { text: pick ? pick.category : "GROUND" }),
        el("span", { text: pick ? `${pick.id} ${pick.title}` : "Airport chart" }),
      ]
    );
    button.addEventListener("click", () => choose(pick ? pick.file : ""));
    picker.append(button);
  }
  const sourceUrl = chartSource(Tablet.chart, entry ? entry.file : "");
  const source = chartBlobUrls.get(sourceUrl) || sourceUrl;
  const viewer =
    entry?.kind === "pdf"
      ? null
      : plateViewer(source, `${Tablet.chart} ${entry?.title || "chart"}`, `${Tablet.chart}|${Tablet.plate}`);
  const sheet = viewer
    ? viewer.node
    : el("div", {
        class: "efb-empty",
        text: `${entry.title} is a document, not a plate: it opens in the PDF reader.`,
      });
  const plate = el("div", { class: "efb-plate" }, [
    el("div", { class: "efb-plate-head" }, [
      el("div", { class: "efb-plate-title" }, [
        el("b", { text: Tablet.chart }),
        el("span", { text: entry ? `${entry.category} · ${entry.id} · ${entry.title}` : "AIRPORT PLATE" }),
      ]),
      viewer ? el("div", { class: "efb-chart-controls" }, viewer.controls) : null,
    ]),
    sheet,
    el("div", { class: "efb-plate-credit" }, [
      el("span", {
        class: "efb-plate-credit-icon",
        "aria-hidden": "true",
        html: CREDIT_GLYPH,
      }),
      el("span", { text: chartCredit(entry) }),
    ]),
  ]);
  if (Tablet.brief) {
    page.append(briefList(pack), plate);
  } else {
    page.append(strip, ...(entries.length > 1 ? [picker] : []), plate);
  }
  refs.body.append(page);
  slidePill(page.querySelector(".efb-chart-list"), ".efb-chart-pick.is-on", oldMarks.library);
  slidePill(page.querySelector(".efb-plate-list"), ".efb-plate-pick.is-on", oldMarks.plate);
  slidePill(page.querySelector(".efb-chart-modes"), ".efb-mode.is-on", oldMarks.modes);
  slidePill(page.querySelector(".efb-brief"), ".efb-brief-row.is-on", oldMarks.brief);
  // The library is taller than the panel and a mouse has no swipe, so the column
  // takes the wheel and the hand the way the weather strip does: down, not across.
  // It is bound once the page is in place, because the row the column opens on
  // can only be scrolled to after it has been laid out.
  flickStrip(strip, "y", keepStrip === null ? ".efb-chart-pick.is-on" : null);
  if (keepStrip !== null) strip.scrollTop = keepStrip;
  // The plate row is the other half of the library and it runs across: GROUND,
  // the SIDs, the STARs and the approaches for the field. A wheel over a
  // horizontal scroller moves nothing on its own and a mouse has no swipe, so
  // the row is given the same hand as the column, on the other axis. It is only
  // bound once the row is in the page, because the plate on show can only be
  // scrolled to after the row has been laid out.
  if (picker.isConnected) {
    flickStrip(picker, "x", keepPicker === null ? ".efb-plate-pick.is-on" : null);
    if (keepPicker !== null) picker.scrollLeft = keepPicker;
  }
  warmChartNeighbours(Tablet.chart, Tablet.plate || "");
}

/**
 * The pack on the left: the sheets in briefing order, grouped by the field
 * they belong to, so a pilot reads down the list the way the flight goes.
 */
function briefList(pack) {
  const list = el("div", { class: "efb-brief" });
  list.append(chartModes(airportsWithCharts().length, pack.pack.length));
  if (!pack.pack.length) {
    list.append(
      el("div", { class: "efb-brief-empty" }, [
        el("b", { text: "No plan to pack" }),
        el("p", { text: "Pick a departure and an arrival on the plan page and the sheets they need are collected here." }),
      ])
    );
    const open = el("button", { class: "efb-btn", type: "button", text: "Open plan" });
    open.addEventListener("click", () => setTab("plan"));
    list.append(open);
    return list;
  }
  let section = "";
  pack.pack.forEach((item, index) => {
    const heading =
      item.role === "ENR" ? "ENROUTE" : item.role === "VFR" ? "VFR" : `${item.role} ${item.icao}`;
    if (heading !== section) {
      section = heading;
      list.append(el("div", { class: "efb-brief-head", text: heading }));
    }
    const file = item.plate ? item.plate.file : "";
    const on = item.icao === Tablet.chart && file === (Tablet.plate || "");
    const row = el("button", { class: `efb-brief-row${on ? " is-on" : ""}`, type: "button" }, [
      el("i", { text: String(index + 1).padStart(2, "0") }),
      el("b", { text: item.plate ? item.plate.category : "GROUND" }),
      el("span", { text: item.plate ? `${item.plate.id} ${item.plate.title}` : `${item.icao} ground` }),
    ]);
    row.addEventListener("click", () => showPlate(item.icao, file));
    list.append(row);
  });
  if (pack.everyApproach) {
    list.append(
      el("div", { class: "efb-brief-note", text: "No arrival runway set: every approach is in the pack" })
    );
  }
  return list;
}

async function loadLayers() {
  if (layers) return layers;
  layers = { coast: "", bounds: "" };
  const pull = async (name) => {
    const response = await fetch(`/map/${name}.svg?v=2`);
    if (!response.ok) return "";
    const text = await response.text();
    return text
      .replace(/^[\s\S]*?<svg[^>]*>/, "")
      .replace(/<\/svg>\s*$/, "");
  };
  const [coast, bounds] = await Promise.all([pull("coast"), pull("boundaries")]);
  layers = { coast, bounds };
  return layers;
}

// ---------------------------------------------------------------------- map
// The map is one picture of the world, and moving it never redraws it: the
// viewBox is the window onto that picture, a drag or a wheel only changes the
// window, and a layer underneath is rebuilt only when the data behind it
// changes. Everything is drawn in world units - hundredths of the feed's studs,
// the frame the coast, the airspace and the airport ground charts are all
// authored in - so an airport's taxiways sit on its runways without a fit.
const MAP_MIN_SPAN = 1.6; // about 50 m across: the window is inside the apron
const MAP_MAX_SPAN = 1800; // the whole world, with sea around it
const MAP_GROUND_SPAN = 95; // under about 3 NM an airport draws its ground chart
// The airport outline and taxiway layer is off for now: the runway strips stay,
// the ground chart files are still shipped and this flag turns them back on.
const MAP_GROUND_CHARTS = false;
const APPROACH_INFO_SPAN = 320; // approach fix details show at approach scale
const MAP_GROUND_REACH = 30; // a ground chart can sit this far from its field reference
const MAP_NM = STUDS_PER_NM / 100; // world units in a nautical mile
const MAP_BARS = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200];
// How far the map travels for a pixel of hand. One to one is the honest answer
// and the wrong one to use: a finger on a 700 px chart moves the window by the
// same 700 px, which at a route-length zoom is a few millimetres of coast and
// reads as a map that does not move at all. The hand is asking for distance, not
// for a ruler.
const MAP_PAN_GAIN = 1.9;
// The wheel's own rate. A notch is 100 to 120 in deltaY on a mouse; this is
// about a third more zoom per notch than the old figure, and the clamp keeps a
// trackpad flung at the window from jumping the whole world.
const MAP_WHEEL_RATE = 0.0034;
// The zoom step for the map's plus and minus buttons.
const MAP_BUTTON_ZOOM = 1.75;
// Route waypoint symbols are drawn a little larger than the database fixes:
// the plan is what the pilot is reading, not a background chart.
const ROUTE_ICON_SCALE = 1.18;

const mapView = {
  cx: 0,
  cy: 0,
  span: 130,
  // Which database groups the map's keys are showing. Not exclusive: the keys
  // are each group's own switch, the way the ND's EFIS keys are. Both start
  // off, so the chart opens clean until the pilot asks for the database.
  groups: { wpt: false, vor: false },
  // Which waypoint sets the Waypoints key leaves out. Both start off: the
  // Waypoints key shows every waypoint until a filter hides its set.
  filters: { fd: false, misc: false, vordme: false, tacan: false, vortac: false },
  follow: false, // let the aircraft move across the chart until centred on it
  touched: false, // the pilot has moved it: stop fitting it to the plan
  charts: new Map(), // icao -> ground chart group, or null while it loads
  chartBoxes: new Map(), // icao -> the chart's own { x0, y0, x1, y1 } in world units
  chevrons: [], // vector chevrons on the track, in world units, repainted at every zoom
  arrows: [], // visual approach arrows, in world units, repainted at every zoom
  key: "",
  // The point the pilot tapped on the chart: { id, kind: "fix" | "apt" }.
  // The card beside it offers the next step of the plan, never a text box.
  pick: null,
};

// Radar vectors and GPS direct both draw a 3.5 NM track. GPS direct starts
// at the departure runway exit, then turns 0.75 NM toward the chosen
// approach's entry fix (or the arrival runway). Radar vectors places its
// track at the arrival end, leading 3.5 NM into the approach's starting fix
// (or the arrival runway when no approach is chosen). Only radar vectors
// wears chevrons along that track: chevrons mean vectors.
const ROUTE_VECTOR_NM = 3.5;
const ROUTE_CURVE_NM = 0.75;
const ROUTE_TURN_MAX = 75;

/** A unit vector for a compass heading: east is +x, north is -y. */
function headingVector(deg) {
  const rad = (deg * Math.PI) / 180;
  return { x: Math.sin(rad), y: -Math.cos(rad) };
}

/** The route mode carried by a filed or drafted route string. */
function routeTextMode(route) {
  const text = String(route || "").toUpperCase();
  if (/\bRDR\s*VECT\b/.test(text)) return "vect";
  if (/\bGPS\s*DIRECT\b/.test(text)) return "direct";
  return "";
}

/**
 * One runway end: its threshold in world units and the heading flown along
 * that end, taken from the same charted geometry the runway strips use.
 */
function runwayEndPoint(airport, designator) {
  const wanted = String(designator || "").trim().toUpperCase();
  if (!airport || !wanted) return null;
  const strip = runwayStrips(airport).find((row) =>
    row.ends.some((end) => String(end || "").toUpperCase() === wanted)
  );
  if (strip) {
    const index = strip.ends.findIndex((end) => String(end || "").toUpperCase() === wanted);
    const sign = index === 1 ? 1 : -1;
    const vector = headingVector(strip.heading);
    const half = strip.length / 2;
    return {
      x: strip.x + vector.x * half * sign,
      y: strip.y + vector.y * half * sign,
      heading: ((strip.heading + (index === 1 ? 180 : 0)) % 360 + 360) % 360,
      length: strip.length,
      id: wanted,
    };
  }
  const match = /^(\d{2})([LRC]?)$/.exec(wanted);
  if (!match) return null;
  const number = Number(match[1]);
  if (!(number >= 1 && number <= 36)) return null;
  const runway = (airport.runways || []).find((row) =>
    String(row.runway || "")
      .toUpperCase()
      .split("/")
      .map((part) => part.trim())
      .includes(wanted)
  );
  const feet = publishedFt(runway);
  const half = feet > 0 ? feet / FT_PER_STUD / 100 / 2 : 0;
  const heading = (number % 36) * 10;
  const vector = headingVector(heading);
  return {
    x: airport.x / 100 - vector.x * half,
    y: airport.y / 100 - vector.y * half,
    heading,
    length: half * 2,
    id: wanted,
  };
}

/** A fix from the navigation table, in world units (the map's own frame). */
function fixWorld(id) {
  const wanted = String(id || "").toUpperCase();
  if (!wanted) return null;
  for (const fix of fixes || data.meta?.fixes || []) {
    if (String(fix.id || "").toUpperCase() !== wanted) continue;
    const x = Number(fix.x) / 100;
    const y = Number(fix.y) / 100;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { id: String(fix.id), x, y, type: fix.type || "waypoint" };
  }
  return null;
}

/** The chosen approach's fixes and the runway threshold, in chart order. */
function approachPoints(plate, arrEnd) {
  const rows = [];
  // The server sends the table when it knows it; the bundled copy also covers
  // a server process started before the table was added.
  // The bundled table wins so a UI reload picks up chart path corrections
  // even while the running server still serves its cached meta document.
  const ids = (plate && (APPROACH_PATHS[plate.file] || data.meta?.approachPaths?.[plate.file])) || [];
  const info =
    (plate && (data.meta?.approachInfo?.[plate.file] || APPROACH_INFO[plate.file])) || null;
  for (const entry of ids) {
    const raw = typeof entry === "string" ? { id: entry } : entry || {};
    const fixId = String(raw.id || raw.fix || "").toUpperCase();
    const base = fixId ? fixWorld(raw.fix || fixId) : null;
    const extra = info?.fixes?.[fixId] || null;
    // A visual route also has chart-only path points and landmarks: objects
    // with their own world position, and a name when they are shown.
    const xRaw = Number.isFinite(Number(raw.x)) ? raw.x : extra?.x;
    const yRaw = Number.isFinite(Number(raw.y)) ? raw.y : extra?.y;
    const x = Number.isFinite(Number(xRaw)) ? Number(xRaw) / 100 : base?.x;
    const y = Number.isFinite(Number(yRaw)) ? Number(yRaw) / 100 : base?.y;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const point = base || { id: String(raw.id || raw.label || ""), type: raw.type || "waypoint" };
    const row = { ...point, x, y, approach: true };
    if (raw.id || raw.label) row.id = String(raw.id || raw.label);
    if (raw.shape) row.shape = true;
    const meta = { ...(extra || {}), ...raw };
    if (raw.role || extra?.role) row.role = raw.role || extra?.role;
    if (Number.isFinite(Number(meta.alt))) row.alt = Number(meta.alt);
    if (raw.dme || extra?.dme) row.dme = raw.dme || extra?.dme;
    if (Number.isFinite(Number(meta.course))) row.course = Number(meta.course);
    rows.push(row);
  }
  if (arrEnd && Number.isFinite(arrEnd.x) && Number.isFinite(arrEnd.y)) {
    rows.push({ id: arrEnd.id || "", x: arrEnd.x, y: arrEnd.y, runway: true });
  }
  return rows;
}

/**
 * The departure track: from the runway exit (the far end of the strip, so no
 * chevron lies on the pavement), 3.5 NM straight, then a 0.75 NM turn toward
 * the next point.
 */
function departureTrack(start, heading, target) {
  const straight = ROUTE_VECTOR_NM * MAP_NM;
  const curve = ROUTE_CURVE_NM * MAP_NM;
  const vector = headingVector(heading);
  const end = { x: start.x + vector.x * straight, y: start.y + vector.y * straight };
  const points = [{ x: start.x, y: start.y }, end];
  if (!target) return points;
  const dx = target.x - end.x;
  const dy = target.y - end.y;
  if (Math.hypot(dx, dy) < 1e-6) return points;
  const bearing = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
  let turn = ((bearing - heading + 540) % 360) - 180;
  if (Math.abs(turn) < 1.5) {
    points.push({ x: end.x + vector.x * curve, y: end.y + vector.y * curve });
    return points;
  }
  turn = Math.max(-ROUTE_TURN_MAX, Math.min(ROUTE_TURN_MAX, turn));
  const delta = (turn * Math.PI) / 180;
  const radius = curve / Math.abs(delta);
  const dirSign = turn > 0 ? 1 : -1;
  const right = headingVector(heading + 90);
  const centre = { x: end.x + right.x * radius * dirSign, y: end.y + right.y * radius * dirSign };
  const steps = 16;
  for (let step = 1; step <= steps; step += 1) {
    const h = heading + (turn * step) / steps;
    const normal = headingVector(h + 90);
    points.push({
      x: centre.x - normal.x * radius * dirSign,
      y: centre.y - normal.y * radius * dirSign,
    });
  }
  return points;
}

/**
 * The radar-vector track at the arrival end: 3.5 NM straight into the first
 * point of the approach, on its inbound course. With no approach chosen the
 * first point is the arrival runway threshold and the course is the runway
 * heading.
 */
function arrivalVectorTrack(first, chain, arrEnd, fallbackHeading) {
  if (!first) return [];
  let course = Number(first.course);
  if (!Number.isFinite(course) && chain.length > 1) {
    const dx = chain[1].x - first.x;
    const dy = chain[1].y - first.y;
    if (Math.hypot(dx, dy) > 1e-6) course = (Math.atan2(dx, -dy) * 180) / Math.PI;
  }
  if (!Number.isFinite(course) && arrEnd) course = Number(arrEnd.heading);
  if (!Number.isFinite(course)) course = fallbackHeading;
  course = ((course % 360) + 360) % 360;
  const vector = headingVector(course);
  const length = ROUTE_VECTOR_NM * MAP_NM;
  return [
    { x: first.x - vector.x * length, y: first.y - vector.y * length },
    { x: first.x, y: first.y },
  ];
}

/**
 * What a Radar vectors or GPS direct route draws on the map.
 *
 * GPS direct starts at the departure runway exit with 3.5 NM straight, then
 * makes a 0.75 NM turn toward the chosen approach's entry fix (or the arrival
 * runway when no approach is chosen). That track is a plain line: GPS direct
 * is not radar vectors. A straight line runs from the end of the turn to the
 * entry fix, through every waypoint and segment of the chosen approach chart,
 * to the arrival threshold.
 *
 * Radar vectors draws no departure track. Its track sits at the arrival end,
 * 3.5 NM straight into the approach's starting fix on the approach course, or
 * into the arrival runway when no approach is chosen. Chevrons follow that
 * track: chevrons mean vectors. The chosen approach's waypoints and segments
 * run from that starting fix to the runway.
 *
 * Every other route (the advanced planner, a procedure or a waypoint list)
 * draws the same chosen approach after its enroute fixes: the line runs
 * through the chart's fixes (KAIHO, GINGR ... for the ITKO ILS RWY 20) to the
 * arrival runway, with no direction marks because the plan itself is the
 * track. Arrows go on a visual approach only: they follow the visual path
 * from its first point to the runway.
 *
 * Coordinates returned here are world units, ready for the SVG map, not the
 * feed studs the route path uses.
 */
function specialRoute(basePath, { mode, depRwy, arrRwy, plate } = {}) {
  const kind = mode === "vect" || mode === "direct" ? mode : "";
  if (!basePath || basePath.length < 2) return null;
  const first = basePath[0];
  const last = basePath[basePath.length - 1];
  const isAirport = (point) => point.kind === "airport" || point.kind === "apt";
  const depId = isAirport(first) ? first.id : first.airport || "";
  const arrId = isAirport(last) ? last.id : last.airport || "";
  const airports = data.meta?.airports || [];
  const depAirport = airports.find((airport) => String(airport.icao).toUpperCase() === String(depId).toUpperCase());
  const arrAirport = airports.find((airport) => String(airport.icao).toUpperCase() === String(arrId).toUpperCase());
  if (!depAirport || !arrAirport) return null;
  if (depAirport.icao === arrAirport.icao && !depRwy && !arrRwy) return null;

  const depEnd = runwayEndPoint(depAirport, depRwy || (first.kind === "runway" ? first.id : ""));
  const arrEnd = runwayEndPoint(arrAirport, arrRwy || (last.kind === "runway" ? last.id : ""));
  const depPoint = { x: Number(depAirport.x) / 100, y: Number(depAirport.y) / 100 };
  const arrPoint = { x: Number(arrAirport.x) / 100, y: Number(arrAirport.y) / 100 };
  const fallback = (Math.atan2(arrPoint.x - depPoint.x, -(arrPoint.y - depPoint.y)) * 180) / Math.PI;
  const heading = ((fallback % 360) + 360) % 360;
  const arrTarget = arrEnd ? { x: arrEnd.x, y: arrEnd.y, id: arrEnd.id } : { ...arrPoint, id: arrAirport.icao };

  // The GPS direct track begins at the runway exit, past the far threshold.
  let depStart = depPoint;
  if (depEnd) {
    const leg = headingVector(depEnd.heading);
    const length = Number(depEnd.length) || 0;
    depStart = { x: depEnd.x + leg.x * length, y: depEnd.y + leg.y * length };
  }
  const depHeading = depEnd ? depEnd.heading : heading;

  // The enroute fixes the plan names between the two fields. They belong to the
  // special route as much as the approach fixes do: without them the line
  // would start at the approach entry and leave every VOR and waypoint behind.
  const enroute = basePath
    .slice(1, -1)
    .filter((point) => {
      const kind = String(point.kind || "").toLowerCase();
      const id = String(point.id || "").toUpperCase();
      if (kind === "airport" || kind === "apt" || kind === "runway") return false;
      if (!id) return false;
      return !(data.meta?.airports || []).some(
        (airport) => String(airport.icao).toUpperCase() === id
      );
    })
    .map((point) => {
      const id = String(point.id || "");
      const info = fixWorld(id);
      const x = Number(point.x) / 100;
      const y = Number(point.y) / 100;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      return { id, x, y, type: info?.type || point.type || "" };
    })
    .filter(Boolean);

  const approach = approachPoints(plate, arrTarget);
  const approachFixes = approach.filter((point) => !point.runway && !point.shape);
  const approachChain = approach.length ? approach : [arrTarget];
  const firstApproach = approachChain[0];
  const track =
    kind === "vect"
      ? arrivalVectorTrack(firstApproach, approachChain, arrEnd, heading)
      : kind === "direct"
        ? departureTrack(depStart, depHeading, firstApproach)
        : [];
  const curveEnd = track[track.length - 1];

  const chain = [...enroute, ...approachChain];
  const lines = [];
  if (kind === "direct") {
    // The departure track is a plain line: only vectors wear chevrons.
    if (track.length > 1) lines.push(track);
    lines.push([curveEnd, ...chain]);
  } else if (chain.length > 1) {
    // Radar vectors and every other plan draw the route from its first
    // enroute fix through the chosen approach to the runway; for vectors the
    // chevrons lead into the approach start.
    lines.push(chain);
  }
  const markers = [...enroute, ...approachFixes].filter(
    (point, index, list) => index === 0 || point.id !== list[index - 1].id
  );
  const fit = [...track, ...chain];
  // Chevrons mean radar vectors: they sit on the vector track only.
  const chevrons = kind === "vect" && track.length > 1 ? [track] : [];
  // Arrows are for visual approaches only: they follow the visual path from
  // its first point to the runway.
  const visual = plate ? approachKind(plate.title) === "VISUAL" : false;
  const arrows = visual && approachChain.length > 1 ? [approachChain] : [];
  return {
    mode: kind || "plan",
    plate: plate?.file || "",
    visual,
    track,
    lines,
    markers,
    chevrons,
    arrows,
    points: fit,
  };
}

// --- Skyart: an image laid over the navigation map ----------------------
// The picture is kept beside the draft on the server (and in this window's
// storage as a fallback), so reloading the page or restarting the app keeps
// it. Its size, place and opacity are draft fields, resized by dragging the
// picture or its corner handle.
const SKYART_KEY = "fp24.skyart.image";
const SKYART_FOLD_KEY = "fp24.efb.skyartClosed";
const SKYART_LIMIT = 900000;
let skyartPanelClosed = read(SKYART_FOLD_KEY, "0") === "1";
let skyartImage = "";
let skyartLoaded = false;
let skyartLoading = false;
let skyDrag = null;
let skyEventsBound = false;

function skyartLocalRead() {
  try {
    return localStorage.getItem(SKYART_KEY) || "";
  } catch {
    return "";
  }
}

function skyartLocalWrite(url) {
  try {
    if (url) localStorage.setItem(SKYART_KEY, url);
    else localStorage.removeItem(SKYART_KEY);
  } catch {
    /* storage full or blocked: the server copy is still the source */
  }
}

function skyartNumber(key, fallback, low, high) {
  const raw = Draft[key];
  const value = raw === "" || raw == null ? NaN : Number(raw);
  return Number.isFinite(value) ? clamp(value, low, high) : fallback;
}

function skyartRaw(key, fallback) {
  const raw = Draft[key];
  const value = raw === "" || raw == null ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function skyartLocked() {
  return String(Draft.skyartLock || "") === "1";
}

function skyartActive() {
  return String(Draft.routeMode || "").toLowerCase() === "skyart";
}

/** The map window the image is placed on: world units and pixels of the map. */
function skyartView() {
  const rect = refs?.map?.getBoundingClientRect();
  const width = Math.max(rect?.width || 0, 1);
  const height = Math.max(rect?.height || 0, 1);
  const span = mapView.span;
  const spanY = (span * height) / width;
  return {
    width,
    height,
    span,
    spanY,
    left: mapView.cx - span / 2,
    top: mapView.cy - spanY / 2,
  };
}

/** A fresh picture starts in the middle of what the map shows now. */
function skyartDefault() {
  const view = skyartView();
  Draft.skyartX = String((view.left + view.span * 0.2).toFixed(2));
  Draft.skyartY = String((view.top + view.spanY * 0.2).toFixed(2));
  Draft.skyartW = String((view.span * 0.4).toFixed(2));
  Draft.skyartWorld = "1";
}

/** Older drafts kept the place as a share of the window: move it once to the map's world units. */
function skyartMigrate() {
  const view = skyartView();
  const x = skyartRaw("skyartX", NaN);
  const y = skyartRaw("skyartY", NaN);
  const w = skyartRaw("skyartW", NaN);
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && w > 0) {
    Draft.skyartX = String((view.left + (x / 100) * view.span).toFixed(2));
    Draft.skyartY = String((view.top + (y / 100) * view.spanY).toFixed(2));
    Draft.skyartW = String(((w / 100) * view.span).toFixed(2));
  } else {
    skyartDefault();
  }
  Draft.skyartWorld = "1";
  saveDraft();
}

async function loadSkyart() {
  if (skyartLoaded || skyartLoading) return;
  skyartLoading = true;
  skyartImage = skyartLocalRead();
  try {
    const response = await fetch("/api/skyart", { cache: "no-store" });
    if (response.ok) {
      const body = await response.json();
      if (typeof body?.image === "string") {
        if (body.image) {
          skyartImage = body.image;
          skyartLocalWrite(body.image);
        } else if (skyartImage) {
          // This window had a picture before the server kept one: hand it over.
          fetch("/api/skyart", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ image: skyartImage }),
          }).catch(() => {});
        }
      }
    }
  } catch {
    /* server away or older: keep this window's copy */
  }
  skyartLoading = false;
  skyartLoaded = true;
  paintSkyart();
}

function storeSkyartImage(url) {
  skyartImage = url || "";
  skyartLocalWrite(skyartImage);
  fetch("/api/skyart", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image: skyartImage }),
  }).catch(() => {});
}

/** Shrink an uploaded picture until its data URL fits the server's limit. */
function skyartFileToUrl(file) {
  return new Promise((resolve, reject) => {
    const type = String(file?.type || "").toLowerCase();
    const ext = String(file?.name || "").toLowerCase().split(".").pop() || "";
    const svg = type === "image/svg+xml" || ext === "svg";
    const raster = /^image\/(png|jpe?g|webp)$/.test(type) || ["png", "jpg", "jpeg", "webp"].includes(ext);
    if (!file || (!svg && !raster)) {
      reject(new Error("Pick an SVG, PNG, JPG or WebP image."));
      return;
    }
    const reader = new FileReader();
    if (svg) {
      // An SVG is kept as text: drawing it through a canvas would only turn it
      // into a smaller bitmap. The browser runs nothing inside an <img> SVG.
      reader.onerror = () => reject(new Error("Could not read that image."));
      reader.onload = () => {
        const raw = String(reader.result || "");
        const url = /^data:image\/svg\+xml/i.test(raw)
          ? raw
          : `data:image/svg+xml;base64,${raw.split(",")[1] || ""}`;
        if (!raw.includes(",")) {
          reject(new Error("Could not read that image."));
          return;
        }
        if (url.length > SKYART_LIMIT) {
          reject(new Error("Image is too large to save. Pick a smaller image."));
          return;
        }
        resolve(url);
      };
      reader.readAsDataURL(file);
      return;
    }
    reader.onerror = () => reject(new Error("Could not read that image."));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("Could not read that image."));
      img.onload = () => {
        const width = img.naturalWidth || 1;
        const height = img.naturalHeight || 1;
        const attempts = [
          [1400, 0.86],
          [1100, 0.82],
          [900, 0.78],
          [700, 0.72],
          [520, 0.66],
          [360, 0.6],
        ];
        for (const [max, quality] of attempts) {
          const scale = Math.min(1, max / Math.max(width, height));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(width * scale));
          canvas.height = Math.max(1, Math.round(height * scale));
          const g = canvas.getContext("2d");
          if (!g) continue;
          g.drawImage(img, 0, 0, canvas.width, canvas.height);
          const url = canvas.toDataURL("image/webp", quality);
          if (url.length <= SKYART_LIMIT) {
            resolve(url);
            return;
          }
        }
        reject(new Error("Image is too large to save. Pick a smaller image."));
      };
      img.src = String(reader.result || "");
    };
    reader.readAsDataURL(file);
  });
}

function paintSkyart() {
  const panel = refs?.skyartPanel;
  if (!panel) return;
  const active = skyartActive();
  panel.hidden = !active || skyartPanelClosed;
  if (refs.skyartOpen) {
    refs.skyartOpen.hidden = !active || !skyartPanelClosed;
    refs.skyartOpen.setAttribute("aria-expanded", String(!skyartPanelClosed));
  }
  const show = active && Boolean(skyartImage);
  if (refs.skyartWrap) refs.skyartWrap.hidden = !show;
  if (refs.skyartEmpty) refs.skyartEmpty.hidden = show || !active;
  const opacity = Math.round(skyartNumber("skyartOpacity", 70, 0, 100));
  if (refs.skyartRange && document.activeElement !== refs.skyartRange) {
    refs.skyartRange.value = String(opacity);
  }
  if (refs.skyartPct) refs.skyartPct.textContent = `${opacity}%`;
  if (refs.skyartRemove) refs.skyartRemove.disabled = !skyartImage;
  if (refs.skyartUploadText) refs.skyartUploadText.textContent = skyartImage ? "Change image" : "Upload image";
  const locked = skyartLocked();
  if (refs.skyartLock) {
    refs.skyartLock.textContent = locked ? "Unlock" : "Lock";
    refs.skyartLock.setAttribute("aria-pressed", locked ? "true" : "false");
    refs.skyartLock.disabled = !skyartImage;
  }
  if (!show || !refs.skyartWrap) return;
  if (refs.skyartImg && refs.skyartImg.getAttribute("src") !== skyartImage) {
    refs.skyartImg.src = skyartImage;
  }
  refs.skyartWrap.classList.toggle("is-locked", locked);
  // The place is kept in world units, so the image stays on the same patch
  // of the chart when the map pans, zooms or follows the aircraft.
  const view = skyartView();
  if (Draft.skyartWorld !== "1" && view.width > 10 && view.height > 10) skyartMigrate();
  const x = clamp(skyartRaw("skyartX", view.left + view.span * 0.2), WORLD.x0, WORLD.x1);
  const y = clamp(skyartRaw("skyartY", view.top + view.spanY * 0.2), WORLD.y0, WORLD.y1);
  const w = clamp(skyartRaw("skyartW", view.span * 0.4), 2, WORLD.x1 - WORLD.x0);
  refs.skyartWrap.style.left = `${(((x - view.left) / view.span) * view.width).toFixed(1)}px`;
  refs.skyartWrap.style.top = `${(((y - view.top) / view.spanY) * view.height).toFixed(1)}px`;
  refs.skyartWrap.style.width = `${((w / view.span) * view.width).toFixed(1)}px`;
  refs.skyartWrap.style.opacity = String(clamp(opacity / 100, 0, 1));
}

function beginSkyDrag(event, kind, wrap) {
  if (!skyartImage || !refs.map || skyartLocked()) return;
  event.preventDefault();
  event.stopPropagation();
  if (Draft.skyartWorld !== "1") skyartMigrate();
  const view = skyartView();
  skyDrag = {
    kind,
    id: event.pointerId,
    px: event.clientX,
    py: event.clientY,
    x: skyartRaw("skyartX", view.left + view.span * 0.2),
    y: skyartRaw("skyartY", view.top + view.spanY * 0.2),
    w: skyartRaw("skyartW", view.span * 0.4),
    perX: view.span / view.width,
    perY: view.spanY / view.height,
    moved: false,
  };
  try {
    wrap.setPointerCapture(event.pointerId);
  } catch {
    /* capture is optional; the window listeners still see the drag */
  }
}

function onSkyDragMove(event) {
  if (!skyDrag || event.pointerId !== skyDrag.id) return;
  const dx = (event.clientX - skyDrag.px) * skyDrag.perX;
  const dy = (event.clientY - skyDrag.py) * skyDrag.perY;
  if (Math.abs(dx) + Math.abs(dy) > 0.001) skyDrag.moved = true;
  if (skyDrag.kind === "move") {
    Draft.skyartX = String(clamp(skyDrag.x + dx, WORLD.x0, WORLD.x1).toFixed(2));
    Draft.skyartY = String(clamp(skyDrag.y + dy, WORLD.y0, WORLD.y1).toFixed(2));
  } else {
    Draft.skyartW = String(clamp(skyDrag.w + dx, 2, WORLD.x1 - WORLD.x0).toFixed(2));
  }
  paintSkyart();
}

function onSkyDragEnd(event) {
  if (!skyDrag || event.pointerId !== skyDrag.id) return;
  const moved = skyDrag.moved;
  skyDrag = null;
  if (moved) saveDraft();
}

function bindSkyartEvents() {
  if (skyEventsBound) return;
  skyEventsBound = true;
  window.addEventListener("pointermove", onSkyDragMove);
  window.addEventListener("pointerup", onSkyDragEnd);
  window.addEventListener("pointercancel", onSkyDragEnd);
}

/** The route the map draws now: filed first, otherwise the Plan draft. */
function mapRoute(me) {
  // A finished flight is not flown again: once the plan is arrived, the old
  // filed line leaves the map and the sheet's draft is what the map draws.
  // Deleting the plan, or starting the next one, now clears the old route.
  const { dep, arr } = planEndpoints(me);
  const livePath = wxArrived(me, dep, arr) ? [] : me?.route?.path || [];
  const filed = livePath.length > 1;
  const basePath = filed ? livePath : draftPath(data.meta, fixes || []);
  let mode = "";
  if (filed) {
    mode = String(me?.route?.mode || "").toLowerCase();
    if (mode !== "vect" && mode !== "direct") mode = routeTextMode(me?.plan?.route);
  } else {
    mode = Draft.routeMode === "vect" || Draft.routeMode === "direct" ? Draft.routeMode : routeTextMode(Draft.route);
  }
  const firstPoint = basePath[0] || {};
  const lastPoint = basePath[basePath.length - 1] || {};
  const isAirportPoint = (point) => point.kind === "airport" || point.kind === "apt";
  const depRwy = Draft.depRwy || (firstPoint.kind === "runway" ? firstPoint.id : "");
  const arrRwy = Draft.arrRwy || (lastPoint.kind === "runway" ? lastPoint.id : "");
  const arrId = isAirportPoint(lastPoint) ? lastPoint.id : lastPoint.airport || Draft.arr || "";
  const aids = new Set(
    String(Draft.appr || "")
      .toUpperCase()
      .split(/[,\s]+/)
      .filter(Boolean)
  );
  const plate = chosenApproachPlate(data.meta, arrId, arrRwy, aids, Draft.apprPlate);
  const geometry = specialRoute(basePath, { mode, depRwy, arrRwy, plate });
  // fitMap works in feed studs like the normal route path.
  const fitPath = geometry
    ? geometry.points.map((point) => ({ x: point.x * 100, y: point.y * 100 }))
    : basePath;
  return { livePath, basePath, filed, mode, geometry, fitPath };
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function renderMap(me) {
  if (!refs.map) buildMap();
  // The filed route, or the draft the plan page is building. Both are drawn as
  // the same purple preview: the line is the plan, not the aircraft.
  const route = mapRoute(me);
  const { livePath, basePath, filed, geometry } = route;
  mapView.chevrons = geometry ? geometry.chevrons : [];
  mapView.arrows = geometry ? geometry.arrows : [];
  // The plan's own points are named by the route layer: the database layer
  // leaves them alone so one fix is one symbol, not two on top of each other.
  mapView.drawn = new Set([
    ...basePath.map((point) => String(point.id)),
    ...(geometry?.markers || []).map((point) => String(point.id)),
  ]);
  mapView.routeActive = basePath.length > 1;
  // Where each VOR rose points: the next point on the plan when the VOR is
  // on the route, otherwise the aircraft. The key lets the fix layer repaint
  // when that target moves.
  mapView.routeWorld = basePath
    .map((point) => ({ id: String(point.id || ""), x: Number(point.x) / 100, y: Number(point.y) / 100 }))
    .filter((point) => point.id && Number.isFinite(point.x) && Number.isFinite(point.y));
  mapView.aircraft =
    me && Number.isFinite(Number(me.x)) && Number.isFinite(Number(me.y))
      ? { x: Number(me.x) / 100, y: Number(me.y) / 100 }
      : null;
  mapView.radialKey = [
    mapView.aircraft ? `${mapView.aircraft.x.toFixed(1)},${mapView.aircraft.y.toFixed(1)}` : "",
    ...mapView.routeWorld.map((point) => `${point.id}@${point.x.toFixed(1)},${point.y.toFixed(1)}`),
  ].join("|");

  // The layer behind the line changes only when the plan or the world does.
  // Runways and the route mode are part of the draft's key: a runway pick or a
  // mode switch moves the chevrons without changing the airport pair.
  const routeId = filed
    ? `${livePath.map((point) => point.id).join(",")}|${Math.round(livePath.length)}|${route.mode}|${me?.plan?.route || ""}|${Draft.appr}|${Draft.apprPlate}`
    : `${Draft.dep}|${Draft.arr}|${Draft.depRwy}|${Draft.arrRwy}|${route.mode}|${Draft.route}|${Draft.appr}|${Draft.apprPlate}`;
  const key = `${routeId}|${(data.meta?.airports || []).length}|${layers ? "1" : "0"}`;
  if (key !== mapView.key) {
    mapView.key = key;
    if (refs.route) refs.route.innerHTML = routeLayer(basePath, filed, geometry);
    paintAirports();
    if (!mapView.touched) fitMap(me, route.fitPath);
  }

  // A window the pilot has not touched follows the aircraft. On the ground
  // there is no aircraft to follow, so it stays where the plan put it.
  if (mapView.follow && me) {
    mapView.cx = me.x / 100;
    mapView.cy = me.y / 100;
  }
  paintMap(me);
  paintMapPick();
  paintSkyart();
}

/** The ground the map is drawn on: the coast and the airspace boundaries. */
function buildMap() {
  const root = el("div", { class: "efb-map", tabindex: "0", role: "application" });
  root.setAttribute("aria-label", "Moving map. Drag to move, scroll or use the buttons to zoom.");
  const view = el("div", { class: "efb-map-view" });
  view.innerHTML =
    '<svg class="efb-map-svg" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid meet">' +
    '<g class="efb-land" transform="' + MAP_FIT_TRANSFORM + '"></g>' +
    '<g class="efb-fir" transform="' + MAP_FIT_TRANSFORM + '"></g>' +
    '<g class="efb-ground" transform="' + MAP_FIT_TRANSFORM + '"></g>' +
    // The trail the aircraft has already flown, under everything the plan
    // draws: it is where the aircraft has been, not where it is going.
    '<g class="efb-trail"></g>' +
    // The database belongs to the world like the coast does, so it sits under
    // the plan: the pilot's own line is never buried by a navaid.
    '<g class="efb-fixes"></g>' +
    '<g class="efb-route"></g><g class="efb-apt"></g>' +
    '<g class="efb-pick"></g>' +
    '<g class="efb-ship"><path d="M0,-13 L9,10 L0,6 L-9,10 Z"/></g></svg>';
  const nav = el("div", { class: "efb-map-nav" });
  const wide = el("div", { class: "efb-map-bars" });
  const scale = el("div", { class: "efb-map-scale" }, [
    el("i", { class: "efb-map-bar" }),
    el("b", { class: "efb-map-dist", text: "1 NM" }),
  ]);
  const button = (act, text, label) => {
    const node = el("button", { class: "efb-map-btn", type: "button", title: label, "aria-label": label, text });
    node.dataset.act = act;
    return node;
  };
  nav.append(
    button("in", "+", "Zoom in"),
    button("out", "\u2212", "Zoom out"),
    button("centre", "\u2316", "Centre on the aircraft")
  );
  // The database keys: the two groups the ND draws, each switching its own
  // symbols on and off. They are independent - a chart shows what it is asked
  // for - and the pressed state is the window's own, kept across page builds.
  // Each key shows the symbol it switches rather than a label, so the key and
  // the mark on the chart are the same shape.
  const filters = el("div", {
    class: "efb-map-filters",
    role: "group",
    "aria-label": "Map overlays",
  });
  for (const [act, label] of [
    ["wpt", "Waypoints"],
    ["vor", "VOR/DME stations"],
  ]) {
    const node = el("button", {
      class: "efb-map-key efb-map-key-symbol",
      type: "button",
      title: label,
      "aria-label": label,
    });
    node.dataset.fix = act;
    // The main beacon key is not one navaid kind: it carries an antenna with
    // signal waves, so it never matches the VOR/DME key under it.
    node.innerHTML = act === "vor" ? BEACON_KEY_GLYPH : mapFilterIcon(act);
    node.setAttribute("aria-pressed", mapView.groups[act] ? "true" : "false");
    // Each key carries a short list that drops down on hover: one key per set
    // of marks. Filled means the set is shown, empty means it is hidden.
    // Switching the main key on fills every key in its list; switching it off
    // empties them all. The Waypoints list names its two sets inside the
    // triangle; the VOR/DME list shows the beacon symbols themselves.
    const isVorKey = act === "vor";
    const list = el("div", {
      class: "efb-map-subkeys",
      role: "group",
      "aria-label": isVorKey ? "Beacon filters" : "Waypoint filters",
    });
    const hides = isVorKey
      ? [
          ["vordme", "VOR/DME", "Hide VOR/DME stations"],
          ["tacan", "TACAN", "Hide TACAN stations"],
          ["vortac", "VORTAC", "Hide VORTAC stations"],
        ]
      : [
          ["fd", "FD", "Hide FD waypoints"],
          ["misc", "MISC", "Hide miscellaneous waypoints"],
        ];
    hides.forEach(([key, text, hint], index) => {
      const sub = el("button", {
        class: `efb-map-key efb-map-subkey${isVorKey ? " is-beacon" : ""}`,
        type: "button",
        title: hint,
        "aria-label": hint,
      });
      sub.dataset.mapHide = key;
      sub.innerHTML = isVorKey
        ? `<svg class="efb-map-icon" viewBox="-7 -7 14 14" aria-hidden="true" focusable="false">${fixSymbol(key, 5)}</svg>`
        : mapFilterIcon("wpt") + `<span class="efb-map-subtext">${text}</span>`;
      sub.setAttribute(
        "style",
        `--subkey-in:${(index * 0.055).toFixed(3)}s;--subkey-out:${((hides.length - 1 - index) * 0.035).toFixed(3)}s`
      );
      sub.setAttribute("aria-pressed", mapView.filters[key] ? "true" : "false");
      list.append(sub);
    });
    filters.append(el("div", { class: "efb-map-key-wrap" }, [node, list]));
  }
  filters.addEventListener("click", (event) => {
    const sub = event.target.closest("button[data-map-hide]");
    if (sub) {
      const key = sub.dataset.mapHide;
      mapView.filters[key] = !mapView.filters[key];
      sub.setAttribute("aria-pressed", mapView.filters[key] ? "true" : "false");
      paintMap(own());
      return;
    }
    const node = event.target.closest("button[data-fix]");
    if (!node) return;
    const act = node.dataset.fix;
    mapView.groups[act] = !mapView.groups[act];
    const on = mapView.groups[act];
    node.setAttribute("aria-pressed", on ? "true" : "false");
    // The main key fills or empties every key under it, so the list always
    // shows which sets are on: all of them when the main key comes on.
    const keys = act === "vor" ? ["vordme", "tacan", "vortac"] : ["fd", "misc"];
    const wrap = node.closest(".efb-map-key-wrap");
    for (const key of keys) {
      mapView.filters[key] = on;
      wrap?.querySelector(`[data-map-hide="${key}"]`)?.setAttribute("aria-pressed", on ? "true" : "false");
    }
    paintMap(own());
  });
  wide.append(scale);
  // The window is north-up, so the rose does not turn: it says which way the
  // map is already pointing, the way a chart's own compass does.
  const rose = el("div", { class: "efb-map-rose", "aria-hidden": "true" });
  rose.innerHTML = roseSvg();
  // The card for a point the pilot tapped on the chart: the point's name, a
  // short note, and the one or two buttons that move the plan on from it.
  const pickCard = el("div", {
    class: "efb-map-pick",
    role: "group",
    "aria-label": "Selected point",
    hidden: true,
  });
  // Skyart: the picture sits over the map, moved by dragging it and resized by
  // its corner handle. Its controls appear only while the Skyart route mode is
  // chosen.
  const skyartWrap = el("div", { class: "efb-skyart", hidden: true });
  const skyartImg = el("img", {
    class: "efb-skyart-img",
    alt: "Skyart image",
    draggable: "false",
  });
  const skyartHandle = el("button", {
    type: "button",
    class: "efb-skyart-handle",
    title: "Drag to resize the image",
    "aria-label": "Resize Skyart image",
  });
  skyartWrap.append(skyartImg, skyartHandle);
  view.append(skyartWrap);

  const skyartPanel = el("div", {
    class: "efb-skyart-panel",
    role: "group",
    "aria-label": "Skyart image",
    hidden: true,
  });
  const skyartFile = el("input", {
    type: "file",
    id: "efbSkyartFile",
    class: "efb-skyart-file",
    accept: "image/svg+xml,image/png,image/jpeg,image/webp,.svg,.png,.jpg,.jpeg,.webp",
  });
  const skyartUploadIcon = el("span", {
    class: "efb-skyart-icon",
    "aria-hidden": "true",
    html:
      '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" ' +
      'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M8 10.2V2.6M4.9 5.5L8 2.4l3.1 3.1M2.7 10.4v2.1c0 .7.5 1.2 1.2 1.2h8.2c.7 0 1.2-.5 1.2-1.2v-2.1"/></svg>',
  });
  const skyartUploadText = el("span", {
    class: "efb-skyart-upload-text",
    text: skyartImage ? "Change image" : "Upload image",
  });
  const skyartUpload = el("label", {
    class: "efb-btn efb-skyart-upload",
    for: "efbSkyartFile",
  }, [skyartUploadIcon, skyartUploadText]);
  const skyartRange = el("input", {
    type: "range",
    class: "efb-skyart-range",
    min: "0",
    max: "100",
    step: "1",
    "aria-label": "Skyart opacity",
  });
  const skyartPct = el("span", { class: "efb-skyart-pct", text: "70%" });
  const skyartLock = el("button", {
    type: "button",
    class: "efb-btn efb-skyart-lock",
    text: "Lock",
    title: "Lock the image in place",
    "aria-label": "Lock Skyart image in place",
    "aria-pressed": "false",
  });
  const skyartRemove = el("button", {
    type: "button",
    class: "efb-btn efb-skyart-remove",
    text: "Remove",
  });
  const skyartEmpty = el("p", {
    class: "efb-skyart-empty",
    text: "No image yet. Upload a picture to lay it over the map.",
  });
  const skyartClose = el("button", {
    type: "button",
    class: "efb-skyart-close",
    text: "\u2715",
    title: "Hide Skyart controls",
    "aria-label": "Hide Skyart controls",
    "aria-expanded": "true",
  });
  const skyartBody = el("div", { class: "efb-skyart-body" }, [
    skyartUpload,
    skyartFile,
    skyartEmpty,
    el("div", { class: "efb-skyart-opacity" }, [
      el("span", { text: "Opacity" }),
      skyartRange,
      skyartPct,
    ]),
    el("div", { class: "efb-skyart-row" }, [skyartLock, skyartRemove]),
  ]);
  skyartPanel.append(
    el("div", { class: "efb-skyart-head" }, [
      el("span", { class: "efb-skyart-title", text: "Skyart" }),
      skyartClose,
    ]),
    skyartBody
  );
  // Hidden away, the panel leaves this one key on the map to bring it back.
  const skyartOpen = el("button", {
    type: "button",
    class: "efb-skyart-open",
    text: "Skyart",
    title: "Show Skyart controls",
    "aria-label": "Show Skyart controls",
    "aria-expanded": "false",
    hidden: true,
  });

  skyartFile.addEventListener("change", async () => {
    const file = skyartFile.files && skyartFile.files[0];
    skyartFile.value = "";
    if (!file) return;
    try {
      const url = await skyartFileToUrl(file);
      if (Draft.skyartWorld !== "1" || !Draft.skyartX || !Draft.skyartY || !Draft.skyartW) {
        skyartDefault();
      }
      if (!Draft.skyartOpacity) Draft.skyartOpacity = "70";
      storeSkyartImage(url);
      saveDraft();
      skyartUploadText.textContent = "Change image";
      paintSkyart();
      toast("Skyart image added to the Navigation map.", "good");
    } catch (error) {
      toast(String(error?.message || "Could not load that image."), "bad");
    }
  });
  skyartRange.addEventListener("input", () => {
    Draft.skyartOpacity = String(Math.round(clamp(Number(skyartRange.value) || 0, 0, 100)));
    paintSkyart();
    saveDraft();
  });
  skyartRemove.addEventListener("click", () => {
    if (!skyartImage) return;
    storeSkyartImage("");
    paintSkyart();
    toast("Skyart image removed.");
  });
  skyartLock.addEventListener("click", () => {
    if (!skyartImage) return;
    Draft.skyartLock = skyartLocked() ? "" : "1";
    paintSkyart();
    saveDraft();
    toast(skyartLocked() ? "Skyart image locked in place." : "Skyart image unlocked.");
  });
  const foldSkyart = (closed) => {
    skyartPanelClosed = closed;
    write(SKYART_FOLD_KEY, closed ? "1" : "0");
    paintSkyart();
    (closed ? skyartOpen : skyartClose).focus?.();
  };
  skyartClose.addEventListener("click", () => foldSkyart(true));
  skyartOpen.addEventListener("click", () => foldSkyart(false));
  skyartImg.addEventListener("pointerdown", (event) => beginSkyDrag(event, "move", skyartWrap));
  skyartHandle.addEventListener("pointerdown", (event) => beginSkyDrag(event, "resize", skyartWrap));
  bindSkyartEvents();

  root.append(view, nav, wide, rose, filters, pickCard, skyartOpen, skyartPanel);
  refs.body.append(root);

  refs.map = view;
  refs.svg = view.querySelector("svg");
  refs.trail = refs.svg.querySelector(".efb-trail");
  refs.ground = refs.svg.querySelector(".efb-ground");
  refs.fixes = refs.svg.querySelector(".efb-fixes");
  refs.route = refs.svg.querySelector(".efb-route");
  refs.body_apt = refs.svg.querySelector(".efb-apt");
  refs.pick = refs.svg.querySelector(".efb-pick");
  refs.mapPick = pickCard;
  refs.skyartPanel = skyartPanel;
  refs.skyartWrap = skyartWrap;
  refs.skyartImg = skyartImg;
  refs.skyartRange = skyartRange;
  refs.skyartPct = skyartPct;
  refs.skyartRemove = skyartRemove;
  refs.skyartLock = skyartLock;
  refs.skyartUpload = skyartUpload;
  refs.skyartUploadText = skyartUploadText;
  refs.skyartOpen = skyartOpen;
  refs.skyartEmpty = skyartEmpty;
  refs.ship = refs.svg.querySelector(".efb-ship");
  refs.mapRoot = root;
  refs.scaleBar = scale.querySelector(".efb-map-bar");
  refs.scaleDist = scale.querySelector(".efb-map-dist");

  if (layers) {
    refs.svg.querySelector(".efb-land").innerHTML = layers.coast || "";
    refs.svg.querySelector(".efb-fir").innerHTML = layers.bounds || "";
  } else {
    loadLayers().then(() => {
      if (!refs.svg) return;
      refs.svg.querySelector(".efb-land").innerHTML = layers?.coast || "";
      refs.svg.querySelector(".efb-fir").innerHTML = layers?.bounds || "";
    });
  }

  bindMap(root, view, nav);
  wireMapPick(pickCard);
  mapView.key = "";
  // Coming back to the page is not a reset: a window the pilot moved is the
  // window they come back to. Only a page that has never been placed is fitted.
  if (!mapView.touched) {
    fitMap(own(), mapRoute(own()).fitPath);
  }
  paintMap(own());
  paintSkyart();
  loadSkyart();
}

/**
 * The chart's compass rose.
 *
 * Laid out the way a printed rose is: a ring, a tick every fifteen degrees with
 * the quarters standing longest, the eight points named around the inside, and
 * a star whose north half is filled and whose south half is left open. The
 * window is north-up, so none of it turns: it is a scale, not an instrument.
 */
function roseSvg() {
  const c = 31;
  const edge = 29.5;
  const polar = (deg, radius) => {
    const rad = ((deg - 90) * Math.PI) / 180;
    return [c + Math.cos(rad) * radius, c + Math.sin(rad) * radius];
  };
  const parts = [`<circle class="efb-map-rose-ring" cx="${c}" cy="${c}" r="${edge}"/>`];
  for (let deg = 0; deg < 360; deg += 15) {
    const quarter = deg % 90 === 0;
    const eighth = deg % 45 === 0;
    const inner = quarter ? 21.5 : eighth ? 23.5 : 25.5;
    const kind = quarter ? " is-major" : eighth ? " is-mid" : "";
    const [x1, y1] = polar(deg, edge);
    const [x2, y2] = polar(deg, inner);
    parts.push(
      `<line class="efb-map-rose-tick${kind}" x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" ` +
        `x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}"/>`
    );
  }
  const names = [
    [0, "N"],
    [45, "NE"],
    [90, "E"],
    [135, "SE"],
    [180, "S"],
    [225, "SW"],
    [270, "W"],
    [315, "NW"],
  ];
  for (const [deg, name] of names) {
    const [x, y] = polar(deg, 17.5);
    const kind = name.length === 1 ? " is-cardinal" : "";
    parts.push(
      `<text class="efb-map-rose-point${kind}" x="${x.toFixed(2)}" ` +
        `y="${(y + 2).toFixed(2)}">${name}</text>`
    );
  }
  parts.push(
    '<path class="efb-map-rose-spoke" d="M41 31 L31 28.2 L31 33.8 Z"/>',
    '<path class="efb-map-rose-spoke" d="M21 31 L31 28.2 L31 33.8 Z"/>',
    '<path class="efb-map-rose-needle" d="M31 19 L34.4 31 L31 28.2 L27.6 31 Z"/>',
    '<path class="efb-map-rose-needle is-tail" d="M31 43 L34.4 31 L31 33.8 L27.6 31 Z"/>',
    '<circle class="efb-map-rose-hub" cx="31" cy="31" r="1.6"/>'
  );
  return `<svg viewBox="0 0 62 62" width="62" height="62">${parts.join("")}</svg>`;
}

/** Fix the window on the aircraft, on the plan, or on the whole map. */
function fitMap(me, path) {
  if (me) {
    // Centring never changes the zoom: a pilot who pulled the window down to
    // the apron keeps that window when the aircraft is found again.
    mapView.cx = me.x / 100;
    mapView.cy = me.y / 100;
    mapView.span = clamp(mapView.span, MAP_MIN_SPAN, MAP_MAX_SPAN);
    return;
  }
  if (path && path.length > 1) {
    const xs = path.map((point) => point.x / 100);
    const ys = path.map((point) => point.y / 100);
    mapView.cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    mapView.cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    // A world span covers the panel's width; the taller the panel, the more
    // world height one span covers. Scale the narrower dimension up so the
    // whole route, including the vector track, fits both ways.
    const rect = refs.map?.getBoundingClientRect();
    const ratio = rect && rect.width > 0 && rect.height > 0 ? rect.width / rect.height : 1;
    const xSpan = Math.max(...xs) - Math.min(...xs);
    const ySpan = Math.max(...ys) - Math.min(...ys);
    mapView.span = clamp(Math.max(xSpan, ySpan * ratio) * 1.45, 24, MAP_MAX_SPAN);
    return;
  }
  const rect = refs.map?.getBoundingClientRect();
  const ratio = rect && rect.width > 0 && rect.height > 0 ? rect.width / rect.height : 1;
  mapView.cx = (WORLD.x0 + WORLD.x1) / 2;
  mapView.cy = (WORLD.y0 + WORLD.y1) / 2;
  mapView.span = clamp(
    Math.max(WORLD.x1 - WORLD.x0, (WORLD.y1 - WORLD.y0) * ratio) * 1.04,
    24,
    MAP_MAX_SPAN
  );
}

// The last place the map saw the aircraft. The rule itself lives in
// `mapship.js` (and is tested on its own): the icon holds its last position for
// a few seconds when the feed drops the callsign, dimmed, and goes away after
// that.
let lastShip = null;
const MAP_SHIP_HOLD_MS = SHIP_HOLD_MS;

/** Paint the window: viewBox, labels' size, the aircraft, the scale bar. */
function paintMap(me) {
  if (!refs.svg) return;
  const rect = refs.map.getBoundingClientRect();
  const width = Math.max(rect.width, 1);
  const height = Math.max(rect.height, 1);
  // The world's own edges: a window cannot be dragged off the map, only a
  // little into the sea around it.
  mapView.cx = clamp(mapView.cx, WORLD.x0 - mapView.span * 0.2, WORLD.x1 + mapView.span * 0.2);
  mapView.cy = clamp(mapView.cy, WORLD.y0 - mapView.span * 0.2, WORLD.y1 + mapView.span * 0.2);
  const spanY = (mapView.span * height) / width;
  refs.svg.setAttribute(
    "viewBox",
    `${(mapView.cx - mapView.span / 2).toFixed(2)} ${(mapView.cy - spanY / 2).toFixed(2)} ` +
      `${mapView.span.toFixed(2)} ${spanY.toFixed(2)}`
  );
  // One number drives every constant-size symbol on the map: world units in a
  // pixel, so a label, a dot and the aircraft are the same size at any zoom.
  const upp = mapView.span / width;
  refs.svg.style.setProperty("--u", upp.toFixed(4));
  paintRouteChevrons(upp);
  paintFixes(upp, width, height);
  refs.svg.classList.toggle("is-close", mapView.span <= MAP_GROUND_SPAN);
  refs.svg.classList.toggle("is-approach-detail", mapView.span <= APPROACH_INFO_SPAN);
  // Hide database fix names once the corner scale bar is past 2 NM. The
  // route's own fixes keep their names at every zoom.
  refs.svg.classList.toggle("is-label-far", scaleBarNm(upp) > 2);
  if (refs.body_apt) {
    for (const dot of refs.body_apt.querySelectorAll("circle")) {
      dot.setAttribute("r", (upp * 1.9).toFixed(3));
    }
  }
  if (refs.route) {
    for (const icon of refs.route.querySelectorAll(".efb-route-icon")) {
      icon.setAttribute("transform", `scale(${(upp * ROUTE_ICON_SCALE).toFixed(5)})`);
    }
    for (const dot of refs.route.querySelectorAll(".efb-route-fix > circle")) {
      dot.setAttribute("r", (upp * 2).toFixed(3));
    }
  }
  paintPickRing(upp);
  // The trail: the points the feed remembers, drawn black under the plan. It
  // is rebuilt only when the trail itself moves, which is most ticks but not
  // the pans between them.
  if (refs.trail) {
    const flown = Array.isArray(me?.trail) ? me.trail : [];
    const key = flown
      .map((point) => `${Math.round(Number(point[0]) || 0)},${Math.round(Number(point[1]) || 0)}`)
      .join(" ");
    if (refs.trail.dataset.key !== key) {
      refs.trail.dataset.key = key;
      refs.trail.innerHTML =
        flown.length > 1
          ? '<polyline class="efb-trail-line" points="' +
            flown
              .map(
                (point) =>
                  `${(Number(point[0]) / 100).toFixed(2)},${(Number(point[1]) / 100).toFixed(2)}`
              )
              .join(" ") +
            '"/>'
          : "";
    }
  }
  if (refs.ship) {
    const now = Date.now();
    const ship = shipAt(me, lastShip, now, MAP_SHIP_HOLD_MS);
    if (me) lastShip = { x: me.x, y: me.y, hdg: me.hdg, at: now };
    if (ship) {
      refs.ship.setAttribute(
        "transform",
        `translate(${(ship.x / 100).toFixed(2)} ${(ship.y / 100).toFixed(2)}) ` +
          `rotate(${ship.hdg}) scale(${upp.toFixed(4)})`
      );
    }
    refs.ship.style.display = ship ? "" : "none";
    // Dimmed while it is the last known position rather than a live one: the
    // icon staying put must not be mistaken for a position that is current.
    refs.ship.setAttribute("data-stale", ship && ship.stale ? "1" : "0");
    refs.ship.style.opacity = ship && ship.stale ? "0.55" : "";
  }
  paintScale(upp);
  syncGround();
  paintSkyart();
}

/** The round distance the corner scale bar prints for this zoom. */
function scaleBarNm(upp) {
  let nm = MAP_BARS[0];
  for (const candidate of MAP_BARS) {
    if ((candidate * MAP_NM) / upp <= 132) nm = candidate;
    else break;
  }
  return nm;
}

/** A bar whose length is the round distance it says it is. */
function paintScale(upp) {
  if (!refs.scaleBar) return;
  const nm = scaleBarNm(upp);
  refs.scaleBar.style.width = `${Math.round(clamp((nm * MAP_NM) / upp, 16, 132))}px`;
  refs.scaleDist.textContent = nm < 0.2 ? `${Math.round(nm * 1852)} M` : `${nm} NM`;
}

// VOR/DME roses: one thin spoke every 10 degrees (36 radials), 1.3 NM long.
// The spokes start outside the station icon, so they never cross the symbol.
const VOR_ROSE_UNITS = 1.3 * MAP_NM;
const VOR_ROSE_DIRS = (() => {
  const dirs = [];
  for (let deg = 0; deg < 360; deg += 10) {
    const rad = (deg * Math.PI) / 180;
    dirs.push([Math.sin(rad), -Math.cos(rad)]);
  }
  return dirs;
})();

function vorRosePath(inner) {
  return VOR_ROSE_DIRS.map(([dx, dy]) =>
    `M${(dx * inner).toFixed(2)} ${(dy * inner).toFixed(2)}` +
    `L${(dx * VOR_ROSE_UNITS).toFixed(2)} ${(dy * VOR_ROSE_UNITS).toFixed(2)}`
  ).join("");
}

/** The point a VOR rose points at: the next stop on the plan, else the aircraft. */
function vorRadialTarget(id, x, y) {
  const route = mapView.routeWorld || [];
  const at = route.findIndex((point) => point.id === String(id));
  if (at >= 0) {
    for (let index = at + 1; index < route.length; index += 1) {
      const next = route[index];
      if (Math.hypot(next.x - x, next.y - y) > 1e-6) return next;
    }
  }
  const plane = mapView.aircraft;
  if (plane && Math.hypot(plane.x - x, plane.y - y) > 1e-6) return plane;
  return null;
}

/** The radial from a station to a point: degrees clockwise from north, 000-359. */
function radialDegrees(x, y, target) {
  const deg = (Math.atan2(target.x - x, -(target.y - y)) * 180) / Math.PI;
  return ((Math.round(deg) % 360) + 360) % 360;
}

/**
 * The navigation database, drawn under the plan.
 *
 * The same table the ND's EFIS keys read: every fix the window can see, in the
 * groups the pilot has switched on. A fix the plan already names is left to the
 * route layer - one symbol, one label - and a name is placed only where it does
 * not land on a name already there, because twelve overlapping labels name
 * nothing. The layer is rebuilt when the window, the keys or the table change;
 * a tick that only moves the aircraft does not touch it.
 */
/**
 * The fix names the charts name: every approach path, its notes and fixes,
 * and every fix on an airway. A waypoint missing from this set appears on no
 * chart, so the MISc filter treats it as a rare one.
 */
function chartFixNames(meta) {
  const used = new Set();
  const add = (name) => {
    const id = String(name || "").trim().toUpperCase();
    if (id) used.add(id);
  };
  for (const rows of Object.values(meta?.approachPaths || {})) {
    for (const row of rows || []) {
      if (typeof row === "string") add(row);
      else if (row && typeof row === "object") {
        add(row.id);
        add(row.label);
        add(row.fix);
      }
    }
  }
  for (const info of Object.values(meta?.approachInfo || {})) {
    for (const name of Object.keys(info?.fixes || {})) add(name);
  }
  for (const airway of meta?.airways || []) {
    for (const path of airway?.paths || []) {
      for (const name of path || []) add(name);
    }
  }
  return used;
}

/** Whether a waypoint is a rare one: not on any chart, and its name mixes
 *  letters and digits. FD waypoints have their own filter. */
function rareWaypoint(id, chartNames) {
  const name = String(id || "").toUpperCase();
  if (name.startsWith("FD")) return false;
  if (!/[A-Z]/.test(name) || !/\d/.test(name)) return false;
  return !chartNames.has(name);
}

function paintFixes(upp, width, height) {
  const layer = refs?.fixes;
  if (!layer) return;
  const spanY = (mapView.span * height) / width;
  const x0 = mapView.cx - mapView.span / 2;
  const y0 = mapView.cy - spanY / 2;
  const key = [
    mapView.groups.wpt ? "1" : "0",
    mapView.groups.vor ? "1" : "0",
    mapView.filters.fd ? "1" : "0",
    mapView.filters.misc ? "1" : "0",
    mapView.filters.vordme ? "1" : "0",
    mapView.filters.tacan ? "1" : "0",
    mapView.filters.vortac ? "1" : "0",
    x0.toFixed(1),
    y0.toFixed(1),
    mapView.span.toFixed(2),
    spanY.toFixed(2),
    (fixes || []).length,
    mapView.drawn ? mapView.drawn.size : 0,
    mapView.routeActive ? "1" : "0",
    mapView.drawn ? [...mapView.drawn].sort().join(",") : "",
    mapView.radialKey || "",
  ].join("|");
  if (layer.dataset.key === key) return;
  layer.dataset.key = key;
  // A group switched on shows every fix in view, even with a route on the
  // map; the route layer already draws the plan's own fixes, so those are
  // skipped below. A group switched off hides every database fix, which
  // leaves only the fixes the flight plan uses, drawn by the route layer.
  if (!fixes || !fixes.length) {
    layer.innerHTML = "";
    return;
  }
  const margin = 16 * upp;
  // Database fixes that are not on the route read a little larger than the
  // route's own symbols, so the plan stays the thing the eye catches first.
  const radius = 5.2 * upp;
  const font = 11.5 * upp;
  const boxes = [];
  const parts = [];
  const chartNames = chartFixNames(data.meta);
  for (const fix of fixes) {
    const type = String(fix.type || "");
    const kind = fixKind(type, fix.group);
    // A subkey that is filled shows its set, even when the main key is off;
    // an empty one hides it. The route layer still draws its own fixes, so a
    // planned point keeps its symbol.
    const fixId = String(fix.id || "").toUpperCase();
    const drawn = Boolean(mapView.drawn && mapView.drawn.has(String(fix.id)));
    const vorNavaid = hasVorRose(kind);
    if (kind === "wpt") {
      const set = fixId.startsWith("FD")
        ? mapView.filters.fd
        : rareWaypoint(fixId, chartNames)
          ? mapView.filters.misc
          : mapView.groups.wpt;
      if (!set) continue;
    } else {
      // The beacon list has one key per beacon type on the map: VOR/DME,
      // TACAN and VORTAC. Its own key shows that type by itself; a VOR-capable
      // station the plan names still stays for its rose and radial.
      if (!mapView.filters[kind] && !(vorNavaid && drawn)) continue;
    }
    const x = Number(fix.x) / 100;
    const y = Number(fix.y) / 100;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (drawn && !vorNavaid) continue;
    // A VOR rose reaches 1.3 NM beyond its station, so the station stays on
    // the layer while any part of its rose is in the window.
    const reach = vorNavaid ? margin + VOR_ROSE_UNITS : margin;
    if (x < x0 - reach || x > x0 + mapView.span + reach) continue;
    if (y < y0 - reach || y > y0 + spanY + reach) continue;
    // Names are written until the corner scale bar is past 2 NM. The CSS hides
    // every database fix name at that point; route fixes keep theirs.
    const names = scaleBarNm(upp) <= 2;
    const xf = `translate(${x.toFixed(2)} ${y.toFixed(2)})`;
    // VOR/DME: a 36-spoke rose (one spoke every 10 degrees), 1.3 NM long,
    // thin and scaled with the zoom. The rose spoke nearest the true radial
    // toward the next plan point (or the aircraft) is highlighted. Its heading
    // is magenta and sits beside the spoke, clear of the spoke and route line.
    if (vorNavaid) {
      const thin = Math.max(0.3, Math.min(1.8, 0.55 / Math.sqrt(Math.max(upp, 0.01))));
      const strong = Math.max(1.0, Math.min(2.6, thin * 2.2));
      // The radial ring stops clear of the station icon. The icon sits on a
      // sea-coloured disc above it, so the spokes never hide the symbol.
      const hub = Math.min(12 * upp, VOR_ROSE_UNITS * 0.45);
      const target = vorRadialTarget(fix.id, x, y);
      let mark = "";
      if (target) {
        const radial = radialDegrees(x, y, target);
        const spoke = (Math.round(radial / 10) * 10) % 360;
        const spokeRad = (spoke * Math.PI) / 180;
        const dx = Math.sin(spokeRad);
        const dy = -Math.cos(spokeRad);
        const sx = dx * VOR_ROSE_UNITS;
        const sy = dy * VOR_ROSE_UNITS;
        const ix = dx * hub;
        const iy = dy * hub;
        // Which way the true radial leans off the snapped spoke: put the
        // heading on the other side, away from the route line.
        const lean = ((radial - spoke + 540) % 360) - 180;
        const side = lean > 0 ? -1 : 1;
        const gap = 20 * upp;
        const lx = sx + Math.cos(spokeRad) * gap * side;
        const ly = sy + Math.sin(spokeRad) * gap * side;
        mark =
          `<path class="efb-vor-radial" d="M${ix.toFixed(2)} ${iy.toFixed(2)}L${sx.toFixed(2)} ${sy.toFixed(2)}" ` +
          `stroke-width="${(strong * upp).toFixed(4)}"/>` +
          `<text class="efb-vor-radial-no" x="${lx.toFixed(2)}" y="${ly.toFixed(2)}" ` +
          `font-size="${(8.5 * upp).toFixed(3)}" text-anchor="middle" ` +
          `dominant-baseline="middle">${String(radial).padStart(3, "0")}\u00b0</text>`;
      }
      parts.push(
        `<g class="efb-vor-rose-wrap" transform="${xf}" data-vor="${esc(String(fix.id))}" ` +
          `data-map-fix="${esc(String(fix.id))}">` +
          `<path class="efb-vor-rose" d="${vorRosePath(hub)}" ` +
          `stroke-width="${(thin * upp).toFixed(4)}"/>${mark}</g>`
      );
      // A VOR the plan uses already has its symbol and name on the route
      // layer; only its rose joins this layer.
      if (drawn) continue;
    }
    // The name goes to the right of the symbol, or the left, or above or
    // below: the first side with room wins, so a cluster still gets named.
    let spot = null;
    if (names) {
      const label = String(fix.id || "");
      const w = label.length * font * 0.62;
      const h = font * 1.15;
      const options = [
        [x + radius * 1.7, y, "start"],
        [x - radius * 1.7 - w, y, "end"],
        [x - w / 2, y - radius * 2 - h / 2, "middle"],
        [x - w / 2, y + radius * 2 + h / 2, "middle"],
      ];
      for (const [lx, ly, anchor] of options) {
        const box = { x0: lx, x1: lx + w, y0: ly - h / 2, y1: ly + h / 2 };
        const clash = boxes.some(
          (other) =>
            box.x0 < other.x1 && box.x1 > other.x0 && box.y0 < other.y1 && box.y1 > other.y0
        );
        if (clash) continue;
        boxes.push(box);
        spot = { x: lx, y: ly, anchor, label };
        break;
      }
    }
    parts.push(
      `<g class="efb-fix is-${kind}" transform="${xf}" data-map-fix="${esc(String(fix.id))}">` +
        `<circle class="efb-fix-back" r="${(radius * 1.55).toFixed(2)}"/>` +
        fixSymbol(kind, radius) +
        (spot
          ? `<text x="${(spot.x - x).toFixed(2)}" y="${(spot.y - y).toFixed(2)}" ` +
            `font-size="${font.toFixed(3)}" text-anchor="${spot.anchor}" ` +
            `dominant-baseline="middle">${esc(spot.label)}</text>`
          : "") +
        "</g>"
    );
  }
  layer.innerHTML = parts.join("");
}

/** The icon a database key carries: the same shape the chart draws for it. */
function mapFilterIcon(group) {
  return (
    '<svg class="efb-map-icon" viewBox="-7 -7 14 14" aria-hidden="true" focusable="false">' +
    fixSymbol(group === "vor" ? "vordme" : group, 5) +
    "</svg>"
  );
}

// The main VOR/DME stations key: an antenna mast with two signal waves.
const BEACON_KEY_GLYPH =
  '<svg class="efb-map-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<path d="M12 21v-9M8.5 21L12 12l3.5 9" fill="none" stroke="currentColor" stroke-width="1.15" ' +
  'stroke-linecap="round" stroke-linejoin="round"/>' +
  '<circle cx="12" cy="11" r="1.2"/>' +
  '<path d="M8.7 8.6a4.7 4.7 0 0 1 6.6 0M6 5.9a8.5 8.5 0 0 1 12 0" fill="none" ' +
  'stroke="currentColor" stroke-width="1.15" stroke-linecap="round"/></svg>';

/** The chart kind of a fix, from its table type with the old group as fallback. */
function fixKind(type, group = "") {
  const t = String(type || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (t.includes("vortac")) return "vortac";
  if (t.includes("tacan")) return "tacan";
  if (t.includes("vordme")) return "vordme";
  if (t === "vor") return "vor";
  if (t === "dme") return "dme";
  if (t.includes("ndb")) return "ndb";
  if (t === "waypoint" || t === "wpt") return "wpt";
  if (group === "vor") return "vordme";
  if (group === "ndb") return "ndb";
  return "wpt";
}

/** Every kind that is a ground navaid, not a GPS waypoint. */
function isNavaid(kind) {
  return ["vor", "vordme", "dme", "tacan", "vortac", "ndb"].includes(kind);
}

/** The navaids that carry a VOR rose and a radial. */
function hasVorRose(kind) {
  return ["vor", "vordme", "tacan", "vortac"].includes(kind);
}

/** The kind of a fix on the route: its chart kind, or a runway point. */
function routeFixKind(point) {
  if (String(point.kind || "").toLowerCase() === "runway") return "runway";
  const id = String(point.id || point.label || "");
  return fixKind(point.type || fixWorld(id)?.type || "");
}

/**
 * One route marker: the fix's own icon. A waypoint carries an outer circle
 * with two outward triangles that turns around it; a VOR/DME or NDB is its
 * icon alone, with no turning circle.
 */
function routeFixMarker(point, label, divisor = 100) {
  const kind = routeFixKind(point);
  const navaid = isNavaid(kind);
  const group = navaid ? " is-vor" : kind === "runway" ? " is-runway" : " is-wpt";
  const x = (Number(point.x) / divisor).toFixed(2);
  const y = (Number(point.y) / divisor).toFixed(2);
  let mark = "";
  if (kind === "wpt") {
    mark =
      `<g class="efb-route-ring">` +
        `<circle class="efb-route-ring-line" r="10.5"/>` +
        `<polygon class="efb-route-ring-tri" points="0,-16.5 -4,-10.5 4,-10.5"/>` +
        `<polygon class="efb-route-ring-tri" points="0,16.5 -4,10.5 4,10.5"/>` +
      `</g>` +
      `<g class="efb-route-glyph is-wpt">${fixSymbol("wpt", 7)}</g>`;
  } else if (navaid) {
    mark = `<g class="efb-route-glyph is-${kind}">` +
      `<circle class="efb-fix-back" r="9.5"/>${fixSymbol(kind, 7.5)}</g>`;
  }
  const dy = kind === "wpt" ? "-2.4em" : navaid ? "-1.6em" : "-1.15em";
  let extra = "";
  if (point.approach) {
    const roleDy = kind === "wpt" ? "-4.1em" : kind === "runway" ? "-2.4em" : "-3.2em";
    const metaDy = kind === "wpt" ? "3.7em" : kind === "runway" ? "2.3em" : "2.15em";
    const parts = [];
    if (Number.isFinite(point.alt)) parts.push(`${Math.round(point.alt)}'`);
    if (Number.isFinite(point.course)) parts.push(`${String(((Math.round(point.course) % 360) + 360) % 360).padStart(3, "0")}\u00b0`);
    if (point.dme) parts.push(String(point.dme));
    if (point.role) {
      extra += `<text class="efb-route-fix-role" x="0" y="0" dy="${roleDy}">(${esc(String(point.role))})</text>`;
    }
    if (parts.length) {
      extra += `<text class="efb-route-fix-meta" x="0" y="0" dy="${metaDy}">${esc(parts.join(" \u00b7 "))}</text>`;
    }
  }
  return (
    `<g class="efb-route-fix${group}" data-fix-id="${esc(String(point.id || label))}" transform="translate(${x} ${y})">` +
      (mark ? `<g class="efb-route-icon" transform="scale(0.2)">${mark}</g>` : `<circle r="1"/>`) +
      `<text x="0" y="0" dy="${dy}">${esc(String(label))}</text>${extra}</g>`
  );
}

/** A flat-topped hexagon, the VOR body in the chart legend. */
function hexPoints(radius) {
  const ring = [];
  for (let step = 0; step < 6; step += 1) {
    const angle = (Math.PI / 3) * step;
    ring.push(
      `${(Math.cos(angle) * radius).toFixed(2)},${(Math.sin(angle) * radius).toFixed(2)}`
    );
  }
  return ring.join(" ");
}

function scalePoints(shape, radius) {
  return shape
    .map(([x, y]) => `${(x * radius).toFixed(2)},${(y * radius).toFixed(2)}`)
    .join(" ");
}

// The TACAN body and the three parts a VORTAC fills solid.
const TACAN_SHAPE = [
  [-0.7, -0.88], [-1.0, -0.36], [-0.58, -0.06], [-0.33, 0.42],
  [-0.33, 0.82], [0.33, 0.82], [0.33, 0.42], [0.58, -0.06],
  [1.0, -0.36], [0.7, -0.88], [0.38, -0.67], [-0.38, -0.67],
];
const VORTAC_FILLS = [
  [[-0.7, -0.88], [-1.0, -0.36], [-0.58, -0.06], [-0.38, -0.67]],
  [[0.7, -0.88], [1.0, -0.36], [0.58, -0.06], [0.38, -0.67]],
  [[-0.33, 0.42], [0.33, 0.42], [0.33, 0.82], [-0.33, 0.82]],
];

/**
 * One fix's symbol, matching the official enroute chart legend: the VOR
 * hexagon, the DME square, VOR/DME as both, the TACAN body, and the VORTAC
 * body with its three solid blocks. Waypoints stay the plain triangle.
 */
function fixSymbol(kind, radius) {
  const dot = `<circle class="efb-fix-dot" r="${(radius * 0.36).toFixed(2)}"/>`;
  if (kind === "vor") {
    return `<polygon points="${hexPoints(radius)}"/>${dot}`;
  }
  if (kind === "vordme") {
    const square = scalePoints([[-1, -1], [1, -1], [1, 1], [-1, 1]], radius);
    return `<polygon points="${square}"/>` +
      `<polygon points="${hexPoints(radius * 0.78)}"/>${dot}`;
  }
  if (kind === "dme") {
    const square = scalePoints([[-1, -1], [1, -1], [1, 1], [-1, 1]], radius);
    return `<polygon points="${square}"/>${dot}`;
  }
  if (kind === "tacan" || kind === "vortac") {
    // The TACAN body is narrower than the DME square. Draw it a little larger
    // with a smaller centre dot so the wings and stem stay clear at map size.
    const bodyRadius = radius * 1.3;
    const centre = `<circle class="efb-fix-dot" r="${(radius * 0.26).toFixed(2)}"/>`;
    let body = `<polygon points="${scalePoints(TACAN_SHAPE, bodyRadius)}"/>`;
    if (kind === "vortac") {
      body += VORTAC_FILLS.map(
        (shape) => `<polygon class="efb-fix-solid" points="${scalePoints(shape, bodyRadius)}"/>`
      ).join("");
    }
    return `${body}${centre}`;
  }
  if (kind === "ndb") {
    return (
      `<circle r="${radius.toFixed(2)}"/>` +
      `<circle class="efb-fix-dot" r="${(radius * 0.4).toFixed(2)}"/>`
    );
  }
  return (
    `<polygon points="0,${(-radius).toFixed(2)} ${radius.toFixed(2)},${(radius * 0.85).toFixed(2)} ` +
    `${(-radius).toFixed(2)},${(radius * 0.85).toFixed(2)}"/>`
  );
}

/** Zoom about a point in the window, in pixels from its top-left. */
function zoomMap(factor, px, py) {
  if (!refs.map) return;
  const rect = refs.map.getBoundingClientRect();
  const width = Math.max(rect.width, 1);
  const spanY = (mapView.span * Math.max(rect.height, 1)) / width;
  const beforeX = mapView.cx - mapView.span / 2 + (px / width) * mapView.span;
  const beforeY = mapView.cy - spanY / 2 + (py / Math.max(rect.height, 1)) * spanY;
  mapView.span = clamp(mapView.span * factor, MAP_MIN_SPAN, MAP_MAX_SPAN);
  // A wheel zoom about a point is a hand moving the window: the same rule as a
  // drag, or the next tick puts the aircraft back in the middle of it.
  mapView.follow = false;
  const nextY = (mapView.span * Math.max(rect.height, 1)) / width;
  mapView.cx = beforeX + mapView.span / 2 - (px / width) * mapView.span;
  mapView.cy = beforeY + nextY / 2 - (py / Math.max(rect.height, 1)) * nextY;
  mapView.touched = true;
  paintMap(own());
}

/**
 * The point a pick stands for, in world units, from the tables the map itself
 * is painted from.
 */
function pickPoint(pick) {
  if (!pick) return null;
  if (pick.kind === "apt") {
    const airport = (data.meta?.airports || []).find((item) => item.icao === pick.id);
    const x = Number(airport?.x) / 100;
    const y = Number(airport?.y) / 100;
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
  const fix = fixWorld(pick.id);
  return fix ? { x: fix.x, y: fix.y } : null;
}

/** The name and the kind the card shows for a pick. */
function pickInfo(pick) {
  if (!pick) return null;
  if (pick.kind === "apt") return { id: pick.id, kind: "apt", label: pick.id, type: "Airport" };
  const fix = fixWorld(pick.id);
  if (!fix) return null;
  const kind = fixKind(fix.type);
  const label = {
    vor: "VOR",
    vordme: "VOR/DME",
    dme: "DME",
    tacan: "TACAN",
    vortac: "VORTAC",
    ndb: "NDB",
  }[kind] || "Waypoint";
  return { id: fix.id, kind: "fix", label: fix.id, type: label };
}

/** The ring round the picked point: one size on the glass at every zoom. */
function paintPickRing(upp) {
  const layer = refs?.pick;
  if (!layer) return;
  const point = pickPoint(mapView.pick);
  if (!point) {
    layer.innerHTML = "";
    return;
  }
  layer.innerHTML =
    `<circle class="efb-pick-ring" cx="${point.x.toFixed(2)}" cy="${point.y.toFixed(2)}" ` +
    `r="${(15 * upp).toFixed(3)}"/>`;
}

/**
 * The card for the picked point: what it is, and what the plan can do with it
 * next. The buttons follow the same rules as the Plan sheet's composer - a
 * fix is added to the route, an airway can be entered from the route's last
 * fix, and an airway already entered must be left at one of its own fixes.
 */
function paintMapPick() {
  const card = refs?.mapPick;
  if (!card) return;
  const pick = mapView.pick;
  const info = pickInfo(pick);
  if (!info) {
    mapView.pick = null;
    card.hidden = true;
    card.replaceChildren();
    return;
  }
  const ctx = context();
  const step = draftRouteStep(ctx);
  const notes = [];
  const actions = [];
  const groups = [];
  const button = (act, text, value = "", primary = false, extra = {}) =>
    el("button", {
      class:
        `efb-map-pick-btn${primary ? " is-primary" : ""}` +
        `${extra.on ? " is-on" : ""}`,
      type: "button",
      text,
      title: extra.title || text,
      disabled: extra.off ? "" : null,
      "aria-pressed": extra.on !== undefined ? String(extra.on) : null,
      "data-pick-act": act,
      "data-pick-value": value,
    });
  // One labelled row of chips in the card: the runway ends and the approaches
  // of the picked field.
  const group = (label, chips, note = "") => {
    if (!chips.length) return;
    groups.push(
      el("div", { class: "efb-map-pick-group" }, [
        el("span", { class: "efb-map-pick-label", text: label }),
        el("div", { class: "efb-map-pick-actions" }, chips),
        ...(note ? [el("p", { class: "efb-map-pick-note", text: note })] : []),
      ])
    );
  };

  if (info.kind === "apt") {
    const meta = ctx?.meta;
    if (step.vfr) {
      actions.push(button("dep", "Set airport", "", true));
      notes.push(`Airport: ${Draft.dep || "none"}`);
    } else {
      actions.push(button("dep", "Set departure", "", true));
      actions.push(button("arr", "Set arrival", "", true));
      notes.push(`Departure ${Draft.dep || "none"} · Arrival ${Draft.arr || "none"}`);
      if (info.id === Draft.dep) {
        group(
          "Departure runway",
          draftRunways(meta, Draft.dep).map((rwy) =>
            button("depRwy", rwy, rwy, false, { on: Draft.depRwy === rwy })
          )
        );
      }
      if (info.id === Draft.arr) {
        group(
          "Arrival runway",
          draftRunways(meta, Draft.arr).map((rwy) =>
            button("arrRwy", rwy, rwy, false, { on: Draft.arrRwy === rwy })
          )
        );
        const aids = new Set(
          String(Draft.appr || "")
            .toUpperCase()
            .split(/[,\s]+/)
            .filter(Boolean)
        );
        const approachChips = [
          button("appr", "ANY", "", false, { on: aids.size === 0 }),
          ...draftApproachOptions(meta, Draft.arr, Draft.arrRwy).map((option) =>
            button("appr", option.label, option.value, false, {
              on: aids.has(option.value),
              off: option.available === false,
            })
          ),
        ];
        group("Arrival approach", approachChips);
        const charts = draftApproachCharts(meta, Draft.arr, Draft.arrRwy, aids);
        if (charts.length > 1) {
          group(
            "Approach chart",
            charts.map((plate) =>
              button("plate", plate.title, plate.file, false, {
                on: Draft.apprPlate === plate.file,
                title: `${plate.title} (${plate.id})`,
              })
            )
          );
        }
      }
    }
  } else if (step.vfr) {
    notes.push("Rules are VFR. Change to IFR in Plan to build a route.");
  } else {
    const id = info.id.toUpperCase();
    const entry = Boolean(step.airway) && step.entry === id;
    const onAirway = (step.onAirway || []).includes(id);
    const onPlan = (step.fixes || []).includes(id);
    // A new waypoint that an airway links to the route's last point offers
    // that airway first: one tap puts the fixes between them on the route.
    const via = !step.airway && !onPlan ? airwaySuggestion(ctx, id) : null;
    // The entry of an open airway is already on the route: the next point is
    // the exit fix on that airway, never the entry repeated. A fix off the
    // airway goes direct instead and drops the unfollowed airway.
    if (!entry) {
      if (step.airway && !onAirway) actions.push(button("direct", "Go direct", "", true));
      else if (via) {
        actions.push(button("awynew", `Via airway ${via.airway}`, via.airway, true));
        actions.push(button("add", "Add direct", ""));
        notes.push(`Via airway ${via.airway}: ${via.fixes.join(", ")} before ${id}.`);
      } else actions.push(button("add", step.airway ? `Leave ${step.airway} here` : "Add to route", "", true));
    }
    if (onPlan) actions.push(button("remove", "Remove", ""));
    if (entry) actions.push(button("rmAwy", `Remove ${step.airway}`, step.airway));
    if (step.airway) {
      if (entry) notes.push(`Entry of ${step.airway}. Tap a fix on ${step.airway} to leave it, or any other fix to go direct.`);
      else if (onAirway) {
        notes.push(`${info.id} is on ${step.airway}. Add it to leave the airway.`);
      } else {
        notes.push(`${info.id} is not on ${step.airway} from ${step.entry}. Go direct, or tap a fix on ${step.airway}.`);
      }
    } else if (step.fix === id && step.airways.length) {
      for (const airway of step.airways.slice(0, 6)) {
        actions.push(button("awy", `Via ${airway}`, airway));
      }
    } else if (step.fix === id) {
      notes.push("Last fix on the route.");
    }
  }

  card.replaceChildren(
    el("div", { class: "efb-map-pick-head" }, [
      el("b", { text: info.label }),
      el("span", { text: info.type }),
      el("button", {
        class: "efb-map-pick-x",
        type: "button",
        text: "\u00d7",
        "aria-label": "Close",
        "data-pick-act": "close",
      }),
    ]),
    ...(notes.length ? [el("p", { class: "efb-map-pick-note", text: notes.join(" ") })] : []),
    ...(actions.length ? [el("div", { class: "efb-map-pick-actions" }, actions)] : []),
    ...groups
  );
  card.hidden = false;
}

/** A tap on a point chooses it; a tap on the same point lets it go. */
function selectMapPick(next) {
  const same =
    mapView.pick && mapView.pick.kind === next.kind && mapView.pick.id === next.id;
  mapView.pick = same ? null : next;
  paintMap(own());
  paintMapPick();
}

/** The card's buttons: each one is one plan change, then the card reads again. */
function wireMapPick(card) {
  card.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-pick-act]");
    if (!button || !card.contains(button)) return;
    event.stopPropagation();
    const act = button.dataset.pickAct;
    const pick = mapView.pick;
    if (act === "close") {
      mapView.pick = null;
      paintMap(own());
      paintMapPick();
      return;
    }
    if (!pick) return;
    const ctx = context();
    if (act === "dep" || act === "arr") {
      setDraftEnd(act, pick.id);
      toast(`${act === "dep" ? "Departure" : "Arrival"} set to ${pick.id}`, "good");
      renderMap(own());
      paintMapPick();
      return;
    }
    if (act === "depRwy" || act === "arrRwy") {
      setDraftRunway(act === "depRwy" ? "dep" : "arr", button.dataset.pickValue, ctx);
      renderMap(own());
      paintMapPick();
      return;
    }
    if (act === "appr") {
      const aid = String(button.dataset.pickValue || "");
      const current = new Set(
        String(Draft.appr || "")
          .toUpperCase()
          .split(/[,\s]+/)
          .filter(Boolean)
      );
      toggleDraftApproach(aid, aid ? !current.has(aid) : true, ctx);
      renderMap(own());
      paintMapPick();
      return;
    }
    if (act === "plate") {
      setDraftPlate(button.dataset.pickValue, ctx);
      renderMap(own());
      paintMapPick();
      return;
    }
    if (act === "remove") {
      const done = removeDraftFix(pick.id, ctx);
      toast(done.ok ? `${pick.id} removed from route` : String(done.message).toUpperCase(), done.ok ? "good" : "bad");
      renderMap(own());
      paintMapPick();
      return;
    }
    if (act === "rmAwy") {
      const name = button.dataset.pickValue || "";
      const done = removeDraftAirway(name, ctx);
      toast(done.ok ? `${name} removed from route` : String(done.message).toUpperCase(), done.ok ? "good" : "bad");
      renderMap(own());
      paintMapPick();
      return;
    }
    if (act === "awynew") {
      const done = addDraftFixViaAirway(pick.id, button.dataset.pickValue, ctx);
      toast(
        done.ok
          ? `Via airway ${done.airway}: ${done.fixes.join(", ")} before ${pick.id}`
          : String(done.message).toUpperCase(),
        done.ok ? "good" : "bad"
      );
      renderMap(own());
      paintMapPick();
      return;
    }
    const result =
      act === "awy"
        ? addDraftItem({ kind: "awy", value: button.dataset.pickValue }, ctx)
        : addDraftFix(pick.id, ctx);
    if (!result.ok) {
      toast(String(result.message).toUpperCase(), "bad");
      paintMapPick();
      return;
    }
    toast(
      act === "awy"
        ? `${button.dataset.pickValue} added. Tap a fix on it to leave it, or any fix to go direct.`
        : result.direct
          ? `${result.direct} dropped \u00b7 direct to ${pick.id}`
          : `${pick.id} added to route`,
      "good"
    );
    renderMap(own());
    paintMapPick();
  });
}

/** Drag, wheel, pinch and the keys, on the window and the buttons either side. */
function bindMap(root, view, nav) {
  const pointers = new Map();
  let pinch = 0;
  // A drag that starts on a point is a pan, not a pick: the click the browser
  // sends when the button comes up is dropped.
  let suppressClick = false;
  // The same slop as the chart viewport: a press on the map is a click until
  // the hand has actually moved, so a button or a field over the map still
  // answers, and only a real drag zooms or pans.
  const MAP_SLOP = 4;

  const local = (event) => {
    const rect = view.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top, rect };
  };

  view.addEventListener("pointerdown", (event) => {
    suppressClick = false;
      if (event.pointerType === "mouse" && event.button !== 0) return;
    // A press on a control over the map is that control's press, not a pan.
    if (
      event.target?.closest?.(
        "button, a, input, select, textarea, label, summary, [contenteditable], [role=button], [role=textbox]"
      )
    ) {
      return;
    }
    // Armed, not dragging: the capture that keeps a fast drag alive is taken
    // below, on the first move that is a drag - taking it on the press is what
    // used to swallow every click on the map.
    pointers.set(event.pointerId, { ...local(event), moved: false });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = Math.hypot(a.x - b.x, a.y - b.y);
    }
  });

  view.addEventListener("pointermove", (event) => {
    const last = pointers.get(event.pointerId);
    if (!last) return;
    const here = local(event);
    if (!last.moved) {
      // The first few pixels belong to the hand holding the mouse still.
      if (Math.hypot(here.x - last.x, here.y - last.y) < MAP_SLOP) return;
      const armed = { ...here, moved: true };
      pointers.set(event.pointerId, armed);
      try {
        view.setPointerCapture(event.pointerId);
      } catch {
        /* no capture: dragging inside the window still moves the map */
      }
      view.classList.add("is-grabbing");
      suppressClick = true;
      return;
    }
    pointers.set(event.pointerId, here);
    if (pointers.size > 1) {
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch > 0 && distance > 0) {
        zoomMap(pinch / distance, (a.x + b.x) / 2, (a.y + b.y) / 2);
      }
      pinch = distance;
      return;
    }
    const dx = here.x - last.x;
    const dy = here.y - last.y;
    if (Math.hypot(dx, dy) < 0.4) return;
    const upp = (mapView.span / Math.max(here.rect.width, 1)) * MAP_PAN_GAIN;
    mapView.cx -= dx * upp;
    mapView.cy -= dy * upp;
    mapView.follow = false;
    mapView.touched = true;
    paintMap(own());
  });

  const release = (event) => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = 0;
    if (!pointers.size) view.classList.remove("is-grabbing");
  };
  view.addEventListener("pointerup", release);
  view.addEventListener("pointercancel", release);

  view.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const { x, y } = local(event);
      const step = Math.exp(clamp(event.deltaY, -200, 200) * MAP_WHEEL_RATE);
      // A wheel over a moving map zooms about the pointer, which is the point
      // the pilot is looking at. When the window is riding the aircraft, that
      // point is the aircraft, or the zoom would drag the map off it.
      if (mapView.follow && own()) {
        const rect = view.getBoundingClientRect();
        zoomMap(step, rect.width / 2, rect.height / 2);
      } else {
        zoomMap(step, x, y);
      }
    },
    { passive: false }
  );

  view.addEventListener("dblclick", (event) => {
    const { x, y } = local(event);
    zoomMap(1 / 2, x, y);
  });

  // A tap on the chart chooses the point under it. Airports win over the
  // symbols at the same spot because their layer is drawn above the database.
  // Empty chart puts the card away, so the window is always one tap to clean.
  view.addEventListener("click", (event) => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    if (
      event.target?.closest?.(
        "button, a, input, select, textarea, label, summary, [contenteditable], [role=button], [role=textbox]"
      )
    ) {
      return;
    }
    const airport = event.target?.closest?.("[data-map-airport]");
    if (airport) {
      selectMapPick({ id: String(airport.dataset.mapAirport || "").toUpperCase(), kind: "apt" });
      return;
    }
    const node = event.target?.closest?.("[data-map-fix], .efb-route-fix[data-fix-id]");
    if (node) {
      const id = String(node.dataset.mapFix || node.dataset.fixId || "").toUpperCase();
      if (id && fixWorld(id)) {
        selectMapPick({ id, kind: "fix" });
        return;
      }
    }
    if (mapView.pick) {
      mapView.pick = null;
      paintMap(own());
      paintMapPick();
    }
  });

  root.addEventListener("keydown", (event) => {
    const rect = view.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    if (event.key === "+" || event.key === "=") zoomMap(1 / 1.45, cx, cy);
    else if (event.key === "-" || event.key === "_") zoomMap(1.45, cx, cy);
    else if (event.key === "0") centreMap();
    else if (event.key.startsWith("Arrow")) {
      const step = mapView.span * 0.18;
      if (event.key === "ArrowLeft") mapView.cx -= step;
      if (event.key === "ArrowRight") mapView.cx += step;
      if (event.key === "ArrowUp") mapView.cy -= step;
      if (event.key === "ArrowDown") mapView.cy += step;
      mapView.follow = false;
      mapView.touched = true;
      paintMap(own());
    } else return;
    event.preventDefault();
  });

  nav.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-act]");
    if (!button) return;
    const rect = view.getBoundingClientRect();
    if (button.dataset.act === "in") zoomMap(1 / MAP_BUTTON_ZOOM, rect.width / 2, rect.height / 2);
    else if (button.dataset.act === "out") zoomMap(MAP_BUTTON_ZOOM, rect.width / 2, rect.height / 2);
    else centreMap();
  });

  // The window is fixed; a resize only re-fits the viewBox to its new shape.
  // It is bound once: the page can be rebuilt many times in a session, and a
  // listener per rebuild would paint a page that no longer exists.
  if (!resizeBound) {
    resizeBound = true;
    window.addEventListener("resize", () => {
      if (refs?.map) paintMap(own());
    });
  }
}

/** Back to the aircraft, or to the plan when there is nothing flying. */
function centreMap() {
  const me = own();
  mapView.touched = false;
  mapView.follow = Boolean(me);
  if (!me) mapView.span = clamp(mapView.span, 24, MAP_MAX_SPAN);
  fitMap(me, mapRoute(me).fitPath);
  paintMap(me);
}

/**
 * Draw the route direction marks at a constant screen size: chevrons along a
 * radar-vector track, arrows along a visual approach path.
 *
 * Each mark points in the direction flown. They are rebuilt at each zoom
 * because their spacing is in screen pixels while their positions are in world
 * units.
 */
function paintRouteChevrons(upp) {
  const host = refs?.route?.querySelector(".efb-route-chevrons");
  if (!host) return;
  const chevrons = mapView.chevrons || [];
  const arrows = mapView.arrows || [];
  if (!chevrons.length && !arrows.length) {
    if (host.childNodes.length) host.innerHTML = "";
    return;
  }
  const parts = [];
  // Each set has its own spacing: chevrons sit close together like "\u203a\u203a\u203a",
  // arrows are wider, with a shaft and a filled head as a chart draws them.
  for (const [tracks, isArrow] of [
    [chevrons, false],
    [arrows, true],
  ]) {
    const spacing = isArrow ? 32 : 20;
    const margin = 14;
    for (const track of tracks) {
      const points = Array.isArray(track) ? track : [track.from, track.to];
      if (points.length < 2) continue;
      const segs = [];
      let total = 0;
      for (let index = 1; index < points.length; index += 1) {
        const dx = points[index].x - points[index - 1].x;
        const dy = points[index].y - points[index - 1].y;
        const length = Math.hypot(dx, dy) / Math.max(upp, 1e-6);
        if (!(length > 0)) continue;
        segs.push({
          a: points[index - 1],
          b: points[index],
          start: total,
          length,
          angle: (Math.atan2(dy, dx) * 180) / Math.PI,
        });
        total += length;
      }
      if (!(total > margin * 2) || !segs.length) continue;
      const count = Math.max(1, Math.min(160, Math.floor((total - margin * 2) / spacing) + 1));
      for (let index = 0; index < count; index += 1) {
        const at =
          count === 1 ? total / 2 : margin + index * ((total - margin * 2) / (count - 1));
        let seg = segs[segs.length - 1];
        for (const item of segs) {
          if (at >= item.start && at <= item.start + item.length) {
            seg = item;
            break;
          }
        }
        const f = Math.min(1, Math.max(0, (at - seg.start) / seg.length));
        const x = seg.a.x + (seg.b.x - seg.a.x) * f;
        const y = seg.a.y + (seg.b.y - seg.a.y) * f;
        const glyph = isArrow
          ? `<path class="efb-route-arrow" d="M-10 0 L7 0"/>` +
            `<path class="efb-route-arrow-head" d="M0 -5.5 L9 0 L0 5.5 Z"/>`
          : `<path class="efb-route-chevron-mark" d="M-4 -5.5 L5 0 L-4 5.5"/>`;
        parts.push(
          `<g class="${isArrow ? "efb-route-arrow-mark" : "efb-route-chevron"}" ` +
            `transform="translate(${x.toFixed(3)} ${y.toFixed(3)}) ` +
            `rotate(${seg.angle.toFixed(1)}) scale(${upp.toFixed(5)})">${glyph}</g>`
        );
      }
    }
  }
  host.innerHTML = parts.join("");
}

/**
 * The airports, as their runways and names. They are rebuilt with the world,
 * never with the window, so the piste does not move under a pan: only its
 * stroke is sized from the window, when the map is painted.
 */
// The piste, and only the piste. A field is drawn as its runway - a strip at
// the position and heading its designator names, as long as the feed says it
// is - instead of a dot that says nothing about which way the aircraft would
// have to point. The full ground chart (taxiways, apron, stands) still takes
// over under 3 NM; this is the shape wanted from further out, the one 24RC
// draws for every field.
//
// Where the ground charts measure a runway, the strip sits on its pavement:
// heading and centre come from `assets/data/runway_geometry.json`, because the
// field reference is a symbol position and more than one field's runway is most
// of a mile from it. A runway the charts could not pin keeps the designator
// heading at the field reference, parallel strips a gap apart.
const RUNWAY_WIDTH = 0.8; // fallback world units: about 45 m, for a runway with no chart outline
const RUNWAY_GAP = 2; // between the centre lines of parallel strips

/** A published length - "1,319m/4,329ft" - in feet, or 0 when unreadable. */
function publishedFt(runway) {
  const text = String(runway?.length || "");
  const feet = /([\d,]+(?:\.\d+)?)\s*ft/i.exec(text);
  if (feet) return Number(feet[1].replace(/,/g, ""));
  const metres = /([\d,]+(?:\.\d+)?)\s*m/i.exec(text);
  if (metres) return Number(metres[1].replace(/,/g, "")) * 3.28084;
  return 0;
}

/**
 * One airport's runways as strips in world units: heading, length, and how
 * far to the side of the field reference each one sits.
 */
function runwayStrips(airport) {
  const rows = [];
  for (const runway of airport.runways || []) {
    const end = String(runway.runway || "").split("/")[0].trim();
    const number = Number.parseInt(end, 10);
    const feet = publishedFt(runway);
    if (!Number.isFinite(number) || !(feet > 0)) continue;
    // The charts measure this runway's own centre and heading; the field
    // reference is a symbol position, not a runway, and Tokyo's 02/20 is most
    // of a mile off it.
    const charted =
      Number.isFinite(runway.x) &&
      Number.isFinite(runway.y) &&
      Number.isFinite(runway.heading);
    // The strip is the chart's own pavement: the outline sets its length and
    // width where the chart measured them, so the strip sits on the drawn
    // outline instead of on the rounder published figures.
    const measuredFt = charted && Number(runway.lengthFt) > 0 ? Number(runway.lengthFt) : feet;
    const widthFt = charted ? Number(runway.widthFt) : 0;
    rows.push({
      heading: charted ? runway.heading : (number % 36) * 10,
      // Feet to studs to world units - the frame the map draws in.
      length: measuredFt / FT_PER_STUD / 100,
      width: widthFt > 0 ? widthFt / FT_PER_STUD / 100 : RUNWAY_WIDTH,
      // Both thresholds, because a runway is named twice: the two numbers are
      // painted on the pavement at the ends they belong to.
      ends: String(runway.runway || "")
        .split("/")
        .map((part) => part.trim())
        .slice(0, 2),
      x: (charted ? runway.x : airport.x) / 100,
      y: (charted ? runway.y : airport.y) / 100,
      charted,
    });
  }
  // Parallel strips are only fanned out when the charts have not placed them.
  for (const row of rows) {
    if (row.charted) {
      row.side = 0;
      continue;
    }
    const twins = rows.filter((other) => !other.charted && other.heading === row.heading);
    row.side = (twins.indexOf(row) - (twins.length - 1) / 2) * RUNWAY_GAP;
  }
  return rows;
}

function paintAirports() {
  if (!refs.body_apt) return;
  const airports = (data.meta?.airports || []).filter(
    (airport) => Number.isFinite(airport.x) && Number.isFinite(airport.y)
  );
  refs.body_apt.innerHTML = airports
    .map((airport) => {
      const x = airport.x / 100;
      const y = airport.y / 100;
      const strips = runwayStrips(airport);
      // A field whose entry names no usable runway stays the dot it was.
      // A runway is a hollow outline, not a filled bar: white pavement edge on
      // a black casing, so it reads on the light map and the dark one alike.
      // The designator is painted on the strip at each end, the way it is on
      // the pavement - and only when the window is close enough to see it.
      const box = (cls, strip) =>
        `<rect class="${cls}" x="${(-strip.length / 2).toFixed(3)}" ` +
        `y="${(strip.side - strip.width / 2).toFixed(3)}" ` +
        `width="${strip.length.toFixed(3)}" height="${strip.width.toFixed(3)}"/>`;
      const number = (strip, label, sign, turn) => {
        if (!label) return "";
        const at = (sign * strip.length * 0.3).toFixed(3);
        const y0 = strip.side.toFixed(3);
        return (
          `<text class="efb-rwy-no" x="${at}" y="${y0}" ` +
          `font-size="${(strip.width * 0.62).toFixed(3)}" ` +
          `transform="rotate(${turn} ${at} ${y0})">${esc(label)}</text>`
        );
      };
      const shape = strips.length
        ? strips
            .map(
              (strip) =>
                `<g class="efb-rwy" transform="translate(${strip.x.toFixed(2)} ${strip.y.toFixed(2)}) ` +
                `rotate(${(strip.heading - 90).toFixed(0)})">` +
                box("efb-rwy-edge", strip) +
                box("efb-rwy-line", strip) +
                // ends[0] names the direction the strip is drawn in, so its
                // threshold is the near end (-x) and its digits read for a
                // pilot arriving from there. ends[1] is the far one, read the
                // other way round.
                number(strip, strip.ends[0], -1, 90) +
                number(strip, strip.ends[1], 1, -90) +
                "</g>"
            )
            .join("")
        : `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1"/>`;
      return (
        `<g class="efb-apt" data-map-airport="${esc(String(airport.icao))}">${shape}` +
        `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" dy="-1.15em">${esc(airport.icao)}</text></g>`
      );
    })
    .join("");
}

/**
 * The airport ground charts: runways, taxiways, the apron and the stands, in
 * amber over the map. They are already in world coordinates, so there is no
 * fitting to do - the chart goes where the airport is - and they are fetched
 * only for the fields in the window once the window is close enough to read.
 */
/** The drawn extent of one ground chart, in the world units the map paints in. */
function chartBox(group) {
  try {
    const box = group.getBBox();
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) return null;
    if (!(box.width > 0) || !(box.height > 0)) return null;
    return { x0: box.x, y0: box.y, x1: box.x + box.width, y1: box.y + box.height };
  } catch {
    return null;
  }
}

function syncGround() {
  if (!MAP_GROUND_CHARTS || !refs.ground) return;
  const near = mapView.span <= MAP_GROUND_SPAN;
  const wanted = new Set();
  if (near) {
    // Use the view rectangle, not a radius around the field reference: the
    // apron can be many world units from the reference point, so a radius
    // shrinks below that gap as the pilot zooms and took the chart away.
    const rect = refs.map.getBoundingClientRect();
    const width = Math.max(rect.width, 1);
    const height = Math.max(rect.height, 1);
    const spanY = (mapView.span * height) / width;
    const pad = Math.max(mapView.span * 0.04, 0.5);
    const x0 = mapView.cx - mapView.span / 2 - pad;
    const x1 = mapView.cx + mapView.span / 2 + pad;
    const y0 = mapView.cy - spanY / 2 - pad;
    const y1 = mapView.cy + spanY / 2 + pad;
    for (const airport of data.meta?.airports || []) {
      if (!Number.isFinite(airport.x) || !Number.isFinite(airport.y)) continue;
      const icao = airport.icao;
      const chart = mapView.charts.get(icao);
      if (chart) {
        const box = mapView.chartBoxes.get(icao);
        if (box) {
          if (box.x1 < x0 || box.x0 > x1 || box.y1 < y0 || box.y0 > y1) continue;
        } else {
          const x = airport.x / 100;
          const y = airport.y / 100;
          if (
            Math.abs(x - mapView.cx) > mapView.span / 2 + MAP_GROUND_REACH ||
            Math.abs(y - mapView.cy) > spanY / 2 + MAP_GROUND_REACH
          ) {
            continue;
          }
        }
        wanted.add(icao);
        if (chart.parentNode !== refs.ground) refs.ground.append(chart);
        if (!box) {
          const measured = chartBox(chart);
          if (measured) mapView.chartBoxes.set(icao, measured);
        }
        continue;
      }
      if (mapView.charts.has(icao)) continue; // already loading
      const x = airport.x / 100;
      const y = airport.y / 100;
      if (
        Math.abs(x - mapView.cx) > mapView.span / 2 + MAP_GROUND_REACH ||
        Math.abs(y - mapView.cy) > spanY / 2 + MAP_GROUND_REACH
      ) {
        continue;
      }
      wanted.add(icao);
      loadGround(icao);
    }
  }
  // Anything the window has left behind is put away, so a long flight does not
  // keep every apron it ever crossed in the document.
  for (const [icao, chart] of mapView.charts) {
    if (!chart) continue;
    if (wanted.has(icao)) continue;
    if (chart.parentNode) chart.remove();
  }
}

async function loadGround(icao) {
  if (!MAP_GROUND_CHARTS) return;
  mapView.charts.set(icao, null); // claim the slot: one request an airport
  try {
    const response = await fetch(`/map/${encodeURIComponent(icao)}/ground.svg?v=2`);
    if (!response.ok) return;
    const group = groundChart(icao, await response.text());
    if (!group) return;
    mapView.charts.set(icao, group);
    if (refs.ground) {
      refs.ground.append(group);
      const box = chartBox(group);
      if (box) mapView.chartBoxes.set(icao, box);
    }
    syncGround();
  } catch {
    /* an airfield without a chart stays a dot on the map */
  }
}

/**
 * One ground chart, reduced to its geometry and tagged by what each layer is.
 * The chart files name their layers ("Taxiway Lines", "Runways / Buildings"),
 * and the map colours by that name rather than by the chart's own styling, so
 * the taxiway centrelines come out amber and the runways a quieter grey.
 */
function groundChart(icao, text) {
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const root = doc.documentElement;
  // A chart that will not parse must leave the airport as it was, not put the
  // parser's own error node on the map.
  if (!root || root.localName === "parsererror" || root.querySelector("parsererror")) return null;
  for (const child of [...root.children]) {
    const tag = child.localName;
    if (tag === "g" || tag === "path" || tag === "circle" || tag === "polygon" || tag === "polyline") continue;
    child.remove();
  }
  for (const group of root.querySelectorAll("g")) {
    const label = String(group.getAttribute("inkscape:label") || "").toLowerCase();
    if (label.includes("taxiway line")) group.classList.add("is-centreline");
    else if (label.includes("runway") || label.includes("building")) group.classList.add("is-structure");
    else if (label.includes("taxiway") || label.includes("ramp") || label.includes("apron")) group.classList.add("is-apron");
  }
  // Build the group in the SVG namespace before giving it children. A plain
  // HTML `g` parses the chart's paths as HTML, and the SVG map does not draw
  // them: the whole ground chart stayed invisible at every airport.
  const node = document.createElementNS("http://www.w3.org/2000/svg", "g");
  node.setAttribute("class", "efb-apt-ground");
  node.dataset.icao = icao;
  node.innerHTML = root.innerHTML;
  return node;
}

/**
 * The route as map geometry: one purple line through every point the plan
 * names, and a named point for each fix. The airports at each end are drawn by
 * the airport layer, so the line starts and ends on their dots.
 */
function routeLayer(path, filed, geometry = null) {
  if (!path || path.length < 2) return "";
  if (geometry) {
    const lines = (geometry.lines || [])
      .filter((line) => line && line.length > 1)
      .map((line) => {
        const points = line.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(" ");
        return `<polyline class="efb-route-ink" points="${points}"/>`;
      })
      .join("");
    const markers = (geometry.markers || [])
      .map((point) => routeFixMarker(point, point.id, 1))
      .join("");
    return (
      `<g class="efb-route-line${filed ? " is-filed" : " is-draft"} is-${geometry.mode}">` +
      lines + markers +
      `<g class="efb-route-chevrons"></g></g>`
    );
  }
  const points = path
    .map((point) => `${(point.x / 100).toFixed(1)},${(point.y / 100).toFixed(1)}`)
    .join(" ");
  const aerodromes = new Set((data.meta?.airports || []).map((airport) => airport.icao));
  const nodes = path
    .filter((point) => !aerodromes.has(point.id) && point.kind !== "airport")
    .map((point) => routeFixMarker(point, point.label || point.id, 100))
    .join("");
  return (
    `<g class="efb-route-line${filed ? " is-filed" : " is-draft"}">` +
    `<polyline class="efb-route-ink" points="${points}"/>${nodes}</g>`
  );
}

function planEndpoints(me) {
  const plan = me?.plan || {};
  return {
    dep: String(plan.departing || "").toUpperCase(),
    arr: String(plan.arriving || "").toUpperCase(),
  };
}

function atisLines(atis) {
  const text = atis?.content || atis?.text || "";
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function weatherValue(weather, key, fallback = "\u2014") {
  const value = weather?.[key];
  return value === null || value === undefined || value === "" ? fallback : value;
}

/** The pressure setting as the ATIS gave it: QNH in hPa, or altimeter in inHg. */
function pressureReading(weather) {
  const kind = String(weather?.pressureKind || "").toLowerCase();
  if (kind === "altimeter" && weather?.altimeterInHg !== null && weather?.altimeterInHg !== undefined) {
    return { label: "ALTIMETER", value: `${Number(weather.altimeterInHg).toFixed(2)} inHg` };
  }
  if (weather?.qnh !== null && weather?.qnh !== undefined && weather?.qnh !== "") {
    return { label: "QNH", value: `Q${Math.round(Number(weather.qnh))} hPa` };
  }
  return { label: "QNH", value: "\u2014" };
}

// The weather as one drawing: outlines, one stroke weight, currentColor, so the
// card's ink decides the colour and the same icon is right in night and day.
// Nothing is fetched - a card with an image in it is a card that waits.
const WX_ICONS = {
  clear:
    '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  rain:
    '<path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24"/><path d="M8 15v5M12 17v5M16 15v5"/>',
  storm:
    '<path d="M6 16.33A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 .5 8.97"/><path d="m13 12-3 5h4l-3 5"/>',
  snow:
    '<path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24"/><path d="M8 16h.01M8 20h.01M12 18h.01M12 22h.01M16 16h.01M16 20h.01"/>',
  fog: '<path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24"/><path d="M16 17H7M17 21H9"/>',
  unknown:
    '<circle cx="12" cy="12" r="8.5" stroke-dasharray="2.5 3"/><path d="M9.5 12h5"/>',
};

function wxIcon(icon) {
  const body = WX_ICONS[icon] || WX_ICONS.unknown;
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
}

function wxNowHtml(weather) {
  const condition = String(weather?.condition || "").trim();
  const icon = String(weather?.icon || "unknown");
  const sky = String(weather?.sky || "");
  const cloud = String(weather?.cloudText || "");
  // The sky is the heading only when the weather has taken it over: "Rain"
  // under an overcast reads its detail from the sky, "Overcast" from the cloud
  // group itself.
  const detail = condition && sky && sky !== condition ? sky : cloud;

  const tempC = weather?.temperatureC;
  const dewC = weather?.dewpointC;
  const temp = tempC === null || tempC === undefined ? "\u2014" : `${Math.round(Number(tempC))}`;
  const dew = dewC === null || dewC === undefined ? "\u2014" : `${Math.round(Number(dewC))}\u00b0`;

  return `
    <div class="efb-wx-hero">
      <span class="efb-wx-glyph is-${esc(icon)}">${wxIcon(icon)}</span>
      <div class="efb-wx-hero-main">
        <b>${condition ? esc(condition) : "Not reported"}</b>
        ${detail ? `<span>${esc(detail)}</span>` : ""}
      </div>
      <div class="efb-wx-temp">
        <b>${esc(temp)}<i>\u00b0C</i></b>
        <span>Dew ${esc(dew)}</span>
      </div>
    </div>`;
}

/**
 * The wind as the box reads it: degrees and knots, as the broadcast says them.
 *
 * The card used to carry a strip of its own for this - an arrow, the same
 * numbers, and the compass point they came from - above a box that answered a
 * different question about the wind. Both are one box now: the numbers where
 * the other numbers are, and the band they put the wind in beneath them.
 */
function windReading(weather) {
  const dir = weather?.windDirection;
  const kt = weather?.windKt;
  const gust = Number(weather?.gustKt) || 0;
  const speed = kt === null || kt === undefined || kt === "" ? NaN : Number(kt);
  const from = dir === null || dir === undefined ? NaN : Number(dir);
  // A broadcast with no wind group is not a calm field: one is an observation
  // of nothing, the other an observation of zero, and the box says which.
  if (!Number.isFinite(from) && !Number.isFinite(speed)) return "\u2014";
  if (!(speed > 0)) return "CALM";
  const bearing = Number.isFinite(from) ? `${String(Math.round(from)).padStart(3, "0")}\u00b0 / ` : "";
  return `${bearing}${kt} KT${gust ? ` G${gust}` : ""}`;
}

// Which ATIS is being read out, so its button can say STOP and every other
// card can say LISTEN. It is module state rather than card state because the
// cards are rebuilt from scratch whenever a new broadcast arrives.
let speakingIcao = "";

function syncListenButtons() {
  if (!refs?.body) return;
  for (const button of refs.body.querySelectorAll("[data-atis-listen]")) {
    const on = Boolean(speakingIcao) && button.dataset.atisListen === speakingIcao;
    button.textContent = on ? "STOP" : "LISTEN";
    button.dataset.speaking = on ? "1" : "0";
    button.classList.toggle("is-on", on);
    button.setAttribute("aria-pressed", String(on));
  }
}

function atisCardHtml(role, icao, atis) {
  const weather = atis?.weather || null;
  const forecast = Boolean(weather?.forecast);
  // The trend is the future half of the broadcast. It is shown as its own
  // block, because a forecast wind read as a current wind is worse than no
  // wind at all.
  const trend = String(weather?.trend || "");
  // Null is "nothing broken or overcast", not zero feet: Number(null) is 0,
  // which would flag every clear-sky ATIS as a low ceiling.
  const visibilityM = weather?.visibilityM;
  const cloudBase = weather?.cloudBaseFt;
  // The two numbers checked before briefing an approach.
  const caution =
    cloudBase !== null && cloudBase !== undefined && Number(cloudBase) < 1000
      ? "Low ceiling"
      : visibilityM !== null && visibilityM !== undefined && Number(visibilityM) < 5000
        ? "Low visibility"
        : "";
  const lines = atisLines(atis)
    .map((line) => `<p>${esc(line)}</p>`)
    .join("") || `<p>No text</p>`;
  const roleLabel = role === "WX" ? "Weather" : role === "NEAR" ? "Near" : role;
  const pressure = pressureReading(weather);
  return `
    <div class="efb-wx-card">
      <div class="efb-wx-head">
        <b>${esc(roleLabel)} ${esc(icao)}</b>
      </div>
      ${wxNowHtml(weather)}
      <div class="efb-wx-grid">
        <div class="efb-cell"><span>Visibility</span><b>${esc(weatherValue(weather, "visibility"))}</b></div>
        <div class="efb-cell"><span>Cloud</span><b>${esc(weatherValue(weather, "cloudText"))}</b></div>
        <div class="efb-cell"><span>${esc(pressure.label)}</span><b>${esc(pressure.value)}</b></div>
        <div class="efb-cell"><span>Wind</span><b>${esc(windReading(weather))}</b><i>${esc(windVerdict(weather))}</i></div>
      </div>
      <div class="efb-wx-now">
        <span>ATIS ${esc(atis?.letter || "?")}${forecast ? " \u00b7 trend" : ""}</span>
        ${caution ? `<em>${caution}</em>` : ""}
        <button class="efb-wx-listen" type="button" data-atis-listen="${esc(icao)}" data-speaking="0"
          aria-pressed="false" aria-label="Listen to the ${esc(icao)} ATIS">LISTEN</button>
      </div>
      <div class="efb-wx-text">${lines}</div>
      ${
        trend
          ? `<div class="efb-wx-trend"><b>Forecast</b> ${esc(trend)}</div>`
          : forecast
            ? `<div class="efb-wx-trend"><b>Forecast</b> the ATIS carries a trend; it is not one of the groups above.</div>`
            : ""
      }
    </div>`;
}

/**
 * What the wind means, not just what it reads.
 *
 * The hero above the grid already carries the degrees and the knots, so the
 * grid answers the question a crew asks of them: is this a wind that changes
 * the takeoff or the approach? The bands are the spoken ones, and a spread of
 * ten knots or more is called out, because the gusts are the part of a light
 * wind that still bites.
 */
function windVerdict(weather) {
  const kt = weather?.windKt;
  if (kt === null || kt === undefined || !Number.isFinite(Number(kt))) return "Not reported";
  const speed = Number(kt);
  const gust = Number(weather?.gustKt) || 0;
  const name =
    speed < 1
      ? "Calm"
      : speed <= 10
        ? "Light"
        : speed <= 19
          ? "Moderate"
          : speed <= 29
            ? "Fresh"
            : speed <= 38
              ? "Strong"
              : "Gale";
  return gust >= speed + 10 ? `${name} \u00b7 gusting` : name;
}

/**
 * A row or column of airports that can be pushed along.
 *
 * The fields outnumber the tablet, so most of the strip sits off the edge. A
 * trackpad swipes it, but a wheel is vertical and a mouse has no swipe at all:
 * the wheel is mapped onto the strip, and the strip itself can be grabbed and
 * dragged. The charts page needs the same hand on its library column, which is
 * taller than the panel rather than wider, so the axis is the caller's.
 */
function flickStrip(strip, axis = "x", onShow = ".efb-chip.is-on, .efb-chip-pair.is-on") {
  if (!strip) return;
  const across = axis !== "y";
  const offset = () => (across ? strip.scrollLeft : strip.scrollTop);
  const extent = () => (across ? strip.scrollWidth : strip.scrollHeight);
  const windowSize = () => (across ? strip.clientWidth : strip.clientHeight);
  const moveTo = (value) => {
    if (across) strip.scrollLeft = value;
    else strip.scrollTop = value;
  };
  const maxOffset = () => Math.max(0, extent() - windowSize());
  const clampTo = (value) => Math.max(0, Math.min(maxOffset(), value));
  // Honey glide: the wheel and a flick set a target, and this loop closes the
  // gap a little each frame, so the strip glides and settles instead of
  // jumping. A drag moves the strip directly under the hand.
  const DAMP = 11;
  const MAX_SPEED = 3600;
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let pos = 0;
  let target = 0;
  let raf = 0;
  let lastAt = 0;
  const stopGlide = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };
  const step = (now) => {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastAt) / 1000));
    lastAt = now;
    let move = (target - pos) * (1 - Math.exp(-DAMP * dt));
    const cap = MAX_SPEED * dt;
    if (Math.abs(move) > cap) move = Math.sign(move) * cap;
    pos += move;
    if (Math.abs(target - pos) < 0.3) {
      pos = target;
      moveTo(pos);
      raf = 0;
      return;
    }
    moveTo(pos);
    raf = requestAnimationFrame(step);
  };
  const glideTo = (value) => {
    target = clampTo(value);
    if (reduceMotion.matches) {
      stopGlide();
      moveTo(target);
      return;
    }
    if (!raf) {
      pos = offset();
      lastAt = performance.now();
      raf = requestAnimationFrame(step);
    }
  };
  let drag = null;
  let dragged = false;

  strip.addEventListener("pointerdown", (event) => {
    // Touch already scrolls the strip natively; fighting it would only make the
    // strip slower under a finger.
    if (event.pointerType === "touch" || event.button !== 0) return;
    stopGlide();
    drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      at: offset(),
      last: offset(),
      lastT: performance.now(),
      vel: 0,
    };
    dragged = false;
    strip.classList.add("is-dragging");
    // Capture is deliberately not taken on the press. A captured pointer
    // retargets the click that follows to the strip itself, so the chip
    // under the mouse never received it and could not be selected. It is
    // taken below, once the press has actually become a drag.
  });

  strip.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const travel = across ? event.clientX - drag.x : event.clientY - drag.y;
    // A press that wobbles by a pixel is still a press on the chip under it.
    if (Math.abs(travel) > 3) {
      if (!dragged) {
        try {
          // Without capture a fast drag is lost at the first event outside
          // the strip, which is where the strip is being dragged to.
          strip.setPointerCapture(event.pointerId);
        } catch {
          /* no capture: the drag still works, it stops at the strip's edge */
        }
      }
      dragged = true;
    }
    const value = clampTo(drag.at - travel);
    const now = performance.now();
    const dt = Math.max(1, now - drag.lastT);
    drag.vel = 0.7 * drag.vel + 0.3 * ((value - drag.last) / dt) * 1000;
    drag.last = value;
    drag.lastT = now;
    moveTo(value);
  });

  const stop = (event) => {
    if (!drag) return;
    const id = drag.id;
    const vel = drag.vel;
    const flicked = dragged && event?.type === "pointerup" && Math.abs(vel) > 40;
    drag = null;
    strip.classList.remove("is-dragging");
    try {
      strip.releasePointerCapture(id);
    } catch {
      /* the browser already released it */
    }
    if (event?.pointerId === id && dragged) event.preventDefault();
    // A flick keeps drifting a little, then settles, the same honey pause.
    if (flicked) glideTo(offset() + vel * 0.24);
  };
  strip.addEventListener("pointerup", stop);
  strip.addEventListener("pointercancel", stop);

  // A drag ends on top of a chip; that chip must not also be picked.
  strip.addEventListener(
    "click",
    (event) => {
      if (!dragged) return;
      dragged = false;
      event.stopPropagation();
      event.preventDefault();
    },
    true
  );

  // A wheel over the strip scrolls the strip: it is the only scrolling there.
  strip.addEventListener(
    "wheel",
    (event) => {
      if (across && Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (extent() <= windowSize()) return;
      event.preventDefault();
      let delta = event.deltaY || event.deltaX;
      if (event.deltaMode === 1) delta *= 32;
      else if (event.deltaMode === 2) delta *= windowSize();
      const base = raf ? target : offset();
      glideTo(base + delta);
    },
    { passive: false }
  );

  // The field on show is the one the strip opens on, however far along it is.
  // Scroll the strip itself, never the page around it: scrollIntoView also
  // moves every ancestor, which jumped the whole chart page to the button.
  const shown = onShow ? strip.querySelector(onShow) : null;
  if (shown) {
    const box = strip.getBoundingClientRect();
    const item = shown.getBoundingClientRect();
    if (across) {
      if (item.left < box.left) moveTo(offset() - (box.left - item.left));
      else if (item.right > box.right) moveTo(offset() + (item.right - box.right));
    } else {
      if (item.top < box.top) moveTo(offset() - (box.top - item.top));
      else if (item.bottom > box.bottom) moveTo(offset() + (item.bottom - box.bottom));
    }
  }
}

/**
 * The four live cells under the weather cards: the aircraft's wind, the field
 * it is nearest, the filed level and the route. They are written into the
 * existing cells on every poll, so they follow the tick without rebuilding the
 * cards or moving the page.
 */
function updateWxGrid(me, dep, arr) {
  if (!refs?.body) return;
  const values = {
    wind: me?.wind || "\u2014",
    nearest: me?.nearest?.icao
      ? `${me.nearest.icao} ${num(me.nearest.distanceNm, 1)} NM`
      : "\u2014",
    level: me?.plan?.flightlevel || "\u2014",
    route: `${dep || "----"} \u2192 ${arr || "----"}`,
  };
  for (const [name, text] of Object.entries(values)) {
    const node = refs.body.querySelector(`.efb-wx > .efb-wx-grid [data-wx-cell="${name}"]`);
    if (node) node.textContent = text;
  }
}

/**
 * Whether the filed flight is finished and standing at its destination.
 *
 * The plan strip latches ARRIVED from its own progress line. The weather page
 * also reads the live aircraft, because a route walked slightly off its last
 * point could leave a few tenths of a mile on the strip after the wheels are
 * already down at the filed field. A local circuit has the same field at both
 * ends, so it waits for the strip's latch instead of the ground alone.
 */
function wxArrived(me, dep, arr) {
  if (planArrived(context())) return true;
  if (!me?.ground || !dep || !arr || dep === arr) return false;
  if (String(Draft.rules || "").toUpperCase() === "VFR") return false;
  if ((Number(me.gs) || 0) >= 40) return false;
  const near = String(me.nearest?.icao || "").toUpperCase();
  if (near !== arr) return false;
  const remaining = Number(me.route?.remainingNm);
  return !Number.isFinite(remaining) || remaining <= 1;
}

// The weather strip's own order: the fields pilots use most come first, in
// this order, and every other field follows A-Z. It is separate from the plan
// sheet's airport order because the weather strip is a briefing list, not a
// route picker.
const WX_AIRPORT_ORDER = [
  "IRFD", "ITKO", "IPPH", "IBTH", "IMLR", "IGAR", "IKFL", "ILAR", "IZOL", "ISAU", "IIAB",
];
const WX_AIRPORT_RANK = new Map(WX_AIRPORT_ORDER.map((icao, index) => [icao, index]));

function weatherAirportOrder(a, b) {
  const rankA = WX_AIRPORT_RANK.has(a) ? WX_AIRPORT_RANK.get(a) : Infinity;
  const rankB = WX_AIRPORT_RANK.has(b) ? WX_AIRPORT_RANK.get(b) : Infinity;
  if (rankA !== rankB) return rankA - rankB;
  return String(a).localeCompare(String(b));
}

// Whether the last weather render was in the arrived layout. The old pinned
// route pair is dropped once, when the flight arrives; after that the pilot
// can pick any field, the old destination included.
let wxArrivedSeen = false;

function renderWx(me) {
  const all = data.tick?.atis || {};
  // Most-used fields first, so the ones a pilot is likely to brief are a
  // short push along the strip rather than six scrolls away.
  const icaos = Object.keys(all).sort(weatherAirportOrder);
  if (!icaos.length) {
    if (refs.wxKey !== "none") {
      refs.wxKey = "none";
      refs.body.innerHTML = `<div class="efb-empty">No ATIS on the feed</div>`;
    }
    return;
  }

  const { dep, arr } = planEndpoints(me);
  const nearest = me?.nearest?.icao && all[me.nearest.icao] ? me.nearest.icao : "";
  // While a filed plan is active its two airports lead the weather page,
  // departure first and arrival second. Once the flight has arrived they are
  // removed and the page shows the nearest field alone.
  const arrived = wxArrived(me, dep, arr);
  const justArrived = arrived && !wxArrivedSeen;
  wxArrivedSeen = arrived;
  const endpoints = [];
  if (!arrived) {
    for (const [role, icao] of [["DEP", dep], ["ARR", arr]]) {
      if (icao && all[icao] && !endpoints.some((item) => item.icao === icao)) {
        endpoints.push({ role, icao });
      }
    }
  }
  let selected = Tablet.wx;
  if (!selected || !all[selected]) {
    selected = endpoints[0]?.icao || nearest || icaos[0];
  }
  // Drop the stale pinned pair once at arrival, then keep the pilot's choice.
  if (justArrived && (selected === dep || selected === arr)) {
    selected = nearest || icaos[0];
  }
  Tablet.wx = selected;

  // The route pair is one view: both airports are on the page together. Any
  // other chip replaces that pair with one airport, and the nearest chip
  // replaces it the same way. There are never three cards at once.
  const routeSelected =
    !arrived && endpoints.length > 0 && endpoints.some((item) => item.icao === selected);
  const cards = [];
  if (routeSelected) {
    cards.push(...endpoints);
  } else if (all[selected]) {
    cards.push({ role: selected === nearest ? "NEAR" : "WX", icao: selected });
  }

  // Only the parts that build the cards and chips belong in the cache key.
  // The live cells below are updated on every tick without rebuilding the page,
  // so a moving nearest distance does not reset scroll or the chip strip.
  const key = [
    icaos.join(","),
    cards
      .map((card) => `${card.role}:${card.icao}:${JSON.stringify(all[card.icao] || {})}`)
      .join("|"),
    endpoints.map((endpoint) => `${endpoint.role}:${endpoint.icao}`).join("|"),
    routeSelected ? "pair" : "single",
    selected,
    nearest,
    arrived ? "arrived" : "active",
  ].join("|");
  if (key === refs.wxKey) {
    updateWxGrid(me, dep, arr);
    return;
  }
  refs.wxKey = key;

  const covered = new Set();
  const chips = [];
  if (endpoints.length >= 2) {
    const depEnd = endpoints.find((item) => item.role === "DEP") || endpoints[0];
    const arrEnd =
      endpoints.find((item) => item.role === "ARR") ||
      endpoints.find((item) => item.icao !== depEnd.icao);
    chips.push({ pair: true, parts: [depEnd, arrEnd], on: routeSelected });
    covered.add(depEnd.icao);
    covered.add(arrEnd.icao);
  } else {
    for (const endpoint of endpoints) {
      chips.push({
        label: `${endpoint.role} ${endpoint.icao}`,
        icao: endpoint.icao,
        on: !routeSelected && selected === endpoint.icao,
      });
      covered.add(endpoint.icao);
    }
  }
  if (nearest && !covered.has(nearest)) {
    chips.push({ label: `NEAR ${nearest}`, icao: nearest, on: !routeSelected && selected === nearest });
    covered.add(nearest);
  }
  for (const icao of icaos) {
    if (covered.has(icao)) continue;
    chips.push({ label: icao, icao, on: !routeSelected && selected === icao });
    covered.add(icao);
  }
  const picker = chips
    .map((chip) => {
      if (chip.pair) {
        const [depEnd, arrEnd] = chip.parts;
        return (
          `<div class="efb-chip-pair${chip.on ? " is-on" : ""}" role="group" aria-label="Route airports">` +
          `<button class="efb-chip-pair-part" type="button" data-icao="${esc(depEnd.icao)}">${esc(depEnd.role)} ${esc(depEnd.icao)}</button>` +
          `<span class="efb-chip-pair-sep" aria-hidden="true">|</span>` +
          `<button class="efb-chip-pair-part" type="button" data-icao="${esc(arrEnd.icao)}">${esc(arrEnd.role)} ${esc(arrEnd.icao)}</button>` +
          `</div>`
        );
      }
      return `<button class="efb-chip${chip.on ? " is-on" : ""}" type="button" data-icao="${esc(chip.icao)}">${esc(chip.label)}</button>`;
    })
    .join("");

  // Keep the airport strip where the pilot left it when a chip is picked.
  const oldChips = refs.body.querySelector(".efb-chips");
  const keepChips = oldChips ? oldChips.scrollLeft : null;
  refs.body.innerHTML = `
    <div class="efb-wx">
      <div class="efb-chips">${picker}</div>
      <div class="efb-wx-board">
        ${cards.map((card) => atisCardHtml(card.role, card.icao, all[card.icao])).join("")}
      </div>
      <div class="efb-wx-grid">
        <div class="efb-cell"><span>Aircraft wind</span><b data-wx-cell="wind"></b></div>
        <div class="efb-cell"><span>Nearest</span><b data-wx-cell="nearest"></b></div>
        <div class="efb-cell"><span>Level</span><b data-wx-cell="level"></b></div>
        <div class="efb-cell"><span>Route</span><b data-wx-cell="route"></b></div>
      </div>
    </div>`;
  updateWxGrid(me, dep, arr);
  const chipsEl = refs.body.querySelector(".efb-chips");
  flickStrip(chipsEl, "x", keepChips === null ? undefined : null);
  if (keepChips !== null) chipsEl.scrollLeft = keepChips;
  refs.body.querySelectorAll(".efb-chips [data-icao]").forEach((button) => {
    button.addEventListener("click", () => {
      Tablet.wx = button.dataset.icao;
      write("fp24.efb.wx", Tablet.wx);
      refs.wxKey = "";
      renderWx(own());
      syncTitle();
    });
  });
  // One read-out per card, as a controller would say it: the letter by its NATO
  // word, the groups in the order they matter, and a squelch around it.
  refs.body.querySelectorAll("[data-atis-listen]").forEach((button) => {
    button.addEventListener("click", () => {
      const icao = button.dataset.atisListen;
      if (button.dataset.speaking === "1") {
        stopAtis();
        return;
      }
      const atis = all[icao];
      if (!atis) return;
      const place =
        (data.meta?.airports || []).find((airport) => airport.icao === icao)?.name || "";
      speakingIcao = icao;
      syncListenButtons();
      listenAtis(atis, {
        place,
        onChange: (state) => {
          speakingIcao = state === "speaking" ? icao : "";
          syncListenButtons();
        },
      });
    });
  });
  // A card rebuilt while its ATIS is still being read keeps its STOP: the
  // broadcast is a fact about the field, not about the button that started it.
  syncListenButtons();
}
