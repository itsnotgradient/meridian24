// The flight bag's tools: the two clocks a crew keeps and the two lists it
// writes on. Nothing here repeats an instrument or a phone: the descent path is
// the FMGS's and the wind is the ATIS's, so the tablet keeps only what a pilot
// would otherwise write on the back of the OFP - the Zulu time, the time since
// brakes off, the fields within reach and the channel each one answers.

import { api, el } from "./util.js?v=21";
import { Draft, airportOrder, enhanceSelect, planFiled, planPath } from "./efbplan.js?v=126";

const TIMER_KEY = "fp24.efb.timer";
// Which field's channel the keyboard picked. Stored, because a pilot who bound
// their home tower yesterday should find it still bound today.
const BIND_KEY = "fp24.efb.freq";
// The ten frequencies a pilot assigns to the keyboard numbers. Stored, so the
// setup survives a reload and the same key means the same room next flight.
const SLOT_KEY = "fp24.efb.freqslots";
// The route the slots were last filled from: the same route never overwrites
// the pilot's own changes, a new route fills the slots again.
const AUTO_KEY = "fp24.efb.freqauto";
const SLOT_COUNT = 10;
const SLOT_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];
// The Discord bridge on loopback, reached through this app's own server so
// the page never needs cross-origin access to it.
const BRIDGE_URL = "";
const BRIDGE_CHECK_MS = 5000;
const DISCORD_APPS_URL = "https://discord.com/developers/applications";
const DISCORD_REDIRECT = "http://localhost:45732/callback";
// The guide wizard inside Settings: open only while a configured pilot asks
// for the steps to make a new Discord app.
let voiceGuideOpen = false;
// The setup fields survive hiding the EFB and reopening it: closing the sheet
// drops the Tools DOM, and a typed client ID and secret must not go with it.
const SETUP_KEY = "fp24.efb.voiceSetup";
// The master key that goes with a number to switch frequency: CTRL is the
// default, and ALT or CTRL + SHIFT can replace it. The engine reads the same
// chord globally, so the keys work while the game or another window is up.
const MOD_KEY = "fp24.efb.freqmods";
const MODS = [
  ["ctrl", "CTRL"],
  ["alt", "ALT"],
  ["shift", "SHIFT"],
];
const HOTKEYS_URL = "/api/voice/hotkeys";
// The chord that leaves the current voice channel. CTRL + SHIFT + Q is the
// default; the button in the frequency panel records a new one, and the
// engine watches the same chord globally.
const LEAVE_STORE = "fp24.efb.leavechord";
const DEFAULT_LEAVE = { mods: ["ctrl", "shift"], key: "q" };

let view = null;
let ticker = 0;
let lastCtx = null;
let freqIndex = readBind();
let slots = readSlots();
let autoFillKey = readAutoFillKey();
let mods = readMods();
let leaveChord = readLeave();
// Which chord the settings card waits for: "master", "leave", or null.
let captureMode = null;
// null means the engine has not answered yet: the page waits for it, so a
// chord is never handled in both places.
let globalHotkeys = null;
let hotkeysPushKey = "";
let bridgeState = "Bridge offline";
let bridgeBusy = false;
let bridgeCheckedAt = 0;
let voiceSetupBusy = false;
// Whether the bridge already holds the pilot's Discord app pair. Unknown at
// first, so the setup form leads until the bridge says it is done.
let voiceConfigured = false;
// The ID the bridge holds, so closing the settings form puts it back.
let voiceClientId = "";
// Whether the settings card is open on a stored setup.
let voiceSettingsOpen = false;
// Which step of the welcome wizard is open: one step at a time, so a new
// pilot is never handed the whole Discord app procedure in one wall of text.
let setupStep = 0;
const SETUP_STEPS = 3;
let boundKeys = false;

export function renderTools(body, ctx) {
  if (!view || !body.contains(view.root)) build(body, ctx);
  sync(ctx);
  refreshRecorder();
}

