// The ATIS as a voice on the radio.
//
// The broadcast is a controller reading a channel, not a screen reader
// pronouncing a text box. So the letter is said as its NATO word ("information
// Victor", never "information V"), the groups are said the way a controller
// says them ("QNH one zero one three", "overcast at three thousand four hundred
// feet"), and a man's voice opens and closes with a burst of squelch.
//
// The text is expanded by a pure function (`atisScript`) so the wording can be
// tested without an audio device; everything that makes a sound is behind a
// click, because a browser will not start audio until the pilot asks for it.

const NATO = {
  A: "Alpha",
  B: "Bravo",
  C: "Charlie",
  D: "Delta",
  E: "Echo",
  F: "Foxtrot",
  G: "Golf",
  H: "Hotel",
  I: "India",
  J: "Juliett",
  K: "Kilo",
  L: "Lima",
  M: "Mike",
  N: "November",
  O: "Oscar",
  P: "Papa",
  Q: "Quebec",
  R: "Romeo",
  S: "Sierra",
  T: "Tango",
  U: "Uniform",
  V: "Victor",
  W: "Whiskey",
  X: "X-ray",
  Y: "Yankee",
  Z: "Zulu",
};

const DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "niner"];
const UNITS = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "niner",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const RUNWAY_SIDE = { L: "left", R: "right", C: "centre" };

// Field names that a speech engine misreads. The key is the lower-case name the
// airport list carries; the value is the sound the controller makes.
const PLACE_SAID = {
  pingeyri: "Ping ay ree",
  pingeryi: "Ping ay ree",
};

function spokenPlace(place) {
  const text = String(place || "").trim();
  if (!text) return "";
  return PLACE_SAID[text.toLowerCase()] || text;
}

// The voice list arrives asynchronously and is empty for the first instants of
// a page, so it is warmed up here rather than at the first press: a broadcast
// that starts in the machine's default voice is not the male one this is.
if ("speechSynthesis" in window) {
  try {
    window.speechSynthesis.addEventListener?.("voiceschanged", () => {
      window.speechSynthesis.getVoices();
    });
    window.speechSynthesis.getVoices();
  } catch {
    /* no voices yet, or no speech at all */
  }
}

// A controller's voice, not an announcement system's: deep, unhurried. Wind,
// cloud and QNH are read group by group with a breath between them.
const RADIO_RATE = 0.9;
const RADIO_PITCH = 0.78;
// Half a second between the squelch and the voice, and between repeats. It also
// lets a cancelled voice settle so fast clicks cannot overlap the speech engine.
const SPEAK_DELAY_MS = 500;

// Names Windows, macOS and Chrome give their male English voices. The female
// names are listed because "Microsoft Mark" has a "Zira" sibling and a box may
// match neither: a male voice is the point, so the known women are excluded
// rather than left to a coin toss.
const MALE = /(male|\bdavid\b|\bguy\b|\bmark\b|\bgeorge\b|\bdaniel\b|\balex\b|\bfred\b|\bryan\b|\bjames\b|\boliver\b|\barthur\b|\baaron\b|\btom\b|\beric\b|\bbrian\b|\bchristopher\b|\bmatthew\b|\bpeter\b|\brichard\b|\bthomas\b|\bnathan\b|\bgordon\b)/i;
const FEMALE = /(female|\bzira\b|\bhazel\b|\bsusan\b|\bsamantha\b|\bvictoria\b|\bkaren\b|\bserena\b|\bmoira\b|\btessa\b|\bfiona\b|\ballison\b|\bava\b|\bjoanna\b|\bsalli\b|\bkendra\b|\bkimberly\b|\bamy\b|\bemma\b|\blibby\b|\bsonia\b|\bnatasha\b|\baria\b|\bjenny\b|\bmichelle\b|\bmartha\b|\blinda\b|\bheather\b)/i;

