"""Tiny JSON store for notes, the notes page, filed plans and the flight log.

A single asyncio lock guards every mutation and writes are atomic, so two
browser tabs (or two pilots on the same LAN) cannot corrupt the files. The
album is the one exception to the asyncio lock, for the reason given on it.
"""

from __future__ import annotations

import asyncio
import json
import os
import threading
import time
import uuid
from pathlib import Path

from . import paths

ROOT = Path(__file__).resolve().parents[1]
DATA = paths.data_dir()


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class JsonStore:
    def __init__(self, filename: str, seed: list | None = None) -> None:
        self.path = DATA / filename
        self.lock = asyncio.Lock()
        self.items: list[dict] = []
        if self.path.exists():
            try:
                self.items = json.loads(self.path.read_text(encoding="utf-8"))
            except (ValueError, OSError):
                self.items = []
        elif seed:
            self.items = seed
            self._write()

    def _write(self) -> None:
        DATA.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(
            json.dumps(self.items, indent=1, ensure_ascii=False), encoding="utf-8"
        )
        os.replace(tmp, self.path)

    def list(self) -> list[dict]:
        return list(self.items)

    async def add(self, item: dict) -> dict:
        async with self.lock:
            item = {
                **item,
                "id": item.get("id") or uuid.uuid4().hex[:12],
                "createdAt": _now(),
                "updatedAt": _now(),
            }
            self.items.insert(0, item)
            self._write()
            return item

    async def update(self, item_id: str, patch: dict) -> dict | None:
        async with self.lock:
            for item in self.items:
                if item.get("id") == item_id:
                    for key in ("title", "body", "color", "x", "y", "icao", "chart", "callsign"):
                        if key in patch:
                            item[key] = patch[key]
                    item["updatedAt"] = _now()
                    self._write()
                    return item
        return None

    async def delete(self, item_id: str) -> bool:
        async with self.lock:
            before = len(self.items)
            self.items = [i for i in self.items if i.get("id") != item_id]
            if len(self.items) != before:
                self._write()
                return True
        return False


class Page:
    """One free-form page that keeps whatever is written on it.

    The EFB's notes page is not a list of notes: a pilot copying a clearance
    adds to the same sheet all the way down, so the page is replaced whole on
    every save rather than filed as a card. It is stored separately from the
    notes for the same reason - a sheet edited every few hundred milliseconds
    is not a stack of chart pins - and it is written atomically, so a save that
    is interrupted leaves the previous page on disk instead of half of one.
    """

    def __init__(self, filename: str) -> None:
        self.path = DATA / filename
        self.lock = asyncio.Lock()
        self.text = ""
        self.updated_at = ""
        if self.path.exists():
            try:
                stored = json.loads(self.path.read_text(encoding="utf-8"))
                self.text = str(stored.get("text") or "")
                self.updated_at = str(stored.get("updatedAt") or "")
            except (ValueError, OSError, AttributeError):
                # An unreadable page is an empty page; the pilot's writing is
                # not worth taking the server down over.
                self.text = ""

    def read(self) -> dict:
        return {"text": self.text, "updatedAt": self.updated_at}

    async def write(self, text: str) -> dict:
        async with self.lock:
            self.text = str(text or "")
            self.updated_at = _now()
            DATA.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(self.path.suffix + ".tmp")
            tmp.write_text(
                json.dumps(self.read(), indent=1, ensure_ascii=False), encoding="utf-8"
            )
            os.replace(tmp, self.path)
            return self.read()


class Album:
    """The flight log: the flights a pilot finished, newest first.

    Not a ``JsonStore``: an entry is written from the tick, which is
    synchronous, and a finished flight has to be on disk before the next tick
    rather than a moment later. The file is small and the write is a single
    atomic replace, so it is done in place - with a plain lock, because two
    pilots finishing at once is exactly the case the asyncio lock would miss.
    """

    # A logbook runs to thousands of flights, an album to a few hundred: past
    # this the oldest go, because a tablet that has to draw all of them is a
    # tablet that takes a second to open its own log.
    LIMIT = 400

    def __init__(self, filename: str) -> None:
        self.path = DATA / filename
        self.lock = threading.Lock()
        self.items: list[dict] = []
        # A counter for watchers: the Records page holds a live stream that
        # wakes when this changes, so a finished flight is drawn at once.
        self.rev = 0
        if self.path.exists():
            try:
                stored = json.loads(self.path.read_text(encoding="utf-8"))
                self.items = stored if isinstance(stored, list) else []
            except (ValueError, OSError):
                self.items = []

    def _write(self) -> None:
        DATA.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(
            json.dumps(self.items, indent=1, ensure_ascii=False), encoding="utf-8"
        )
        os.replace(tmp, self.path)

    def list(self) -> list[dict]:
        return list(self.items)

    def add(self, entry: dict) -> dict:
        with self.lock:
            item = {
                **entry,
                "id": entry.get("id") or uuid.uuid4().hex[:12],
                "createdAt": _now(),
            }
            self.items.insert(0, item)
            del self.items[self.LIMIT :]
            self._write()
            self.rev += 1
            return item

    def delete(self, entry_id: str) -> bool:
        with self.lock:
            before = len(self.items)
            self.items = [i for i in self.items if i.get("id") != entry_id]
            if len(self.items) == before:
                return False
            self._write()
            self.rev += 1
            return True

    def merge(self, entries: list[dict]) -> dict:
        """Take an exported album back into this one, flight by flight.

        An import is a repair, not a restore: a flight is identified by the id it
        was exported with, so an entry already on the shelf is left exactly as it
        is. A note written since the export stays, and importing the same file
        twice adds nothing. An entry with no id cannot be told from the next one
        in the file, so it is counted and left out rather than filed twice - and
        so is anything without a callsign, which is not a flight.
        """
        with self.lock:
            have = {str(item.get("id") or "") for item in self.items}
            added = 0
            skipped = 0
            for entry in entries:
                ident = str(entry.get("id") or "")
                if not ident or ident in have or not str(entry.get("callsign") or ""):
                    skipped += 1
                    continue
                have.add(ident)
                self.items.append(entry)
                added += 1
            if added:
                # The shelf is read newest first and the file's own order is
                # whatever the deck it came from had, so it is sorted again
                # rather than trusted, and capped like any other write.
                self.items.sort(
                    key=lambda item: str(item.get("onUtc") or ""), reverse=True
                )
                del self.items[self.LIMIT :]
                self._write()
                self.rev += 1
            return {"added": added, "skipped": skipped, "flights": len(self.items)}

    def note(self, entry_id: str, text: str) -> dict | None:
        """Write the pilot's own note onto a finished flight.

        The note is theirs, so it is stored on the entry rather than in a file
        of its own: a flight read back years later brings its writing with it,
        and nothing about the flight itself is touched.
        """
        with self.lock:
            for item in self.items:
                if item.get("id") == entry_id:
                    item["note"] = str(text or "")
                    item["updatedAt"] = _now()
                    self._write()
                    return item
        return None


notes = JsonStore("notes.json")
plans = JsonStore("plans.json")
notepad = Page("notepad.json")
flights = Album("flights.json")