function build(body, ctx) {
  body.innerHTML = "";
  // A closed Tools panel cancels a chord capture that was still waiting.
  captureMode = null;
  voiceSettingsOpen = false;
  const root = el("div", { class: "efb-tools" });

  // --- flight recorder -------------------------------------------------
  // The last panel on the tab, under the voice setup. It records what the API
  // says - every tick, on the ground included - beside a light clip of the
  // screen, and packs both into one zip an administrator can check.
  const recTime = el("div", { class: "efb-timer efb-rec-time" });
  const recState = el("span", { class: "efb-rec-state", text: "Ready" });
  const recSize = el("b", { text: "0 B" });
  const recSamples = el("b", { text: "0" });
  const recNote = el("p", { class: "efb-rec-note", text: REC_NOTE });
  // The one thing nobody can guess about a recording is where it went, so the
  // folder is written under the panel's note and opened from its own button.
  const recWhere = el("p", { class: "efb-rec-where", text: "" });
  const recStart = el("button", { class: "efb-btn is-primary", text: "Start" });
  const recPause = el("button", { class: "efb-btn", text: "Pause" });
  const recStop = el("button", { class: "efb-btn", text: "Stop" });
  const recOpen = el("button", { class: "efb-btn", text: "Open folder" });
  const recorderPanel = el("div", { class: "efb-panel efb-recorder" }, [
    el("div", { class: "efb-panel-title" }, [
      el("span", { text: "CLIPS" }),
      recState,
    ]),
    el("div", { class: "efb-rec-row" }, [
      recTime,
      el("div", { class: "efb-rec-stats" }, [
        el("div", { class: "efb-rec-cell" }, [el("span", { text: "File size" }), recSize]),
        el("div", { class: "efb-rec-cell" }, [el("span", { text: "API ticks" }), recSamples]),
      ]),
    ]),
    recNote,
    recWhere,
    el("div", { class: "efb-btns" }, [recStart, recPause, recStop, recOpen]),
  ]);

  // --- clock -----------------------------------------------------------
  const zulu = el("div", { class: "efb-timer" });
  const local = el("div", { class: "efb-timer", style: "font-size:14px;color:var(--t-sub)" });
  const date = el("span", { text: "" });
  const clockPanel = el("div", { class: "efb-panel" }, [
    el("div", { class: "efb-panel-title" }, [el("span", { text: "CLOCK" }), date]),
    zulu,
    local,
  ]);

  // --- flight timer ----------------------------------------------------
  const elapsed = el("div", { class: "efb-timer" });
  const timerState = el("span", { text: "Stopped" });
  const startBtn = el("button", {
    class: "efb-btn is-primary",
    text: "Start",
    title: "Start the flight timer",
  });
  const stopBtn = el("button", {
    class: "efb-btn",
    text: "Stop",
    title: "Stop the flight timer",
  });
  const resetBtn = el("button", {
    class: "efb-btn",
    text: "Reset",
    title: "Reset the flight timer to zero",
  });
  const timerPanel = el("div", { class: "efb-panel" }, [
    el("div", { class: "efb-panel-title" }, [el("span", { text: "FLIGHT TIMER" }), timerState]),
    elapsed,
    el("div", { class: "efb-btns" }, [startBtn, stopBtn, resetBtn]),
  ]);

  // --- frequencies ------------------------------------------------------
  // Ten preset slots: each one is set to any voice channel the Discord bridge
  // knows, and CTRL plus its number switches the pilot to that room. The list
  // is the bridge's own registry, so the frequency shown is the one it keys on.
  const freqNow = el("span", { class: "efb-freq-now", text: "None" });
  // Magic Fill reads the latest filed flight plan and fills the ten slots with
  // the frequencies the route needs. It is a button rather than a silent
  // autofill so the pilot knows what filled the list, and why it refused.
  const magicIcon = el("span", {
    class: "efb-freq-magic-icon",
    "aria-hidden": "true",
    html:
      '<svg viewBox="0 0 16 16" width="13" height="13" fill="none">' +
      '<path d="M2.3 13.7L9.7 6.3" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>' +
      '<path d="M8.4 4.9l2.7 2.7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
      '<path d="M12.2 1.1l.85 2.3 2.3.85-2.3.85-.85 2.3-.85-2.3-2.3-.85 2.3-.85z" fill="currentColor"/>' +
      '<circle cx="13.5" cy="10.4" r=".85" fill="currentColor"/></svg>',
  });
  const magicText = el("span", { class: "efb-freq-magic-text", text: "Magic Fill" });
  const magicBtn = el(
    "button",
    {
      class: "efb-btn is-primary efb-freq-magic-btn",
      type: "button",
      title: "Fill the frequency slots from the filed flight plan",
    },
    [magicIcon, magicText]
  );
  // The Settings button opens the one place for the app pair and the keys.
  const settingsBtn = el("button", {
    class: "efb-btn efb-freq-settings-btn",
    type: "button",
    text: "Settings",
    title: "Open the Discord voice settings",
  });
  const freqTitle = el("div", { class: "efb-panel-title" }, [
    el("span", { text: "DISCORD FREQUENCY" }),
    el("div", { class: "efb-freq-head-right" }, [freqNow, magicBtn, settingsBtn]),
  ]);
  const magicMsg = el("p", {
    class: "efb-freq-magic-msg",
    "aria-live": "polite",
    hidden: true,
  });
  const freqList = el("div", { class: "efb-freq-list" });
  const freqState = el("p", { class: "efb-freq-state", text: bridgeState });
  // Voice switching uses the pilot's own free Discord application. The
  // instructions live in the panel so a new pilot can link their account
  // without leaving the bag; the bridge stores the pair and opens Discord's
  // own authorisation prompt.
  const setupDraft = readSetupDraft();
  const freqId = el("input", {
    class: "efb-freq-input",
    type: "text",
    placeholder: "Client ID",
    "aria-label": "Discord application Client ID",
    autocomplete: "off",
    spellcheck: "false",
  });
  const freqSecret = el("input", {
    class: "efb-freq-input",
    type: "password",
    placeholder: "Client secret",
    "aria-label": "Discord application Client Secret",
    autocomplete: "off",
  });
  freqId.value = setupDraft.clientId;
  freqSecret.value = setupDraft.clientSecret;
  const freqSave = el("button", {
    class: "efb-btn is-primary",
    type: "button",
    text: "Save & authorize",
  });
  const freqSetupMsg = el("p", {
    class: "efb-freq-setup-msg",
    "aria-live": "polite",
    text: "",
  });
  // The welcome card: a new pilot lands on one clear title and the promise of
  // the feature, then three short steps, one at a time.
  const setupHero = el("div", { class: "efb-voice-hero" }, [
    el("h3", { class: "efb-voice-title", text: "Change Discord frequency from the tablet" }),
    el("p", {
      class: "efb-voice-sub",
      text: "Let's configure your Discord so it can change frequencies automatically without having to hop between windows.",
    }),
  ]);
  const stepTabs = ["Open portal", "Create app", "Connect"].map((label, index) =>
    el("div", { class: "efb-voice-tab" }, [
      el("i", { text: String(index + 1) }),
      el("span", { text: label }),
    ])
  );
  const stepProgress = el("div", { class: "efb-voice-steps" }, stepTabs);
  const stepOpen = el("div", { class: "efb-voice-step" }, [
    el("b", { class: "efb-voice-step-title", text: "Open the Discord Developer Portal" }),
    el("p", {
      class: "efb-voice-step-body",
      text: "Sign in with your Discord account. The app you make there is free and only yours.",
    }),
    el("a", {
      class: "efb-btn efb-voice-open",
      href: DISCORD_APPS_URL,
      target: "_blank",
      rel: "noopener",
      text: "Open discord.com/developers/applications",
    }),
  ]);
  const copyUri = el("button", { class: "efb-btn efb-voice-copy", type: "button", text: "Copy" });
  copyUri.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(DISCORD_REDIRECT);
      copyUri.textContent = "Copied";
    } catch {
      copyUri.textContent = "Select it";
    }
    clearTimeout(copyUri._timer);
    copyUri._timer = setTimeout(() => (copyUri.textContent = "Copy"), 1400);
  });
  const stepCreate = el("div", { class: "efb-voice-step" }, [
    el("b", { class: "efb-voice-step-title", text: "Create your own Discord app" }),
    el("p", {
      class: "efb-voice-step-body",
      text: "Click New Application, give it any name, and click Create. Then open OAuth2.",
    }),
    el("p", { class: "efb-freq-setup-uri" }, [
      el("span", { text: "Redirect URI" }),
      el("code", { text: DISCORD_REDIRECT }),
      copyUri,
    ]),
    el("p", {
      class: "efb-voice-step-body",
      text: "Add this URI under OAuth2 \u2192 Redirects and click Save Changes. Keep the Client Secret private.",
    }),
  ]);
  // The fields move between the last wizard step and the settings card, so
  // there is one form and one save path.
  const credBox = el("div", { class: "efb-cred-form" }, [
    el("div", { class: "efb-freq-setup-fields" }, [freqId, freqSecret]),
    el("div", { class: "efb-freq-setup-actions" }, [freqSave, freqSetupMsg]),
  ]);
  const stepPair = el("div", { class: "efb-voice-step" }, [
    el("b", { class: "efb-voice-step-title", text: "Connect your app to the tablet" }),
    el("p", {
      class: "efb-voice-step-body",
      text: "Copy Client ID and Client secret from OAuth2, paste them here, and save. Each pilot uses their own free app.",
    }),
  ]);
  // A pilot who already has an app can still lose it: the app is deleted, or
  // they move to a new Discord account. The guide stays reachable from
  // Settings for that case, not only on the first run.
  const guideBtn = el("button", {
    class: "efb-btn efb-voice-guide-btn",
    type: "button",
    text: "How to set up a new Discord app",
    title: "Open the step-by-step guide if you deleted your app or changed Discord account",
  });
  const guideBack = el("button", { class: "efb-btn", type: "button", text: "Back to settings" });
  const stepPanes = [stepOpen, stepCreate, stepPair];
  const stepBack = el("button", { class: "efb-btn", type: "button", text: "Back" });
  const stepNext = el("button", { class: "efb-btn is-primary", type: "button", text: "Next" });
  stepBack.addEventListener("click", () => {
    if (setupStep > 0) {
      setupStep -= 1;
      paintSetupStep();
    }
  });
  stepNext.addEventListener("click", () => {
    if (setupStep < SETUP_STEPS - 1) {
      setupStep += 1;
      paintSetupStep();
    }
  });
  const stepNav = el("div", { class: "efb-voice-nav" }, [guideBack, stepBack, stepNext]);
  guideBack.addEventListener("click", () => {
    voiceGuideOpen = false;
    paintVoiceSetup();
  });
  guideBtn.addEventListener("click", () => {
    voiceGuideOpen = true;
    setupStep = 0;
    view.freqSetupMsg.textContent = "";
    paintVoiceSetup();
  });
  const freqSetup = el("div", { class: "efb-freq-setup" }, [
    setupHero,
    stepProgress,
    ...stepPanes,
    stepNav,
  ]);

  // Settings: the app pair and the two keyboard chords, in two clear groups.
  // Each chord is recorded: click it, then press the new keys.
  const keyMsg = el("p", { class: "efb-key-msg", "aria-live": "polite", text: "" });
  const masterBtn = el("button", {
    class: "efb-btn efb-key-btn",
    type: "button",
    text: modLabel(),
    title: "Record the master key chord",
  });
  const leaveBtn = el("button", {
    class: "efb-btn efb-key-btn",
    type: "button",
    text: leaveLabel(),
    title: "Record the leave voice chord",
  });
  const keyRow = (title, note, button) =>
    el("div", { class: "efb-key-row" }, [
      el("div", { class: "efb-key-copy" }, [
        el("b", { text: title }),
        el("span", { text: note }),
      ]),
      button,
    ]);
  const settingsCred = el("div", { class: "efb-settings-cred" });
  const settings = el("div", { class: "efb-freq-settings" }, [
    el("div", { class: "efb-settings-group" }, [
      el("span", { class: "efb-settings-head", text: "Discord app" }),
      el("p", {
        class: "efb-settings-note",
        text: "Each pilot uses their own free Discord app. Saving opens the Discord sign-in.",
      }),
      el("p", {
        class: "efb-settings-note",
        text: "Deleted your app by accident, or made a new Discord account? Open the guide to make and link a new app.",
      }),
      guideBtn,
      settingsCred,
    ]),
    el("div", { class: "efb-settings-group" }, [
      el("span", { class: "efb-settings-head", text: "Keys" }),
      keyRow("Frequency keys", "Hold this and press 1-9 or 0 to switch rooms.", masterBtn),
      keyRow("Leave voice", "Leaves the current voice room.", leaveBtn),
      keyMsg,
    ]),
  ]);

  // The frequency slots and keys appear only after the voice credentials exist.
  const freqConfig = el("div", { class: "efb-freq-config" }, [magicMsg, freqList]);
  const freqPanel = el("div", { class: "efb-panel efb-freqs" }, [
    freqTitle,
    freqConfig,
    freqState,
    freqSetup,
    settings,
  ]);

  // The two clocks lead the tab, then the voice setup, then the recorder.
  // No notepad here: the Notes page is the one place a pilot writes,
  // and two of them was one too many.
  root.append(clockPanel, timerPanel, freqPanel, recorderPanel);
  body.append(root);

  view = {
    root,
    recTime,
    recState,
    recSize,
    recSamples,
    recNote,
    recWhere,
    recStart,
    recPause,
    recStop,
    recOpen,
    zulu,
    local,
    date,
    elapsed,
    timerState,
    startBtn,
    stopBtn,
    resetBtn,
    freqNow,
    freqTitle,
    freqList,
    freqState,
    freqSetup,
    setupHero,
    stepProgress,
    stepTabs,
    stepPanes,
    stepPair,
    stepBack,
    stepNext,
    stepNav,
    guideBtn,
    guideBack,
    credBox,
    settingsCred,
    settingsBtn,
    settings,
    keyMsg,
    masterBtn,
    leaveBtn,
    freqId,
    freqSecret,
    freqSave,
    freqSetupMsg,
    magicBtn,
    magicText,
    magicMsg,
    freqConfig,
    freqRows: [],
    freqSelects: [],
    freqKey: "",
  };

  // --- wiring ----------------------------------------------------------
  recStart.addEventListener("click", () => recAction("POST", { label: callsignOf() }));
  recPause.addEventListener("click", () =>
    recAction("PATCH", { action: recorderStatus?.paused ? "resume" : "pause" })
  );
  recStop.addEventListener("click", () => recAction("DELETE"));
  recOpen.addEventListener("click", () => recAction("PATCH", { action: "open" }));
  freqSave.addEventListener("click", saveVoiceSetup);
  magicBtn.addEventListener("click", magicFillFrequencies);
  masterBtn.addEventListener("click", () => startCapture("master"));
  leaveBtn.addEventListener("click", () => startCapture("leave"));
  settingsBtn.addEventListener("click", () => {
    if (!voiceConfigured) return;
    if (voiceSettingsOpen) {
      closeSettings();
    } else {
      voiceSettingsOpen = true;
      voiceGuideOpen = false;
      view.freqSetupMsg.textContent = "";
      view.keyMsg.textContent = "";
    }
    paintVoiceSetup();
    if (voiceSettingsOpen) view.freqId.focus();
    pushHotkeys();
  });
  freqId.addEventListener("input", rememberSetup);
  freqSecret.addEventListener("input", rememberSetup);
  for (const input of [freqId, freqSecret]) {
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      saveVoiceSetup();
    });
  }

  startBtn.addEventListener("click", () => {
    flashButton(startBtn);
    const state = readTimer();
    if (state.startedAt) return;
    writeTimer({ startedAt: Date.now(), base: state.base || 0 });
    paintTimer();
  });
  stopBtn.addEventListener("click", () => {
    flashButton(stopBtn);
    const state = readTimer();
    if (!state.startedAt) return;
    writeTimer({ startedAt: null, base: secondsOf(state) });
    paintTimer();
  });
  resetBtn.addEventListener("click", () => {
    flashButton(resetBtn);
    writeTimer({ startedAt: null, base: 0 });
    paintTimer();
  });

  // One listener for the page, not one per rebuild: the tools panel is rebuilt
  // whenever its body is replaced, and the keyboard is the window's.
  if (!boundKeys) {
    boundKeys = true;
    document.addEventListener("keydown", onCaptureKey);
    document.addEventListener("keydown", onFrequencyKey);
  }
  paintKeys();
  setupStep = 0;
  paintVoiceSetup();

  clearInterval(ticker);
  let polls = 0;
  ticker = setInterval(() => {
    if (!view) return;
    paintClock();
    paintTimer();
    // The recorder is the engine's, so its state is asked for rather than
    // counted here: one poll every other second is enough to keep the clock,
    // the size and the state line honest, and it costs a loopback request.
    polls += 1;
    if (polls % 2 === 0) refreshRecorder();
    paintRecorder();
  }, 1000);
  paintClock();
  paintTimer();
  paintRecorder();
}

