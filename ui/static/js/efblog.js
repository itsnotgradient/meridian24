// The flight bag's records page: the flights a pilot has finished, as an album.
//
// Not a logbook of every minute flown - an album of flights. An entry appears
// only when the aircraft has left a field, come back down at one, and stopped
// there, and that decision is made on the server (engine/flights.py), where the
// phase tracker and the field table already live. This page is only the shelf:
// it reads what was written, counts it, and draws one strip per flight.
//
// Each strip is the filed plan, at full width: the airline's banner on its
// plate, the callsign the controller read, the route, the numbers that made the
// flight memorable, and the trail the aircraft actually flew behind them - the
// same map the opened sheet scrubs, drawn small and faded into the strip's own
// sky. A thin chevron on the right says the strip opens.
//
// Above the album it keeps the running total: how many flights, the hours they
// came to, the miles, the operators flown and the mean sink rate - the numbers
// a pilot writes on the first page of a logbook, each read off the same entries
// the strips are drawn from - and beneath them the operators by name, with the
// legs flown for each.

import { api, asset, el, num } from "./util.js?v=21";
import { MAP_FIT_TRANSFORM, WORLD } from "./mapframe.js?v=2";
import { airlineFor } from "./airlines.js?v=7";
import { brandFor } from "./airlinebrand.js?v=7";
import { loadPhotos, photoCredit, photoStamp, pickPhoto } from "./aircraftphotos.js?v=10";

// A flight is written on the tick itself. The engine pushes that change down a
// stream, so the page reads the album at once and redraws the new strip with
// its own entrance; this slow beat is only the fallback for a lost stream.
const REFRESH_MS = 20000;

// What the album says when there is nothing in it to read.
const EMPTY_TEXT =
  "No flights yet. A flight is logged when you take off from a field and land " +
  "at one - the filed destination, or a full stop at a gate.";
const NO_MATCH_TEXT =
  "No flight here matches that. The search reads callsigns, airlines, pilots, " +
  "fields, aeroplanes and dates; Clear puts the whole album back.";

// Where a landing stops being gentle. The deck's own colours carry the rest.
const SMOOTH_FPM = 200;
const FIRM_FPM = 400;
const HARD_FPM = 600;
// The route estimate adds the line-up a straight line forgets: no aeroplane
// arrives over the threshold without turning onto the centreline.
const ROUTE_LINEUP_NM = 4;

/** How hard the wheels met the runway, in the deck's four bands. */
function landingBand(rate) {
  const value = Number(rate);
  if (!Number.isFinite(value)) return "unknown";
  const feet = Math.abs(value);
  if (feet < SMOOTH_FPM) return "smooth";
  if (feet < FIRM_FPM) return "even";
  if (feet < HARD_FPM) return "firm";
  return "hard";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const SVG = "http://www.w3.org/2000/svg";
// The opened sheet's map is a square: a flight is a shape, not a strip, and a
// wide, short window left the route squeezed into a third of the card. It is
// drawn in this box and scaled by the browser, so it is the same picture on a
// phone and on the tablet.
const MAP_W = 340;
const MAP_H = 340;
// The smallest stretch of world the sheet shows: a two-mile hop still asks for
// the ground around it, not a close-up of empty field.
const MAP_MIN_NM = 8;
// The sheet's chart is the map page's chart at a smaller size: the same world,
// the same window onto it, and the same limits on how far a hand may pull it.
// The sheet is a flight summary, not an aerodrome chart: the floor stops where
// a runway still fits the window, instead of inside its own digits.
const MAP_MIN_SPAN = 20; // about 0.6 NM across
const MAP_MAX_SPAN = 1500; // the whole world, with sea around it
const MAP_BUTTON_ZOOM = 1.75;
const MAP_WHEEL_RATE = 0.0034;
const MAP_PAN_GAIN = 1.9;
const MAP_GROUND_SPAN = 95; // under about 3 NM the designators are painted
const MAP_BARS = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200];
// The frame the coast and the airspace are drawn in: hundredths of a feed stud,
// the same units the map page works in.
const MAP_NM = 3307.14286 / 100;
// Altitude paints the trail - green on the deck, black at the top of the climb -
// in the order a climb passes through them.
const ALTITUDE_STOPS = [
  [0, [55, 214, 122]],
  [1000, [70, 220, 110]],
  [2000, [233, 210, 77]],
  [6000, [240, 138, 60]],
  [12000, [226, 80, 74]],
  [20000, [155, 91, 216]],
  [30000, [22, 24, 31]],
];

let view = null;
let entries = null;
let loading = false;
let loadingAgain = false;
let lastFetch = 0;
let openId = null;
// The ids already on the shelf when this page drew it, so only a newly landed
// flight plays the entrance and a redraw never animates the rest.
let knownIds = null;
let stream = null;
let albumRev = "";
// The search box and the two lists are the pilot's, not the album's: they are
// held here rather than in the page so that leaving the tab and coming back does
// not lose what was being looked for.
let query = "";
const filters = { airline: "", aircraft: "" };
// One typing session, one redraw: the shelf is up to four hundred strips, and a
// card rebuilt per keystroke is a page that lags behind the pilot's hands.
let typing = 0;

/** Draw the page, or re-show it, refreshing the album when it is stale. */
export function renderLog(body) {
  if (!view || !body.contains(view.root)) build(body);
  else if (!loading && Date.now() - lastFetch > REFRESH_MS) load({ quiet: true });
}

function build(body) {
  body.innerHTML = "";

  const stats = el("div", { class: "efb-log-stats" });
  const status = el("span", { class: "efb-log-status", "aria-live": "polite", text: "LOADING" });
  const grid = el("ul", { class: "efb-log-grid", "aria-label": "Flights flown" });
  const empty = el("p", { class: "efb-log-empty", text: EMPTY_TEXT });

  // Finding one flight out of four hundred is not a matter of scrolling. The
  // search takes a callsign, an airline, a pilot, a field, an aeroplane, a date
  // or the note written on the flight; the two lists narrow the shelf to one
  // airline or one aeroplane without typing anything at all.
  const search = el("input", {
    class: "efb-log-search",
    type: "search",
    placeholder: "Search callsign, airline, pilot, field",
    "aria-label": "Search the album",
    autocomplete: "off",
    spellcheck: "false",
  });
  const airline = el("select", { class: "efb-log-filter", "aria-label": "Show one airline" });
  const aircraft = el("select", { class: "efb-log-filter", "aria-label": "Show one aircraft" });
  const count = el("span", { class: "efb-log-count", text: "" });
  const clear = el("button", {
    class: "efb-log-clear",
    type: "button",
    text: "Clear",
    "aria-label": "Clear the search and the filters",
  });
  clear.hidden = true;
  const notice = el("span", { class: "efb-log-note", "aria-live": "polite", text: "" });
  // The album leaving the deck and coming back: one file, the entries this page
  // was drawn from, so a deck moved to another computer keeps the logbook.
  const importFile = el("input", {
    type: "file",
    accept: ".json,application/json",
    hidden: "hidden",
    "aria-hidden": "true",
    tabindex: "-1",
  });
  const doExport = el("button", { class: "efb-btn efb-log-btn", type: "button", text: "Export" });
  const doImport = el("button", { class: "efb-btn efb-log-btn", type: "button", text: "Import" });
  const tools = el("div", { class: "efb-log-tools" }, [
    search,
    airline,
    aircraft,
    count,
    clear,
    notice,
    doExport,
    doImport,
    importFile,
  ]);

  const root = el("div", { class: "efb-log" }, [
    el("div", { class: "efb-panel efb-log-sheet" }, [
      el("div", { class: "efb-panel-title" }, [el("span", { text: "Flight records" }), status]),
      tools,
      stats,
      el("div", { class: "efb-log-scroll" }, [grid, empty]),
    ]),
  ]);
  body.append(root);

  view = {
    root,
    stats,
    status,
    grid,
    empty,
    search,
    airline,
    aircraft,
    count,
    clear,
    notice,
    ...buildViewer(),
  };
  root.append(view.viewer);

  // The box comes back holding what it was holding: a pilot who searches an
  // airline, looks at a chart and returns finds their search still there.
  search.value = query;
  search.addEventListener("input", () => {
    query = search.value;
    clearTimeout(typing);
    typing = setTimeout(paint, 90);
  });
  search.addEventListener("keydown", (event) => {
    // Escape empties the box rather than leaving the page: it is the one key a
    // pilot presses when a search has found the wrong flight.
    if (event.key !== "Escape") return;
    event.stopPropagation();
    query = "";
    search.value = "";
    paint();
  });
  airline.addEventListener("change", () => {
    filters.airline = airline.value;
    paint();
  });
  aircraft.addEventListener("change", () => {
    filters.aircraft = aircraft.value;
    paint();
  });
  clear.addEventListener("click", () => {
    query = "";
    search.value = "";
    filters.airline = "";
    filters.aircraft = "";
    paint();
    search.focus();
  });
  doExport.addEventListener("click", exportAlbum);
  doImport.addEventListener("click", () => importFile.click());
  importFile.addEventListener("change", () => {
    const [file] = importFile.files || [];
    // The field is emptied first, or choosing the same file twice in a row
    // never fires a change and the second import silently does nothing.
    importFile.value = "";
    if (file) importAlbum(file);
  });

  // Whatever was read before the tab was left is still the album: show it now
  // and let the refresh catch up rather than flash an empty page.
  if (entries) paint();
  load();
}

