// The aircraft photographs, matched to a flight strip.
//
// One folder in the deck's assets (`assets/photos/`) holds photographs named
// for the operator and the airframe - `aca_b737_1.png`, or the aircraft alone as
// `c172_1.png` - with `credits.txt` beside them naming whoever gave each one.
// The folder is read through the engine rather than listed here, so a
// photograph dropped in while the deck is open is picked up on the next read
// with no list to maintain.

import { asset } from "./util.js?v=21";
import { airlineCode } from "./airlines.js?v=7";
//
// Both the operator and the aeroplane must fit: a photograph of another model
// in the same livery is not a stand-in for the one the pilot flew.
//
// Two flights of the same aeroplane take the next photograph in turn, and a
// flight after the last one wraps to the first: the album reads as a set rather
// than the same picture down the page.

const SOURCE = "/api/photos";
// The picture's file name: `aca_b737_1.png`, `aal_crj700_1.png`, `c172_1.png`.
const PHOTO_FILE = /^(.*)\.(png|jpe?g|webp|avif)$/i;
const NUMBERED = /^(.*)_(\d+)$/;
const MODEL_TOKEN = /^[a-z]{1,4}\d{1,4}[a-z]?$/;
// Models written as a word rather than a type code: `concorde`, `caravan`.
const MODEL_WORDS = { concorde: "concorde", caravan: "caravan", lineage: "e19" };
// A type code that names a model the folder writes another way: `c208_caravan`.
const MODEL_ALIASES = { c208: "caravan" };
// A prefix that names the kind of flying rather than an airline.
const NO_AIRLINE = new Set(["private"]);
// The staff livery flies under its ICAO code; the folder names it `staff`.
const OPERATOR_ALIASES = { staff: "ptc" };
// A label names the maker and the model separately: "Boeing 737-800".
const MAKERS = [
  [/\bboeing\b/i, "b"],
  [/\bairbus\b/i, "a"],
  [/\bcessna\b/i, "c"],
  [/\bantonov\b/i, "an"],
  [/\batr\b/i, "atr"],
  [/\bembraer\b/i, "e"],
  [/\bmcdonnell douglas\b/i, "md"],
];

// airline|model -> photographs of that aeroplane for that operator,
// model -> photographs that name no operator,
// airline -> photographs the operator supplied with no model in the name.
let fleet = null;
let aircraft = null;
let bare = null;
let credits = null;
let pending = null;
let readAt = 0;

// The folder is being filled while the deck is open, so the list is re-read on
// the album's own refresh beat rather than once for the life of the page.
const TTL_MS = 60000;

