// Meridian 24 - the flight bag's light and its dark.
//
// A cockpit is dark at night, and a flight bag is read on paper in daylight.
// The bag therefore follows the clock unless the pilot says otherwise: light
// from 08:00, dark from 20:00, in the machine's own local time. The setting is
// the pilot's - always dark, always light, follow Windows, or the 8-to-8 rule -
// and the choice survives a reload.
//
// Only the bag is themed. The deck's instruments keep their own look: this is
// the app around them, not the aircraft's displays.

export const THEME_KEY = "fp24.efb.theme";
export const DARK_FROM_HOUR = 20;
export const LIGHT_FROM_HOUR = 8;

export const THEMES = [
  { id: "auto", label: "Dark after 8PM", hint: "Light after 8AM" },
  { id: "dark", label: "Always dark", hint: "" },
  { id: "light", label: "Always light", hint: "" },
  { id: "system", label: "System", hint: "Follow Windows" },
];

const DEFAULT_THEME = "auto";

let host = null;
let timer = 0;
const listeners = new Set();

/** The mode the pilot chose, or the 8-to-8 rule on a fresh install. */
export function themeMode() {
  let stored = "";
  try {
    stored = localStorage.getItem(THEME_KEY) || "";
  } catch {
    /* no storage: the rule still applies, it just does not survive a reload */
  }
  return THEMES.some((option) => option.id === stored) ? stored : DEFAULT_THEME;
}

function prefersDark() {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return true;
  }
}

/**
 * Which of the two the bag should be, given the mode, the hour and Windows.
 *
 * Kept pure so the rule is one line to read and to test: night runs from 20:00
 * up to (not including) 08:00, and everything between those is daylight.
 */
export function resolveTheme(mode, hour, prefersDarkMode) {
  if (mode === "light") return "light";
  if (mode === "dark") return "dark";
  if (mode === "system") return prefersDarkMode ? "dark" : "light";
  return hour >= DARK_FROM_HOUR || hour < LIGHT_FROM_HOUR ? "dark" : "light";
}

export function resolvedTheme(mode = themeMode(), now = new Date()) {
  return resolveTheme(mode, now.getHours(), prefersDark());
}

/** The one line under the choices: what is showing, and when it will change. */
export function themeStatus(mode, resolved) {
  if (mode === "light") return "Always light";
  if (mode === "dark") return "Always dark";
  if (mode === "system") return `Windows - ${resolved}`;
  return resolved === "light"
    ? `Light until ${DARK_FROM_HOUR}:00`
    : `Dark until ${String(LIGHT_FROM_HOUR).padStart(2, "0")}:00`;
}

function apply() {
  const mode = themeMode();
  const resolved = resolvedTheme(mode);
  // Native controls, scrollbars and the canvas behind the page follow the same
  // answer, so a light bag never has a black scrollbar down one side.
  document.documentElement.style.colorScheme = resolved;
  if (host) {
    host.classList.toggle("is-light", resolved === "light");
    host.dataset.theme = resolved;
    host.dataset.themeMode = mode;
  }
  listeners.forEach((listener) => listener(mode, resolved));
}

export function setTheme(mode) {
  if (!THEMES.some((option) => option.id === mode)) return;
  try {
    localStorage.setItem(THEME_KEY, mode);
  } catch {
    /* the screen still changes; the choice just will not be remembered */
  }
  apply();
}

export function onThemeChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Start following the clock, once per window.
 *
 * The check runs every minute rather than being scheduled for 20:00 exactly:
 * the bag can be left open from afternoon to night, a laptop can wake from
 * sleep past the hour, and a minute's drift on a screen is not worth a timer
 * that has to be rebuilt after every suspend.
 */
export function initTheme(node) {
  if (node) host = node;
  apply();
  if (timer) return;
  timer = setInterval(apply, 60000);
  try {
    window
      .matchMedia("(prefers-color-scheme: dark)")
      .addEventListener("change", apply);
  } catch {
    /* an old webview without the media listener: the four modes still work */
  }
}
