"""Weather out of an ATIS broadcast.

24data's ATIS payload is a controller's text block, not a METAR:

    ISAU ATIS INFO T TIME 1922Z
    DEP RWY 26 ARR RWY 26
    094/12 9999 OVC025 13/11 Q1013

The observation line is the standard sequence - wind, visibility, cloud,
temperature/dewpoint, QNH - so it can be parsed without inventing anything.
Anything that cannot be read stays ``None`` and the UI shows a dash rather than
a guess. ``forecast`` is true when the text carries a trend group (``BECMG``,
``TEMPO``, ``NOSIG``, ``FCST`` and friends): the ATIS is then telling the crew
about the future as well as the present, and the tablet labels it.

This module is pure: it takes the ATIS dict and returns the same dict with a
``weather`` key. Both the deck (which shows the filed arrival and departure)
and the flight bag (which shows the raw broadcast plus the numbers) read that
one parse, so they cannot disagree about the wind.
"""

from __future__ import annotations

import re

WIND = re.compile(r"\b(?P<dir>\d{3}|VRB)/(?P<kt>\d{1,3})(?:G(?P<gust>\d{2,3}))?\b")
CLOUD = re.compile(r"\b(?P<cover>FEW|SCT|BKN|OVC|VV)(?P<base>\d{3})(?P<type>CB|TCU)?\b")
VIS_METRES = re.compile(r"\b(?P<vis>\d{4})\b")
VIS_MILES = re.compile(r"\b(?P<vis>\d{1,2})\s*SM\b")
CAVOK = re.compile(r"\bCAVOK\b")
TEMP_DEW = re.compile(r"(?<![\d/])(?P<t>M?\d{2})/(?P<d>M?\d{2})(?![\d/])")
QNH = re.compile(r"\bQ(?:NH)?\s*(?P<q>\d{3,4})\b")
FORECAST = re.compile(
    r"\b(?:FORECAST|FCST|TREND|BECMG|TEMPO|INTER|NOSIG|PROB\d{2})\b", re.IGNORECASE
)
# Runway designators are written both ways in the feed: "25" and "7L". One
# digit is a real runway at IRFD, and requiring two silently lost it.
RUNWAY = re.compile(r"\bDEP(?:ARTURE)?\s*(?:RWY|RUNWAY)\s*(\d{1,2}[LRC]?)", re.I)
ARRIVAL = re.compile(r"\bARR(?:IVAL)?\s*(?:RWY|RUNWAY)\s*(\d{1,2}[LRC]?)", re.I)
# Some fields broadcast an altimeter setting instead of a QNH. Keep the raw
# value and its kind, so the tablet shows the number the ATIS gave. The
# converted hPa value stays as a fallback for callers that ask for ``qnh``.
ALTIMETER = re.compile(r"\bA(\d{4})\b")
# The transition level is what makes a level a flight level: below it the
# controller says feet, at and above it hundreds of feet (FL030 = 3,000 ft).
# Two spellings arrive from the feed: "TRANSITION LEVEL 030" and the same with
# an FL prefix; a transition altitude is already in feet.
TRANSITION_LEVEL = re.compile(r"\bTRANSITION\s+LEVEL\s+(?:FL\s*)?(?P<level>\d{2,3})\b", re.I)
TRANSITION_ALTITUDE = re.compile(r"\bTRANSITION\s+ALTITUDE\s+(?P<feet>\d{3,5})\s*(?:FT)?\b", re.I)
INHG_TO_HPA = 33.8639
SKY_CLEAR = re.compile(r"\b(?:SKC|CLR|NSC|NCD)\b", re.I)
# Thunder is the one thing an ATIS says that has its own sound, so it is read
# out here with everything else. The markers are the observation's own: a TS
# group - alone or compounded, and with the intensity or vicinity prefix the
# feed uses (TS, TSRA, -TSRA, +TSRAGR, VCTS) - or a cumulonimbus in the cloud
# group, which is the cloud that carries the storm even when the present weather
# group only reports the rain under it.
THUNDER = re.compile(
    r"(?:^|\s)(?:[+-]|VC)?TS(?:RA|GR|GS|SN|PL|DS|SS|SH)?(?=\s|$)"
    r"|\b(?:FEW|SCT|BKN|OVC|VV)\d{3}CB\b"
)


