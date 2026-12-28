// The tanker's own flight bag page: the sums an air-refuelling crew does with
// the receivers already on the frequency.
//
// A tanker is not an airliner with a bigger fuel tank. The mission is an
// offload - so much fuel promised to so many receivers, at a rate the boom or
// the hose can actually pass, with enough left to get home and divert. None of
// that is a number the feed carries, so the page does what the rest of the bag
// does: it takes the figures the crew was given and does the arithmetic, and
// uses the live feed for the one number it can supply (ground speed) to turn
// fuel into minutes.
//
// It is a planning aid, not an approved offload schedule.

import { el, num } from "./util.js?v=21";

const KEY = "fp24.efb.tanker";

let view = null;

export function renderTanker(body, ctx) {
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
        total: value(view.total),
        reserve: value(view.reserve),
        request: value(view.request),
        rate: value(view.rate),
        fuel: value(view.fuel),
        burn: value(view.burn),
        divert: value(view.divert),
      })
    );
  } catch {
    /* no storage: the sums still work for this session */
  }
}

function field(label, input) {
  return el("div", { class: "efb-field" }, [el("span", { text: label }), input]);
}

function number(placeholder, saved, step = "1") {
  const input = el("input", {
    inputmode: "decimal",
    placeholder,
    autocomplete: "off",
    step,
  });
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
  const root = el("div", { class: "efb-aux efb-tanker" });

  // --- offload ---------------------------------------------------------
  const total = number("120000", saved.total);
  const reserve = number("30000", saved.reserve);
  const request = number("60000", saved.request);
  const rate = number("4000", saved.rate);

  const available = cell("OFFLOAD AVAILABLE");
  const transfer = cell("TRANSFER TIME", "\u2014");
  const atSplit = cell("FUEL AT DISCONNECT");
  const barFill = el("i", { class: "efb-aux-bar-fill" });
  const offloadNote = el("p", { class: "efb-aux-note", text: "" });

  const offloadPanel = el("div", { class: "efb-panel" }, [
    el("div", { class: "efb-panel-title" }, [
      el("span", { text: "OFFLOAD" }),
      el("span", { text: "LB \u00b7 LB/MIN" }),
    ]),
    el("div", { class: "efb-row" }, [field("TOTAL FUEL", total), field("RESERVE", reserve)]),
    el("div", { class: "efb-row" }, [field("REQUESTED", request), field("TRANSFER RATE", rate)]),
    el("div", { class: "efb-wx-grid" }, [available.wrap, transfer.wrap, atSplit.wrap]),
    el("div", { class: "efb-aux-bar", "aria-hidden": "true" }, [barFill]),
    offloadNote,
  ]);

  // --- endurance -------------------------------------------------------
  const fuel = number("120000", saved.fuel);
  const burn = number("14000", saved.burn);
  const divert = number("8000", saved.divert);

  const endurance = cell("ENDURANCE", "\u2014");
  const atDest = cell("FUEL AT DEST", "\u2014");
  const margin = cell("DIVERT MARGIN", "\u2014");
  const liveNote = el("p", { class: "efb-aux-note", text: "" });

  const fuelPanel = el("div", { class: "efb-panel" }, [
    el("div", { class: "efb-panel-title" }, [
      el("span", { text: "ENDURANCE" }),
      el("span", { text: "LB \u00b7 LB/H" }),
    ]),
    el("div", { class: "efb-row" }, [field("FUEL NOW", fuel), field("BURN", burn), field("DIVERT", divert)]),
    el("div", { class: "efb-wx-grid" }, [endurance.wrap, atDest.wrap, margin.wrap]),
    liveNote,
  ]);

  root.append(offloadPanel, fuelPanel);
  body.append(root);
  view = {
    root,
    total,
    reserve,
    request,
    rate,
    fuel,
    burn,
    divert,
    available,
    transfer,
    atSplit,
    barFill,
    offloadNote,
    endurance,
    atDest,
    margin,
    liveNote,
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
  const total = valueOf(view.total);
  const reserve = valueOf(view.reserve);
  const request = valueOf(view.request);
  const rate = valueOf(view.rate);

  if (!Number.isFinite(total) || total <= 0) {
    view.available.b.textContent = "\u2014";
    view.transfer.b.textContent = "\u2014";
    view.atSplit.b.textContent = "\u2014";
    view.barFill.style.width = "0%";
    view.offloadNote.textContent = "Enter the fuel on board to plan the offload.";
    view.available.wrap.classList.remove("is-alert");
    view.transfer.wrap.classList.remove("is-alert");
  } else {
    const hold = Number.isFinite(reserve) && reserve > 0 ? reserve : 0;
    const spare = Math.max(0, total - hold);
    const asked = Number.isFinite(request) && request > 0 ? request : 0;
    const planned = Math.min(asked, spare);
    const minutes = Number.isFinite(rate) && rate > 0 ? planned / rate : NaN;
    view.available.b.textContent = `${num(spare)} LB`;
    view.transfer.b.textContent = fmtMinutes(minutes);
    view.atSplit.b.textContent = `${num(Math.max(0, total - planned))} LB`;
    view.barFill.style.width = `${Math.round((planned / total) * 100)}%`;
    view.available.wrap.classList.toggle("is-alert", asked > spare && asked > 0);
    view.transfer.wrap.classList.toggle("is-alert", !Number.isFinite(rate) || rate <= 0);
    view.offloadNote.textContent =
      asked > spare && asked > 0
        ? `Requested ${num(asked)} LB is more than the ${num(spare)} LB above reserve.`
        : hold
          ? `${num(hold)} LB stays on board as reserve.`
          : "No reserve set: the whole load is being offered.";
  }

  const fuel = valueOf(view.fuel);
  const burn = valueOf(view.burn);
  const divert = valueOf(view.divert);
  const me = ctx?.me;
  const remaining = Number(me?.route?.remainingNm ?? me?.nearest?.distanceNm);
  const gs = Number(me?.gs);
  const toGo = Number.isFinite(remaining) && Number.isFinite(gs) && gs > 20 ? (remaining / gs) * 60 : NaN;

  if (!Number.isFinite(fuel) || fuel <= 0 || !Number.isFinite(burn) || burn <= 0) {
    view.endurance.b.textContent = "\u2014";
    view.atDest.b.textContent = "\u2014";
    view.margin.b.textContent = "\u2014";
    view.margin.wrap.classList.remove("is-alert");
    view.liveNote.textContent = "Enter fuel and burn for endurance.";
    return;
  }

  const enduranceMin = (fuel / burn) * 60;
  view.endurance.b.textContent = fmtMinutes(enduranceMin);

  if (!Number.isFinite(toGo)) {
    view.atDest.b.textContent = "\u2014";
    view.margin.b.textContent = "\u2014";
    view.margin.wrap.classList.remove("is-alert");
    view.liveNote.textContent = me ? "No filed destination on the feed." : "No aircraft on the feed.";
    return;
  }

  const landing = fuel - burn * (toGo / 60);
  const hold = Number.isFinite(divert) && divert > 0 ? divert : 0;
  view.atDest.b.textContent = `${num(Math.max(0, landing))} LB`;
  view.margin.b.textContent = `${landing - hold >= 0 ? "+" : "\u2212"}${num(Math.abs(landing - hold))} LB`;
  view.margin.wrap.classList.toggle("is-alert", landing - hold < 0);
  view.liveNote.textContent = `${num(toGo)} MIN TO THE FIELD AT ${num(gs)} KT`;
}
