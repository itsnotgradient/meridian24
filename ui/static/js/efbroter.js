// The helicopter's own flight bag page: the four sums a rotary crew does
// before committing to a landing site.
//
// A helicopter's performance is not a runway number, it is a hover: density
// altitude against gross weight decides whether the machine can hold a hover
// in ground effect, out of it, or not at all; torque against its limit decides
// how much margin is left over the spot; fuel against burn decides how long
// the site can be worked. The feed supplies ground speed, position and altitude
// and nothing else useful here, so the page computes from the crew's figures
// and lets the feed turn distance into minutes.
//
// It is a planning aid. The hover ceilings themselves live in the aircraft's
// RFM performance charts, which this page deliberately does not invent.

import { el, num } from "./util.js?v=21";

const KEY = "fp24.efb.rotor";
const ISA_LAPSE = 1.98; // degrees C per 1000 ft
const ISA_SEA_LEVEL = 15;

let view = null;

export function renderRotor(body, ctx) {
  if (!view || !body.contains(view.root)) build(body);
  sync(ctx);
}

function readFields() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function saveFields() {
  if (!view) return;
  const value = (node) => node.value;
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        oat: value(view.oat),
        pressure: value(view.pressure),
        weight: value(view.weight),
        maxWeight: value(view.maxWeight),
        torque: value(view.torque),
        torqueLimit: value(view.torqueLimit),
        nr: value(view.nr),
        fuel: value(view.fuel),
        burn: value(view.burn),
        reserve: value(view.reserve),
      })
    );
  } catch {
    /* no storage: the sums still work for this session */
  }
}

function field(label, input) {
  return el("div", { class: "efb-field" }, [el("span", { text: label }), input]);
}

function number(placeholder, saved) {
  const input = el("input", { inputmode: "decimal", placeholder, autocomplete: "off" });
  if (saved !== undefined && saved !== "") input.value = String(saved);
  input.addEventListener("input", () => {
    saveFields();
    if (view) paint(view.ctx);
  });
  return input;
}

function cell(label, value = "\u2014") {
  const b = el("b", { text: value });
  const wrap = el("div", { class: "efb-cell" }, [el("span", { text: label }), b]);
  return { wrap, b };
}