/** The NATO word for a letter: the alphabetical position is never spoken. */
export function nato(letter) {
  const key = String(letter || "").trim().toUpperCase().slice(0, 1);
  return NATO[key] || (key ? `letter ${key}` : "");
}

/** Digits one at a time, which is how every frequency and pressure is said. */
function digits(text) {
  return String(text)
    .replace(/\d/g, (digit) => `${DIGITS[Number(digit)]} `)
    .trim();
}

/** A number in words, up to the heights and distances an ATIS carries. */
function words(value) {
  const n = Math.round(Math.abs(Number(value) || 0));
  if (n < 20) return UNITS[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? ` ${UNITS[n % 10]}` : "");
  if (n < 1000) return `${UNITS[Math.floor(n / 100)]} hundred` + (n % 100 ? ` ${words(n % 100)}` : "");
  return `${words(Math.floor(n / 1000))} thousand` + (n % 1000 ? ` ${words(n % 1000)}` : "");
}

/** A runway designator as it is read out: "7R" is "seven right". */
function runway(text) {
  const code = String(text || "").toUpperCase();
  const side = RUNWAY_SIDE[code.slice(-1)];
  const number = side ? code.slice(0, -1) : code;
  const spoken = digits(number);
  return side ? `${spoken} ${side}` : spoken;
}

