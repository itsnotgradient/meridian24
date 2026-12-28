// Language filter for every free-text field.
//
// The game channel is shared, so heavy swearing, insults and slurs in the plan,
// the callsign or the notes are not welcome there. Mild words ("idiot",
// "stupid", "dumb") are left alone: this filter is for the words that get a
// pilot reported, including racial slurs, which turn up often in game.
//
// The filter removes only the bad word from the field and shows a short popup.
// It runs on the document in the capture phase, before the page's own input
// handler reads the value, so a cleaned sheet is also a cleaned draft.

const LEET = {
  a: "a@4", b: "b8", c: "c", d: "d", e: "e3", f: "f", g: "g69", h: "h",
  i: "i1!|", j: "j", k: "k", l: "l1|", m: "m", n: "n", o: "o0",
  p: "p", q: "q", r: "r", s: "s5$", t: "t7+", u: "u", v: "v",
  w: "w", x: "x", y: "y", z: "z",
};

// An asterisk, question mark, dot, dash or apostrophe can stand in for a
// letter or sit between letters in an attempt to slip a word through.
const WILDCARDS = "*?";
const GAP = "[._'’\\-\\\\/*?]*";

const WORDS = [
  // The f word and its compounds.
  "fuck", "fucks", "fucked", "fucker", "fuckers", "fucking", "fuckin",
  "fuckwit", "fuckwits", "fuckface", "fuckfaces",
  "fuckup", "fuckups", "fuckboy", "fuckboys", "fuckhead", "fuckheads",
  "fucktard", "fucktards", "fuckery", "motherfuck", "motherfucks",
  "motherfucker", "motherfuckers", "motherfucking", "clusterfuck", "clusterfucks",
  // The s word and its compounds.
  "shit", "shits", "shitty", "shitting", "shitted", "shat", "shitter", "shitters",
  "shithead", "shitheads", "shithole", "shitholes", "shitface", "shitfaces",
  "shitshow", "shitshows", "shitstain", "shitstains", "shitbag", "shitbags",
  "batshit", "bullshit", "bullshits", "bullshitting", "bullshitter", "dipshit", "dipshits",
  "dogshit", "horseshit", "jackshit", "chickenshit", "shitless", "shitload", "shitlord",
  // Other heavy swears and insults.
  "bitch", "bitches", "bitched", "bitching", "bitchy", "bitchass",
  "ass", "asses", "asshole", "assholes", "asshat", "asshats",
  "arse", "arses", "arsehole", "arseholes",
  "bastard", "bastards",
  "cunt", "cunts", "cunty", "cunting",
  "dick", "dicks", "dickhead", "dickheads", "dickhole", "dickwad", "dickwads",
  "cock", "cocks", "cockhead", "cockheads", "cocksucker", "cocksuckers",
  "pussy", "pussies", "pussyhole",
  "whore", "whores", "whored", "whoring", "whorehouse",
  "slut", "sluts", "slutty", "slutting",
  "twat", "twats", "twatting",
  "wanker", "wankers", "wank", "wanks", "wanked", "wanking",
  "tosser", "tossers", "bellend", "bellends",
  "prick", "pricks", "prickhead",
  "douche", "douches", "douchebag", "douchebags",
  "jackass", "jackasses", "dumbass", "dumbasses", "smartass", "smartasses",
  "piss", "pisses", "pissed", "pissing", "pisshead",
  "skank", "skanks", "skanky",
  "retard", "retards", "retarded",
  "spastic", "spastics", "spaz", "spazz", "spazzy",
  "midget", "midgets", "mongoloid", "mongoloids",
  "bollocks", "kys", "stfu", "nazi", "nazis",
  // Homophobic and trans slurs.
  "fag", "fags", "faggot", "faggots", "fagot", "fagots", "faggy",
  "dyke", "dykes", "tranny", "trannies", "shemale", "shemales",
  // Racial and ethnic slurs.
  "nigger", "niggers", "nigga", "niggas", "niggah", "niggahs",
  "chink", "chinks", "gook", "gooks", "kike", "kikes",
  "spic", "spics", "spick", "spicks", "spik", "spiks",
  "wetback", "wetbacks", "beaner", "beaners", "coon", "coons",
  "raghead", "ragheads", "towelhead", "towelheads",
  "sandnigger", "sandniggers", "zipperhead", "zipperheads",
  "paki", "pakis", "jap", "japs", "kraut", "krauts",
  "honky", "honkies", "honkie", "cracker", "crackers",
  "redskin", "redskins", "injun", "injuns", "squaw", "squaws",
  "darkie", "darkies", "darky", "wop", "wops", "dago", "dagos",
  "guido", "guidos", "gringo", "gringos", "slopehead", "slopeheads",
  "currymuncher", "currymunchers", "tarbaby", "tarbabies",
];