function build(body) {
  body.innerHTML = "";
  const saved = readFields();
  const root = el("div", { class: "efb-aux efb-rotor" });

  // --- performance -----------------------------------------------------
  const oat = number("15", saved.oat);
  const pressure = number("0", saved.pressure);
  const weight = number("7000", saved.weight);
  const maxWeight = number("8000", saved.maxWeight);
  const density = cell("DENSITY ALT");
  const weightMargin = cell("WEIGHT MARGIN");
  const isaDev = cell("ISA DEV");
  const perfNote = el("p", { class: "efb-aux-note", text: "" });

  const perfPanel = el("div", { class: "efb-panel" }, [
    el("div", { class: "efb-panel-title" }, [
      el("span", { text: "PERFORMANCE" }),
      el("span", { text: "\u00b0C \u00b7 FT \u00b7 LB" }),
    ]),
    el("div", { class: "efb-row" }, [field("OAT", oat), field("PRESS ALT", pressure)]),
    el("div", { class: "efb-row" }, [field("GROSS WT", weight), field("MAX GROSS", maxWeight)]),
    el("div", { class: "efb-wx-grid" }, [density.wrap, weightMargin.wrap, isaDev.wrap]),
    perfNote,
  ]);

  // --- power -----------------------------------------------------------
  const torque = number("80", saved.torque);
  const torqueLimit = number("100", saved.torqueLimit);
  const nr = number("100", saved.nr);
  const torqueMargin = cell("TORQUE MARGIN");
  const nrCell = cell("NR");
  const nrMargin = cell("NR MARGIN");
  const powerNote = el("p", { class: "efb-aux-note", text: "" });

  const powerPanel = el("div", { class: "efb-panel" }, [
    el("div", { class: "efb-panel-title" }, [
      el("span", { text: "POWER" }),
      el("span", { text: "% TORQUE \u00b7 % NR" }),
    ]),
    el("div", { class: "efb-row" }, [field("TORQUE", torque), field("LIMIT", torqueLimit), field("NR", nr)]),
    el("div", { class: "efb-wx-grid" }, [torqueMargin.wrap, nrCell.wrap, nrMargin.wrap]),
    powerNote,
  ]);

  // --- fuel ------------------------------------------------------------
  const fuel = number("900", saved.fuel);
  const burn = number("450", saved.burn);
  const reserve = number("120", saved.reserve);
  const endurance = cell("ENDURANCE");
  const toDest = cell("TO THE FIELD");
  const reserveMargin = cell("FUEL MARGIN");
  const fuelNote = el("p", { class: "efb-aux-note", text: "" });

  const fuelPanel = el("div", { class: "efb-panel" }, [
    el("div", { class: "efb-panel-title" }, [
      el("span", { text: "FUEL" }),
      el("span", { text: "LB \u00b7 LB/H \u00b7 MIN" }),
    ]),
    el("div", { class: "efb-row" }, [field("FUEL", fuel), field("BURN", burn), field("RESERVE", reserve)]),
    el("div", { class: "efb-wx-grid" }, [endurance.wrap, toDest.wrap, reserveMargin.wrap]),
    fuelNote,
  ]);

  root.append(perfPanel, powerPanel, fuelPanel);
  body.append(root);
  view = {
    root,
    oat,
    pressure,
    weight,
    maxWeight,
    torque,
    torqueLimit,
    nr,
    fuel,
    burn,
    reserve,
    density,
    weightMargin,
    isaDev,
    perfNote,
    torqueMargin,
    nrCell,
    nrMargin,
    powerNote,
    endurance,
    toDest,
    reserveMargin,
    fuelNote,
    ctx: null,
  };
  sync(null);
}

function valueOf(node) {
  const raw = String(node.value).replace(/[^\d.-]/g, "");
  return raw === "" || raw === "-" ? NaN : Number(raw);
}

function fmtMinutes(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0) return "\u2014";
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return `${hours}:${String(rest).padStart(2, "0")}`;
}

function sync(ctx) {
  if (!view) return;
  view.ctx = ctx || view.ctx;
  paint(view.ctx);
}