/** Read the folder, or hand back the list read a moment ago. */
export function loadPhotos() {
  if (fleet && Date.now() - readAt < TTL_MS) return Promise.resolve(fleet);
  if (pending) return pending;
  pending = fetch(SOURCE, { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .then((body) => {
      index(Array.isArray(body) ? body : body?.photos);
      readAt = Date.now();
      return fleet;
    })
    .catch(() => {
      // No photographs is a working deck: the strips keep their trail.
      fleet = new Map();
      aircraft = new Map();
      bare = new Map();
      credits = new Map();
      return fleet;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

function parsePhoto(name) {
  const file = PHOTO_FILE.exec(name);
  if (!file) return null;
  const numbered = NUMBERED.exec(file[1]);
  if (!numbered) return null;
  const prefix = numbered[1].toLowerCase();
  const tokens = prefix.split("_");
  let modelIndex = -1;
  let model = "";
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (MODEL_WORDS[token]) {
      modelIndex = i;
      model = MODEL_WORDS[token];
    } else if (MODEL_TOKEN.test(token)) {
      modelIndex = i;
      model = familyOf(token);
    }
  }
  if (modelIndex < 0) return { airline: prefix, model: "" };
  const before = tokens.slice(0, modelIndex);
  const modelsOnly = before.every((token) => MODEL_WORDS[token] || MODEL_TOKEN.test(token));
  return { airline: !before.length || modelsOnly ? "" : before.join("_"), model };
}

function index(entries) {
  fleet = new Map();
  aircraft = new Map();
  bare = new Map();
  credits = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = typeof entry === "string" ? entry : entry?.name;
    const credit = typeof entry === "string" ? "" : entry?.credit;
    // The folder is arranged by airline and aircraft; the folder path feeds
    // the address and the file name is what names the operator and model.
    const path = typeof entry === "object" && entry?.path ? String(entry.path) : String(name || "");
    const raw = path.split("/").pop();
    const url = asset(`/photos/${path}`);
    const parsed = parsePhoto(raw);
    if (!parsed) continue;
    const alias = OPERATOR_ALIASES[parsed.airline];
    const airline = alias || (NO_AIRLINE.has(parsed.airline) ? "" : parsed.airline);
    const { model } = parsed;
    if (airline) {
      if (model) {
        add(fleet, `${airline}|${model}`, url);
      } else {
        // An operator with no model in the file name: `adb_1.png` is this
        // operator's aircraft when no model-specific photograph fits better.
        add(bare, airline, url);
      }
    } else if (model) {
      add(aircraft, model, url);
    } else {
      continue;
    }
    if (credit) credits.set(url, credit);
  }
  for (const list of [...fleet.values(), ...aircraft.values(), ...bare.values()]) {
    list.sort();
  }
}

function add(indexed, key, url) {
  if (!indexed.has(key)) indexed.set(key, []);
  indexed.get(key).push(url);
}

/**
 * The photograph for this flight, or "" when the deck has none of it.
 *
 * Both the operator and the aeroplane must match: this airline's photograph of
 * this model. Another model in the same livery or another airline's photograph
 * of the same aeroplane is a different aircraft and does not stand in. A flight
 * that names no operator takes a photograph of the aeroplane alone.
 */
export function pickPhoto(entry, rotation = new Map()) {
  const list = listFor(entry);
  if (!list || !list.length) return "";
  const turn = rotation.get(list) || 0;
  rotation.set(list, turn + 1);
  return list[turn % list.length];
}

/** A count of what has been read, so a page can tell when it must redraw. */
export function photoStamp() {
  return `${fleet?.size || 0}:${aircraft?.size || 0}:${bare?.size || 0}`;
}

/** Whether this flight has a photograph to show, before anything is drawn. */
export function hasPhoto(entry) {
  return Boolean(listFor(entry)?.length);
}

/** Whether the deck has read any photographs at all. */
export function photoKnown() {
  return Boolean(fleet && (fleet.size || aircraft.size || bare.size));
}

/** The photographs that fit this flight, in the order they are tried. */
function listFor(entry) {
  if (!fleet) return null;
  const airline = operator(entry);
  const model = modelOf(entry);
  if (airline) {
    const named = model ? fleet.get(`${airline}|${model}`) : null;
    if (named && named.length) return named;
    return bare.get(airline) || null;
  }
  if (!model) return null;
  return aircraft.get(model) || null;
}

/** Whoever gave this photograph, as the credits file names them. */
export function photoCredit(url) {
  return (credits && credits.get(url)) || "";
}

/** The operator a callsign files under, in the folder's own lower case. */
function operator(entry) {
  const raw = text(entry.callsign) || text(entry.ingame);
  const flat = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (flat.startsWith("AIRFORCEONE") || flat.startsWith("AIRFORCE1") || flat === "AF1") {
    return "air_force_one";
  }
  if (flat.startsWith("AIRFORCETWO") || flat.startsWith("AIRFORCE2") || flat === "AF2") {
    return "air_force_two";
  }
  // Only a callsign that belongs to a known airline has an operator folder.
  // Everything else is general aviation and takes an aircraft-only photo.
  const known = airlineCode(raw) || airlineCode(text(entry.ingame));
  if (!known) return "";
  const code = known.toLowerCase();
  return OPERATOR_ALIASES[code] || code;
}

/** The aeroplane's folder key: `b737` and `b738` both become `b73`. */
function modelOf(entry) {
  for (const value of [entry.model, entry.key, entry.type, entry.aircraft]) {
    const source = text(value);
    if (!source) continue;
    // `MD-11` and `C-17` are written with a hyphen; `A320` and `c172` are not.
    const glued = source.replace(/\b([a-z]{1,4})[\s-]+(\d{1,4})\b/gi, "$1$2");
    for (const form of [source, glued]) {
      for (const token of form.toLowerCase().match(/[a-z]{1,4}\d{1,4}[a-z]?/g) || []) {
        const model = familyOf(token);
        if (model) return model;
      }
    }
    // Models the game writes as a word: "Concorde", "Cessna Caravan",
    // "Embraer Lineage 1000".
    for (const word of Object.keys(MODEL_WORDS)) {
      if (new RegExp(`\\b${word}\\b`, "i").test(source)) return MODEL_WORDS[word];
    }
    // A label names the maker and the model separately: "Boeing 737-800",
    // "Cessna 172 Skyhawk". Pair the maker with the first number in the name.
    for (const [maker, prefix] of MAKERS) {
      if (!maker.test(source)) continue;
      const digits = (source.match(/\b\d{2,4}\b/) || [])[0];
      if (!digits) continue;
      const model = familyOf(`${prefix}${digits}`);
      if (model) return model;
    }
  }
  return "";
}

/** A model reduced to its family: the letters and the first two figures. */
function familyOf(token) {
  const key = String(token || "").toLowerCase();
  if (MODEL_WORDS[key]) return MODEL_WORDS[key];
  if (MODEL_ALIASES[key]) return MODEL_ALIASES[key];
  const match = /^([a-z]+)(\d+)[a-z]*$/i.exec(key);
  return match ? `${match[1]}${match[2].slice(0, 2)}` : "";
}

function text(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}
