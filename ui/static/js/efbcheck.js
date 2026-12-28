// Checklists: the flows a crew runs out loud, on the tablet instead of on a
// laminated card.
//
// The card is the airframe's, not the app's. A Chinook has no flaps and no gear
// lever; a Bell 412 has a rotor brake but no seat-belt sign; an A330 MRTT has a
// boom and an offload to settle; an F-16 has an ejection seat and a master arm.
// The flows therefore come from the server's aircraft registry, resolved from
// the type the feed named, and this module only draws them.
//
// Three appearances, one behaviour:
//
//   airline   the printed card - dotted leaders, rounded boxes, muted greys
//   ga        the same card, shorter lines, no flight-level language
//   military  a NATOPS-style sheet: numbered steps, hard rules, a boldface
//             block for memory items, amber progress, square boxes
//   rotor     the printed card with the helicopter's own vocabulary (Nr, torque)
//
// A checklist is not a form. It is read aloud in order, answered out loud, and
// the tick is only the record that the answer was given. Ticks are kept per
// airframe and per phase, so a 737 turnaround never marks the A320's card and
// ticking BEFORE TAKEOFF never marks the approach.

import { el } from "./util.js?v=21";

const DONE_KEY = "fp24.efb.checks.v2";
const PHASE_KEY = "fp24.efb.checkphase.v2";
const LAST_KEY = "fp24.efb.lastacft";

const TICK_GLYPH =
  '<svg width="11" height="9" viewBox="0 0 11 9" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M1 4.6 4.2 7.8 10 1.2"/></svg>';

let view = null;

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
    /* no storage: the ticks last the session, which is still useful */
  }
}