/** The opened flight: the numbers, and the trail behind a slider. */
function buildViewer() {
  const logo = el("img", { class: "efb-log-viewer-logo", alt: "", decoding: "async" });
  const mono = el("span", { class: "efb-log-viewer-mono", text: "" });
  const title = el("b", { class: "efb-log-viewer-cs", text: "" });
  const air = el("span", { class: "efb-log-viewer-air", text: "" });
  const sub = el("span", { class: "efb-log-viewer-sub", text: "" });
  const when = el("span", { class: "efb-log-viewer-when", text: "" });
  const close = el("button", {
    class: "efb-log-close",
    type: "button",
    text: "\u2715",
    "aria-label": "Close the flight",
  });
  // The sheet's own order: the facts, then the two skies it was flown between,
  // then the trail.
  const routeText = el("span", { class: "efb-log-viewer-route", text: "" });
  const facts = el("div", { class: "efb-log-facts" });
  const wx = el("div", { class: "efb-log-wx" });

  // The game's own ground first, then the fields, then the trail flown over
  // them: the map page's own layering, drawn into the sheet's window. The chart
  // layers take the map fit so they sit in the feed's frame with the trail and
  // the runway strips.
  const land = svgNode("g", { class: "efb-log-land", transform: MAP_FIT_TRANSFORM });
  const fir = svgNode("g", { class: "efb-log-fir", transform: MAP_FIT_TRANSFORM });
  const ground = svgNode("g", { class: "efb-log-ground", transform: MAP_FIT_TRANSFORM });
  const fields = svgNode("g", { class: "efb-log-fields" });
  const trail = svgNode("polyline", { class: "efb-log-trail" });
  const flown = svgNode("g", { class: "efb-log-flown" });
  const ends = svgNode("g");
  const ports = svgNode("g");
  // The aircraft is a silhouette, not an arrow: the same shape the deck's own
  // wing-north symbol draws, so it reads as an aeroplane at any window size.
  const plane = svgNode("g", { class: "efb-log-plane" }, [
    // The halo is set here rather than in the sheet: a near-white circle under
    // the aircraft is a lamp, and this one is meant to be a shadow.
    svgNode("circle", { class: "efb-log-plane-halo", r: "11", fill: "rgba(0, 0, 0, .28)" }),
    svgNode("path", {
      class: "efb-log-plane-wing",
      d:
        "M0,-11 L2.1,-3.2 L10,1.4 L10,3.6 L2.4,1.2 L2.4,6.4 L5.2,8.4 " +
        "L5.2,9.8 L0,8.4 L-5.2,9.8 L-5.2,8.4 L-2.4,6.4 L-2.4,1.2 L-10,3.6 " +
        "L-10,1.4 L-2.1,-3.2 Z",
    }),
  ]);
  const drawing = svgNode("g");
  drawing.append(land, fir, ground, fields, trail, flown, ends, ports, plane);
  const mapSvg = svgNode("svg", {
    class: "efb-log-map-svg",
    viewBox: `0 0 ${MAP_W} ${MAP_H}`,
    preserveAspectRatio: "xMidYMid meet",
    role: "img",
    "aria-label": "The trail this flight flew",
  });
  mapSvg.append(drawing);
  const mapBoxEl = el("div", { class: "efb-log-map-view" }, [mapSvg]);
  // The controls are the map page's own: the same keys, the same rose in the
  // corner, the same scale bar, so the sheet and the chart agree on everything.
  const nav = el("div", { class: "efb-map-nav" });
  const navButton = (act, text, label) => {
    const node = el("button", {
      class: "efb-map-btn",
      type: "button",
      title: label,
      "aria-label": label,
      text,
    });
    node.dataset.act = act;
    return node;
  };
  nav.append(
    navButton("in", "+", "Zoom in"),
    navButton("out", "\u2212", "Zoom out"),
    navButton("fit", "\u2316", "Fit the whole flight")
  );
  const rose = el("div", { class: "efb-map-rose", "aria-hidden": "true" });
  rose.innerHTML = roseSvg();
  const scaleBar = el("i", { class: "efb-map-bar" });
  const scaleDist = el("b", { class: "efb-map-dist", text: "" });
  const scale = el("div", { class: "efb-map-scale" }, [scaleBar, scaleDist]);
  const hint = el("div", { class: "efb-map-hint", text: "DRAG TO MOVE \u00b7 SCROLL TO ZOOM" });
  const bars = el("div", { class: "efb-map-bars" }, [scale, hint]);
  const map = el(
    "div",
    {
      class: "efb-log-map",
      tabindex: "0",
      role: "application",
      "aria-label": "Flight map. Drag to move, scroll or use the buttons to zoom.",
    },
    [mapBoxEl, nav, rose, bars]
  );
  bindTrailMap(map, mapBoxEl);

  const note = el("p", {
    class: "efb-log-scrub-note",
    text: "NO TRAIL WAS RECORDED FOR THIS FLIGHT",
  });
  note.hidden = true;
  const readout = el("div", { class: "efb-log-readout", text: "" });
  const slider = el("input", {
    class: "efb-log-scrub",
    type: "range",
    min: "0",
    max: "0",
    step: "1",
    value: "0",
    "aria-label": "Scrub through the flight",
  });
  const marks = el("div", { class: "efb-log-marks" }, [
    el("span", { text: "DEP" }),
    el("span", { text: "ARR" }),
  ]);

  // Deleting is the one destructive thing this sheet can do: a red button at the
  // foot of the record, and a confirmation that has to be typed out.
  const deleteBtn = el("button", {
    class: "efb-log-delete",
    type: "button",
    text: "DELETE RECORD",
    "aria-label": "Delete this flight record",
  });
  const confirmInput = el("input", {
    class: "efb-log-confirm-input",
    type: "text",
    placeholder: "CONFIRM",
    autocomplete: "off",
    spellcheck: "false",
    "aria-label": "Type confirm to delete this record",
  });
  const confirmError = el("span", { class: "efb-log-confirm-error", text: "" });
  const confirmGo = el("button", {
    class: "efb-log-confirm-go",
    type: "button",
    text: "DELETE RECORD",
  });
  const confirmCancel = el("button", {
    class: "efb-log-confirm-cancel",
    type: "button",
    text: "KEEP IT",
  });
  const confirmDialog = el("div", { class: "efb-log-confirm" }, [
    el(
      "div",
      { class: "efb-log-confirm-card", role: "dialog", "aria-modal": "true", "aria-label": "Delete this record" },
      [
        el("b", { class: "efb-log-confirm-title", text: "DELETE THIS RECORD?" }),
        el("p", {
          class: "efb-log-confirm-text",
          text: "This cannot be undone. The hours, the miles, the landing and the airline come off your records.",
        }),
        el("p", {
          class: "efb-log-confirm-warn",
          text: "If this was your first flight with that airline, the operator leaves the tally with it: the logbook counts what is left, not what was ever flown.",
        }),
        confirmInput,
        confirmError,
        el("div", { class: "efb-log-confirm-btns" }, [confirmCancel, confirmGo]),
      ]
    ),
  ]);
  confirmDialog.hidden = true;

  const syncConfirm = () => {
    confirmGo.disabled = confirmInput.value.trim().toLowerCase() !== "confirm";
  };
  const shutConfirm = () => {
    confirmDialog.hidden = true;
  };
  confirmInput.addEventListener("input", syncConfirm);
  confirmCancel.addEventListener("click", shutConfirm);
  confirmDialog.addEventListener("click", (event) => {
    if (event.target === confirmDialog) shutConfirm();
  });
  confirmDialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      shutConfirm();
    }
  });
  deleteBtn.addEventListener("click", () => {
    confirmInput.value = "";
    confirmError.textContent = "";
    syncConfirm();
    confirmDialog.hidden = false;
    confirmInput.focus();
  });
  confirmGo.addEventListener("click", async () => {
    const entry = (entries || []).find((item) => item.id === openId);
    if (!entry) return;
    confirmGo.disabled = true;
    confirmError.textContent = "";
    try {
      await api(`/api/flights/${encodeURIComponent(entry.id)}`, { method: "DELETE" });
      entries = (entries || []).filter((item) => item.id !== entry.id);
      shutConfirm();
      closeViewer();
      paint();
      if (view) view.status.textContent = "RECORD DELETED";
    } catch {
      syncConfirm();
      confirmError.textContent = "NOT DELETED - THE DECK DID NOT ANSWER";
    }
  });

  // The tail is kept as an element: it is what changes shape when a real livery
  // replaces the painted stand-in.
  const viewerTail = el("span", { class: "efb-tail efb-tail-viewer", "aria-hidden": "true" }, [logo, mono]);
  const head = el("header", { class: "efb-log-viewer-head" }, [
    el("div", { class: "efb-log-viewer-ident" }, [
      viewerTail,
      el("div", { class: "efb-log-viewer-names" }, [title, air, sub, routeText]),
    ]),
    // The date and the close key share the top right corner, on one line.
    el("div", { class: "efb-log-viewer-tools" }, [when, close]),
  ]);

  const section = (title, children, extra = "") =>
    el("section", { class: `efb-log-sec${extra ? ` ${extra}` : ""}` }, [
      el("div", { class: "efb-log-sec-head" }, [
        el("span", { class: "efb-log-sec-title", text: title }),
      ]),
      ...children,
    ]);

  // The pilot's own page for the flight: what the approach was like, what they
  // would do differently. Written away by itself, the way the notes page is.
  const noteText = el("textarea", {
    class: "efb-log-notes-input",
    spellcheck: "true",
    autocomplete: "off",
    placeholder:
      "How the flight went: the approach, the weather, the thing you will do differently next time.",
    "aria-label": "Notes on this flight",
  });
  const noteState = el("span", { class: "efb-log-notes-state", text: "" });
  const notes = el("div", { class: "efb-log-notes" }, [
    el("div", { class: "efb-log-notes-head" }, [
      el("span", { class: "efb-log-notes-title", text: "FLIGHT NOTES" }),
      noteState,
    ]),
    noteText,
  ]);
  let noteId = "";
  let noteTimer = 0;
  let notePending = null;
  const flushNote = async () => {
    if (notePending === null || !noteId) return;
    const text = notePending;
    notePending = null;
    noteState.dataset.state = "saving";
    noteState.textContent = "SAVING\u2026";
    try {
      const response = await fetch(`/api/flights/${encodeURIComponent(noteId)}/note`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: text }),
      });
      if (!response?.ok) throw new Error("the deck did not answer");
      const entry = (entries || []).find((item) => item.id === noteId);
      if (entry) entry.note = text;
      noteState.dataset.state = "saved";
      noteState.textContent = "SAVED";
    } catch {
      // The writing is kept, not dropped: the next keystroke or blur retries.
      notePending = text;
      noteState.dataset.state = "offline";
      noteState.textContent = "NOT SAVED";
    }
  };
  const loadNote = (entry) => {
    noteId = entry.id;
    notePending = null;
    clearTimeout(noteTimer);
    noteText.value = label(entry.note);
    noteState.dataset.state = "saved";
    noteState.textContent = noteText.value ? "SAVED" : "";
  };
  noteText.addEventListener("input", () => {
    notePending = noteText.value;
    noteState.dataset.state = "waiting";
    noteState.textContent = "UNSAVED";
    clearTimeout(noteTimer);
    noteTimer = setTimeout(flushNote, 700);
  });
  noteText.addEventListener("blur", flushNote);
  const foot = el("div", { class: "efb-log-foot" }, [deleteBtn]);

  const viewer = el("section", {
    class: "efb-log-viewer",
    "aria-label": "Flight detail",
  }, [
    head,
    section("Flight details", [facts]),
    section("Weather", [wx]),
    notes,
    section("Trail and map", [map, note, readout, slider, marks], "efb-log-sec-trail"),
    foot,
  ]);
  viewer.append(confirmDialog);
  viewer.hidden = true;

  close.addEventListener("click", closeViewer);
  slider.addEventListener("input", (event) => scrub(Number(event.target.value)));
  viewer.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      closeViewer();
    }
  });
  return {
    viewer,
    viewerHead: head,
    viewerTail,
    viewerLogo: logo,
    viewerMono: mono,
    viewerTitle: title,
    viewerAir: air,
    viewerSub: sub,
    viewerWhen: when,
    viewerRoute: routeText,
    viewerFacts: facts,
    viewerWx: wx,
    viewerClose: close,
    map,
    mapBox: mapBoxEl,
    mapSvg,
    trail,
    flown,
    land,
    fir,
    ground,
    fields,
    ends,
    scaleBar,
    scaleDist,
    ports,
    plane,
    slider,
    readout,
    note,
    deleteBtn,
    confirmDialog,
    confirmGo,
    confirmInput,
    notes,
    notesInput: noteText,
    noteState,
    loadNote,
    flushNote,
  };
}