function field(label, input, extra = "") {
  return el("div", { class: `efb-field ${extra}`.trim() }, [el("span", { text: label }), input]);
}

// ------------------------------------------------------------------ timer
function readTimer() {
  try {
    const stored = JSON.parse(localStorage.getItem(TIMER_KEY) || "{}");
    return { startedAt: stored.startedAt || null, base: Number(stored.base) || 0 };
  } catch {
    return { startedAt: null, base: 0 };
  }
}

function writeTimer(state) {
  try {
    localStorage.setItem(TIMER_KEY, JSON.stringify(state));
  } catch {
    /* no storage: the timer runs for this window only */
  }
}

function secondsOf(state) {
  const running = state.startedAt ? (Date.now() - state.startedAt) / 1000 : 0;
  return Math.max(0, (state.base || 0) + running);
}

/** A short colour flash so a press is seen even when the state changes at once. */
function flashButton(button) {
  if (!button) return;
  button.classList.add("is-pressed");
  clearTimeout(button._pressTimer);
  button._pressTimer = setTimeout(() => button.classList.remove("is-pressed"), 160);
}

function paintTimer() {
  if (!view) return;
  const state = readTimer();
  const running = Boolean(state.startedAt);
  const seconds = Math.round(secondsOf(state));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  view.elapsed.innerHTML =
    `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}` +
    `<small>Elapsed</small>`;
  view.elapsed.classList.toggle("is-running", running);
  view.timerState.textContent = running ? "Running" : seconds ? "Stopped" : "Ready";
  // The buttons show their state: START is lit while the timer runs, and a
  // button with nothing to do is dimmed.
  view.startBtn.disabled = running;
  view.startBtn.classList.toggle("is-on", running);
  view.startBtn.setAttribute("aria-pressed", running ? "true" : "false");
  view.stopBtn.disabled = !running;
  view.resetBtn.disabled = !running && seconds === 0;
}

function paintClock() {
  if (!view) return;
  const now = new Date();
  view.zulu.innerHTML =
    `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}:` +
    `${String(now.getUTCSeconds()).padStart(2, "0")}<small>Z</small>`;
  view.local.innerHTML =
    `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:` +
    `${String(now.getSeconds()).padStart(2, "0")}<small>Local</small>`;
  view.date.textContent = now.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    timeZone: "UTC",
  });
}

// ------------------------------------------------------------------- sums
function sync(ctx) {
  if (!view) return;
  lastCtx = ctx;
  paintClock();
  paintTimer();
  paintVoiceSetup();
  paintFrequencies(ctx);
  paintRecorder();
}

// --------------------------------------------------------------- recorder
const REC_NOTE =
  "A light clip of the screen with every API tick written beside it - the same " +
  "data the radar gets, on the ground included - packed on STOP with SHA-256 " +
  "checks into one zip.";

let recorderStatus = null;
let recorderBusy = false;
let recorderAsking = false;

function callsignOf() {
  return String(lastCtx?.callsign || lastCtx?.pilot?.callsign || "").trim();
}

async function refreshRecorder() {
  // One request in flight at a time: a slow engine must not stack polls.
  if (recorderBusy || recorderAsking || !view) return;
  recorderAsking = true;
  try {
    recorderStatus = await api("/api/evidence");
  } catch (error) {
    recorderStatus = { ...(recorderStatus || {}), available: false, error: error.message };
  } finally {
    recorderAsking = false;
  }
  paintRecorder();
}

