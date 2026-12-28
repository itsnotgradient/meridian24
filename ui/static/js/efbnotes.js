// The flight bag's notes page: one sheet that keeps what is written on it.
//
// The notepad in Tools files cards - a frequency here, a taxi route there. This
// is the other kind of writing: the clearance read back, the ATIS letter, the
// runway just given, the thing the pilot says to themselves on the way down. It
// is one page because that is what a clipboard is, and it writes itself away as
// the pilot types, because a notebook you have to remember to save is a
// notebook that loses the clearance.
//
// The page outlives the DOM it is drawn in: the text waiting to be written is
// kept in this module, so switching to the charts a keystroke after typing
// still saves the keystroke, and a write that fails is retried rather than
// dropped.

import { api, el } from "./util.js?v=21";

// Long enough not to write on every keystroke, short enough that the page a
// pilot walked away from is the page that comes back.
const SAVE_AFTER_MS = 600;
// A failed write is tried again on its own: the link may only have blinked.
const RETRY_AFTER_MS = 4000;

const LABEL = {
  saved: "Saved",
  waiting: "Unsaved",
  saving: "Saving\u2026",
  offline: "Offline",
};

const PLACEHOLDER =
  "Clearance, taxi route, ATIS letter, frequencies, the runway you were given. " +
  "Everything on this page is saved as you type.";

let view = null;
let pending = null;
let timer = 0;
let saving = false;
let savedAt = "";
let listening = false;

/** Draw the page, or re-show the one already drawn. */
export function renderNotes(body) {
  if (!view || !body.contains(view.root)) build(body);
  else syncStatus();
}

function build(body) {
  body.innerHTML = "";

  const status = el("span", { class: "efb-notepad-status", "aria-live": "polite" });
  const count = el("span", { class: "efb-notepad-count" });
  const paper = el("textarea", {
    class: "efb-notepad-paper",
    spellcheck: "true",
    autocomplete: "off",
    placeholder: PLACEHOLDER,
    "aria-label": "Notes page",
  });
  // A page torn out of the book, not a text box that empties itself: two taps,
  // and the second one is only offered for a few seconds.
  const clear = el("button", { class: "efb-btn", type: "button", text: "CLEAR PAGE" });

  const root = el("div", { class: "efb-notepad" }, [
    el("div", { class: "efb-panel efb-notepad-sheet" }, [
      el("div", { class: "efb-panel-title" }, [el("span", { text: "NOTES" }), status]),
      paper,
      el("div", { class: "efb-notepad-foot" }, [count, clear]),
    ]),
  ]);
  body.append(root);

  view = { root, paper, status, count, clear };
  // A page redrawn after a tab switch shows what has not been written yet, not
  // the copy on the server that predates it.
  if (pending !== null) paper.value = pending;
  paintCount();
  syncStatus();
  load();

  paper.addEventListener("input", () => {
    pending = paper.value;
    paintCount();
    syncStatus();
    schedule(SAVE_AFTER_MS);
  });
  // Leaving the field, or the page, is a save now rather than in a moment.
  paper.addEventListener("blur", flush);
  if (!listening) {
    listening = true;
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
  }

  clear.addEventListener("click", async () => {
    if (clear.dataset.armed !== "1") {
      clear.dataset.armed = "1";
      clear.classList.add("is-armed");
      clear.textContent = "Sure?";
      setTimeout(() => {
        if (!clear.isConnected) return;
        delete clear.dataset.armed;
        clear.classList.remove("is-armed");
        clear.textContent = "Clear page";
      }, 3000);
      return;
    }
    delete clear.dataset.armed;
    clear.classList.remove("is-armed");
    clear.textContent = "Clear page";
    paper.value = "";
    pending = "";
    paintCount();
    await flush();
    paper.focus();
  });
}

/** What the server has, unless the pilot has typed since it was asked. */
async function load() {
  try {
    const page = await api("/api/notepad");
    savedAt = String(page?.updatedAt || "");
    // A keystroke that landed while the request was out wins over the copy on
    // the server: the pilot's writing is the newer of the two.
    if (pending === null && view) {
      view.paper.value = String(page?.text || "");
      paintCount();
    }
    syncStatus();
  } catch {
    syncStatus("offline");
  }
}

function schedule(delay = SAVE_AFTER_MS) {
  clearTimeout(timer);
  timer = setTimeout(flush, delay);
}

/** Write the page away, if there is anything waiting to be written. */
async function flush() {
  clearTimeout(timer);
  if (pending === null || saving || !view) return;
  const text = pending;
  pending = null;
  saving = true;
  syncStatus("saving");
  try {
    const page = await api("/api/notepad", {
      method: "PUT",
      body: JSON.stringify({ text }),
    });
    savedAt = String(page?.updatedAt || "");
    syncStatus("saved");
  } catch {
    // The text is kept, not lost: the retry below writes this same page.
    pending = text;
    syncStatus("offline");
  } finally {
    saving = false;
    if (pending !== null) {
      schedule(view?.status.dataset.state === "offline" ? RETRY_AFTER_MS : SAVE_AFTER_MS);
    }
  }
}



/** The line beside NOTES: written, being written, or waiting to be. */
function syncStatus(state) {
  if (!view) return;
  let kind = state;
  if (!kind) {
    if (saving) kind = "saving";
    else if (pending !== null) kind = "waiting";
    else if (view.status.dataset.state === "offline") kind = "offline";
    else kind = "saved";
  }
  view.status.dataset.state = kind;
  if (kind !== "saved") {
    view.status.textContent = LABEL[kind];
    return;
  }
  // A page nobody has written on yet is ready, not saved: a stamp on an empty
  // sheet would claim a save that never happened.
  const at = stamp(savedAt);
  view.status.textContent = at ? `${LABEL.saved} ${at}` : "Ready";
}

/** "2026-10-25T12:04:07Z" reads as 1204Z on a flight bag. */
function stamp(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return (
    String(date.getUTCHours()).padStart(2, "0") +
    String(date.getUTCMinutes()).padStart(2, "0") +
    "Z"
  );
}

function paintCount() {
  if (!view) return;
  const text = view.paper.value;
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  const lines = text ? text.split("\n").length : 0;
  view.count.textContent = `${words} ${words === 1 ? "word" : "words"} \u00b7 ${lines} ${
    lines === 1 ? "line" : "lines"
  }`;
}