// Safe words that start with a blocked word. While one is still being typed,
// the shorter match is the start of this word, not the blocked word itself.
const SAFE_WORDS = [
  "assignment", "assignments", "assist", "assistant", "assume", "assess",
  "associate", "assure", "asset", "passenger", "passengers",
  "cockpit", "cockpits", "squawk", "squawks", "squawking", "squawked",
];

export const LANGUAGE_MESSAGE =
  "Please maintain appropriate language. Heavy swearing, insults and racial slurs are not allowed.";

function charClass(letter) {
  const chars = new Set([...(LEET[letter] || letter), ...WILDCARDS]);
  return (
    "[" +
    [...chars]
      .map((ch) => (ch === "\\" || ch === "]" || ch === "^" || ch === "-" ? "\\" + ch : ch))
      .join("") +
    "]"
  );
}

const TERMS = [...new Set(WORDS)].sort((a, b) => b.length - a.length);
const BODY = TERMS.map((term) => [...term].map(charClass).join(GAP)).join("|");
const WORD_RE = new RegExp(`(?<![A-Za-z0-9])(?:${BODY})(?![A-Za-z0-9])`, "gi");
const EXACT_RE = new RegExp(`^(?:${BODY})$`, "i");
const MAX_TERM = TERMS.reduce((longest, term) => Math.max(longest, term.length), 0);
const SPACED_RE =
  /(?<![A-Za-z0-9])(?:[A-Za-z0-9@$!|*?][ \t]+){2,}[A-Za-z0-9@$!|*?](?![A-Za-z0-9])/g;

/** Remove every blocked word from text, keeping the rest and its spacing tidy. */
export function filterLanguage(value) {
  let text = String(value ?? "");
  if (!text) return { text, removed: 0 };
  let removed = 0;

  const direct = [];
  WORD_RE.lastIndex = 0;
  let match;
  while ((match = WORD_RE.exec(text))) {
    const end = match.index + match[0].length;
    const typed = match[0].toLowerCase();
    const unfinished = end === text.length && SAFE_WORDS.some(
      (word) => word.length > typed.length && word.startsWith(typed)
    );
    if (!unfinished) direct.push([match.index, end]);
    if (!match[0].length) WORD_RE.lastIndex++;
  }
  if (direct.length) {
    text = removeRanges(text, direct);
    removed += direct.length;
  }

  const spaced = spacedRanges(text);
  if (spaced.length) {
    text = removeRanges(text, spaced);
    removed += spaced.length;
  }
  return { text, removed };
}

function removeRanges(text, ranges) {
  const merged = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let marked = "";
  let pos = 0;
  for (const [start, end] of merged) {
    marked += text.slice(pos, start) + "\u0000";
    pos = end;
  }
  marked += text.slice(pos);
  let out = marked.replace(/[ \t]*(?:\u0000[ \t]*)+/g, (whole, offset, source) => {
    const before = source.slice(0, offset);
    const after = source.slice(offset + whole.length);
    const left = /[A-Za-z0-9]/.test(before.slice(-1)) || /[,;:]$/.test(before);
    return left && /^[A-Za-z0-9]/.test(after) ? " " : "";
  });
  if (merged[0][0] === 0) out = out.replace(/^[\s,.;:!?/\\-]+/, "");
  if (merged[merged.length - 1][1] === text.length) {
    out = out.replace(/[\s,.;:!?/\\-]+$/, "");
  }
  return out.replace(/[,;:]+[ \t]*([.!?])/g, "$1");
}