/** Wind in either spelling the feed uses: "027/05" or "02705G18KT". */
function windGroup(token) {
  const slash = /^(\d{3}|VRB)\/(\d{1,3})(?:G(\d{2,3}))?$/.exec(token);
  const metar = /^(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?KT$/.exec(token);
  const hit = slash || metar;
  if (!hit) return "";
  const [, direction, speed, gust] = hit;
  const knots = Number(speed);
  if (!knots) return "winds are calm";
  const from = direction === "VRB" ? "variable" : digits(direction);
  const tail = gust ? ` gusting ${words(gust)}` : "";
  return `winds heading ${from} at ${words(knots)} knots${tail}`;
}

const CLOUD_WORDS = {
  FEW: "few",
  SCT: "scattered",
  BKN: "broken",
  OVC: "overcast",
  VV: "vertical visibility",
};

/** Cloud: "OVC034" is an overcast layer whose base is 3,400 ft. */
function cloudGroup(token) {
  const hit = /^(FEW|SCT|BKN|OVC|VV)(\d{3})(CB|TCU)?$/.exec(token);
  if (!hit) return "";
  const [, cover, base, type] = hit;
  const height = words(Number(base) * 100);
  const kind = type === "CB" ? " cumulonimbus" : type === "TCU" ? " towering cumulus" : "";
  return `${CLOUD_WORDS[cover]} at ${height} feet${kind}`;
}

/** Visibility: four digits are metres, and 9999 means "ten kays or more". */
function visibilityGroup(token) {
  if (token === "CAVOK") return "C A V O K, ceiling and visibility okay";
  const miles = /^(\d{1,2})SM$/.exec(token);
  if (miles) return `visibility ${words(miles[1])} statute miles`;
  if (!/^\d{4}$/.test(token)) return "";
  const metres = Number(token);
  if (metres === 9999) return "visibility ten kilometres or more";
  if (metres === 0) return "visibility less than fifty metres";
  return `visibility ${words(metres)} metres`;
}

/** Temperature and dew point: "09/04", with "M" for minus. */
function temperatureGroup(token) {
  const hit = /^(M?\d{2})\/(M?\d{2})$/.exec(token);
  if (!hit) return "";
  const say = (value) => `${value.startsWith("M") ? "minus " : ""}${words(value.replace("M", ""))}`;
  return `temperature ${say(hit[1])}, dew point ${say(hit[2])}`;
}

/** Pressure: QNH in hectopascals or the altimeter in inches of mercury. */
function pressureGroup(token) {
  const qnh = /^Q(?:NH)?(\d{3,4})$/.exec(token);
  if (qnh) return `Q N H ${digits(qnh[1])} hectopascals`;
  const altimeter = /^A(\d{4})$/.exec(token);
  if (altimeter) return `altimeter ${digits(altimeter[1])} inches of mercury`;
  return "";
}

// Present weather, for the groups an ATIS carries in the observation line. The
// intensity prefixes are read as words; anything not here is left as letters,
// which is still better than spelling it out mid-broadcast.
const WEATHER = {
  TS: "thunderstorm",
  TSRA: "thunderstorm with rain",
  TSRAGR: "thunderstorm with rain and hail",
  VCTS: "thunderstorm in the vicinity",
  RA: "rain",
  SHRA: "showers of rain",
  DZ: "drizzle",
  SN: "snow",
  GR: "hail",
  FG: "fog",
  BR: "mist",
  HZ: "haze",
  NSW: "no significant weather",
};

function weatherGroup(token) {
  const intensity = token.startsWith("+") ? "heavy " : token.startsWith("-") ? "light " : "";
  const code = token.replace(/^[+-]/, "");
  const said = WEATHER[code];
  return said ? `${intensity}${said}` : "";
}

/** One observation group, or "" when it is not one this voice knows. */
function speakGroup(token) {
  const text = String(token || "").trim().toUpperCase();
  if (!text) return "";
  if (text === "NOSIG") return "no significant change";
  if (text === "BECMG") return "becoming";
  if (text === "TEMPO") return "temporarily";
  if (text === "RMK") return "";
  const level = /^FL(\d{2,3})$/.exec(text);
  if (level) return `flight level ${digits(level[1])}`;
  const knots = /^(\d{1,3})KT$/.exec(text);
  if (knots) return `${words(knots[1])} knots`;
  return (
    windGroup(text) ||
    cloudGroup(text) ||
    visibilityGroup(text) ||
    temperatureGroup(text) ||
    pressureGroup(text) ||
    weatherGroup(text) ||
    ""
  );
}

/** The runway line: "DEP RWY 7R ARR RWY 7C". */
function runwayGroups(line) {
  const said = [];
  const pattern = /\b(DEP|DEPARTURE|ARR|ARRIVAL)\s*(?:RWY|RUNWAY)\s*([0-9]{1,2}[LRC]?(?:\s+[0-9]{1,2}[LRC]?)*)/gi;
  let hit = pattern.exec(line);
  while (hit) {
    const kind = /^dep/i.test(hit[1]) ? "departure runway" : "arrival runway";
    const codes = hit[2].trim().split(/\s+/).map(runway).filter(Boolean);
    if (codes.length) said.push(`${kind} ${codes.join(" and ")}`);
    hit = pattern.exec(line);
  }
  return said;
}

// The words an ATIS writes in shorthand, as the voice has to say them. None of
// these are read letter by letter: "ACFT" is a word a controller says in full,
// and a voice that spells it out is a voice reading a form.
const ABBREVIATIONS = {
  ACFT: "aircraft",
  AFCT: "aircraft",
  RWY: "runway",
  RWYS: "runways",
  TWY: "taxiway",
  KT: "knots",
  KTS: "knots",
  NM: "nautical miles",
  FT: "feet",
  HPA: "hectopascals",
  VIS: "visibility",
  INFO: "information",
  TIME: "time",
  TREND: "trend",
};

// The short codes that are letters and not words: said as letters, so "ILS" is
// "I L S" and not a made-up word. Nothing else is spelled out - an ordinary
// word such as "OF", "ON" or "WITH" is read as the word it is, and an unlisted
// code is said as a word rather than read letter by letter.
const SPELLED = new Set([
  "ILS", "VOR", "DME", "NDB", "RNAV", "RNP", "ATIS", "METAR", "TAF",
  "SID", "STAR", "GPS", "ICAO", "VFR", "IFR", "PAPI", "VASI",
]);

/**
 * A transition level or altitude, which is a phrase rather than one group.
 *
 * The number belongs to the phrase: "transition level" on its own tells a crew
 * nothing, so both halves are read - the level in digits, the way it is written
 * ("zero three zero"), the altitude in feet.
 */
function transitionSaid(kind, value) {
  const number = String(value);
  if (/altitude/i.test(kind)) {
    // An altitude is written in feet; a level is in hundreds of feet, and is
    // read as written rather than converted.
    const feet = number.length <= 3 ? Number(number) * 100 : Number(number);
    return `transition altitude ${words(feet)} feet`;
  }
  return `transition level ${digits(number)}`;
}

/**
 * What the ATIS sounds like when it is read out.
 *
 * `place` is the field's name, which is what a controller says ("Rockford
 * information Victor"); the ICAO code is the fallback. The observation groups
 * run together with commas rather than full stops: a stop between every group
 * turns a broadcast into a list of announcements, and the voice stops long
 * enough between them to sound broken.
 */
export function atisScript(atis, place) {
  const text = String(
    atis?.content || atis?.text || (Array.isArray(atis?.lines) ? atis.lines.join("\n") : "") || ""
  ).trim();
  const letter = String(atis?.letter || "").trim().toUpperCase();
  if (!text && !letter) return "";

  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let icao = String(atis?.airport || "").toUpperCase();
  let named = "";
  let identified = false;
  let time = "";
  const groups = [];

  /** Every group on one stretch of a line, in the order it is written. */
  const sayLine = (stretch) => {
    if (!stretch.trim()) return;
    // A pressure group may have a space ("QNH 1013"); join it so the pressure
    // reader sees one group and does not read the number as visibility.
    stretch = stretch.replace(/\bQ(?:NH)?\s+(\d{3,4})\b/gi, "Q$1");
    const runways = runwayGroups(stretch);
    if (runways.length) {
      groups.push(...runways);
      return;
    }
    for (const raw of stretch.split(/\s+/)) {
      const token = raw.replace(/^[^A-Za-z0-9+-]+|[^A-Za-z0-9+-]+$/g, "");
      if (!token) continue;
      const said = speakGroup(token) || ABBREVIATIONS[token.toUpperCase()];
      if (said) {
        groups.push(said);
        continue;
      }
      // A single letter is the information letter ("INFORMATION V"): it is
      // said as its NATO word, never dropped or read as the letter.
      if (/^[A-Za-z]$/.test(token)) {
        groups.push(nato(token));
        continue;
      }
      // Only the aviation codes on the list are spelled out. Every other word
      // is read as a word, so "OF" and "WITH" stay whole.
      if (SPELLED.has(token.toUpperCase())) {
        groups.push(token.toUpperCase().split("").join(" "));
        continue;
      }
      if (/^[\p{L}]{2,}$/u.test(token)) {
        const said = PLACE_SAID[token.toLowerCase()];
        groups.push(said ? said.toLowerCase() : token.toLowerCase());
      }
    }
  };

  for (const line of lines) {
    // The feed closes the text with the acknowledgement and the end line.
    // They are not weather: the voice adds its own clean acknowledgement at the
    // end, so stop before the written one and do not read it twice.
    if (/^(?:ACKNOWLEDGE|END\s+OF\s+INFORMATION)\b/i.test(line)) break;
    const info = /^([A-Z]{3,4})?\s*ATIS\s*(?:INFO(?:RMATION)?)?\s*([A-Z])?\b(.*)$/.exec(line);
    // Only the first line carries the identification; a line that merely
    // starts with "ATIS" further down is observation text.
    if (info && !identified) {
      identified = true;
      icao = info[1] || icao;
      named = info[2] || "";
      const clock = /TIME\s*(\d{4})\s*Z/i.exec(info[3] || "");
      if (clock) time = clock[1];
      continue;
    }
    // The transition level is three words and a number, so it is taken out of
    // the line whole rather than left to the single-token reader.
    const transition = /\bTRANSITION\s+(LEVEL|ALTITUDE)\s+(?:FL\s*)?(\d{2,5})\s*(?:FT)?\b/gi;
    let cursor = 0;
    let hit = transition.exec(line);
    while (hit) {
      sayLine(line.slice(cursor, hit.index));
      groups.push(transitionSaid(hit[1], hit[2]));
      cursor = hit.index + hit[0].length;
      hit = transition.exec(line);
    }
    sayLine(line.slice(cursor));
  }

  const field = String(place || "").trim() || icao;
  const saidField = spokenPlace(field);
  const name = nato(named || letter);
  const parts = [];
  if (saidField || name) parts.push(`${saidField} information ${name || "unknown"}.`);
  if (time) parts.push(`Time ${digits(time)} zulu.`);
  if (groups.length) parts.push(`${groups.join(", ")}.`);
  // The broadcast closes as a controller does: it names the information just
  // read, asks the pilot to report the aircraft type on first contact, and
  // ends with the information letter.
  if (name) {
    parts.push(
      `Acknowledge receipt of information ${name} and advise aircraft type on first contact with ${saidField || icao}.`
    );
    parts.push(`End of information ${name}.`);
  }
  return parts
    .filter(Boolean)
    .map((part) => part.replace(/^\S/, (first) => first.toUpperCase()))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

// --------------------------------------------------------------- the radio

let context = null;
let bed = null;
let voiceSource = null;
let voiceAudio = null;
let voiceUrl = "";
let speaking = false;
let watchdog = 0;
let speakTimer = 0;
let activeChange = null;
// Each broadcast gets a number. A cancelled utterance can still fire its end
// callback, so a callback from an older broadcast must not settle the new one.
let generation = 0;

/**
 * The audio graph, opened on the click that starts the broadcast.
 *
 * A machine with no audio device still gets the voice: the squelch is what is
 * nice to have, and a silent click that throws would take the broadcast with
 * it.
 */
function audio() {
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  try {
    if (!context) context = new Ctor();
    if (context.state === "suspended") context.resume?.().catch(() => {});
    return context;
  } catch {
    return null;
  }
}

function noise(ctx, seconds) {
  const length = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
  return buffer;
}

/**
 * The squelch: the burst of static a radio makes as its mute opens or closes.
 *
 * It is what turns a voice into a transmission - band-passed noise with a hard
 * attack and a tail, not a beep.
 */
let lastSquelch = null;

function squelch(kind) {
  const ctx = audio();
  if (!ctx) return;
  const now = ctx.currentTime;
  // A rapid second click cuts the old burst instead of stacking loud noise.
  try {
    lastSquelch?.stop();
  } catch {
    /* already stopped */
  }
  const source = ctx.createBufferSource();
  source.buffer = noise(ctx, kind === "open" ? 0.16 : 0.1);
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = kind === "open" ? 1800 : 1300;
  filter.Q.value = 0.9;
  const gain = ctx.createGain();
  const peak = kind === "open" ? 0.13 : 0.08;
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(peak, now + 0.008);
  gain.gain.exponentialRampToValueAtTime(peak * 0.15, now + 0.05);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + (kind === "open" ? 0.16 : 0.1));
  source.connect(filter).connect(gain).connect(ctx.destination);
  source.start(now);
  source.stop(now + 0.2);
  lastSquelch = source;
}

/** The carrier hiss under the voice: quiet, band-limited, and always leaving. */
function startBed() {
  const ctx = audio();
  if (!ctx || bed) return;
  const source = ctx.createBufferSource();
  source.buffer = noise(ctx, 2);
  source.loop = true;
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = 1100;
  filter.Q.value = 0.4;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, ctx.currentTime);
  gain.gain.linearRampToValueAtTime(0.012, ctx.currentTime + 0.3);
  source.connect(filter).connect(gain).connect(ctx.destination);
  source.start();
  bed = { source, gain };
}