async function recAction(method, body) {
  if (recorderBusy) return;
  recorderBusy = true;
  paintRecorder();
  try {
    recorderStatus = await api("/api/evidence", {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    recorderStatus = { ...(recorderStatus || {}), error: error.message || "the recorder refused" };
  } finally {
    recorderBusy = false;
  }
  paintRecorder();
}

function paintRecorder() {
  if (!view) return;
  const status = recorderStatus || {};
  const recording = Boolean(status.recording);
  const paused = Boolean(status.paused);
  const seconds = Math.max(0, Math.round(Number(status.seconds) || 0));
  view.recTime.innerHTML = `${recClock(seconds)}<small>Captured</small>`;
  view.recTime.classList.toggle("is-running", recording && !paused);
  view.recSize.textContent = recBytes(Number(status.bytes) || 0);
  view.recSamples.textContent = String(Number(status.samples) || 0);
  view.recState.textContent = recorderBusy
    ? "Working"
    : paused
      ? "Paused"
      : recording
        ? "Recording"
        : status.error
          ? "Failed"
          : status.package
            ? "Packaged"
            : "Ready";
  view.recState.classList.toggle("is-live", recording && !paused);
  view.recState.classList.toggle("is-warn", paused || Boolean(status.error));
  view.recNote.textContent = status.error
    ? String(status.error).slice(0, 240)
    : status.package
      ? `Saved: ${String(status.package).split(/[\\/]/).pop()}`
      : recording
        ? `Recording to ${status.folder || "the evidence folder"}`
        : REC_NOTE;
  // Where the clip is: the path the engine is writing to, whatever it is doing.
  view.recWhere.textContent = status.folder ? `Folder \u00b7 ${status.folder}` : "";
  view.recStart.disabled = recording || recorderBusy;
  view.recOpen.disabled = !status.folder || recorderBusy;
  view.recPause.disabled = !recording || recorderBusy;
  view.recPause.textContent = paused ? "Resume" : "Pause";
  view.recStop.disabled = !recording || recorderBusy;
}

function recClock(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(
    seconds % 60
  ).padStart(2, "0")}`;
}

function recBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

// ----------------------------------------------------------- frequencies
function readBind() {
  try {
    const raw = localStorage.getItem(BIND_KEY);
    if (raw === null || raw === "") return null;
    const index = Number(raw);
    return Number.isInteger(index) && index >= 0 && index < SLOT_COUNT ? index : null;
  } catch {
    return null;
  }
}

function writeBind(index) {
  try {
    localStorage.setItem(BIND_KEY, String(index));
  } catch {
    /* no storage: the pick lasts this window */
  }
}

function readSlots() {
  try {
    const raw = JSON.parse(localStorage.getItem(SLOT_KEY) || "null");
    if (!Array.isArray(raw)) return null;
    const out = raw.slice(0, SLOT_COUNT).map((value) => String(value || ""));
    while (out.length < SLOT_COUNT) out.push("");
    return out;
  } catch {
    return null;
  }
}

function writeSlots(list) {
  try {
    localStorage.setItem(SLOT_KEY, JSON.stringify(list.slice(0, SLOT_COUNT)));
  } catch {
    /* no storage: the setup lasts this window */
  }
  pushHotkeys();
}

function readAutoFillKey() {
  try {
    return localStorage.getItem(AUTO_KEY) || "";
  } catch {
    return "";
  }
}

function writeAutoFillKey(key) {
  try {
    localStorage.setItem(AUTO_KEY, key);
  } catch {
    /* no storage: the autofill runs again on the next page load */
  }
}

// ------------------------------------------------------------ master key
function readMods() {
  try {
    const raw = JSON.parse(localStorage.getItem(MOD_KEY) || "null");
    if (Array.isArray(raw)) {
      const picked = MODS.map(([id]) => id).filter((id) => raw.includes(id));
      if (picked.some((id) => id === "ctrl" || id === "alt")) return picked;
    }
  } catch {
    /* no storage: the default CTRL master key lasts this window */
  }
  return ["ctrl"];
}

function writeMods(list) {
  try {
    localStorage.setItem(MOD_KEY, JSON.stringify(list));
  } catch {
    /* no storage: the chosen key lasts this window */
  }
}

function modLabel() {
  return mods
    .map((id) => MODS.find(([name]) => name === id)?.[1] || id.toUpperCase())
    .join(" + ");
}

function readLeave() {
  try {
    const stored = JSON.parse(localStorage.getItem(LEAVE_STORE) || "null");
    if (stored && typeof stored === "object") {
      const picked = MODS.map(([id]) => id).filter(
        (id) => Array.isArray(stored.mods) && stored.mods.includes(id)
      );
      const key = String(stored.key || "").toLowerCase();
      if (
        picked.some((id) => id === "ctrl" || id === "alt") &&
        /^[a-z]$/.test(key)
      ) {
        return { mods: picked, key };
      }
    }
  } catch {
    /* no storage: the default leave chord lasts this window */
  }
  return { mods: [...DEFAULT_LEAVE.mods], key: DEFAULT_LEAVE.key };
}

function writeLeave() {
  try {
    localStorage.setItem(LEAVE_STORE, JSON.stringify(leaveChord));
  } catch {
    /* no storage: the chosen leave chord lasts this window */
  }
}

function leaveLabel() {
  return [
    ...leaveChord.mods.map(
      (id) => MODS.find(([name]) => name === id)?.[1] || id.toUpperCase()
    ),
    leaveChord.key.toUpperCase(),
  ].join(" + ");
}

function paintKeys() {
  if (!view) return;
  view.masterBtn.textContent = captureMode === "master" ? "Press keys..." : modLabel();
  view.leaveBtn.textContent = captureMode === "leave" ? "Press keys..." : leaveLabel();
  view.masterBtn.classList.toggle("is-waiting", captureMode === "master");
  view.leaveBtn.classList.toggle("is-waiting", captureMode === "leave");
}

function startCapture(mode) {
  if (!view) return;
  captureMode = mode;
  view.keyMsg.textContent =
    mode === "master"
      ? "Press your key combo, for example Ctrl + Shift + 1. Esc cancels."
      : "Press a letter with Ctrl or Alt. Esc cancels.";
  paintKeys();
  // Hold the global keys quiet until the new chord is set or ESC is pressed.
  pushHotkeys();
}

function stopCapture() {
  captureMode = null;
  if (view) view.keyMsg.textContent = "";
  paintKeys();
  pushHotkeys();
}

function onCaptureKey(event) {
  if (!captureMode || !view) return;
  event.preventDefault();
  if (event.repeat) return;
  if (event.key === "Escape") {
    stopCapture();
    return;
  }
  if (["Control", "Alt", "Shift", "Meta"].includes(event.key)) return;
  if (event.metaKey) {
    view.keyMsg.textContent = "Do not use the Windows key.";
    return;
  }
  const chosen = MODS.map(([id]) => id).filter((id) =>
    id === "ctrl" ? event.ctrlKey : id === "alt" ? event.altKey : event.shiftKey
  );
  if (!chosen.includes("ctrl") && !chosen.includes("alt")) {
    view.keyMsg.textContent = "Include Ctrl or Alt in the combo.";
    return;
  }
  if (captureMode === "master") {
    mods = chosen;
    writeMods(mods);
    stopCapture();
    return;
  }
  const key = event.key.length === 1 ? event.key.toLowerCase() : "";
  if (!/^[a-z]$/.test(key)) {
    view.keyMsg.textContent = "Use one letter A-Z.";
    return;
  }
  leaveChord = { mods: chosen, key };
  writeLeave();
  stopCapture();
}

/** Send the master key and slots to the engine, which watches them globally. */
function pushHotkeys() {
  const body = { mods, leave: leaveChord, paused: Boolean(captureMode) };
  if (slots) body.slots = slots;
  const key = JSON.stringify(body);
  if (key === hotkeysPushKey) return;
  hotkeysPushKey = key;
  fetch(`${BRIDGE_URL}${HOTKEYS_URL}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: key,
  })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    })
    .catch(() => {
      hotkeysPushKey = "";
    });
}

async function refreshHotkeySupport() {
  try {
    const res = await fetch(`${BRIDGE_URL}${HOTKEYS_URL}`);
    if (!res.ok) {
      globalHotkeys = false;
      return;
    }
    const body = await res.json().catch(() => ({}));
    globalHotkeys = Boolean(body?.data?.supported);
  } catch {
    /* older server or none: the page's own key listener stays in charge */
    globalHotkeys = false;
  }
}

/** The first ten fields' main channels, the starting setup on a fresh bag. */
function defaultSlots(ctx) {
  const channels = ctx?.meta?.frequencies || {};
  const out = [];
  for (const icao of Object.keys(channels).sort()) {
    const row = channels[icao] || {};
    const main = row.twr || row.app || row.gnd || "";
    if (main && out.length < SLOT_COUNT) out.push(main);
  }
  while (out.length < SLOT_COUNT) out.push("");
  return out;
}