async function load({ quiet = false } = {}) {
  if (!view) return;
  if (loading) {
    // A change landed mid-read: run again as soon as this read is done.
    loadingAgain = true;
    return;
  }
  loading = true;
  if (!quiet) {
    view.status.dataset.state = "loading";
    view.status.textContent = "LOADING";
  }
  try {
    // The album and the photographs together, so a strip is drawn once with
    // the aeroplane it has rather than first without it. The engine's own
    // stream header says whether a new flight can be pushed here at once.
    const [album] = await Promise.all([
      fetch("/api/flights", { cache: "no-store" }).then(async (response) => {
        const text = await response.text();
        if (!response.ok) throw new Error(response.statusText || "album refused");
        return {
          entries: text ? JSON.parse(text) : [],
          stream: response.headers?.get?.("X-Flights-Stream") === "1",
          rev: response.headers?.get?.("X-Flights-Rev") || "",
        };
      }),
      loadPhotos(),
    ]);
    entries = ownFlights(album.entries);
    albumRev = album.rev;
    if (album.stream) watchAlbum();
    lastFetch = Date.now();
    paint();
    view.status.dataset.state = "ok";
    view.status.textContent = "SAVED ON THIS DECK";
  } catch {
    // Tried, and the deck could not read it: the next attempt is on the same
    // slow beat rather than every tick, because a server that is down stays
    // down for longer than a second.
    lastFetch = Date.now();
    view.status.dataset.state = "offline";
    view.status.textContent = "OFFLINE";
  } finally {
    loading = false;
    if (loadingAgain) {
      loadingAgain = false;
      lastFetch = 0;
      load({ quiet: true });
    }
  }
}

/** Listen for finished flights, so Records changes as soon as one lands. */
function watchAlbum() {
  if (stream || typeof EventSource !== "function") return;
  stream = new EventSource("/api/flights/stream");
  stream.onmessage = (event) => {
    // The tab was left while the stream was open: close it, and the next visit
    // to Records opens a fresh one and reads the album again.
    if (!view || !view.root.isConnected) {
      closeAlbumStream();
      return;
    }
    const rev = String(event.data || "");
    if (rev === albumRev) return;
    // A line for a change before this page read the album is already in it.
    if (Number(rev) < Number(albumRev)) return;
    albumRev = rev;
    lastFetch = 0;
    load({ quiet: true });
  };
}

function closeAlbumStream() {
  if (!stream) return;
  stream.close();
  stream = null;
}

// What the last paint drew, so the beat can leave it alone: see paint().
let paintedKey = "";

/** The pilot whose album this is: the player with the most flights. */
function albumOwner(album) {
  const counts = new Map();
  let owner = "";
  for (const entry of album) {
    const player = String(entry?.player || "").trim();
    if (!player) continue;
    const count = (counts.get(player) || 0) + 1;
    counts.set(player, count);
    if (!owner || count > counts.get(owner)) owner = player;
  }
  return owner;
}

/** Keep the album to the pilot who flies the most in it. */
function ownFlights(album) {
  if (!Array.isArray(album)) return [];
  const owner = albumOwner(album);
  if (!owner) return album;
  return album.filter((entry) => {
    const player = String(entry?.player || "").trim();
    return !player || player === owner;
  });
}

/** One stable key for a flight, with or without an id from the server. */
function entryKey(entry) {
  return String(entry?.id || `${entry?.callsign || ""}|${entry?.onUtc || ""}`);
}

function paint() {
  if (!view) return;
  // Newest first, always: the album is read from the top, and a flight just
  // saved is the one the pilot wants to find there.
  const album = [...(Array.isArray(entries) ? entries : [])].sort((a, b) => stamp(b) - stamp(a));
  // A flight the shelf did not hold on the last paint is the one that just
  // landed. The first paint is the album as it came in, not a flight arriving.
  const arriving = new Set();
  if (knownIds) {
    for (const entry of album) {
      const id = entryKey(entry);
      if (!knownIds.has(id)) arriving.add(id);
    }
  }
  knownIds = new Set(album.map(entryKey));
  // Every flight the deck logged is a strip, whether or not the photograph
  // folder knows the aeroplane: a leg the pilot flew must never go missing from
  // their own logbook because nobody sent in a picture of that airline. A strip
  // with no photograph carries the trail it flew instead.
  const shown = album;
  // Then the pilot's own narrowing, on top of that: what the page counts and
  // totals from here is the selection rather than the shelf behind it.
  fillFilters(shown);
  const list = shown.filter(matches);
  // The album is rebuilt only when what it shows changes. Redrawing it on every
  // beat would put a brand new <img> behind each strip, and a new photograph has
  // to be decoded before it can be drawn - so for a moment the strip was a card
  // with no aeroplane in it, which read as a picture that had gone missing.
  const key = `${photoStamp()}|${query}|${filters.airline}|${filters.aircraft}|${list
    .map(entryKey)
    .join(",")}`;
  if (key === paintedKey && view.grid.childElementCount === list.length) return;
  paintedKey = key;
  // One pass, one rotation: two flights of the same aeroplane take the next
  // photograph in turn rather than the same picture twice.
  const rotation = new Map();
  // The album redraws on every refresh; where the pilot had scrolled to is
  // theirs, not the page's.
  const scroller = view.grid.parentElement;
  const keep = scroller ? scroller.scrollTop : 0;
  let arrivingIndex = 0;
  view.grid.replaceChildren(
    ...list.map((entry) => {
      const node = card(entry, rotation);
      if (arriving.has(entryKey(entry))) {
        const plate = node.querySelector(".efb-log-card");
        if (plate) {
          plate.classList.add("is-arriving");
          plate.style.setProperty("--arrive-delay", `${arrivingIndex * 70}ms`);
          arrivingIndex += 1;
        }
      }
      return node;
    })
  );
  if (scroller && scroller.scrollTop !== keep) scroller.scrollTop = keep;
  // What the selection is against the shelf, and the way back to all of it.
  // Only while something is narrowing the album: with no filter the totals
  // below already say how many flights there are, so the tool row stays quiet.
  view.count.textContent = filtering() ? `${list.length} OF ${shown.length}` : "";
  view.count.hidden = !filtering();
  view.clear.hidden = !filtering();
  // A search that found nothing is not the same empty as a deck with no
  // flights at all, so the message says which empty it is.
  view.empty.textContent = !list.length && filtering() ? NO_MATCH_TEXT : EMPTY_TEXT;
  view.empty.hidden = list.length > 0;
  view.grid.hidden = list.length === 0;
  // The logbook's numbers, and who it was flown for: read off the same entries
  // the strips are drawn from, so a search narrows the totals with the album.
  const airlines = airlinesFlown(list);
  // The operators are a hover card under the AIRLINES number. The tally used
  // to be a block under the totals, and the shelf of flights wants that height
  // back: the card hangs over the shelf instead of pushing it down.
  const airlineStat = stat(airlines.length || "\u2014", "Airlines");
  if (airlines.length) {
    airlineStat.classList.add("is-airlines");
    airlineStat.tabIndex = 0;
  }
  view.stats.replaceChildren(
    el("div", { class: "efb-log-stat-grid" }, [
      stat(list.length, list.length === 1 ? "Flight" : "Flights"),
      stat(totalHours(list), "Hours"),
      stat(totalDistance(list), "NM"),
      airlineStat,
      stat(averageLanding(list), "Avg FPM"),
    ]),
    ...(airlines.length ? [airlineTally(airlines)] : [])
  );
  // The flight that was open has been deleted, or the album came back without
  // it: the sheet would otherwise be showing a flight that no longer exists.
  // Narrowing the album does not close it - a pilot reading a flight has not
  // asked for it to be taken away by the next letter typed in the box.
  if (openId && !shown.some((entry) => entry.id === openId)) closeViewer();
  // The nav needs to know this page exists before it can be announced; the
  // count is also the panel's one-line summary for a screen reader.
  view.root.dataset.flights = String(list.length);
}

// ---------------------------------------------------------------- searching
/**
 * Case and accents are not something a pilot types.
 *
 * A field is written SAINT-BARTHÉLEMY on the plate and saint-barthelemy on a
 * keyboard, and the search box is the pilot's keyboard: folded on both sides so
 * one finds the other, and lowercased so SOUTHWEST and southwest are one word.
 */