function readJSON(key, fallback) {
  try {
    const parsed = JSON.parse(read(key, "") || "");
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/** Which rows are ticked: `{ a320: { takeoff: [0, 2, 3] } }`. */
function readDone() {
  const stored = readJSON(DONE_KEY, {});
  const clean = {};
  for (const [id, phases] of Object.entries(stored)) {
    if (!phases || typeof phases !== "object") continue;
    clean[id] = {};
    for (const [phase, rows] of Object.entries(phases)) {
      if (Array.isArray(rows)) clean[id][phase] = rows.filter((n) => Number.isInteger(n));
    }
  }
  return clean;
}

function writeDone(map) {
  write(DONE_KEY, JSON.stringify(map));
}

/** The airframe this card belongs to: live feed first, last seen second. */
function aircraftInfo(ctx) {
  const live = ctx?.me?.aircraft?.checklist;
  if (live) {
    try {
      localStorage.setItem(LAST_KEY, JSON.stringify(live));
    } catch {
      /* no storage: the live card is still drawn */
    }
    return live;
  }
  return readJSON(LAST_KEY, null);
}

function family(db, id) {
  return db?.families?.[id] || db?.families?.generic || null;
}

/** Family flow with the airframe's own overrides laid over it. */
function resolveCard(info, db) {
  const base = family(db, info.family);
  if (!base) return null;
  const type = db?.types?.[info.id] || null;
  return {
    id: info.id || "generic",
    label: type?.label || info.label || base.label || "AIRCRAFT",
    design: base.design || "airline",
    efb: info.efb,
    note: type?.note || info.note || base.note || "",
    emergency: Array.isArray(base.emergency) ? base.emergency : [],
    phases: (base.phases || []).map((phase) => {
      const override = type?.phases?.[phase.id];
      return {
        id: phase.id,
        label: phase.label,
        short: phase.short || phase.label,
        items: Array.isArray(override) ? override : phase.items || [],
      };
    }),
  };
}

function storedPhase(card) {
  const stored = readJSON(PHASE_KEY, {});
  return card.phases.find((phase) => phase.id === stored[card.id]) || card.phases[0];
}

export function renderChecklists(body, ctx) {
  const info = aircraftInfo(ctx);
  const db = ctx?.meta?.checklists;
  let card = info && info.efb !== false ? resolveCard(info, db) : null;
  if (!card && !info && db?.families?.generic) {
    // No aircraft in this chair yet. The bag still carries a short card, so the
    // checks page is not a blank page before the first check-in; the note says
    // plainly that it is nobody's airframe in particular.
    card = resolveCard({ id: "generic", family: "generic", efb: true, label: "No aircraft" }, db);
    if (card) card.note = "NO AIRCRAFT CHECKED OUT \u2014 GENERIC CARD.";
    if (card) card.label = "No aircraft";
  }
  if (!card) {
    // Nothing to lay a card over: either the airframe is a paper-bag type or
    // no aircraft has been in this chair yet.
    const why = info && info.efb === false ? info : null;
    paintEmpty(body, why);
    view = null;
    return;
  }
  if (!view || !body.contains(view.root) || view.cardId !== `${card.id}:${card.design}`) {
    build(body, card);
  }
  paint(card);
}

// --------------------------------------------------------------- empty states
function paintEmpty(body, info) {
  body.innerHTML = "";
  const label = info?.label || "NO AIRCRAFT CHECKED OUT";
  const note = info
    ? info.note || "This airframe carries a paper card, not a tablet."
    : "Check an aircraft in and its own checklist loads here.";
  body.append(
    el("div", { class: "efb-checks is-none" }, [
      el("div", { class: "efb-panel efb-check-paper" }, [
        el("div", { class: "efb-panel-title" }, [
          el("span", { text: info ? "PAPER FLIGHT BAG" : "CHECKLISTS" }),
          el("span", { text: info ? "NO EFB" : "" }),
        ]),
        el("div", { class: "efb-paper-body" }, [
          el("b", { text: label }),
          el("p", { text: note }),
        ]),
      ]),
    ])
  );
}

// --------------------------------------------------------------------- build
function build(body, card) {
  body.innerHTML = "";
  const root = el("div", { class: `efb-checks is-${card.design}` });
  root.style.setProperty("--phases", String(Math.max(card.phases.length, 1)));
  // The card now opens on the exterior inspection, so every airframe carries
  // one more chip. Seven still leave room for a per-chip count on the printed
  // designs; eight, or a numbered military strip, do not, and the phase's own
  // header carries the count instead.
  const limit = card.design === "military" ? 6 : 7;
  root.classList.toggle("is-dense", card.phases.length > limit);

  const mast =
    card.design === "military"
      ? el("div", { class: "efb-check-mast" }, [
          el("span", { text: "NORMAL CHECKLIST" }),
          el("b", { text: card.label.toUpperCase() }),
        ])
      : null;

  const chips = el("div", {
    class: "efb-check-phases",
    role: "tablist",
    "aria-label": "Checklist phases",
  });
  const label = el("span", { text: "" });
  const typeEl = el("span", { class: "efb-check-type", text: "" });
  const progress = el("span", { class: "efb-check-progress", text: "" });
  const bar = el("i", { class: "efb-check-bar-fill" });
  const list = el("div", {
    class: "efb-check-list",
    role: "group",
    "aria-labelledby": "efbCheckPhase",
  });
  const bold = el("div", { class: "efb-check-bold-wrap", hidden: "hidden" });
  const note = el("p", { class: "efb-check-note", text: "" });
  const reset = el("button", { class: "efb-check-reset", text: "RESET", type: "button" });

  reset.addEventListener("click", () => {
    const phase = storedPhase(card);
    const done = readDone();
    if (done[card.id]) delete done[card.id][phase.id];
    writeDone(done);
    view.phaseKey = null;
    paint(card);
  });

  label.id = "efbCheckPhase";
  // The reset sits in the card's own header, beside the count, so the lines get
  // the whole of the card: a checklist that has to be scrolled to reach its
  // last line is a checklist read through a window.
  const head = el("div", { class: "efb-panel-title" }, [
    label,
    el("span", { class: "efb-check-status" }, [typeEl, progress, reset]),
  ]);
  const panel = el("div", { class: "efb-panel efb-check-panel" }, [
    head,
    el("div", { class: "efb-check-bar", "aria-hidden": "true" }, [bar]),
    list,
    bold,
    note,
  ]);

  root.append(...[mast, chips, panel].filter(Boolean));
  body.append(root);
  view = {
    root,
    cardId: `${card.id}:${card.design}`,
    chips,
    panel,
    label,
    typeEl,
    progress,
    bar,
    list,
    bold,
    note,
    reset,
    phaseKey: null,
  };
}

// --------------------------------------------------------------------- paint
function paint(card) {
  if (!view) return;
  const phase = storedPhase(card);
  const done = readDone();
  const ticked = new Set((done[card.id] || {})[phase.id] || []);
  const rows = phase.items.length;
  const key = `${card.id}:${phase.id}:${card.design}`;

  if (view.phaseKey !== key) {
    drawChips(card, phase, done);
    drawRows(card, phase, ticked);
    drawBold(card);
    view.phaseKey = key;
  }

  view.label.textContent = phase.label;
  // The card names its airframe, so a pilot reading two tablets at once never
  // reads the wrong one: the airline sheet has no mast to carry the type.
  view.typeEl.textContent = card.label || "";
  view.note.textContent = card.note || "";
  view.note.hidden = !card.note;
  view.root.dataset.card = card.id;
  syncProgress(card, phase, done);
}

function drawChips(card, phase, done) {
  view.chips.innerHTML = "";
  card.phases.forEach((item, index) => {
    const rows = item.items.length;
    const count = Math.min(((done[card.id] || {})[item.id] || []).length, rows);
    const chip = el(
      "button",
      {
        class: `efb-check-chip${item.id === phase.id ? " is-on" : ""}${count === rows && rows ? " is-done" : ""}`,
        type: "button",
        "data-phase": item.id,
        role: "tab",
        "aria-selected": String(item.id === phase.id),
      },
      [
        card.design === "military"
          ? el("i", { class: "efb-check-index", text: String(index + 1).padStart(2, "0") })
          : null,
        el("b", { text: item.short }),
        el("span", { text: `${count}/${rows}`, class: "efb-check-count" }),
      ]
    );
    chip.addEventListener("click", () => {
      const stored = readJSON(PHASE_KEY, {});
      stored[card.id] = item.id;
      write(PHASE_KEY, JSON.stringify(stored));
      view.phaseKey = null;
      paint(card);
    });
    view.chips.append(chip);
  });
}

function drawRows(card, phase, ticked) {
  view.list.innerHTML = "";
  phase.items.forEach((text, index) => {
    const box = el("span", { class: "efb-check-box", "aria-hidden": "true" });
    box.innerHTML = TICK_GLYPH;
    const row = el(
      "button",
      {
        class: `efb-check-row${ticked.has(index) ? " is-done" : ""}`,
        type: "button",
        role: "checkbox",
        "aria-checked": String(ticked.has(index)),
      },
      [
        card.design === "military"
          ? el("i", { class: "efb-check-step", text: String(index + 1).padStart(2, "0") })
          : null,
        el("span", { class: "efb-check-label", text }),
        el("span", { class: "efb-check-lead", "aria-hidden": "true" }),
        box,
      ]
    );
    row.addEventListener("click", () => {
      const state = readDone();
      const own = ((state[card.id] || {})[phase.id] || []).slice();
      const set = new Set(own);
      const nowDone = !set.has(index);
      if (nowDone) set.add(index);
      else set.delete(index);
      state[card.id] = { ...(state[card.id] || {}), [phase.id]: [...set].sort((a, b) => a - b) };
      writeDone(state);
      row.classList.toggle("is-done", nowDone);
      row.setAttribute("aria-checked", String(nowDone));
      syncProgress(card, phase, state);
      drawChips(card, phase, state);
    });
    view.list.append(row);
  });
}

/**
 * The military sheet's memory items: read, not ticked.
 *
 * They are a folded section rather than a permanent block, because a jet's
 * before-start card has eight lines of its own and the boldface would push the
 * last one under the fold. One tap opens it; the rows stay a fully visible
 * checklist until then.
 */
function drawBold(card) {
  view.bold.innerHTML = "";
  const items = card.emergency || [];
  view.bold.hidden = !items.length;
  if (!items.length) return;
  const section = el("details", { class: "efb-check-bold" });
  const summary = el("summary", { class: "efb-check-bold-title" }, [
    el("span", { text: "Boldface" }),
    el("i", { text: `MEMORY ITEMS \u00b7 ${items.length}` }),
  ]);
  section.append(summary, ...items.map((line) => el("p", { text: line })));
  view.bold.append(section);
}

function syncProgress(card, phase, done) {
  if (!view) return;
  const rows = phase.items.length;
  const count = Math.min(((done[card.id] || {})[phase.id] || []).length, rows);
  const complete = rows > 0 && count === rows;
  view.progress.textContent = complete ? (card.design === "military" ? "Checks complete" : "Complete") : `${count}/${rows}`;
  view.progress.classList.toggle("is-complete", complete);
  view.panel.classList.toggle("is-complete", complete);
  view.bar.style.width = rows ? `${Math.round((count / rows) * 100)}%` : "0%";
  view.reset.disabled = count === 0;
}
