// Small helpers shared by every panel.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** One URL for a file the app serves from its own assets. */
export const asset = (path) => path;

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2), value);
    } else if (value !== null && value !== undefined && value !== false) {
      node.setAttribute(key, value);
    }
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );

/** Callsigns come out of the game as "Callsign-1234" and repeat every second. */
export const alt = (feet) => {
  const n = Number(feet) || 0;
  if (Math.abs(n) >= 18000) return "FL" + String(Math.round(n / 100)).padStart(3, "0");
  return String(Math.round(n)).padStart(5, " ");
};

export const num = (value, digits = 0) =>
  Number(value ?? 0).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });

export const vs = (fpm) => {
  const n = Math.round(Number(fpm) || 0);
  return `${n > 0 ? "+" : n < 0 ? "−" : " "}${num(Math.abs(n))}`;
};

export const pad3 = (value) => String(Math.round(Number(value) || 0) % 360).padStart(3, "0");

/** TCAS relative altitude label: +02 above, -05 below, 00 level (x100 ft). */
export const relAlt = (feet) => {
  const hundreds = Math.round((Number(feet) || 0) / 100);
  if (hundreds === 0) return "00";
  return `${hundreds > 0 ? "+" : "-"}${String(Math.abs(hundreds)).padStart(2, "0")}`;
};

/** TCAS vertical trend arrow; real units only show a trend beyond a few hundred fpm. */
export const trend = (fpm) =>
  Number(fpm) > 400 ? "↑" : Number(fpm) < -400 ? "↓" : "";

export const mins = (value) => {
  if (value === null || value === undefined) return "--:--";
  const total = Math.max(0, Math.round(value));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};

export const utcClock = () => {
  const now = new Date();
  return (
    String(now.getUTCHours()).padStart(2, "0") +
    String(now.getUTCMinutes()).padStart(2, "0") +
    String(now.getUTCSeconds()).padStart(2, "0") +
    "Z"
  );
};

export const THREAT_COLOR = {
  RA: "#ff4436",
  TA: "#ffb02e",
  PROXIMITY: "#57d3ff",
  OTHER: "#5f8f8a",
  GROUND: "#4b616d",
};

export function toast(message, kind = "") {
  // One message at a time: two toasts would land on the same spot and overlap.
  document.querySelectorAll(".toast").forEach((old) => old.remove());
  const node = el("div", { class: `toast ${kind}`.trim(), text: message });
  document.body.append(node);
  setTimeout(() => node.remove(), 2600);
}

export async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!response.ok) {
    // The gate needs to tell a refused callsign from a broken server, so the
    // machine-readable code travels with the message.
    const error = new Error(data?.error || response.statusText);
    error.code = data?.code || "";
    error.status = response.status;
    throw error;
  }
  return data;
}