function fold(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/** The airline a strip was flown for, or null when the callsign is nobody's. */
function airlineOf(entry) {
  return airlineFor(entry.callsign) || airlineFor(entry.ingame) || null;
}

/** Everything about one flight that the search box is allowed to know. */
function haystack(entry) {
  const airline = airlineOf(entry);
  const departure = entry.departure || {};
  const arrival = entry.arrival || {};
  return fold(
    [
      entry.callsign,
      entry.ingame,
      entry.player,
      entry.aircraft,
      entry.type,
      entry.runway,
      entry.note,
      entry.date,
      departure.icao,
      departure.name,
      arrival.icao,
      arrival.name,
      airline?.code,
      airline?.telephony,
      airline?.name,
    ].join(" ")
  );
}

/** Whether anything is narrowing the album. */
function filtering() {
  return Boolean(query.trim() || filters.airline || filters.aircraft);
}

/**
 * Whether one flight survives the search and the two lists.
 *
 * Every word has to be found somewhere on the flight rather than one field
 * having to hold the whole phrase: "southwest lab" is a flight of that airline
 * under a lab callsign, and a search that only matched a phrase would never
 * find it. The airline is also matched by its code, its radio word and its
 * registered name, because each of the three is what somebody would type.
 */
function matches(entry) {
  const airline = airlineOf(entry);
  if (filters.airline && (airline?.code || "") !== filters.airline) return false;
  if (filters.aircraft && String(entry.aircraft || "") !== filters.aircraft) return false;
  const words = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = haystack(entry);
  return words.every((word) => hay.includes(word));
}

/**
 * The filters' own lists, built from what this album actually holds.
 *
 * Rebuilt on every paint because the album grows: an airline not flown yet is
 * not in the list, and one whose last flight was deleted leaves it. A selection
 * the album still holds is kept; one it does not is given back to "all of
 * them", so a filter can never be left pointing at nothing.
 */
function fillFilters(album) {
  if (!view) return;
  const airlines = new Map();
  const aircraft = new Set();
  for (const entry of album) {
    const airline = airlineOf(entry);
    if (airline) airlines.set(airline.code, airline.name || airline.code);
    const type = String(entry.aircraft || "").trim();
    if (type) aircraft.add(type);
  }
  filters.airline = fillSelect(
    view.airline,
    "All airlines",
    [...airlines].sort((a, b) => a[1].localeCompare(b[1])),
    filters.airline
  );
  filters.aircraft = fillSelect(
    view.aircraft,
    "All aircraft",
    [...aircraft].sort((a, b) => a.localeCompare(b)).map((type) => [type, type]),
    filters.aircraft
  );
}

/** One select, refilled: its first entry is always "all of them". */
function fillSelect(select, all, items, chosen) {
  const keep = chosen && items.some(([value]) => value === chosen) ? chosen : "";
  select.replaceChildren(
    el("option", { value: "", text: all }),
    ...items.map(([value, text]) => el("option", { value, text }))
  );
  select.value = keep;
  // A list that is narrowing the album is lit; one that is not is quiet.
  select.classList.toggle("is-on", Boolean(keep));
  return keep;
}

// -------------------------------------------------------------- out and back
/** Say what just happened, in the row where the buttons are. */
function say(text, ok = true) {
  if (!view) return;
  view.notice.textContent = text;
  view.notice.dataset.state = ok ? "ok" : "bad";
}

/**
 * The album as one file.
 *
 * Written from the entries the page was drawn from, so what leaves the deck is
 * what it has rather than a second reading of it that could be a flight out of
 * date. The envelope carries the version, so a file from another build can be
 * told apart before it is read.
 */
function exportAlbum() {
  const flights = Array.isArray(entries) ? entries : [];
  const body = {
    kind: "meridian24.album/1",
    exportedAt: new Date().toISOString(),
    flights,
  };
  const blob = new Blob([JSON.stringify(body, null, 1)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  // The date is the file's name, because a pilot exports the album more than
  // once and a folder of `album (3).json` is not a folder anyone can read.
  const day = new Date().toISOString().slice(0, 10);
  const link = el("a", { href: url, download: `meridian24-album-${day}.json` });
  document.body.append(link);
  link.click();
  link.remove();
  // The blob is the only reference to the file: released once the browser has
  // taken it, or a deck left open all day holds every album it exported.
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  say(flights.length === 1 ? "EXPORTED 1 FLIGHT" : `EXPORTED ${flights.length} FLIGHTS`);
}

/**
 * A file read back in. The merge is the server's - it keeps every flight this
 * deck already has, so an import can never take one away - and the album is
 * re-read afterwards rather than patched here, so the page shows what is really
 * on disk.
 */
async function importAlbum(file) {
  say("READING \u2026");
  let payload = null;
  try {
    payload = JSON.parse(await file.text());
  } catch {
    payload = null;
  }
  if (!payload) {
    say("NOT A FLIGHT ALBUM", false);
    return;
  }
  try {
    const result = await api("/api/flights/import", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const added = Number(result?.added) || 0;
    const skipped = Number(result?.skipped) || 0;
    say(
      `${added} FLIGHT${added === 1 ? "" : "S"} IMPORTED` +
        (skipped ? ` \u00b7 ${skipped} ALREADY HERE` : "")
    );
    // The next refresh is the one that must happen now, not in twenty seconds.
    lastFetch = 0;
    await load();
  } catch {
    say("IMPORT REFUSED", false);
  }
}

/**
 * The operators the album was flown for, most-flown first.
 *
 * "How many airlines have I flown" is the question a pilot asks of a logbook,
 * and a number alone does not answer it, so this is the list the answer is read
 * from: each operator, its mark, and the legs flown for it. It follows the
 * selection, so a search or a filter narrows the list with the totals above it.
 */
function airlinesFlown(list) {
  const counts = new Map();
  for (const entry of list) {
    const airline = airlineOf(entry);
    if (!airline) continue;
    const brand = brandFor(entry.callsign) || brandFor(entry.ingame);
    const held = counts.get(airline.code) || {
      airline,
      // The fin is the mark the tally shows, because the airline banner is
      // too small to read on one line. A brand with no fin artwork keeps its
      // banner. The list holds three legs and more, so one entry is enough.
      logo: brand?.logo || "",
      tail: brand?.tail || "",
      flip: Boolean(brand?.flip),
      flights: 0,
    };
    held.flights += 1;
    counts.set(airline.code, held);
  }
  return [...counts.values()].sort(
    (a, b) =>
      b.flights - a.flights ||
      String(a.airline.name).localeCompare(String(b.airline.name))
  );
}

/** The tally itself: one line an operator, the legs on the right. */
function airlineTally(rows) {
  return el("div", { class: "efb-log-tally" }, [
    el("div", { class: "efb-log-tally-head" }, [
      el("span", { text: "AIRLINES FLOWN" }),
      el("b", { text: String(rows.length) }),
    ]),
    el(
      "ul",
      { class: "efb-log-tally-list" },
      rows.map((row) =>
        el("li", { class: "efb-log-tally-row" }, [
          row.tail || row.logo
            ? el("img", {
                class:
                  "efb-log-tally-logo" +
                  (row.tail ? " is-tail" : "") +
                  (row.tail && row.flip ? " is-flipped" : ""),
                src: asset(`/airlines/${row.tail || row.logo}`),
                alt: "",
                decoding: "async",
              })
            : el("span", { class: "efb-log-tally-logo", "aria-hidden": "true" }),
          el("b", { class: "efb-log-tally-code", text: row.airline.code }),
          el("span", {
            class: "efb-log-tally-name",
            text: row.airline.name || row.airline.telephony || row.airline.code,
          }),
          el("span", { class: "efb-log-tally-n", text: String(row.flights) }),
        ])
      )
    ),
  ]);
}


function stat(value, label) {
  return el("div", { class: "efb-log-stat" }, [
    el("b", { text: value }),
    el("span", { text: label }),
  ]);
}

/** Block time in the hours a logbook counts, to a tenth of one. */
function totalHours(list) {
  const seconds = list.reduce((sum, entry) => sum + (Number(entry.blockSeconds) || 0), 0);
  return (seconds / 3600).toFixed(1);
}

/** When a flight ended, as a number the album can sort on. */
function stamp(entry) {
  const when = Date.parse(String(entry?.onUtc || entry?.date || ""));
  return Number.isFinite(when) ? when : 0;
}

/** Whole miles flown, added up off every flight's own speed and clock. */
function totalDistance(list) {
  const miles = list.reduce((sum, entry) => sum + (flown(entry).nm || 0), 0);
  return miles ? num(Math.round(miles)) : "0";
}

/**
 * The flight as it was flown, not as it was filed: the miles are the ground
 * speed carried through each second of the track, and the clock runs from the
 * first knot of ground speed - the moment the aircraft started moving - to the
 * last sample, which is the touchdown at the destination.
 */
function flown(entry) {
  const track = samples(entry);
  if (track.length < 2) {
    return {
      nm: Number(entry.distanceNm) || 0,
      seconds: Math.max(0, Number(entry.airborneSeconds) || 0),
    };
  }
  const moved = track.findIndex((point) => Number(point[4]) >= 1);
  const start = moved < 0 ? 0 : moved;
  let nm = 0;
  for (let index = start + 1; index < track.length; index += 1) {
    const seconds = Number(track[index][0]) - Number(track[index - 1][0]);
    const knots = (Number(track[index][4]) + Number(track[index - 1][4])) / 2;
    if (seconds > 0) nm += (knots * seconds) / 3600;
  }
  const seconds = Number(track[track.length - 1][0]) - Number(track[start][0]);
  return { nm, seconds: Math.max(0, seconds) };
}

/** The speed the flight was flown at on average, from the trail itself: every
 * sample's ground speed, held for the seconds it was true. A flight with no
 * trail falls back to the miles it covered over the time it was airborne. */
function averageSpeed(entry) {
  const track = samples(entry);
  if (track.length >= 2) {
    let knots = 0;
    let seconds = 0;
    for (let index = 1; index < track.length; index += 1) {
      const step = Number(track[index][0]) - Number(track[index - 1][0]);
      const speed = (Number(track[index][4]) + Number(track[index - 1][4])) / 2;
      if (!(step > 0) || !(speed > 0)) continue;
      knots += speed * step;
      seconds += step;
    }
    if (seconds > 0) return knots / seconds;
  }
  const flownNow = flown(entry);
  const hours = Number(entry.airborneSeconds) / 3600;
  return hours > 0 && flownNow.nm > 0 ? flownNow.nm / hours : 0;
}

/** How many operators the album has flights with, or a dash if none is known. */

/** The mean sink rate at the wheels - half of what an album is for. */
function averageLanding(list) {
  const rates = list
    .map((entry) => Number(entry.landingFpm))
    .filter((rate) => Number.isFinite(rate) && rate < 0);
  if (!rates.length) return "--";
  const mean = rates.reduce((sum, rate) => sum + rate, 0) / rates.length;
  return `${Math.round(mean)}`;
}

/** One flight: a full-width strip, with the trail it flew behind the text. */
function card(entry, rotation = null) {
  const brand = brandFor(entry.callsign) || brandFor(entry.ingame);
  // A photograph of the aeroplane, where the deck has one; the trail it flew
  // where it does not, or where the airline is not one the folder knows.
  const photo = rotation ? pickPhoto(entry, rotation) : "";
  const flownNow = flown(entry);
  const departure = entry.departure || {};
  const arrival = entry.arrival || {};
  const rate = Number(entry.landingFpm);
  const band = landingBand(rate);

  const node = el("div", {
    class: "efb-log-card",
    "data-band": band,
    role: "button",
    tabindex: "0",
    "aria-label": `${label(entry.callsign) || "Flight"} from ${label(departure.icao) || "?"} to ${
      label(arrival.icao) || "?"
    }, open the flight`,
  }, [
    photo
      // Decoded before the strip is painted: a photograph that arrives after
      // its card leaves a card with no aeroplane in it.
      ? el("img", { class: "efb-log-photo", src: photo, alt: "", decoding: "sync" })
      : spill(entry),
    ...(brand ? [el("span", { class: tailClass(brand), "aria-hidden": "true" }, [brandLogo(brand)])] : []),
    el("span", { class: "efb-log-body" }, [
      el("span", { class: "efb-log-top" }, [
        el("span", { class: "efb-log-cs", text: label(entry.callsign) }),
        el("span", { class: "efb-log-date", text: shortDate(entry.date || entry.onUtc) }),
      ]),
      el("span", { class: "efb-log-route" }, [
        el("b", { text: label(departure.icao) || "----" }),
        // The aeroplane goes where the arrow did: this flight went that way.
        el("span", { class: "efb-log-arrow", "aria-hidden": "true" }, [planeGlyph()]),
        el("b", { text: label(arrival.icao) || "----" }),
      ]),
      el("span", { class: "efb-log-meta" }, [
        el("span", { class: "efb-log-times" }, [
          el("span", { text: `${num(Math.round(flownNow.nm))} NM` }),
          el("span", { text: hhmm(flownNow.seconds) }),
        ]),
        el("span", { class: "efb-log-rate" }, [
          el("b", { text: Number.isFinite(rate) ? num(rate) : "--" }),
          el("span", { text: "FPM" }),
        ]),
      ]),
    ]),
    el("span", { class: "efb-log-go", "aria-hidden": "true" }, [chevron()]),
  ]);

  // Who gave the photograph, on the photograph: the credits file is the one
  // place names are written, so the strip only has to show what it says.
  const credit = photo ? photoCredit(photo) : "";
  if (credit) {
    node.append(el("span", { class: "efb-log-credit", text: `PHOTO ${credit}` }));
  }

  if (brand) {
    node.style.setProperty("--log-a", brand.a);
    node.style.setProperty("--log-b", brand.b);
    node.style.setProperty("--log-c", brand.c);
    node.style.setProperty("--log-glow", brand.glow);
    node.style.setProperty("--tail-a", brand.a);
    node.style.setProperty("--tail-b", brand.b);
  }
  node.addEventListener("click", () => openViewer(entry));
  node.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    openViewer(entry);
  });
  return el("li", { class: "efb-log-item" }, [node]);
}

/** The flown trail, faded into the strip behind its text. */
function spill(entry) {
  const track = samples(entry);
  if (track.length < 2) return null;
  const points = fit(track, 240, 100, 6);
  const svg = svgNode("svg", {
    class: "efb-log-spark",
    viewBox: "0 0 240 100",
    preserveAspectRatio: "none",
    "aria-hidden": "true",
  });
  svg.append(
    svgNode("polyline", {
      class: "efb-log-spark-line",
      points: points.map((point) => `${point[0].toFixed(1)},${point[1].toFixed(1)}`).join(" "),
      "vector-effect": "non-scaling-stroke",
    }),
    svgNode("circle", {
      class: "efb-log-spark-dot is-start",
      cx: points[0][0],
      cy: points[0][1],
      r: 1.8,
    }),
    svgNode("circle", {
      class: "efb-log-spark-dot",
      cx: points[points.length - 1][0],
      cy: points[points.length - 1][1],
      r: 2.2,
    })
  );
  return svg;
}

/** A value from the album as the one word a strip can show, or nothing at all. */
function label(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/** The airline's tail: its own fin livery where the deck has one. An airline
 * with no fin livery keeps only the gradient fin; no made-up mark is painted
 * on it, and a flight with no airline has no tail at all. */
function brandLogo(brand) {
  if (!brand?.tail) return null;
  return el("img", {
    class: brand.flip ? "efb-tail-fin is-flipped" : "efb-tail-fin",
    src: asset(`/airlines/${brand.tail}`),
    alt: "",
    decoding: "async",
  });
}

/** The fin the strip draws: a real livery is not clipped to the stand-in's shape. */
function tailClass(brand) {
  return brand?.tail ? "efb-tail is-tail" : "efb-tail";
}

/** The little aeroplane between the two fields, pointing the way it went. */
function planeGlyph() {
  return svgNode(
    "svg",
    { class: "efb-log-plane-glyph", viewBox: "0 0 24 24", "aria-hidden": "true" },
    [
      svgNode("path", {
        d: "M21 15.5v-2l-8-4.5V3.8a1.5 1.5 0 0 0-3 0v5.2L2 13.5v2l8-2.2v5.1l-2.2 1.7v1.6l3.7-1 3.7 1v-1.6L13 18.4v-5.1z",
        fill: "currentColor",
        transform: "rotate(90 12 12)",
      }),
    ]
  );
}

/** A thin chevron: the strip opens. */
function chevron() {
  return svgNode("svg", {
    viewBox: "0 0 8 14",
    width: "7",
    height: "12",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.1",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
  }, [svgNode("path", { d: "M1.5 1.5l5 5.5-5 5.5" })]);
}

// --- the opened flight ---------------------------------------------------

function openViewer(entry) {
  if (!view) return;
  openId = entry.id;
  const airline = airlineFor(entry.callsign) || airlineFor(entry.ingame);
  const brand = brandFor(entry.callsign) || brandFor(entry.ingame);
  // A real fin livery shows its picture; an airline without one keeps only
  // the gradient fin, and a flight with no airline shows no tail at all.
  view.viewerTail.hidden = !brand;
  view.viewerLogo.hidden = !brand?.tail;
  view.viewerMono.hidden = true;
  view.viewerTail.classList.toggle("is-tail", Boolean(brand?.tail));
  view.viewerLogo.className = brand?.flip ? "efb-tail-fin is-flipped" : "efb-tail-fin";
  if (brand) {
    if (brand.tail) {
      view.viewerLogo.src = asset(`/airlines/${brand.tail}`);
      view.viewerLogo.alt = airline ? airline.name : brand.code;
    } else {
      view.viewerLogo.removeAttribute("src");
    }
    view.viewerMono.textContent = "";
    for (const [token, value] of [
      ["--view-a", brand.a],
      ["--view-b", brand.b],
      ["--view-c", brand.c],
      ["--view-glow", brand.glow],
    ]) {
      // On the sheet, because the topbar reads them: it is the one part of the
      // page that wears the livery now.
      view.viewer.style.setProperty(token, value);
    }
  } else {
    view.viewerLogo.removeAttribute("src");
    view.viewerMono.textContent = "";
    for (const token of [
      "--view-a",
      "--view-b",
      "--view-c",
      "--view-glow",
    ]) {
      view.viewer.style.removeProperty(token);
    }
  }

  const departure = entry.departure || {};
  const arrival = entry.arrival || {};
  if (brand) {
    view.viewerHead.style.setProperty("--tail-a", brand.a);
    view.viewerHead.style.setProperty("--tail-b", brand.b);
  } else {
    view.viewerHead.style.removeProperty("--tail-a");
    view.viewerHead.style.removeProperty("--tail-b");
  }

  view.viewerTitle.textContent = label(entry.callsign) || "\u2014";
  // The operator gets its own line, under the callsign it flies behind, with
  // the fin beside it: the branding is theirs and the sheet says whose it is.
  view.viewerAir.textContent = airline
    ? `${airline.code} \u00b7 ${airline.name}`
    : brand ? brand.code : "";
  // The airframe alone: the two fields are drawn as the route below, in the
  // size an airport deserves, rather than spelled out in a line of small text.
  view.viewerSub.textContent = [entry.aircraft || entry.type || ""].filter(Boolean).join("");
  // When it happened, to the minute, not just to the day.
  view.viewerWhen.textContent = exactStamp(entry.offUtc || entry.onUtc || entry.date);

  // The two fields as one compact line under the callsign: a record gets
  // pictured, so the leg is written, not drawn.
  view.viewerRoute.textContent = `${departure.icao || "----"} \u2192 ${arrival.icao || "----"}`;
  paintFacts(entry);
  paintWeather(departure, arrival);

  view.note.hidden = drawTrail(entry);
  // A record opens on its own numbers, never on a confirmation left over from
  // the last one.
  if (view.confirmDialog) view.confirmDialog.hidden = true;
  if (view.confirmInput) view.confirmInput.value = "";
  view.loadNote(entry);
  view.viewer.hidden = false;
  view.viewerClose.focus();
}

/** The icons the sheet draws: outlines, one stroke weight, currentColor, so a
 * mark is the colour of the ink beside it and nothing is fetched. */
const GLYPHS = {
  pilot: "M12 12.4a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4.8 20.4a7.2 7.2 0 0 1 14.4 0",
  plane:
    "M21 15.5v-2l-8-4.5V3.8a1.5 1.5 0 0 0-3 0v5.2L2 13.5v2l8-2.2v5.1l-2.2 1.7v1.6l3.7-1 3.7 1v-1.6L13 18.4v-5.1z",
  clock: "M12 20.6a8.6 8.6 0 1 0 0-17.2 8.6 8.6 0 0 0 0 17.2ZM12 7.6V12l3.1 1.9",
  calendar: "M5 6.6h14V20H5ZM8 3.6v4M16 3.6v4M5 10.6h14",
  id: "M4 7.4h16v9.2H4ZM8 10.6h5.5M8 13.6h8",
  distance: "M4.6 18.4 19.4 5.6M4.6 18.4h4M4.6 18.4v-4M19.4 5.6h-4M19.4 5.6v4",
  route: "M5 17.6h3.2M15.8 17.6H19M9.4 17.6h5.2M12 15.4V9.2M8.6 12l3.4-3.4 3.4 3.4",
  altitude: "M12 20.4V5.2M8 9.2l4-4 4 4M8 16.4l4 4 4-4",
  speed: "M12 20.6a8.6 8.6 0 1 0 0-17.2 8.6 8.6 0 0 0 0 17.2ZM12 12l4.6-3.4",
  landing: "M3.6 18.4h16.8M5.6 14.2 12 15.6l7-4.6M9 8.4l2.2 5.6",
  wind: "M3.6 8.4h9.2a2.9 2.9 0 1 0-2.9-2.9M3.6 12.4h13.2a2.9 2.9 0 1 1-2.9 2.9M3.6 16.4h5.6",
  cloud: "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z",
};

function glyph(name) {
  return svgNode(
    "svg",
    {
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.6",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    [svgNode("path", { d: GLYPHS[name] || GLYPHS.plane })]
  );
}

/** The weather page's own sky glyphs, so a card in the sheet and a card on the
 * weather tab are the same drawing. */
const WX_PATHS = {
  clear: [
    "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
    "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4",
  ],
  cloud: ["M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"],
  rain: [
    "M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24",
    "M8 15v5M12 17v5M16 15v5",
  ],
  storm: [
    "M6 16.33A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 .5 8.97",
    "m13 12-3 5h4l-3 5",
  ],
  snow: [
    "M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24",
    "M8 16h.01M8 20h.01M12 18h.01M12 22h.01M16 16h.01M16 20h.01",
  ],
  fog: [
    "M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24",
    "M16 17H7M17 21H9",
  ],
  unknown: ["M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z", "M9.5 12h5"],
};

function wxGlyph(kind) {
  const paths = WX_PATHS[kind] || WX_PATHS.unknown;
  return svgNode(
    "svg",
    {
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.6",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    paths.map((d) => svgNode("path", { d }))
  );
}

/** The sky a stored ATIS describes, read off the words it used. */
function wxKind(report) {
  const text = `${label(report?.summary)} ${label(report?.clouds)}`.toUpperCase();
  if (/TS|THUNDER|STORM|CB\b/.test(text)) return "storm";
  if (/SNOW|BLSN|\bSN\b/.test(text)) return "snow";
  if (/RAIN|DRIZZLE|SHOWER|\bRA\b|\bDZ\b|\bSH\b/.test(text)) return "rain";
  if (/FOG|MIST|\bFG\b|\bBR\b|\bHZ\b/.test(text)) return "fog";
  if (/BKN|OVC|SCT|FEW|CLOUD/.test(text)) return "cloud";
  if (/SKC|CLR|CAVOK|CLEAR|NSC|NCD/.test(text)) return "clear";
  return "unknown";
}

/** The sky as a word, off the cloud group the ATIS gave: "SCT055" is partly
 * cloudy to a pilot, and the summary line it arrived in is a sentence, not a
 * heading. */
function skyWord(report) {
  const clouds = label(report?.clouds).toUpperCase();
  if (/TS|CB\b/.test(clouds)) return "Thunderstorm";
  if (/\bSN\b|SNOW/.test(clouds)) return "Snow";
  if (/RAIN|\bRA\b|\bSH\b|\bDZ\b/.test(clouds)) return "Rain";
  if (/FOG|\bFG\b|\bBR\b/.test(clouds)) return "Fog";
  if (/OVC/.test(clouds)) return "Overcast";
  if (/BKN/.test(clouds)) return "Broken cloud";
  if (/SCT/.test(clouds)) return "Partly cloudy";
  if (/FEW/.test(clouds)) return "A few clouds";
  if (/SKC|CLR|NSC|NCD|CAVOK/.test(clouds)) return "Clear";
  return label(report?.summary) || "Not reported";
}

/** One line of a fact, with its value given as nodes so a number can carry a
 * colour the words around it do not. */
function factNode(mark, name, nodes) {
  const value = el("b", { class: "efb-log-fact-v" });
  value.append(...nodes);
  return el("div", { class: "efb-log-fact" }, [
    el("span", { class: "efb-log-fact-ic", "aria-hidden": "true" }, [glyph(mark)]),
    el("span", { class: "efb-log-fact-l", text: name }),
    value,
  ]);
}

/** One line of a fact: its mark, its name, and what it says. */
function factRow(mark, name, value) {
  return factNode(mark, name, [document.createTextNode(String(value))]);
}

/** The landing, with its rate in the same band colour the strip prints. */
function touchdownRow(entry, rate) {
  const nodes = [];
  if (Number.isFinite(Number(rate))) {
    nodes.push(
      el("span", {
        class: `efb-log-fpm is-${landingBand(rate)}`,
        text: `${num(rate)} FPM`,
      })
    );
  }
  if (entry.runway) {
    nodes.push(document.createTextNode(`${nodes.length ? " \u00b7 " : ""}RWY ${entry.runway}`));
  }
  if (entry.approaches) {
    nodes.push(
      document.createTextNode(`${nodes.length ? " \u00b7 " : ""}${entry.approaches} APP`)
    );
  }
  if (!nodes.length) nodes.push(document.createTextNode("\u2014"));
  return factNode("landing", "TOUCHDOWN", nodes);
}

/** The route as an estimate: the line between the two fields, taken from the
 * ends of the trail (they are the fields) or from the field table, plus the
 * line-up a straight line leaves out. Never the flown distance. */
function routeNm(entry) {
  const track = samples(entry);
  let from = null;
  let to = null;
  if (track.length >= 2) {
    from = [Number(track[0][1]) / 100, Number(track[0][2]) / 100];
    to = [
      Number(track[track.length - 1][1]) / 100,
      Number(track[track.length - 1][2]) / 100,
    ];
  } else {
    const dep = (airports || []).find((airport) => airport.icao === label(entry.departure?.icao));
    const arr = (airports || []).find((airport) => airport.icao === label(entry.arrival?.icao));
    if (dep && arr) {
      from = [Number(dep.x) / 100, Number(dep.y) / 100];
      to = [Number(arr.x) / 100, Number(arr.y) / 100];
    }
  }
  if (!from || !to) return 0;
  if (![from[0], from[1], to[0], to[1]].every(Number.isFinite)) return 0;
  return Math.round(Math.hypot(to[0] - from[0], to[1] - from[1]) / MAP_NM + ROUTE_LINEUP_NM);
}

function paintFacts(entry) {
  const rate = Number(entry.landingFpm);
  const nm = flown(entry).nm;
  const avg = averageSpeed(entry);
  const airframe = [label(entry.aircraft), label(entry.type).toUpperCase()]
    .filter(Boolean)
    .filter((value, index, all) => all.indexOf(value) === index)
    .join(" \u00b7 ");
  view.viewerFacts.replaceChildren(
    el("span", { class: "efb-log-facts-t", text: "CREW" }),
    // The player who flew it, and the callsign the game knew them by: two
    // different names, and a record that loses one loses half of who flew.
    factRow(
      "pilot",
      "PILOT",
      label(entry.player) || label(entry.ingame) || label(entry.callsign) || "\u2014"
    ),
    factRow("id", "IN-GAME CALLSIGN", label(entry.ingame) || "\u2014"),
    el("span", { class: "efb-log-facts-t", text: "FLIGHT" }),
    factRow("plane", "AIRCRAFT", airframe || "\u2014"),
    factRow(
      "calendar",
      "FLOWN",
      `${shortDate(entry.date || entry.onUtc)} \u00b7 ${clockUtc(entry.offUtc)}\u2013${clockUtc(entry.onUtc)}`
    ),
    factRow(
      "clock",
      "TIME",
      `${hhmm(entry.blockSeconds)} \u00b7 AIRBORNE ${hhmm(entry.airborneSeconds)}`
    ),
    // The miles the trail was measured over, never the filed route: a flight
    // that diverted did not fly the plan, and the record says what happened.
    factRow("distance", "DISTANCE FLOWN", Number(nm) ? `${num(Math.round(nm))} NM` : "\u2014"),
    // The route as filed, approximated: the straight line between the fields
    // plus the four miles of line-up, so it reads as a plan and not as track.
    factRow("route", "DISTANCE ROUTE", routeNm(entry) ? `\u2248 ${num(routeNm(entry))} NM` : "\u2014"),
    factRow("altitude", "MAX ALT", height(entry.maxAltFt) || "\u2014"),
    factRow("speed", "AVG SPEED", avg > 0 ? `${num(Math.round(avg))} KT` : "\u2014"),
    factRow("speed", "MAX SPEED", entry.maxGsKt ? `${num(entry.maxGsKt)} KT` : "\u2014"),
    touchdownRow(entry, rate)
  );
}

/** The two skies of the flight, drawn as the weather page draws them: the sky
 * in a glyph and a word, the air beside it, then wind, cloud, QNH and warmth. */
function paintWeather(departure, arrival) {
  view.viewerWx.replaceChildren(
    wxCard("Departure", departure),
    wxCard("Arrival", arrival)
  );
}

/** The pressure setting as the ATIS gave it: QNH in hPa, or altimeter in inHg. */
function pressureReading(report) {
  const kind = String(report?.pressureKind || "").toLowerCase();
  if (kind === "altimeter" && report?.altimeterInHg !== null && report?.altimeterInHg !== undefined) {
    return { label: "ALTIMETER", value: `${Number(report.altimeterInHg).toFixed(2)} inHg` };
  }
  if (report?.qnh !== null && report?.qnh !== undefined && report?.qnh !== "") {
    return { label: "QNH", value: `Q${Math.round(Number(report.qnh))} hPa` };
  }
  return { label: "QNH", value: "\u2014" };
}

function wxCard(role, airport) {
  const report = airport?.weather || null;
  const head = el("div", { class: "efb-wx-head" }, [
    el("b", { text: `${role} ${airport?.icao || "----"}` }),
    el("span", { text: report?.letter ? `ATIS ${label(report.letter)}` : "No ATIS" }),
  ]);
  if (!report) {
    return el("div", { class: "efb-wx-card is-empty" }, [
      head,
      el("div", {
        class: "efb-log-wx-none",
        text: "THIS FIELD'S ATIS WAS NOT RECORDED ON THE FLIGHT",
      }),
    ]);
  }
  const kind = wxKind(report);
  const temp = Number(report.temperatureC);
  const pressure = pressureReading(report);
  const tempValue = el("b", {});
  tempValue.append(
    document.createTextNode(Number.isFinite(temp) ? String(Math.round(temp)) : "\u2014")
  );
  tempValue.append(el("i", { text: "\u00b0C" }));
  return el("div", { class: "efb-wx-card" }, [
    head,
    el("div", { class: "efb-wx-hero" }, [
      el("span", { class: `efb-wx-glyph is-${kind}`, "aria-hidden": "true" }, [wxGlyph(kind)]),
      el("div", { class: "efb-wx-hero-main" }, [
        el("b", { text: skyWord(report) }),
        el("span", { text: label(report.clouds) || label(report.summary) || "" }),
      ]),
      el("div", { class: "efb-wx-temp" }, [tempValue, el("span", { text: pressure.value })]),
    ]),
    el("div", { class: "efb-wx-grid" }, [
      wxCell("Wind", label(report.wind).toUpperCase() || "\u2014"),
      wxCell("Cloud", label(report.clouds) || "\u2014"),
      wxCell(pressure.label, pressure.value),
      wxCell("Temp", Number.isFinite(temp) ? `${Math.round(temp)}\u00b0C` : "\u2014"),
    ]),
  ]);
}

function wxCell(name, value) {
  return el("div", { class: "efb-cell" }, [
    el("span", { text: name }),
    el("b", { text: value }),
  ]);
}

function closeViewer() {
  if (!view) return;
  // Leaving the flight writes what was typed on it rather than dropping it.
  if (view.flushNote) view.flushNote();
  view.viewer.hidden = true;
  openId = null;
}

/**
 * Draw the trail the tracker kept, and put the slider on it.
 *
 * The points are world studs already, so the map only has to fit them: the
 * same picture as the moving map, with no second projection to disagree with
 * it. A flight from before the trail was kept has none, and the sheet says so
 * rather than drawing a line between two airports that was never flown.
 */
function drawTrail(entry) {
  if (!view) return false;
  const track = samples(entry);
  view.trail.setAttribute("points", "");
  view.flown.replaceChildren();
  view.ends.replaceChildren();
  view.ports.replaceChildren();
  view.readout.textContent = "";
  view.slider.disabled = track.length < 2;
  view.slider.max = String(Math.max(0, track.length - 1));
  view.slider.value = String(Math.max(0, track.length - 1));
  view.track = track;
  if (track.length < 2) {
    if (view.fields) view.fields.replaceChildren();
    return false;
  }

  // The world, in the units the coast is drawn in: hundredths of a stud, y
  // running south like the game's own map. The chart is a viewBox onto that
  // world, so a drag moves the window and never redraws the ground under it.
  const wx = track.map((point) => Number(point[1]) / 100);
  const wy = track.map((point) => Number(point[2]) / 100);
  view.altitudes = track.map((point) => Number(point[3]) || 0);
  view.trail.setAttribute(
    "points",
    wx.map((x, index) => `${x.toFixed(2)},${wy[index].toFixed(2)}`).join(" ")
  );

  // The whole flight in the window before the pilot touches it: a route that
  // opens half cut has to be dragged before it can be read.
  fitTrail(wx, wy);
  const unit = trailView.span / MAP_W;

  const first = [wx[0], wy[0]];
  const last = [wx[wx.length - 1], wy[wy.length - 1]];
  view.ends.append(
    svgNode("circle", {
      class: "efb-log-end",
      cx: first[0].toFixed(2),
      cy: first[1].toFixed(2),
      r: (unit * 3.2).toFixed(3),
    }),
    svgNode("circle", {
      class: "efb-log-end is-arrival",
      cx: last[0].toFixed(2),
      cy: last[1].toFixed(2),
      r: (unit * 3.2).toFixed(3),
    })
  );
  const departure = entry.departure || {};
  const arrival = entry.arrival || {};
  for (const [point, icao, side] of [
    [first, departure.icao, -1],
    [last, arrival.icao, 1],
  ]) {
    if (!icao) continue;
    const label = svgNode("text", {
      class: "efb-log-port",
      x: (point[0] + side * unit * 6).toFixed(2),
      y: (point[1] - unit * 8).toFixed(2),
      "text-anchor": side < 0 ? "end" : "start",
      style: `font-size:${(unit * 9).toFixed(3)}px`,
    });
    label.textContent = icao;
    view.ports.append(label);
  }

  // The ground the flight crossed, and the two fields at their runways - the
  // map page's own layers, in the map page's own units.
  loadGround().then(({ coast, bounds }) => {
    if (!view) return;
    view.land.innerHTML = coast;
    view.fir.innerHTML = bounds;
  });
  paintFields(entry);
  paintGround(entry);

  paintTrail();
  scrub(track.length - 1);
  return true;
}

/** Put the aircraft at one sample, and the trail behind it, revealed. */
function scrub(index) {
  if (!view) return;
  const track = view.track || [];
  if (track.length < 2) return;
  const at = Math.max(0, Math.min(track.length - 1, Math.round(Number(index) || 0)));
  const point = track[at];
  placePlane(at);
  // The flown part of the trail, leg by leg, in the colour of the height it
  // was flown at: green on the deck, yellow, orange, red, violet, black on top.
  const legs = [];
  for (let step = 1; step <= at; step += 1) {
    const from = track[step - 1];
    const to = track[step];
    legs.push(
      svgNode("line", {
        class: "efb-log-leg-line",
        x1: (Number(from[1]) / 100).toFixed(3),
        y1: (Number(from[2]) / 100).toFixed(3),
        x2: (Number(to[1]) / 100).toFixed(3),
        y2: (Number(to[2]) / 100).toFixed(3),
        stroke: altitudeColour((Number(from[3]) + Number(to[3])) / 2),
      })
    );
  }
  view.flown.replaceChildren(...legs);
  view.readout.textContent = `T+${hhmmss(point[0])}  \u00b7  ${height(point[3]) || "0 FT"}  \u00b7  ${num(
    point[4]
  )} KT`;
  view.slider.value = String(at);
}

/** Where the sheet's chart is looking, in world units. */
const trailView = { cx: 0, cy: 0, span: 60, at: 0, fit: null };

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/** Put the aircraft at a sample, turned onto its course. */
function placePlane(index) {
  const track = view?.track || [];
  if (track.length < 2) return;
  const at = Math.max(0, Math.min(track.length - 1, Math.round(Number(index) || 0)));
  trailView.at = at;
  const point = track[at];
  const before = track[Math.max(0, at - 1)];
  const after = track[Math.min(track.length - 1, at + 1)];
  // Heading clockwise from north, which is what a screen rotation wants: the
  // symbol points up the screen, and the map's y runs south.
  const heading = (Math.atan2(after[1] - before[1], -(after[2] - before[2])) * 180) / Math.PI;
  // The silhouette is drawn in its own units, so the window's scale sets its
  // size: an aeroplane the same few pixels across at every zoom.
  const scale = Math.max((trailView.span / MAP_W) * 0.62, 0.0001);
  view.plane.setAttribute(
    "transform",
    `translate(${(Number(point[1]) / 100).toFixed(3)} ${(Number(point[2]) / 100).toFixed(3)}) ` +
      `rotate(${heading.toFixed(1)}) scale(${scale.toFixed(4)})`
  );
}

/** Fit the whole flight in the window, with air round it and a floor under the
 * zoom, so a route never opens with a threshold half off the edge. */
function fitTrail(xs, ys) {
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  let across = Math.max((maxX - minX) * 1.24, MAP_MIN_NM * MAP_NM);
  let down = across * (MAP_H / MAP_W);
  if ((maxY - minY) * 1.24 > down) {
    down = (maxY - minY) * 1.24;
    across = down * (MAP_W / MAP_H);
  }
  trailView.cx = (minX + maxX) / 2;
  trailView.cy = (minY + maxY) / 2;
  trailView.span = clamp(across, MAP_MIN_SPAN, MAP_MAX_SPAN);
  trailView.fit = { cx: trailView.cx, cy: trailView.cy, span: trailView.span };
  trailView.at = Math.max(0, (view?.track?.length || 1) - 1);
  paintTrail();
}

/** Paint the window: the viewBox onto the world, and the marks that must not
 * grow with it. Nothing here redraws the ground or the trail. */
function paintTrail() {
  if (!view?.mapSvg) return;
  trailView.cx = clamp(
    trailView.cx,
    WORLD.x0 - trailView.span * 0.2,
    WORLD.x1 + trailView.span * 0.2
  );
  trailView.cy = clamp(
    trailView.cy,
    WORLD.y0 - trailView.span * 0.2,
    WORLD.y1 + trailView.span * 0.2
  );
  const spanY = trailView.span * (MAP_H / MAP_W);
  view.mapSvg.setAttribute(
    "viewBox",
    `${(trailView.cx - trailView.span / 2).toFixed(3)} ${(trailView.cy - spanY / 2).toFixed(3)} ` +
      `${trailView.span.toFixed(3)} ${spanY.toFixed(3)}`
  );
  view.mapSvg.classList.toggle("is-close", trailView.span <= MAP_GROUND_SPAN);
  // Pavement markings have a window of their own: too far and a runway is a
  // hairline, too close and its digits are the whole chart.
  view.mapSvg.classList.toggle(
    "is-pavement",
    trailView.span >= 4 && trailView.span <= MAP_GROUND_SPAN
  );
  // One number sizes every mark that must stay a symbol: world units in a map
  // pixel, the same rule the map page uses for its own dots and labels.
  const unit = trailView.span / MAP_W;
  for (const dot of view.ends.querySelectorAll(".efb-log-end")) {
    dot.setAttribute("r", (unit * 3.2).toFixed(3));
  }
  for (const text of view.ports.querySelectorAll(".efb-log-port")) {
    text.style.fontSize = `${(unit * 9).toFixed(3)}px`;
  }
  placePlane(trailView.at);
  paintTrailScale(unit);
}

/** A bar whose length is the round distance it says it is. */
function paintTrailScale(unit) {
  if (!view?.scaleBar) return;
  let nm = MAP_BARS[0];
  for (const candidate of MAP_BARS) {
    if ((candidate * MAP_NM) / unit <= 110) nm = candidate;
    else break;
  }
  view.scaleBar.style.width = `${Math.round(clamp((nm * MAP_NM) / unit, 14, 110))}px`;
  view.scaleDist.textContent = nm < 0.2 ? `${Math.round(nm * 1852)} M` : `${nm} NM`;
}

/** Zoom about a point of the window, in pixels from its top-left. */
function zoomTrail(factor, px, py) {
  if (!view?.mapBox) return;
  const rect = view.mapBox.getBoundingClientRect();
  const width = Math.max(rect.width, 1);
  const height = Math.max(rect.height, 1);
  const spanY = trailView.span * (MAP_H / MAP_W);
  const beforeX = trailView.cx - trailView.span / 2 + (px / width) * trailView.span;
  const beforeY = trailView.cy - spanY / 2 + (py / height) * spanY;
  trailView.span = clamp(trailView.span * factor, MAP_MIN_SPAN, MAP_MAX_SPAN);
  const nextY = trailView.span * (MAP_H / MAP_W);
  trailView.cx = beforeX + trailView.span / 2 - (px / width) * trailView.span;
  trailView.cy = beforeY + nextY / 2 - (py / height) * nextY;
  paintTrail();
}

/** Drag, wheel, pinch and the keys, exactly as the map page binds them. */
function bindTrailMap(root, box) {
  const pointers = new Map();
  let pinch = 0;
  const SLOP = 4;

  const local = (event) => {
    const rect = box.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top, rect };
  };

  box.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (
      event.target?.closest?.(
        "button, a, input, select, textarea, label, summary, [contenteditable], [role=button]"
      )
    ) {
      return;
    }
    pointers.set(event.pointerId, { ...local(event), moved: false });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = Math.hypot(a.x - b.x, a.y - b.y);
    }
  });

  box.addEventListener("pointermove", (event) => {
    const last = pointers.get(event.pointerId);
    if (!last) return;
    const here = local(event);
    if (!last.moved) {
      // The first few pixels belong to a hand holding the mouse still.
      if (Math.hypot(here.x - last.x, here.y - last.y) < SLOP) return;
      pointers.set(event.pointerId, { ...here, moved: true });
      try {
        box.setPointerCapture(event.pointerId);
      } catch {
        /* no capture: dragging inside the window still moves the map */
      }
      root.classList.add("is-grabbing");
      return;
    }
    pointers.set(event.pointerId, here);
    if (pointers.size > 1) {
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch > 0 && distance > 0) {
        zoomTrail(pinch / distance, (a.x + b.x) / 2, (a.y + b.y) / 2);
      }
      pinch = distance;
      return;
    }
    const dx = here.x - last.x;
    const dy = here.y - last.y;
    if (Math.hypot(dx, dy) < 0.4) return;
    const unit = (trailView.span / Math.max(here.rect.width, 1)) * MAP_PAN_GAIN;
    trailView.cx -= dx * unit;
    trailView.cy -= dy * unit;
    paintTrail();
  });

  const release = (event) => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = 0;
    if (!pointers.size) root.classList.remove("is-grabbing");
  };
  box.addEventListener("pointerup", release);
  box.addEventListener("pointercancel", release);

  box.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const { x, y, rect } = local(event);
      const step = Math.exp(clamp(event.deltaY, -200, 200) * MAP_WHEEL_RATE);
      zoomTrail(step, x, y);
      if (!rect.width) return;
    },
    { passive: false }
  );

  box.addEventListener("dblclick", (event) => {
    const { x, y } = local(event);
    zoomTrail(1 / 2, x, y);
  });

  const centre = () => {
    if (trailView.fit) {
      trailView.cx = trailView.fit.cx;
      trailView.cy = trailView.fit.cy;
      trailView.span = trailView.fit.span;
      paintTrail();
    }
  };

  root.addEventListener("keydown", (event) => {
    const rect = box.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    if (event.key === "+" || event.key === "=") zoomTrail(1 / MAP_BUTTON_ZOOM, cx, cy);
    else if (event.key === "-" || event.key === "_") zoomTrail(MAP_BUTTON_ZOOM, cx, cy);
    else if (event.key === "0") centre();
    else if (event.key.startsWith("Arrow")) {
      const step = trailView.span * 0.18;
      if (event.key === "ArrowLeft") trailView.cx -= step;
      if (event.key === "ArrowRight") trailView.cx += step;
      if (event.key === "ArrowUp") trailView.cy -= step;
      if (event.key === "ArrowDown") trailView.cy += step;
      paintTrail();
    } else return;
    event.preventDefault();
  });

  root.querySelector(".efb-map-nav").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-act]");
    if (!button) return;
    const rect = box.getBoundingClientRect();
    if (button.dataset.act === "in") zoomTrail(1 / MAP_BUTTON_ZOOM, rect.width / 2, rect.height / 2);
    else if (button.dataset.act === "out") zoomTrail(MAP_BUTTON_ZOOM, rect.width / 2, rect.height / 2);
    else centre();
  });
}