/** Every channel the bridge can switch to: the registry, or an old server's fields. */
function stationRows(ctx) {
  const listed = ctx?.meta?.stations;
  if (Array.isArray(listed) && listed.length) return listed;
  const out = [];
  const channels = ctx?.meta?.frequencies || {};
  for (const icao of Object.keys(channels).sort()) {
    const row = channels[icao] || {};
    for (const service of ["TWR", "APP", "GND"]) {
      const freq = row[service.toLowerCase()];
      if (freq) out.push({ code: icao, service, freq });
    }
  }
  return out;
}

const SERVICE_ORDER = { TWR: 0, APP: 1, GND: 2 };

// The frequency list's region groups, busiest first. Each region opens with its
// centre, then its fields in the order a pilot looks for them. The heading is
// the first field, the region's biggest airport. ISKP sits with IBCC because
// the two are one Caribbean/Greek pair in daily use.
const FREQ_REGIONS = [
  { centre: "IRCC", fields: ["IRFD", "IMLR", "IGAR", "IBLT", "ITRC"] },
  { centre: "IBCC", fields: ["IBTH", "ISKP"] },
  { centre: "IOCC", fields: ["ITKO", "IBRD", "IDCS"] },
  { centre: "IPCC", fields: ["IPPH", "ILKL"] },
  { centre: "ICCC", fields: ["IKFL", "ITEY"] },
  { centre: "IZCC", fields: ["IZOL", "IJAF", "ISCM"] },
  { centre: "ISCC", fields: ["ISAU"] },
  { centre: "IGCC", fields: ["IIAB", "ILAR", "IPAP", "IHEN", "IBAR"] },
];

// The fields each centre's airspace covers, by island: ATC24 divides the map
// by island, not by ICAO prefix. Tokyo is on Orenji (Orange), so its centre is
// IOCC even though the field is ITKO, and Bird Island and Saba share that
// centre. A centre missing from this table keeps the ICAO-prefix rule below.
const CENTRE_FIELDS = {
  IRCC: ["IRFD", "IGAR", "IBLT", "IMLR", "ITRC"],
  IBCC: ["IBTH", "IUFO"],
  IOCC: ["IBRD", "IDCS", "ITKO"],
  IPCC: ["ILKL", "IPPH"],
  IZCC: ["IJAF", "IZOL", "ISCM"],
  ICCC: ["IKFL", "ITEY", "IGRV"],
  ISCC: ["ISAU", "ISKP"],
  IGCC: ["IBAR", "IHEN", "ILAR", "IIAB", "IPAP"],
};

/** The centre whose airspace covers a field, by the island it stands on. */
function centreForField(icao) {
  const code = String(icao || "").toUpperCase();
  if (!code) return "";
  for (const [centre, fields] of Object.entries(CENTRE_FIELDS)) {
    if (fields.includes(code)) return centre;
  }
  return `${code.slice(0, 2)}CC`;
}

/**
 * The centres the route passes through, in the order it meets them.
 *
 * Each centre's airspace covers the fields on its island (see CENTRE_FIELDS).
 * The route is sampled end to end and every sector that is the nearest one to
 * a sample joins the list. The departure sector is first and the arrival
 * sector is always last, because the aircraft must contact the centre that
 * owns the arrival airspace before it calls the arrival tower.
 */
function routeCentres(ctx, plan, dep, arr, stations) {
  const centres = stations.filter(
    (station) =>
      String(station.service || "").toUpperCase() === "CTR" &&
      /^[A-Z]{2}CC$/.test(String(station.code || "").toUpperCase())
  );
  if (!centres.length) return [];
  const positions = new Map();
  for (const airport of ctx?.meta?.airports || []) {
    const id = String(airport.icao || "").toUpperCase();
    const x = Number(airport.x);
    const y = Number(airport.y);
    if (id && Number.isFinite(x) && Number.isFinite(y)) positions.set(id, { x, y });
  }
  const members = new Map();
  for (const centre of centres) {
    const code = String(centre.code).toUpperCase();
    const list = [];
    for (const icao of CENTRE_FIELDS[code] || []) {
      const point = positions.get(icao);
      if (point) list.push(point);
    }
    if (!list.length) {
      const region = code.slice(0, 2);
      for (const [icao, point] of positions) {
        if (icao.slice(0, 2) === region) list.push(point);
      }
    }
    if (list.length) members.set(code, list);
  }
  let path = planPath(plan, ctx?.meta, ctx?.fixes || [])
    .map((point) => ({ x: Number(point.x), y: Number(point.y) }))
    .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
  if (path.length < 2) {
    const a = positions.get(dep);
    const b = positions.get(arr);
    path = a && b ? [a, b] : [];
  }
  const byCode = new Map(centres.map((centre) => [String(centre.code).toUpperCase(), centre]));
  const order = [];
  const seen = new Set();
  const push = (code) => {
    if (!code || seen.has(code) || !members.has(code)) return;
    seen.add(code);
    order.push(byCode.get(code));
  };
  push(centreForField(dep));
  if (path.length > 1) {
    const legs = [];
    let total = 0;
    for (let i = 1; i < path.length; i += 1) {
      const a = path[i - 1];
      const b = path[i];
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      legs.push({ a, b, length, start: total });
      total += length;
    }
    if (total > 0) {
      const steps = 48;
      for (let step = 0; step <= steps; step += 1) {
        const along = (total * step) / steps;
        const leg = legs.find((item) => along <= item.start + item.length) || legs[legs.length - 1];
        const t = leg.length ? (along - leg.start) / leg.length : 0;
        const sample = {
          x: leg.a.x + (leg.b.x - leg.a.x) * Math.min(1, Math.max(0, t)),
          y: leg.a.y + (leg.b.y - leg.a.y) * Math.min(1, Math.max(0, t)),
        };
        let best = "";
        let bestDistance = Infinity;
        for (const centre of centres) {
          const code = String(centre.code).toUpperCase();
          const list = members.get(code);
          if (!list) continue;
          let distance = Infinity;
          for (const point of list) {
            distance = Math.min(distance, Math.hypot(point.x - sample.x, point.y - sample.y));
          }
          if (distance < bestDistance) {
            bestDistance = distance;
            best = code;
          }
        }
        push(best);
      }
    }
  }
  // Always contact the centre that owns the arrival airspace, even when the
  // route samples never came near one of its fields.
  push(centreForField(arr));
  return order;
}

/**
 * The frequencies the route needs, in the order the flight tunes them:
 * departure ground and tower, the centres flown through, arrival tower and
 * ground. VFR is local: the field's tower, then its centre for when tower is
 * not on. An empty list means the sheet has no departure yet.
 */
function routeFrequencySlots(ctx, plan = Draft) {
  // Skyart is an image over the map, not a route: it has no frequency fill.
  if (String(plan.routeMode || "").trim().toLowerCase() === "skyart") return [];
  const dep = String(plan.dep || "").trim().toUpperCase();
  if (!dep) return [];
  const vfr = String(plan.rules || "").toUpperCase() === "VFR";
  const arr = String((vfr ? dep : plan.arr) || "").trim().toUpperCase();
  const stations = stationRows(ctx);
  const byIdent = new Map();
  for (const station of stations) {
    const code = String(station.code || "").toUpperCase();
    const service = String(station.service || "").toUpperCase();
    if (code && service && station.freq) byIdent.set(`${code}_${service}`, station);
  }
  const out = [];
  const add = (code, service) => {
    const station = byIdent.get(`${code}_${service}`);
    if (station && station.freq && !out.includes(station.freq)) out.push(station.freq);
  };
  if (vfr) {
    add(dep, "TWR");
    if (!out.length) add(dep, "GND");
  } else {
    add(dep, "GND");
    add(dep, "TWR");
  }
  for (const centre of routeCentres(ctx, plan, dep, arr, stations)) {
    add(String(centre.code || "").toUpperCase(), "CTR");
  }
  if (!vfr) {
    add(arr, "TWR");
    add(arr, "GND");
  }
  return out;
}