# Present weather, as the observation writes it: one or two letters, whatever
# intensity or vicinity prefix the feed puts in front of them. The tablet draws
# an icon from this, so it is read out here where the rest of the observation is
# read rather than guessed at again in the page.
PRESENT = re.compile(
    r"(?:^|\s)(?P<intensity>[+-]|VC)?(?P<code>TS|SH|RA|SN|DZ|GR|GS|PL|FG|BR|HZ|FU|DU|SA|SS|DS)"
    r"(?=RA|SN|DZ|GR|GS|PL|SH|TS|\s|$)",
    re.IGNORECASE,
)
SKY_WORDS = (
    ("OVC", "Overcast", "cloud"),
    ("VV", "Sky obscured", "cloud"),
    ("BKN", "Cloudy", "cloud"),
    ("SCT", "Partly cloudy", "cloud"),
    ("FEW", "Mostly clear", "clear"),
)


def _temperature(value: str | None) -> int | None:
    if not value:
        return None
    negative = value.upper().startswith("M")
    try:
        number = int(value.lstrip("Mm"))
    except ValueError:
        return None
    return -number if negative else number


def _temp_label(value: int) -> str:
    # ATIS uses M for minus: M02/M05. A plus sign is not part of the broadcast.
    return f"M{abs(value):02d}" if value < 0 else f"{value:02d}"


def _visibility(text: str) -> str | None:
    if CAVOK.search(text):
        return "CAVOK"
    metres = VIS_METRES.search(text)
    if metres:
        value = metres.group("vis")
        return "10 KM+" if value == "9999" else f"{int(value):,} M"
    miles = VIS_MILES.search(text)
    if miles:
        return f"{miles.group('vis')} SM"
    return None


def _runway_end(text: str | None) -> str | None:
    """A runway designator with the number zero-padded, as the world spells it."""
    if not text:
        return None
    digits = text.rstrip("LRC")
    suffix = text[len(digits) :]
    try:
        return f"{int(digits):02d}{suffix}"
    except ValueError:
        return None


def _visibility_metres(text: str) -> int | None:
    """Visibility in metres, so a caution can compare it without parsing text.

    ``9999`` is the ATIS way of writing "10 km or more", and the display keeps
    that phrasing; the number is the same fact in a form the UI can test.
    """
    if CAVOK.search(text):
        return 10000
    metres = VIS_METRES.search(text)
    if metres:
        return 10000 if metres.group("vis") == "9999" else int(metres.group("vis"))
    miles = VIS_MILES.search(text)
    if miles:
        try:
            return int(round(float(miles.group("vis")) * 1609.34))
        except ValueError:
            return None
    return None


def _trend(text: str) -> str | None:
    """The trend group, from the keyword to the end of the broadcast.

    An ATIS with a trend is telling the crew two things at once: the weather
    now, and the weather it is about to become. The observation is parsed into
    fields; this is the part that is not the present, and the tablet shows it
    separately rather than mixing a forecast into "wind".
    """
    match = FORECAST.search(text)
    if not match:
        return None
    tail = text[match.start() :]
    # The broadcast ends with the read-back instruction, which is not weather.
    tail = re.split(r"\b(?:ACKNOWLEDGE|END OF INFORMATION)\b", tail, maxsplit=1)[0]
    return tail.strip() or None


def _clouds(text: str) -> list[str]:
    groups = []
    for match in CLOUD.finditer(text):
        groups.append(
            f"{match.group('cover')}{match.group('base')}{match.group('type') or ''}"
        )
    if groups:
        return groups
    if SKY_CLEAR.search(text):
        return ["SKC"]
    return []