function stopBed() {
  if (!bed || !context) return;
  const now = context.currentTime;
  const { source, gain } = bed;
  bed = null;
  gain.gain.cancelScheduledValues(now);
  gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), now);
  gain.gain.linearRampToValueAtTime(0.0001, now + 0.22);
  try {
    source.stop(now + 0.3);
  } catch {
    /* already stopped */
  }
}

/**
 * The deepest male English voice the machine has.
 *
 * `voices` is passed only by the tests: on the deck the list comes from the
 * browser, which is a different list on every Windows box.
 */
export function pickVoice(voices = null) {
  let available = voices;
  if (!available) {
    if (!("speechSynthesis" in window)) return null;
    try {
      available = window.speechSynthesis.getVoices() || [];
    } catch {
      return null;
    }
  }
  const candidates = (available || []).filter(Boolean);
  if (!candidates.length) return null;
  return chooseVoice(candidates);
}

function chooseVoice(voices) {
  const english = voices.filter((voice) => /^en/i.test(voice.lang || ""));
  const pool = english.length ? english : voices;
  const men = pool.filter((voice) => MALE.test(voice.name || "") && !FEMALE.test(voice.name || ""));
  const local = (list) => list.filter((voice) => voice.localService !== false);
  const pick = (list) => list.find((v) => /^en-GB/i.test(v.lang || "")) || list[0] || null;
  return pick(local(men)) || pick(men) || pick(local(pool)) || pick(pool);
}