/**
 * The chart's compass rose, the map page's own drawing.
 *
 * A ring, a tick every fifteen degrees with the quarters standing longest, the
 * eight points named inside, and a star whose north half is filled and whose
 * south half is left open. The window is north-up, so nothing on it turns: it
 * is a scale, not an instrument. Copied from the map page rather than
 * re-invented, so the sheet and the chart cannot disagree about north.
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
  for (const [deg, name] of [
    [0, "N"],
    [45, "NE"],
    [90, "E"],
    [135, "SE"],
    [180, "S"],
    [225, "SW"],
    [270, "W"],
    [315, "NW"],
  ]) {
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

/**
 * The two aerodromes, as the game's own ground charts.
 *
 * The strip is the shape wanted from far out; under it, the charts are what the
 * aeroplane is actually standing on. Tokyo's 02/20 sits past the drawn coastline
 * of the coast layer, so without them its landing reads as water even when the
 * strip is in the right place.
 */
async function paintGround(entry) {
  if (!view?.ground) return;
  const wanted = [
    ...new Set(
      [entry?.departure?.icao, entry?.arrival?.icao]
        .filter(Boolean)
        .map((icao) => String(icao).toUpperCase())
    ),
  ];
  const parts = await Promise.all(
    wanted.map(async (icao) => {
      try {
        const response = await fetch(`/map/${encodeURIComponent(icao)}/ground.svg?v=2`);
        if (!response?.ok) return "";
        const text = await response.text();
        if (!/<(path|polygon|polyline|circle|rect|g)\b/i.test(text)) return "";
        return text.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
      } catch {
        return "";
      }
    })
  );
  if (view?.ground) view.ground.innerHTML = parts.join("");
}