/** The filed plan as a frequency route, or null when it cannot fill. */
function filedFrequencyRoute(filed) {
  if (!filed) return null;
  const vfr = String(filed.rules || filed.flightrules || "").toUpperCase() === "VFR";
  const dep = String(filed.departing || filed.dep || "").trim().toUpperCase();
  const arr = String((vfr ? dep : filed.arriving || filed.arr) || "").trim().toUpperCase();
  if (!dep || (!vfr && !arr)) return null;
  return { dep, arr, rules: vfr ? "VFR" : "IFR", route: String(filed.route || ""), routeMode: "" };
}

/** The slots the filed plan asks for. Empty when no plan is filed, or when the
 *  page cannot fill (Skyart has no route). VFR and IFR both fill. */
function filedFrequencySlots(ctx, filed) {
  if (!ctx || !filed) return [];
  if (String(Draft.routeMode || "").trim().toLowerCase() === "skyart") return [];
  const source = filedFrequencyRoute(filed);
  if (!source) return [];
  return routeFrequencySlots(ctx, source).slice(0, SLOT_COUNT);
}

/** Fill the slots from the filed flight plan when it can fill and has changed.
 *  The draft on the Plan page is not a filed plan, so it never fills here. */
function autoFillSlots(ctx) {
  const filed = filedPlanForDraft(ctx?.tick);
  const wanted = filedFrequencySlots(ctx, filed);
  if (!wanted.length) return;
  while (wanted.length < SLOT_COUNT) wanted.push("");
  const key = wanted.join("|");
  if (key === autoFillKey) return;
  autoFillKey = key;
  writeAutoFillKey(key);
  slots = wanted;
  writeSlots(slots);
  playFillFx();
}

/** The plan filed from the Plan page for the sheet on show.
 *  Only the app's own filed shelf is read. Game plan records and plans that
 *  do not match the draft's callsign, fields and rules are ignored, so Magic
 *  Fill never fills from a flight record. */
function filedPlanForDraft(tick) {
  // No filed card on the Plan page, no fill: an old plan on the shelf is a
  // record, not this sheet filed now.
  if (!planFiled()) return null;
  const shelf = Array.isArray(tick?.filed) ? tick.filed : [];
  const wanted = String(Draft.callsign || "").trim().toUpperCase();
  const dep = String(Draft.dep || "").trim().toUpperCase();
  const arr = String(Draft.arr || "").trim().toUpperCase();
  const rules = String(Draft.rules || "").trim().toUpperCase();
  const same = (value, want) => String(value || "").trim().toUpperCase() === want;
  const matches = shelf.filter((plan) => {
    if (!plan || typeof plan !== "object") return false;
    if (wanted && !same(plan.callsign, wanted)) return false;
    if (dep && !same(plan.departing || plan.dep, dep)) return false;
    if (arr && !same(plan.arriving || plan.arr, arr)) return false;
    if (rules && plan.rules && !same(plan.rules, rules)) return false;
    return true;
  });
  matches.sort((a, b) =>
    String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
  );
  return matches[0] || null;
}

/** Read the latest filed plan, asking the server once so a plan just filed is seen. */
async function freshFiledPlan(ctx) {
  let plan = filedPlanForDraft(ctx?.tick);
  let answered = false;
  const asked = String(ctx?.callsign || Draft.ingame || Draft.callsign || "").trim();
  try {
    const response = await fetch(
      `/api/state${asked ? `?callsign=${encodeURIComponent(asked)}` : ""}`,
      { cache: "no-store" }
    );
    if (response.ok) {
      const tick = await response.json();
      if (Array.isArray(tick?.filed)) {
        answered = true;
        plan = filedPlanForDraft(tick);
      }
    }
    // A plan whose in-game callsign was corrected after filing can be on the
    // shelf before the next engine tick has attached it to the seat. Read the
    // shelf itself so Magic Fill is not told nothing was filed.
    if (!plan) {
      const shelf = await fetch("/api/plans", { cache: "no-store" });
      if (shelf.ok) {
        const plans = await shelf.json();
        if (Array.isArray(plans)) plan = filedPlanForDraft({ filed: plans });
      }
    }
  } catch {
    /* server away: use the last tick the page already has */
  }
  return { plan, answered };
}

function setMagicMsg(text, state = "") {
  if (!view?.magicMsg) return;
  view.magicMsg.textContent = text || "";
  view.magicMsg.dataset.state = state;
  view.magicMsg.hidden = !text;
}

/** Fill the frequency slots from the filed plan, or say why it cannot. */
async function magicFillFrequencies() {
  if (!view) return;
  if (String(Draft.routeMode || "").trim().toLowerCase() === "skyart") {
    setMagicMsg("Skyart has no frequencies to fill.", "bad");
    return;
  }
  if (!voiceConfigured) {
    setMagicMsg("Voice setup is not configured yet.", "bad");
    return;
  }
  if (view.magicBtn.disabled) return;
  view.magicBtn.disabled = true;
  if (view.magicText) view.magicText.textContent = "Filling...";
  setMagicMsg("", "");
  try {
    const ctx = lastCtx;
    if (!ctx) {
      setMagicMsg("No flight data yet. Wait for the feed.", "bad");
      return;
    }
    const { plan: filed, answered } = await freshFiledPlan(ctx);
    if (!filed) {
      setMagicMsg(
        answered
          ? "No flight plan filed. File one on the Plan page first."
          : "Could not read the filed flight plan. Check the server link.",
        "bad"
      );
      return;
    }
    const source = filedFrequencyRoute(filed);
    if (!source) {
      setMagicMsg("The filed plan has no departure or arrival.", "bad");
      return;
    }
    const wanted = filedFrequencySlots(ctx, filed);
    if (!wanted.length) {
      setMagicMsg("No frequencies found for this flight plan.", "bad");
      return;
    }
    while (wanted.length < SLOT_COUNT) wanted.push("");
    slots = wanted;
    writeSlots(slots);
    // The background autofill reads the same filed plan, so it will not undo
    // this fill until the filed plan itself changes.
    autoFillKey = wanted.join("|");
    writeAutoFillKey(autoFillKey);
    paintFrequencies(ctx);
    playFillFx();
    const label = String(filed.callsign || `${source.dep} to ${source.arr}`).trim().toUpperCase();
    setMagicMsg(
      `Filled ${wanted.filter(Boolean).length} frequencies from ${label}.`,
      "ok"
    );
  } catch (error) {
    setMagicMsg(`Magic Fill failed: ${String(error?.message || error).slice(0, 80)}`, "bad");
  } finally {
    if (view?.magicBtn) {
      view.magicBtn.disabled = false;
      if (view.magicText) view.magicText.textContent = "Magic Fill";
    }
  }
}

/**
 * The selector groups, in the plan's airport order: each field's own channels
 * together, then the centres, then the voice rooms. The busiest fields lead,
 * as they do in the airport and runway lists.
 */