def _transition_ft(text: str) -> int | None:
    """The transition level in feet, or None when the ATIS did not publish one."""
    level = TRANSITION_LEVEL.search(text)
    if level:
        value = int(level.group("level"))
        # A flight level is hundreds of feet; three digits are FL000-FL990.
        return value * 100 if value < 1000 else value
    altitude = TRANSITION_ALTITUDE.search(text)
    if altitude:
        return int(altitude.group("feet"))
    return None


def _sky(groups: list[str]) -> tuple[str | None, str]:
    """The sky as a pilot would say it, and the icon that stands for it.

    The heaviest cover in the observation is the one that describes the sky:
    few clouds at 2,000 ft under an overcast at 900 is an overcast. A broadcast
    with no cloud group at all says nothing about the sky, so it gets no label
    rather than a guess at "clear".
    """
    covers = []
    for group in groups:
        match = CLOUD.fullmatch(group)
        if match:
            covers.append(match.group("cover"))
    if not covers:
        if SKY_CLEAR.search(" ".join(groups)):
            return "Clear", "clear"
        return None, "unknown"
    for cover, label, icon in SKY_WORDS:
        if cover in covers:
            return label, icon
    return None, "unknown"


def _present(text: str) -> list[dict]:
    """The present-weather groups in the observation, in the order written.

    ``-RA`` is light rain and ``+TSRA`` is a heavy thunderstorm with rain: the
    intensity belongs to the group it is attached to, which is why it is kept
    with it rather than beside the list.
    """
    found: list[dict] = []
    for match in PRESENT.finditer(text):
        code = match.group("code").upper()
        if any(item["code"] == code for item in found):
            continue
        found.append({"code": code, "intensity": match.group("intensity") or ""})
    return found


def _condition(present: list[dict], sky_label: str | None, sky_icon: str) -> dict:
    """One word for the weather, and the icon the tablet draws for it.

    Weather wins over sky: rain under an overcast is rain. Thunder wins over
    everything - it is the one word a pilot needs before the others.
    """
    codes = {item["code"] for item in present}
    heavy = any(item["intensity"] == "+" for item in present)
    if "TS" in codes:
        return {"condition": "Thunderstorm", "icon": "storm"}
    if "SN" in codes or "PL" in codes:
        return {"condition": "Snow", "icon": "snow"}
    if "GR" in codes or "GS" in codes:
        return {"condition": "Hail", "icon": "snow"}
    if "SH" in codes and codes & {"RA", "SN"}:
        return {"condition": "Showers", "icon": "rain"}
    if "RA" in codes:
        return {"condition": "Heavy rain" if heavy else "Rain", "icon": "rain"}
    if "DZ" in codes:
        return {"condition": "Drizzle", "icon": "rain"}
    if "FG" in codes:
        return {"condition": "Fog", "icon": "fog"}
    if "BR" in codes:
        return {"condition": "Mist", "icon": "fog"}
    if codes & {"HZ", "FU", "DU", "SA"}:
        return {"condition": "Haze", "icon": "fog"}
    if codes & {"SS", "DS"}:
        return {"condition": "Duststorm", "icon": "fog"}
    if sky_label:
        return {"condition": sky_label, "icon": sky_icon}
    return {"condition": None, "icon": "unknown"}


def _cloud_base(groups: list[str]) -> int | None:
    """Lowest broken/overcast base in feet, the one a pilot cares about."""
    bases = []
    for group in groups:
        match = CLOUD.fullmatch(group)
        if not match or match.group("cover") not in ("BKN", "OVC", "VV"):
            continue
        bases.append(int(match.group("base")) * 100)
    return min(bases) if bases else None


