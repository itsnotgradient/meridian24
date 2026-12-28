"""The aircraft photographs, and the names they are credited to.

The folder is filled by hand and arranged by airline and aircraft:
`photos/<airline>/<aircraft>/<file>`, with `credits.txt` at its top: one line
per name, `<name>: <files>`, written the way the person who supplied the
photograph wrote it. Nothing here is authoritative about file names, so a line is matched
to a photograph by the operator, the model and the number it mentions - a file
dropped in after its credit was written still finds it, and a photograph whose
name was typed slightly wrong still finds the name beside it.

A line with no `:` is read as `<name> <files>`, and `#` starts a note.
"""

import re
from pathlib import Path

SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".avif"}
# A type code in a photograph's name: `b737`, `md11`, `crj700`, `c17`, `q400`.
MODEL_TOKEN = re.compile(r"^[a-z]{1,4}\d{1,4}[a-z]?$", re.I)
# Models written as a word rather than a type code: `concorde`, `caravan`.
MODEL_WORDS = {"concorde", "caravan"}
# A type code that names a model the folder writes another way: `c208_caravan`.
MODEL_ALIASES = {"c208": "caravan"}
DIGITS = re.compile(r"\d+")
# Something that reads as a file name: `aca_b737_1`, `c172_2`, `adhoc_3`.
FILENAME = re.compile(r"\b[a-z0-9]{2,6}_[a-z0-9]{1,8}_?\d", re.I)
NUMBERED = re.compile(r"^(.+)_(\d+)$")
FILE_END = re.compile(r"\.(?:png|jpe?g|webp|avif)$", re.I)


def catalogue(folder) -> list[dict]:
    """Every photograph under the folder, with its path and the name to
    credit it to. The path is relative to the photos folder and uses `/`,
    so the browser can fetch it from the airline and aircraft folders."""
    folder = Path(folder)
    credits = read_credits(folder / "credits.txt")
    photos = []
    for path in sorted(folder.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in SUFFIXES:
            continue
        photos.append(
            {
                "name": path.name,
                "path": path.relative_to(folder).as_posix(),
                "credit": credit_for(path.stem, credits),
            }
        )
    return photos


def read_credits(path) -> list[tuple[str, str]]:
    """The credits file as (name, the files they gave) pairs."""
    try:
        lines = Path(path).read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    credits = []
    for line in lines:
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        if ":" in line:
            left, right = line.split(":", 1)
            # A line written the other way round - the files first, the name
            # after the colon - is read the right way up rather than crediting
            # a file name to a person: `exs_a320_1 and 2: laojjd_`.
            if FILENAME.search(left) and not DIGITS.search(right):
                name, files = right, left
            else:
                name, files = left, right
        else:
            name, _, files = line.partition(" ")
        name = name.strip()
        if name:
            credits.append((name, files.strip()))
    return credits


def _parse_stem(stem: str) -> tuple[str, str, str] | None:
    """A photograph's stem as (operator, model, number), or None if not a file."""
    numbered = NUMBERED.match(stem)
    if not numbered:
        return None
    prefix = numbered.group(1).lower()
    number = numbered.group(2)
    tokens = prefix.split("_")
    model_index, model = -1, ""
    for index, token in enumerate(tokens):
        if token in MODEL_WORDS:
            model_index, model = index, token
        elif MODEL_TOKEN.match(token):
            model_index, model = index, MODEL_ALIASES.get(token, token)
    if model_index < 0:
        return prefix, "", number
    before = tokens[:model_index]
    if before and all(token in MODEL_WORDS or MODEL_TOKEN.match(token) for token in before):
        airline = ""
    else:
        airline = "_".join(before)
    return airline, model, number


def _credit_items(files: str) -> list[str]:
    """Expand a credit line's list into one item per photograph.

    The file is written by hand, so one line can use commas, slashes or the word
    `and` between names, and a short number carries the same aeroplane forward:
    `anz_b787_2, 3, 4 / dlh_a380_1, 2`.
    """
    pieces = re.split(r"\s*/\s*|,\s*|\s+and\s+", files, flags=re.I)
    items: list[str] = []
    for piece in (part.strip() for part in pieces):
        if not piece:
            continue
        short = re.fullmatch(r"(\d+)(?:\.(?:png|jpe?g|webp|avif))?", piece, re.I)
        if short and items:
            previous = items[-1]
            items.append(re.sub(r"_?\d+$", "", previous) + "_" + short.group(1))
            continue
        items.append(FILE_END.sub("", piece))
    return items


def credit_for(stem: str, credits: list[tuple[str, str]]) -> str:
    """The name to credit for this file, or "" when nobody claimed it.

    Exact file name first, then the operator with the model and the number, then
    the operator with the number alone (`dlh_1.png` for `dlh_a220_1.png`). The
    model alone is not enough: a name given for one operator's Boeing must not
    be printed on another operator's Boeing.
    """
    parts = _parse_stem(stem)
    if not parts:
        return ""
    airline, model, number = parts
    best, best_score = "", 0
    for name, files in credits:
        score = _score(files, stem.lower(), airline, model, number)
        if score > best_score:
            best, best_score = name, score
    return best


def _models_in(item: str) -> set[str]:
    """The model names and type codes a credit item carries."""
    found: set[str] = set()
    for token in re.split(r"[^a-z0-9]+", item.lower()):
        if not token:
            continue
        if token in MODEL_WORDS:
            found.add(token)
        elif MODEL_TOKEN.match(token):
            found.add(MODEL_ALIASES.get(token, token))
    return found


def _score(files: str, stem: str, airline: str, model: str, number: str) -> int:
    """How well a credit line fits a file; the line's best item wins.

    Scored item by item, not across the whole line: a name who gave six
    different aeroplanes writes six file names on one line, and the model in
    one item must not lend its score to another (`ual_b737_4` must not answer
    for `ual_b737_2`). An item that names another model is not a shorthand for
    this one: `qfa_a380_1` must not credit `qfa_q400_1`.
    """
    best = 0
    for item in (part.lower() for part in _credit_items(files)):
        if not item or number not in set(DIGITS.findall(item)):
            continue
        if airline:
            if airline not in item:
                continue
            if model and model in item:
                score = 4
            elif model and _models_in(item):
                continue
            else:
                score = 3
        else:
            score = 4 if model and model in item else 2
        if stem in item:
            score = 5
        best = max(best, score)
    return best