/** Which card is talking, so its button can say STOP and go back to LISTEN. */
function settle(id = generation) {
  if (id !== generation) return;
  const change = activeChange;
  const was = speaking;
  activeChange = null;
  speaking = false;
  clearTimeout(watchdog);
  watchdog = 0;
  clearTimeout(speakTimer);
  speakTimer = 0;
  if (!was) {
    change?.("idle");
    return;
  }
  stopBed();
  try {
    squelch("close");
  } catch {
    /* no audio device */
  }
  change?.("idle");
}

/** Stop the current transmission quietly, without the closing squelch. */
function silence() {
  generation += 1;
  clearTimeout(watchdog);
  watchdog = 0;
  clearTimeout(speakTimer);
  speakTimer = 0;
  if ("speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
  }
  stopVoice();
  stopBed();
  const change = activeChange;
  const was = speaking;
  activeChange = null;
  speaking = false;
  if (was) change?.("idle");
  return was;
}

/** Start one read after the short gap, then repeat after each read ends. */
function play(script, id) {
  if (id !== generation) return;
  clearTimeout(watchdog);
  watchdog = 0;
  clearTimeout(speakTimer);
  speakTimer = window.setTimeout(() => {
    speakTimer = 0;
    if (id !== generation) return;
    // A voice that never reports its end must not leave the button stuck: the
    // estimate is generous enough that a real reading is never cut short.
    const words = script.split(/\s+/).length;
    watchdog = window.setTimeout(() => settle(id), Math.min(180000, words * 400 + 5000));
    speak(script, id);
  }, SPEAK_DELAY_MS);
}