def parse_text(text: str) -> dict:
    """The weather in one ATIS text block, as display-ready values."""
    clean = " ".join(str(text or "").split())
    wind_match = WIND.search(clean)
    wind_dir = wind_match.group("dir") if wind_match else None
    wind_kt = int(wind_match.group("kt")) if wind_match else None
    gust = int(wind_match.group("gust")) if wind_match and wind_match.group("gust") else None

    # Temperature/dewpoint are not allowed to be read out of the wind group.
    rest = clean.replace(wind_match.group(0), " ") if wind_match else clean
    temp_match = TEMP_DEW.search(rest)
    temperature = _temperature(temp_match.group("t")) if temp_match else None
    dewpoint = _temperature(temp_match.group("d")) if temp_match else None

    clouds = _clouds(clean)
    qnh_match = QNH.search(clean)
    qnh = int(qnh_match.group("q")) if qnh_match else None
    altimeter_match = ALTIMETER.search(clean)
    altimeter = int(altimeter_match.group(1)) if altimeter_match else None
    pressure_kind = "qnh" if qnh_match else "altimeter" if altimeter_match else None
    if qnh is None and altimeter is not None:
        qnh = round((altimeter / 100.0) * INHG_TO_HPA)

    calm = wind_kt is None or wind_kt <= 0
    wind_text = "---/---" if calm else f"{wind_dir}/{wind_kt:02d}"
    if gust and not calm:
        wind_text += f"G{gust:02d}"
    if calm:
        wind_dir = None
        wind_kt = None

    cloud_text = " ".join(clouds) if clouds else None
    sky_label, sky_icon = _sky(clouds)
    present = _present(clean)
    condition = _condition(present, sky_label, sky_icon)
    summary_parts = [wind_text]
    visibility = _visibility(clean)
    if visibility:
        summary_parts.append(visibility)
    if cloud_text:
        summary_parts.append(cloud_text)
    if temperature is not None and dewpoint is not None:
        summary_parts.append(f"{_temp_label(temperature)}/{_temp_label(dewpoint)}")
    if qnh_match:
        summary_parts.append(f"Q{qnh}")
    elif altimeter is not None:
        summary_parts.append(f"A{altimeter:04d}")

    dep = RUNWAY.search(clean)
    arr = ARRIVAL.search(clean)
    return {
        "wind": wind_text,
        "windDirection": int(wind_dir) if wind_dir and wind_dir.isdigit() else None,
        "windKt": wind_kt,
        "gustKt": gust,
        "visibility": visibility,
        "clouds": clouds,
        "cloudText": cloud_text,
        "cloudBaseFt": _cloud_base(clouds),
        # What the weather is, in one word and one icon: the tablet's weather
        # card is drawn from these rather than from the numbers beside them.
        "sky": sky_label,
        "conditions": [item["code"] for item in present],
        "heavy": any(item["intensity"] == "+" for item in present),
        "condition": condition["condition"],
        "icon": condition["icon"],
        "temperatureC": temperature,
        "dewpointC": dewpoint,
        "qnh": qnh,
        "pressureKind": pressure_kind,
        "visibilityM": _visibility_metres(clean),
        "transitionFt": _transition_ft(clean),
        "forecast": bool(FORECAST.search(clean)),
        # A storm over the field is what the deck's weather bed listens for.
        "thunderstorm": bool(THUNDER.search(clean)),
        # The trend itself: what the broadcast says is coming, not what it is.
        "trend": _trend(clean),
        "altimeterInHg": round(altimeter / 100.0, 2) if altimeter else None,
        "runways": {
            "departure": _runway_end(dep.group(1) if dep else None),
            "arrival": _runway_end(arr.group(1) if arr else None),
        },
        "summary": " · ".join(summary_parts),
    }


def enrich(atis: dict | None) -> dict | None:
    """The ATIS dict with its parsed ``weather``, or None for no ATIS."""
    if not isinstance(atis, dict):
        return None
    text = atis.get("content") or "\n".join(atis.get("lines") or []) or ""
    return {**atis, "weather": parse_text(text)}