/** The two fields of the flight, drawn as their runways the way the map page
 * draws every field: a strip at the heading and length the feed publishes, with
 * its designators painted on the pavement once the window is close enough. */
async function paintFields(entry) {
  if (!view?.fields) return;
  const airports = await loadAirports();
  if (!view?.fields) return;
  const wanted = new Set(
    [entry?.departure?.icao, entry?.arrival?.icao]
      .filter(Boolean)
      .map((icao) => String(icao).toUpperCase())
  );
  view.fields.innerHTML = airports
    .filter(
      (airport) =>
        wanted.has(String(airport?.icao || "").toUpperCase()) &&
        Number.isFinite(airport?.x) &&
        Number.isFinite(airport?.y)
    )
    .map(airportArt)
    .join("");
}

/** A published length - "1,319m/4,329ft" - in feet, or 0 when unreadable. */
function publishedFt(runway) {
  const text = String(runway?.length || "");
  const feet = /([\d,]+(?:\.\d+)?)\s*ft/i.exec(text);
  if (feet) return Number(feet[1].replace(/,/g, ""));
  const metres = /([\d,]+(?:\.\d+)?)\s*m/i.exec(text);
  if (metres) return Number(metres[1].replace(/,/g, "")) * 3.28084;
  return 0;
}

const RUNWAY_WIDTH = 0.8; // fallback world units for a runway with no chart outline
const RUNWAY_GAP = 2; // between the centre lines of parallel strips