/** Cut whatever voice is playing now: the Piper clip or the native one. */
function stopVoice() {
  if (voiceSource) {
    const source = voiceSource;
    voiceSource = null;
    source.onended = null;
    try {
      source.stop();
    } catch {
      /* already ended */
    }
  }
  if (voiceAudio) {
    const audioEl = voiceAudio;
    voiceAudio = null;
    audioEl.onended = null;
    audioEl.onerror = null;
    try {
      audioEl.pause();
    } catch {
      /* already stopped */
    }
  }
  if (voiceUrl) {
    URL.revokeObjectURL(voiceUrl);
    voiceUrl = "";
  }
}

/**
 * Read the broadcast with the app's own offline voice (Piper, through the
 * engine). A server that is away, or a WAV the box cannot decode, falls back
 * to the machine's built-in voice, so the ATIS still reads out.
 */
async function speak(script, id) {
  if (id !== generation) return;
  try {
    const response = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: script }),
    });
    if (!response.ok) throw new Error(`TTS ${response.status}`);
    const data = await response.arrayBuffer();
    if (id !== generation) return;
    const ctx = audio();
    if (ctx && typeof ctx.decodeAudioData === "function") {
      const buffer = await ctx.decodeAudioData(data.slice(0));
      if (id !== generation) return;
      stopVoice();
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      voiceSource = source;
      clearTimeout(watchdog);
      watchdog = window.setTimeout(
        () => settle(id),
        Math.max(8000, buffer.duration * 1000 + 3000)
      );
      source.onended = () => {
        if (voiceSource === source) voiceSource = null;
        if (id !== generation) return;
        play(script, id);
      };
      source.start();
      return;
    }
    const url = URL.createObjectURL(new Blob([data], { type: "audio/wav" }));
    const audioEl = new Audio(url);
    voiceAudio = audioEl;
    voiceUrl = url;
    audioEl.onended = () => {
      if (voiceAudio === audioEl) voiceAudio = null;
      URL.revokeObjectURL(url);
      if (id !== generation) return;
      play(script, id);
    };
    audioEl.onerror = () => {
      if (voiceAudio === audioEl) voiceAudio = null;
      URL.revokeObjectURL(url);
      settle(id);
    };
    await audioEl.play();
    return;
  } catch {
    if (id !== generation) return;
  }
  nativeSpeak(script, id);
}

