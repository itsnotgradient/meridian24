// Windows Night Light compensation.
//
// The engine reads the filter from the registry and exposes it at
// /api/nightlight as { active, kelvin, strength }. When it is on, `--nl` holds
// the 0..1 strength and `night-light` sits on the document, so the stylesheet
// shifts only the magenta map marks toward blue. With the filter off, or on a
// normal screen, the class is absent and the true colour is untouched.

const REFRESH_MS = 5000;
let timer = 0;

function clampStrength(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(1, number));
}

/** Apply one /api/nightlight answer to the document. */
export function applyNightLight(state) {
  const strength =
    state && state.active === true ? clampStrength(state.strength) : 0;
  const root = document.documentElement;
  if (root) {
    root.style.setProperty("--nl", strength.toFixed(3));
    root.classList.toggle("night-light", strength > 0);
  }
  if (document.body) {
    document.body.classList.toggle("night-light", strength > 0);
  }
}

/** Read the current filter state once; a failed read counts as off. */
export async function refreshNightLight() {
  try {
    const response = await fetch("/api/nightlight", { cache: "no-store" });
    if (!response.ok) throw new Error(`nightlight ${response.status}`);
    applyNightLight(await response.json());
  } catch {
    applyNightLight({ active: false, strength: 0 });
  }
}

/** Start following the filter, once per window. */
export function initNightLight() {
  refreshNightLight();
  if (timer) return;
  timer = setInterval(refreshNightLight, REFRESH_MS);
}