/**
 * One airport's runways as strips in world units.
 *
 * The charts measure each runway's own centre and heading; the field reference
 * is a symbol position, not a runway, so a strip drawn there lands beside the
 * pavement at a field like Tokyo, whose 02/20 sits at the aerodrome's edge.
 */
function runwayStrips(airport) {
  const rows = [];
  for (const runway of airport.runways || []) {
    const end = String(runway.runway || "").split("/")[0].trim();
    const number = Number.parseInt(end, 10);
    const feet = publishedFt(runway);
    if (!Number.isFinite(number) || !(feet > 0)) continue;
    const charted =
      Number.isFinite(runway.x) &&
      Number.isFinite(runway.y) &&
      Number.isFinite(runway.heading);
    // The strip follows the chart outline: measured length and width where the
    // chart has them, published length and the default width otherwise.
    const measuredFt = charted && Number(runway.lengthFt) > 0 ? Number(runway.lengthFt) : feet;
    const widthFt = charted ? Number(runway.widthFt) : 0;
    rows.push({
      heading: charted ? runway.heading : (number % 36) * 10,
      length: measuredFt / 1.8372678 / 100,
      width: widthFt > 0 ? widthFt / 1.8372678 / 100 : RUNWAY_WIDTH,
      ends: String(runway.runway || "")
        .split("/")
        .map((part) => part.trim())
        .slice(0, 2),
      x: (charted ? runway.x : airport.x) / 100,
      y: (charted ? runway.y : airport.y) / 100,
      charted,
    });
  }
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

/** One field as its pavement: the same shapes and classes the map page uses. */
function airportArt(airport) {
  const x = airport.x / 100;
  const y = airport.y / 100;
  const strips = runwayStrips(airport);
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
            number(strip, strip.ends[0], -1, 90) +
            number(strip, strip.ends[1], 1, -90) +
            "</g>"
        )
        .join("")
    : `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1"/>`;
  return `<g class="efb-apt">${shape}</g>`;
}