function stationGroups(ctx, stations) {
  const names = new Map(
    (ctx?.meta?.airports || []).map((airport) => [
      String(airport.icao || "").toUpperCase(),
      String(airport.name || "").toUpperCase(),
    ])
  );
  const fields = new Map();
  const centres = [];
  const rooms = [];
  for (const station of stations) {
    const service = String(station.service || "").toUpperCase();
    if (service === "CTR") {
      centres.push(station);
    } else if (service in SERVICE_ORDER) {
      const code = String(station.code || "").toUpperCase();
      if (!fields.has(code)) fields.set(code, []);
      fields.get(code).push(station);
    } else {
      rooms.push(station);
    }
  }
  const byCode = (a, b) =>
    String(a.code).localeCompare(String(b.code)) ||
    String(a.freq).localeCompare(String(b.freq));
  const byService = (a, b) => {
    const orderA = SERVICE_ORDER[String(a.service).toUpperCase()] ?? 9;
    const orderB = SERVICE_ORDER[String(b.service).toUpperCase()] ?? 9;
    return orderA - orderB || String(a.freq).localeCompare(String(b.freq));
  };
  const groups = [];
  // One group per region: the centre frequency opens it, then the fields it
  // covers, busiest first. The heading is the region's biggest field, so a
  // pilot finds the centre under the airport it belongs to.
  for (const region of FREQ_REGIONS) {
    const rows = centres
      .filter((station) => String(station.code).toUpperCase() === region.centre)
      .sort(byCode);
    for (const code of region.fields) {
      const list = fields.get(code);
      if (!list) continue;
      rows.push(...list.slice().sort(byService));
      fields.delete(code);
    }
    if (!rows.length) continue;
    const main = region.fields.find((code) => names.has(code)) || region.fields[0];
    const name = names.get(main) || "";
    groups.push({ label: name ? `${main} \u00b7 ${name}` : main, stations: rows });
  }
  // Any field or centre the table did not name still follows its own rule.
  const leftCentres = new Map();
  for (const code of [...fields.keys()].sort(airportOrder)) {
    const list = fields.get(code);
    const centre = centreForField(code);
    if (!leftCentres.has(centre)) leftCentres.set(centre, []);
    leftCentres.get(centre).push({ code, list });
  }
  const leftoverCentres = centres.filter(
    (station) => !FREQ_REGIONS.some((region) => region.centre === String(station.code).toUpperCase())
  );
  for (const [centre, entries] of leftCentres) {
    const rows = leftoverCentres
      .filter((station) => String(station.code).toUpperCase() === centre)
      .sort(byCode);
    for (const entry of entries) {
      rows.push(...entry.list.slice().sort(byService));
    }
    if (!rows.length) continue;
    const main = entries[0].code;
    const name = names.get(main) || "";
    groups.push({ label: name ? `${main} \u00b7 ${name}` : main, stations: rows });
  }
  const placedCentres = new Set(groups.flatMap((group) => group.stations.map((station) => String(station.service).toUpperCase() === "CTR" ? String(station.code).toUpperCase() : "")));
  const extraCentres = centres.filter(
    (station) => !placedCentres.has(String(station.code).toUpperCase())
  );
  if (extraCentres.length) {
    groups.push({ label: "Centres", stations: extraCentres.slice().sort(byCode) });
  }
  if (rooms.length) {
    groups.push({ label: "Voice rooms", stations: rooms.slice().sort(byCode) });
  }
  return groups;
}

function slotForKey(key) {
  const at = SLOT_KEYS.indexOf(String(key));
  return at === -1 ? null : at;
}

/** The master key chord and a digit, or the leave chord, on this page. */
function onFrequencyKey(event) {
  if (captureMode || event.repeat || event.metaKey) return;
  const want = new Set(mods);
  if (
    event.ctrlKey === want.has("ctrl") &&
    event.altKey === want.has("alt") &&
    event.shiftKey === want.has("shift")
  ) {
    const index = slotForKey(event.key);
    if (index !== null) {
      if (globalHotkeys !== false) {
        // The engine reads the chord from anywhere, here included: stop the
        // browser acting on it and let the one watcher switch the room.
        event.preventDefault();
        return;
      }
      if (!view?.freqRows[index]) return;
      event.preventDefault();
      pickFrequency(index);
      return;
    }
  }
  if (String(event.key || "").toLowerCase() !== leaveChord.key) return;
  const leaveWant = new Set(leaveChord.mods);
  if (
    event.ctrlKey !== leaveWant.has("ctrl") ||
    event.altKey !== leaveWant.has("alt") ||
    event.shiftKey !== leaveWant.has("shift")
  ) {
    return;
  }
  event.preventDefault();
  if (globalHotkeys === false) leaveVoice();
}

/** A short rainbow sweep and rising sparkles on the frequency list while the
 *  slots fill, so the pilot sees Magic Fill at work. */
let fillFxTimer = 0;
function playFillFx() {
  const list = view?.freqList;
  if (!list) return;
  list.classList.remove("is-filling");
  void list.offsetWidth;
  list.classList.add("is-filling");
  clearTimeout(fillFxTimer);
  fillFxTimer = setTimeout(() => list.classList.remove("is-filling"), 1550);
}

function pickFrequency(index) {
  if (!view?.freqRows[index]) return;
  const frequency = slots?.[index] || "";
  if (!frequency) return;
  freqIndex = index;
  writeBind(index);
  paintFrequencies(lastCtx);
  switchVoice(frequency);
}

function paintFreqState() {
  if (!view?.freqState) return;
  view.freqState.textContent = bridgeState;
  // "Voice not set up" only repeats the welcome card; a real fault still shows.
  view.freqState.hidden = !voiceConfigured && bridgeState === "Voice not set up";
}

/**
 * Whether Magic Fill has something to give: a filed plan with a filed
 * frequency it can assign. No plan, or a plan with no station to tune, keeps
 * the button off the page.
 */
function magicFillReady(ctx) {
  if (!ctx) return false;
  // Skyart has no route, so Magic Fill refuses it too.
  if (String(Draft.routeMode || "").trim().toLowerCase() === "skyart") return false;
  const filed = filedPlanForDraft(ctx?.tick);
  if (!filed) return false;
  return filedFrequencySlots(ctx, filed).length > 0;
}

/** Show the welcome wizard until credentials exist, then the list and Settings.
 *  In Settings the same wizard opens again as a guide, so a pilot whose app
 *  was deleted, or who moved to a new Discord account, can set up a new one. */
function paintVoiceSetup() {
  if (!view) return;
  const configured = voiceConfigured;
  const settingsOpen = configured && voiceSettingsOpen;
  const guideShown = settingsOpen && voiceGuideOpen;
  const settingsShown = settingsOpen && !voiceGuideOpen;
  const ready = magicFillReady(lastCtx);
  view.freqTitle.hidden = !configured;
  view.freqNow.hidden = !configured;
  view.magicBtn.hidden = !configured || settingsOpen || !ready;
  view.magicBtn.classList.toggle("is-ready", ready && configured && !settingsOpen);
  view.freqConfig.hidden = !configured || settingsOpen;
  view.freqSetup.hidden = configured && !guideShown;
  view.settings.hidden = !settingsShown;
  view.settingsBtn.textContent = settingsOpen ? "Done" : "Settings";
  // The credential fields live in the last wizard step, or in Settings.
  const host = settingsShown ? view.settingsCred : view.stepPair;
  if (view.credBox.parentElement !== host) host.append(view.credBox);
  paintSetupStep();
  paintKeys();
  paintFreqState();
}

/** Light the current wizard step: its tab, its pane, and the nav buttons. */
function paintSetupStep() {
  if (!view) return;
  view.stepPanes.forEach((pane, index) => {
    pane.hidden = index !== setupStep;
  });
  view.stepTabs.forEach((tab, index) => {
    tab.className =
      "efb-voice-tab" + (index === setupStep ? " is-now" : index < setupStep ? " is-done" : "");
  });
  view.stepBack.hidden = setupStep === 0;
  view.stepNext.hidden = setupStep === SETUP_STEPS - 1;
  view.guideBack.hidden = !(voiceConfigured && voiceSettingsOpen && voiceGuideOpen);
}

/** Close Settings on a stored setup and drop any unsaved typing. */
function closeSettings() {
  voiceSettingsOpen = false;
  voiceGuideOpen = false;
  captureMode = null;
  if (!view) return;
  view.freqId.value = voiceClientId;
  view.freqSecret.value = "";
  rememberSetup();
  view.freqSetupMsg.textContent = "";
  view.freqSetupMsg.dataset.state = "";
  view.keyMsg.textContent = "";
}

function readSetupDraft() {
  try {
    const stored = JSON.parse(localStorage.getItem(SETUP_KEY) || "null");
    if (!stored || typeof stored !== "object") return { clientId: "", clientSecret: "" };
    return {
      clientId: String(stored.clientId || ""),
      clientSecret: String(stored.clientSecret || ""),
    };
  } catch {
    return { clientId: "", clientSecret: "" };
  }
}

function rememberSetup() {
  if (!view) return;
  const clientId = view.freqId.value;
  const clientSecret = view.freqSecret.value;
  try {
    if (!clientId && !clientSecret) localStorage.removeItem(SETUP_KEY);
    else localStorage.setItem(SETUP_KEY, JSON.stringify({ clientId, clientSecret }));
  } catch {
    /* no storage: the typed pair lasts this window only */
  }
}