function paint(ctx) {
  if (!view) return;
  // The feed's own altitude fills the pressure-altitude box once, so the sum
  // starts from where the helicopter actually is; after that the crew's typing
  // wins.
  if (!view.pressure.value) {
    const alt = Number(ctx?.me?.alt);
    if (Number.isFinite(alt) && alt !== 0) view.pressure.value = String(Math.round(alt));
  }

  const pressureAlt = valueOf(view.pressure);
  const oat = valueOf(view.oat);
  const weight = valueOf(view.weight);
  const maxWeight = valueOf(view.maxWeight);

  if (!Number.isFinite(pressureAlt) || !Number.isFinite(oat)) {
    view.density.b.textContent = "\u2014";
    view.isaDev.b.textContent = "\u2014";
    view.isaDev.wrap.classList.remove("is-alert");
    view.perfNote.textContent = "Pressure altitude and OAT give density altitude.";
  } else {
    const isa = ISA_SEA_LEVEL - ISA_LAPSE * (pressureAlt / 1000);
    const deviation = oat - isa;
    const densityAlt = pressureAlt + 120 * deviation;
    view.density.b.textContent = `${num(Math.round(densityAlt))} FT`;
    view.isaDev.b.textContent = `${deviation >= 0 ? "+" : "\u2212"}${num(Math.abs(deviation), 1)}\u00b0C`;
    view.density.wrap.classList.toggle("is-alert", deviation > 10);
    view.isaDev.wrap.classList.toggle("is-alert", deviation > 10);
    view.perfNote.textContent =
      deviation > 10
        ? "Hot and high: hover performance falls away quickly here."
        : "Density altitude is pressure altitude corrected for temperature.";
  }

  if (!Number.isFinite(weight) || !Number.isFinite(maxWeight) || maxWeight <= 0) {
    view.weightMargin.b.textContent = "\u2014";
    view.weightMargin.wrap.classList.remove("is-alert");
  } else {
    const margin = maxWeight - weight;
    view.weightMargin.b.textContent = `${margin >= 0 ? "+" : "\u2212"}${num(Math.abs(margin))} LB`;
    view.weightMargin.wrap.classList.toggle("is-alert", margin < 0);
  }

  const torque = valueOf(view.torque);
  const limit = valueOf(view.torqueLimit);
  if (!Number.isFinite(torque) || !Number.isFinite(limit) || limit <= 0) {
    view.torqueMargin.b.textContent = "\u2014";
    view.torqueMargin.wrap.classList.remove("is-alert");
    view.powerNote.textContent = "Torque against its limit is the margin over the spot.";
  } else {
    const margin = limit - torque;
    view.torqueMargin.b.textContent = `${margin >= 0 ? "+" : "\u2212"}${num(Math.abs(margin))}%`;
    view.torqueMargin.wrap.classList.toggle("is-alert", margin < 0);
    view.powerNote.textContent =
      margin < 0
        ? "Over the torque limit: the hover is not available."
        : margin < 8
          ? "Little margin left: plan the approach into wind."
          : "Torque within limits.";
  }

  const nr = valueOf(view.nr);
  if (!Number.isFinite(nr)) {
    view.nrCell.b.textContent = "\u2014";
    view.nrMargin.b.textContent = "\u2014";
    view.nrCell.wrap.classList.remove("is-alert");
    view.nrMargin.wrap.classList.remove("is-alert");
  } else {
    const off = nr - 100;
    view.nrCell.b.textContent = `${num(nr, 0)}%`;
    view.nrMargin.b.textContent = `${off >= 0 ? "+" : "\u2212"}${num(Math.abs(off), 0)}%`;
    const abnormal = nr < 95 || nr > 105;
    view.nrCell.wrap.classList.toggle("is-alert", abnormal);
    view.nrMargin.wrap.classList.toggle("is-alert", abnormal);
  }

  const fuel = valueOf(view.fuel);
  const burn = valueOf(view.burn);
  if (!Number.isFinite(fuel) || fuel <= 0 || !Number.isFinite(burn) || burn <= 0) {
    view.endurance.b.textContent = "\u2014";
    view.toDest.b.textContent = "\u2014";
    view.reserveMargin.b.textContent = "\u2014";
    view.reserveMargin.wrap.classList.remove("is-alert");
    view.fuelNote.textContent = "Enter fuel and burn for endurance.";
    return;
  }
  view.endurance.b.textContent = fmtMinutes((fuel / burn) * 60);

  const me = ctx?.me;
  const remaining = Number(me?.route?.remainingNm ?? me?.nearest?.distanceNm);
  const gs = Number(me?.gs);
  if (!Number.isFinite(remaining) || !Number.isFinite(gs) || gs < 10) {
    view.toDest.b.textContent = "\u2014";
    view.reserveMargin.b.textContent = "\u2014";
    view.reserveMargin.wrap.classList.remove("is-alert");
    view.fuelNote.textContent = me ? "No filed destination on the feed." : "No aircraft on the feed.";
    return;
  }
  const minutes = (remaining / gs) * 60;
  view.toDest.b.textContent = `${num(minutes)} MIN`;
  const reserve = valueOf(view.reserve);
  const landing = fuel - burn * (minutes / 60);
  const hold = Number.isFinite(reserve) && reserve > 0 ? reserve : 0;
  view.reserveMargin.b.textContent = `${landing - hold >= 0 ? "+" : "\u2212"}${num(Math.abs(landing - hold))} LB`;
  view.reserveMargin.wrap.classList.toggle("is-alert", landing - hold < 0);
  view.fuelNote.textContent = `${num(remaining, 1)} NM TO THE FIELD AT ${num(gs)} KT`;
}