/** The fields the feed publishes, fetched once and kept for every flight. */
let airports = null;

async function loadAirports() {
  if (airports) return airports;
  airports = [];
  try {
    const response = await fetch("/api/meta");
    if (!response?.ok) return airports;
    const payload =
      typeof response.json === "function" ? await response.json() : JSON.parse(await response.text());
    if (Array.isArray(payload?.airports)) airports = payload.airports;
  } catch {
    /* an offline deck still draws the trail, just without the pavement */
  }
  return airports;
}

/** A string safe to put in the markup the layers are handed as text. */
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]
  );
}

/** A flight's usable trail: five numbers a point, all finite. */
function samples(entry) {
  return (Array.isArray(entry.track) ? entry.track : []).filter(
    (point) =>
      Array.isArray(point) &&
      point.length >= 5 &&
      point.every((value) => Number.isFinite(Number(value)))
  );
}

/** The colour of a height flown: the climb's own order, blended between stops. */
function altitudeColour(feet) {
  const value = Number(feet) || 0;
  let low = ALTITUDE_STOPS[0];
  let high = ALTITUDE_STOPS[ALTITUDE_STOPS.length - 1];
  for (let index = 1; index < ALTITUDE_STOPS.length; index += 1) {
    if (value <= ALTITUDE_STOPS[index][0]) {
      low = ALTITUDE_STOPS[index - 1];
      high = ALTITUDE_STOPS[index];
      break;
    }
  }
  if (value >= high[0]) return `rgb(${high[1].join(", ")})`;
  const span = Math.max(high[0] - low[0], 1);
  const share = Math.min(1, Math.max(0, (value - low[0]) / span));
  const mix = low[1].map((channel, index) => Math.round(channel + (high[1][index] - channel) * share));
  return `rgb(${mix.join(", ")})`;
}

/** The coast and the airspace, fetched once and kept for every flight opened. */
let ground = null;

async function loadGround() {
  if (ground) return ground;
  const pull = async (name) => {
    try {
      const response = await fetch(`/map/${name}.svg?v=2`);
      if (!response.ok) return "";
      const text = await response.text();
      // Anything that is not map art is not the map: a stubbed fetch in a test
      // must not paint JSON into the sheet.
      if (!/<(path|polygon|polyline|circle|rect|g)\b/i.test(text)) return "";
      return text.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
    } catch {
      return "";
    }
  };
  const [coast, bounds] = await Promise.all([pull("coast"), pull("boundaries")]);
  ground = { coast, bounds };
  return ground;
}

/** The track fitted into a box, as [x, y] pairs in that box's own units. */
function fit(track, width, height, pad) {
  const { px, py } = projection(track, width, height, pad, pad);
  return track.map((point) => [px(point[1]), py(point[2])]);
}

/**
 * The trail's projection into the map box: world x runs right, and world y is
 * flipped because it counts north while screen y counts down. One scale fits
 * the whole track inside the padded box, so the flight's shape is its own.
 */
function projection(track, width, height, padX, padY) {
  const xs = track.map((point) => Number(point[1]));
  const ys = track.map((point) => Number(point[2]));
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const scale = Math.min(
    (width - 2 * padX) / Math.max(maxX - minX, 1),
    (height - 2 * padY) / Math.max(maxY - minY, 1)
  );
  const centreX = (minX + maxX) / 2;
  const centreY = (minY + maxY) / 2;
  return {
    px: (x) => width / 2 + (Number(x) - centreX) * scale,
    py: (y) => height / 2 + (Number(y) - centreY) * scale,
  };
}

function svgNode(tag, attrs = {}, children = []) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function height(feet) {
  const value = Number(feet);
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value >= 18000) return `FL${String(Math.round(value / 100)).padStart(3, "0")}`;
  return `${num(value)} FT`;
}

/** The arrival's ATIS in one line: the wind you landed in, and the air. */
function weather(report) {
  if (!report) return "NO ATIS";
  const parts = [];
  if (report.wind) parts.push(String(report.wind));
  if (Number.isFinite(Number(report.temperatureC))) parts.push(`${num(report.temperatureC)}\u00b0C`);
  const pressure = pressureReading(report);
  if (pressure.value !== "\u2014") parts.push(pressure.value);
  return parts.join(" \u00b7 ") || "NO ATIS";
}

/** A stored timestamp as the clock time alone: "08:00Z". */
function clockUtc(value) {
  const when = new Date(label(value));
  if (!Number.isFinite(when.getTime())) return "\u2014";
  const hours = String(when.getUTCHours()).padStart(2, "0");
  const minutes = String(when.getUTCMinutes()).padStart(2, "0");
  return `${hours}:${minutes}Z`;
}

/** The flight's own clock: the day it happened and the minute, in UTC. */
function exactStamp(value) {
  const text = label(value);
  const when = new Date(text);
  if (!text || !Number.isFinite(when.getTime())) return shortDate(text);
  const hours = String(when.getUTCHours()).padStart(2, "0");
  const minutes = String(when.getUTCMinutes()).padStart(2, "0");
  return `${shortDate(text)} \u00b7 ${hours}:${minutes}Z`;
}

/** "2026-10-25" as "25 OCT 2026". */
function shortDate(value) {
  const text = label(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!match) return text;
  const month = MONTHS[Number(match[2]) - 1] || "";
  return `${match[3]} ${month} ${match[1]}`;
}

/** Seconds as hh:mm, the way a block time is written. */
function hhmm(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return `${String(Math.floor(total / 3600)).padStart(2, "0")}:${String(
    Math.floor((total % 3600) / 60)
  ).padStart(2, "0")}`;
}

/** Seconds as hh:mm:ss, the way a trail's clock is read. */
function hhmmss(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return `${String(Math.floor(total / 3600)).padStart(2, "0")}:${String(
    Math.floor((total % 3600) / 60)
  ).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}