/** Ask the bridge whether the voice client is signed in (at most every 5 s). */
async function refreshBridge() {
  if (bridgeBusy || !view) return;
  const now = Date.now();
  if (now - bridgeCheckedAt < BRIDGE_CHECK_MS) return;
  bridgeCheckedAt = now;
  try {
    const res = await fetch(`${BRIDGE_URL}/api/voice/status`);
    if (res.status === 404) {
      bridgeState = "Restart the app";
      paintFreqState();
      return;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 200) throw new Error(body.error || `HTTP ${res.status}`);
    const data = body.data || {};
    voiceConfigured = Boolean(data.configured);
    voiceClientId = String(data.client_id || "");
    if (!voiceConfigured && voiceSettingsOpen) closeSettings();
    if (data.client_id && view.freqId && !view.freqId.value) {
      view.freqId.value = String(data.client_id);
      rememberSetup();
    }
    paintVoiceSetup();
    // A chord pressed outside this page was joined by the engine: follow
    // that choice so the active row and the state line stay true.
    const selected = String(data.selectedFrequency || "");
    const left = Boolean(data.leftVoice);
    if (left) {
      if (freqIndex !== null) {
        freqIndex = null;
        clearBind();
      }
    } else if (selected && Array.isArray(slots)) {
      const at = slots.indexOf(selected);
      if (at !== -1 && at !== freqIndex) {
        freqIndex = at;
        writeBind(at);
      }
    }
    bridgeState = data.connected
      ? left
        ? "Not in voice"
        : selected
          ? `On ${selected}`
          : "Voice connected"
      : data.configured
        ? "Voice sign-in needed"
        : "Voice not set up";
  } catch {
    bridgeState = "Bridge offline";
  }
  if (globalHotkeys !== true) refreshHotkeySupport();
  paintActive();
  paintFreqState();
}

/** Save the pilot's Discord app pair; the bridge then opens the authorise prompt. */
async function saveVoiceSetup() {
  if (!view || voiceSetupBusy) return;
  const clientId = view.freqId.value.trim();
  const clientSecret = view.freqSecret.value.trim();
  if (!clientId || !clientSecret) {
    view.freqSetupMsg.textContent = "Enter Client ID and Client secret";
    view.freqSetupMsg.dataset.state = "bad";
    return;
  }
  voiceSetupBusy = true;
  view.freqSave.disabled = true;
  view.freqSetupMsg.textContent = "Saving...";
  view.freqSetupMsg.dataset.state = "";
  try {
    const res = await fetch(`${BRIDGE_URL}/api/voice/credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 200) throw new Error(body.error || `HTTP ${res.status}`);
    view.freqSecret.value = "";
    rememberSetup();
    view.freqSetupMsg.textContent = "Saved. Click Authorize in Discord.";
    view.freqSetupMsg.dataset.state = "ok";
    voiceConfigured = true;
    voiceSettingsOpen = false;
    setupStep = 0;
    paintVoiceSetup();
    bridgeCheckedAt = 0;
    await refreshBridge();
  } catch (error) {
    const message = String(error?.message || error);
    view.freqSetupMsg.textContent = /failed to fetch|networkerror|load failed|bridge offline/i.test(
      message
    )
      ? "Bridge offline. Restart the app."
      : /\b404\b|not found/i.test(message)
        ? "Voice API not loaded. Restart the app."
        : message.slice(0, 80);
    view.freqSetupMsg.dataset.state = "bad";
  } finally {
    voiceSetupBusy = false;
    view.freqSave.disabled = false;
  }
}

/** One POST to the loopback bridge: it moves the pilot to that frequency's VC. */
async function switchVoice(frequency) {
  if (!frequency) return;
  bridgeBusy = true;
  bridgeState = `Tuning ${frequency}`;
  paintFreqState();
  try {
    const res = await fetch(`${BRIDGE_URL}/api/voice/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ frequency }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 200) throw new Error(body.error || `HTTP ${res.status}`);
    bridgeState = `On ${frequency}`;
  } catch (error) {
    const message = String(error?.message || error);
    if (/failed to fetch|networkerror|load failed|bridge offline/i.test(message)) bridgeState = "Bridge offline";
    else if (/not authenticated|not configured/i.test(message)) bridgeState = "Voice sign-in needed";
    else if (/unknown frequency/i.test(message)) bridgeState = "No Discord room";
    else bridgeState = `Error: ${message}`.slice(0, 64);
  } finally {
    bridgeBusy = false;
    bridgeCheckedAt = Date.now();
  }
  paintFreqState();
}

function clearBind() {
  try {
    localStorage.removeItem(BIND_KEY);
  } catch {
    /* no storage: the last pick stays for this window only */
  }
}

/** One POST to the loopback bridge: leave the current voice channel. */
async function leaveVoice() {
  if (bridgeBusy) return;
  bridgeBusy = true;
  bridgeState = "Leaving...";
  paintFreqState();
  try {
    const res = await fetch(`${BRIDGE_URL}/api/voice/leave`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 200) throw new Error(body.error || `HTTP ${res.status}`);
    freqIndex = null;
    clearBind();
    bridgeState = "Not in voice";
  } catch (error) {
    const message = String(error?.message || error);
    if (/failed to fetch|networkerror|load failed|bridge offline/i.test(message)) bridgeState = "Bridge offline";
    else if (/not authenticated|not configured/i.test(message)) bridgeState = "Voice sign-in needed";
    else bridgeState = `Error: ${message}`.slice(0, 64);
  } finally {
    bridgeBusy = false;
    bridgeCheckedAt = Date.now();
  }
  paintActive();
  paintFreqState();
}

/**
 * The ten frequency keys: each slot is a dropdown of every bridge channel,
 * a numbered key that switches to the slot, and the active row lit.
 */
function paintFrequencies(ctx) {
  if (!view) return;
  autoFillSlots(ctx);
  const stations = stationRows(ctx);
  const key = stations.map((station) => `${station.code}:${station.service}:${station.freq}`).join("|");
  if (view.freqKey !== key) {
    view.freqKey = key;
    view.freqRows = [];
    view.freqSelects = [];
    view.freqList.replaceChildren();
    if (!slots) slots = defaultSlots(ctx);
    const valid = new Set(stations.map((station) => station.freq));
    slots = slots.map((freq) => (valid.has(freq) ? freq : ""));
    if (!stations.length) {
      view.freqList.append(el("div", { class: "efb-notes-empty", text: "No frequencies on file" }));
    }
    for (let index = 0; index < SLOT_COUNT; index++) {
      const tune = el("button", {
        class: "efb-freq-key",
        type: "button",
        text: SLOT_KEYS[index],
        title: `Switch to the frequency in slot ${index + 1}`,
      });
      const pick = el("select", {
        id: `fpFreqPick${index}`,
        class: "efb-freq-pick",
        "aria-label": `Frequency for slot ${index + 1}`,
      });
      pick.append(el("option", { value: "", text: "Not set" }));
      for (const group of stationGroups(ctx, stations)) {
        const box = el("optgroup", { label: group.label });
        for (const station of group.stations) {
          box.append(
            el("option", {
              value: station.freq,
              text: `${station.code} ${station.service} \u00b7 ${station.freq}`,
            })
          );
        }
        pick.append(box);
      }
      pick.value = slots[index] || "";
      tune.addEventListener("click", () => pickFrequency(index));
      pick.addEventListener("change", () => {
        // Picking a frequency only stores it in the slot. The room changes
        // only from the slot key or the master chord, never on selection.
        slots[index] = pick.value;
        writeSlots(slots);
        paintFrequencies(lastCtx);
      });
      const row = el("div", { class: "efb-freq-row" }, [tune, pick]);
      // The slot picker opens the same in-page list as the Plan sheet.
      enhanceSelect(pick);
      view.freqRows[index] = row;
      view.freqSelects[index] = pick;
      view.freqList.append(row);
    }
  } else {
    if (!slots) slots = defaultSlots(ctx);
    view.freqSelects.forEach((select, index) => {
      select.value = slots[index] || "";
    });
  }
  paintActive();
  paintFreqState();
  pushHotkeys();
  refreshBridge();
}

/** The lit row and the chosen frequency, wherever the switch came from. */
function paintActive() {
  if (!view) return;
  view.freqRows.forEach((row, index) =>
    row.classList.toggle("is-on", index === freqIndex && Boolean(slots?.[index]))
  );
  const stations = stationRows(lastCtx);
  const chosen = freqIndex === null ? "" : slots?.[freqIndex] || "";
  const station = stations.find((item) => item.freq === chosen);
  view.freqNow.textContent = station
    ? `${station.code} ${station.service} ${station.freq}`
    : "None";
}

// The engine reads the master key from anywhere on the desktop: ask whether
// it can, and send the stored chord and slots as soon as the page loads.
refreshHotkeySupport();
pushHotkeys();