function nativeSpeak(script, id) {
  if (!("speechSynthesis" in window)) {
    window.setTimeout(() => settle(id), 400);
    return;
  }
  const synth = window.speechSynthesis;
  const voice = pickVoice();
  // A box with no male voice installed still gets a man on the radio: the
  // pitch comes down further, which is as close as a voice can be moved
  // without sounding like a machine.
  const man = Boolean(voice) && MALE.test(voice.name || "") && !FEMALE.test(voice.name || "");
  // One utterance for the whole broadcast. Queuing one per sentence is what a
  // browser turns into a second of silence between them - and there were
  // fifteen sentences, so the read-out ended up stopping between its groups and
  // dragging out its last words.
  const utter = new SpeechSynthesisUtterance(script);
  if (voice) utter.voice = voice;
  utter.lang = voice?.lang || "en-GB";
  utter.rate = RADIO_RATE;
  utter.pitch = man ? RADIO_PITCH : 0.62;
  utter.volume = 1;
  // The ATIS loops until the pilot stops it or picks another field.
  utter.onend = () => {
    if (id !== generation) return;
    play(script, id);
  };
  utter.onerror = () => settle(id);
  try {
    synth.speak(utter);
  } catch {
    settle(id);
  }
}

/**
 * Read an ATIS out loud on a loop, and return what was said.
 *
 * `onChange` is told "speaking" now and "idle" when the loop ends - by an error,
 * by the watchdog, or because the pilot stopped it or picked another field.
 */
export function listen(atis, { place = "", onChange = null } = {}) {
  const script = atisScript(atis, place);
  // Another airport picked while this one is talking: drop the old broadcast
  // silently so the two voices and their noise beds never overlap.
  if (speaking || activeChange) silence();
  const id = ++generation;
  activeChange = onChange;
  if (!script) {
    activeChange = null;
    onChange?.("idle");
    return "";
  }
  speaking = true;
  onChange?.("speaking");
  try {
    squelch("open");
  } catch {
    /* no audio device: the voice still reads */
  }
  startBed();
  play(script, id);
  return script;
}

/** Stop the transmission: the voice, the hiss and the button state. */
export function stop() {
  if (silence()) {
    try {
      squelch("close");
    } catch {
      /* no audio device */
    }
  }
}

/** Is a broadcast in progress? */
export function isSpeaking() {
  return speaking;
}