function spacedRanges(text) {
  const ranges = [];
  SPACED_RE.lastIndex = 0;
  let match;
  while ((match = SPACED_RE.exec(text))) {
    const chars = [];
    const positions = [];
    for (let i = 0; i < match[0].length; i++) {
      if (!/[ \t]/.test(match[0][i])) {
        chars.push(match[0][i]);
        positions.push(match.index + i);
      }
    }
    let i = 0;
    while (i < chars.length) {
      let found = 0;
      const most = Math.min(MAX_TERM, chars.length - i);
      for (let length = most; length >= 3; length--) {
        if (EXACT_RE.test(chars.slice(i, i + length).join(""))) {
          found = length;
          break;
        }
      }
      if (found) {
        ranges.push([positions[i], positions[i + found - 1] + 1]);
        i += found;
      } else {
        i++;
      }
    }
  }
  return ranges;
}

let popup = null;
let popupTimer = 0;

export function showLanguagePopup(doc = document) {
  if (!doc?.body) return;
  if (!popup || !popup.isConnected) {
    popup = doc.createElement("div");
    popup.className = "language-pop";
    popup.setAttribute("role", "alert");
    popup.setAttribute("aria-live", "assertive");
    const title = doc.createElement("strong");
    title.textContent = "PLEASE MAINTAIN APPROPRIATE LANGUAGE";
    const note = doc.createElement("span");
    note.textContent = "Heavy swearing, insults and racial slurs are not allowed.";
    popup.append(title, note);
    doc.body.append(popup);
  }
  clearTimeout(popupTimer);
  popupTimer = setTimeout(() => {
    popup?.remove();
    popup = null;
  }, 4200);
}

function isTextField(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.tagName === "TEXTAREA") return true;
  if (node.tagName !== "INPUT") return false;
  const type = (node.getAttribute("type") || "text").toLowerCase();
  return ["text", "search", "email", "url", "tel", "password"].includes(type);
}

const GUARDED = new WeakSet();

/** Install the filter on every text field in a document, once. */
export function guardInputs(doc = document) {
  if (!doc || GUARDED.has(doc)) return;
  GUARDED.add(doc);
  doc.addEventListener(
    "input",
    (event) => {
      const field = event.target;
      if (!isTextField(field)) return;
      const before = field.value;
      const checked = filterLanguage(before);
      if (!checked.removed || checked.text === before) return;

      const caret = typeof field.selectionStart === "number" ? field.selectionStart : before.length;
      field.value = checked.text;

      let prefix = 0;
      const limit = Math.min(before.length, checked.text.length);
      while (prefix < limit && before[prefix] === checked.text[prefix]) prefix++;
      let suffix = 0;
      while (
        suffix < before.length - prefix &&
        suffix < checked.text.length - prefix &&
        before[before.length - 1 - suffix] === checked.text[checked.text.length - 1 - suffix]
      ) {
        suffix++;
      }
      const oldEnd = before.length - suffix;
      const newEnd = checked.text.length - suffix;
      let next;
      if (caret <= prefix) next = caret;
      else if (caret >= oldEnd) next = caret - (oldEnd - prefix) + (newEnd - prefix);
      else next = newEnd;
      next = Math.max(0, Math.min(next, checked.text.length));
      if (typeof field.setSelectionRange === "function") {
        try {
          field.setSelectionRange(next, next);
        } catch {
          /* a field that cannot hold a selection is cleaned all the same */
        }
      }
      showLanguagePopup(doc);
    },
    true
  );
}
