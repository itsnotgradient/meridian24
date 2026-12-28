"""The frequency keys, read from anywhere on the desktop.

The Tools page has ten numbered frequency slots and one modifier chord (CTRL
by default, or ALT, or CTRL + SHIFT, or any mix of the three). The page can
only hear those keys while it has the keyboard, and the pilot is usually in
the game or another window, so the engine reads them instead.

The keyboard is polled with GetAsyncKeyState, the same way the radio's
push-to-talk key and the shell's game keys are read: no hook is put into the
game's input, and the watch works whichever window is in front. The shortcut
fires once when the number goes down with the chord held, and needs the chord
to match exactly, so CTRL + 1 and CTRL + SHIFT + 1 cannot both answer.

The page stores the pilot's setup in its own storage and sends a copy here
(POST /api/voice/hotkeys). This process keeps its own copy in the voice
bridge's app-data folder so the keys still work after a restart, before the
page has sent anything; the default ten slots match the page's defaults.
"""

from __future__ import annotations

import ctypes
import json
import os
import threading
import time
from pathlib import Path

from . import comms

MODS = ("ctrl", "alt", "shift")
MOD_VKS = {"ctrl": 0x11, "alt": 0x12, "shift": 0x10}
# The ten number keys, in the page's slot order: 1..9, then 0.
DIGIT_VKS = {
    0x31: 0,
    0x32: 1,
    0x33: 2,
    0x34: 3,
    0x35: 4,
    0x36: 5,
    0x37: 6,
    0x38: 7,
    0x39: 8,
    0x30: 9,
}
SLOT_COUNT = 10
DEFAULT_MODS = ["ctrl"]
# The chord that leaves the current voice channel. It is separate from the
# frequency chord, and the page lets the pilot record a new one.
DEFAULT_LEAVE_MODS = ["ctrl", "shift"]
DEFAULT_LEAVE_KEY = "q"
LEAVE_EVENT = "leave"
POLL_S = 0.03
# How long a pause lasts if the page stops answering (for example, the pilot
# closes Tools while recording a new chord). Hotkeys then work again.
PAUSE_S = 30.0


def _key_state(vk: int) -> int:
    """GetAsyncKeyState's word: bit 15 is down now, bit 0 is a pending tap."""
    if os.name != "nt":
        return 0
    try:
        return int(ctypes.windll.user32.GetAsyncKeyState(int(vk)) & 0xFFFF)
    except Exception:
        return 0


def default_slots() -> list[str]:
    """The page's default ten slots: each field's main channel, fields A-Z."""
    channels = comms.fields()
    out: list[str] = []
    for icao in sorted(channels):
        row = channels.get(icao) or {}
        main = row.get("twr") or row.get("app") or row.get("gnd") or ""
        if main and len(out) < SLOT_COUNT:
            out.append(str(main))
    while len(out) < SLOT_COUNT:
        out.append("")
    return out


def _known_frequencies() -> set[str]:
    return {str(station.get("freq") or "") for station in comms.stations()}


def clean_mods(value) -> list[str]:
    """The stored modifiers, in a fixed order; CTRL or ALT must be one of them.

    A lone SHIFT is refused because SHIFT + 1 is how a pilot types an
    exclamation mark, and a global key that eats typed characters is not a
    shortcut. Any combination that includes CTRL or ALT is allowed.
    """
    wanted = {str(item).strip().lower() for item in (value or [])}
    picked = [name for name in MODS if name in wanted]
    if not any(name in ("ctrl", "alt") for name in picked):
        raise ValueError("mods must include ctrl or alt")
    return picked


def clean_slots(value) -> list[str]:
    """Ten slots of known bridge frequencies, blanks where a slot is not set."""
    known = _known_frequencies()
    rows = list(value or [])[:SLOT_COUNT]
    out: list[str] = []
    for item in rows:
        freq = str(item or "").strip()
        out.append(freq if freq in known else "")
    while len(out) < SLOT_COUNT:
        out.append("")
    return out


def clean_leave_key(value) -> str:
    """The letter that leaves the channel: one ASCII letter, stored lowercase."""
    key = str(value or "").strip().lower()
    if len(key) != 1 or not ("a" <= key <= "z"):
        raise ValueError("leave key must be one letter A-Z")
    return key


class VoiceHotkeys:
    """The pilot's frequency chords, and the thread that listens for them."""

    def __init__(self, config_path=None, key_state=None) -> None:
        self.path = Path(config_path) if config_path else None
        self.lock = threading.RLock()
        self.mods = list(DEFAULT_MODS)
        self.slots = default_slots()
        self.leave_mods = list(DEFAULT_LEAVE_MODS)
        self.leave_key = DEFAULT_LEAVE_KEY
        self.selected = ""
        self.left = False
        self.paused = False
        self.paused_until = 0.0
        self.supported = os.name == "nt"
        self._key_state = key_state or _key_state
        self._was_down = {vk: False for vk in self._key_vks()}
        self._on_fire = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._load()

    # ------------------------------------------------------------ settings
    def _load(self) -> None:
        if self.path is None:
            return
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict):
            return
        if "mods" in data:
            try:
                self.mods = clean_mods(data.get("mods"))
            except ValueError:
                self.mods = list(DEFAULT_MODS)
        if "slots" in data:
            self.slots = clean_slots(data.get("slots"))
        leave = data.get("leave")
        if isinstance(leave, dict):
            if "mods" in leave:
                try:
                    self.leave_mods = clean_mods(leave.get("mods"))
                except ValueError:
                    self.leave_mods = list(DEFAULT_LEAVE_MODS)
            if "key" in leave:
                try:
                    self.leave_key = clean_leave_key(leave.get("key"))
                except ValueError:
                    self.leave_key = DEFAULT_LEAVE_KEY

    def _save(self) -> None:
        if self.path is None:
            return
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temp = self.path.with_name(self.path.name + ".tmp")
            temp.write_text(
                json.dumps(
                    {
                        "mods": self.mods,
                        "slots": self.slots,
                        "leave": {"mods": self.leave_mods, "key": self.leave_key},
                    },
                    separators=(",", ":"),
                ),
                encoding="utf-8",
            )
            os.replace(temp, self.path)
        except OSError:
            pass

    def configure(self, mods=None, slots=None, leave=None, paused=None) -> dict:
        """Take the page's setup, check it, save it, and answer what was kept.

        ``paused`` is not saved: it holds the keys quiet while the page records
        a new leave chord, and it ends by itself after PAUSE_S.
        """
        with self.lock:
            next_mods = self.mods if mods is None else clean_mods(mods)
            next_slots = self.slots if slots is None else clean_slots(slots)
            next_leave_mods = self.leave_mods
            next_leave_key = self.leave_key
            if leave is not None:
                if not isinstance(leave, dict):
                    raise ValueError("leave must be an object")
                if "mods" in leave:
                    next_leave_mods = clean_mods(leave.get("mods"))
                if "key" in leave:
                    next_leave_key = clean_leave_key(leave.get("key"))
            next_paused = self.paused
            if paused is not None:
                next_paused = bool(paused)
            self.mods = next_mods
            self.slots = next_slots
            self.leave_mods = next_leave_mods
            self.leave_key = next_leave_key
            self.paused = next_paused
            self.paused_until = (
                time.monotonic() + PAUSE_S if next_paused else 0.0
            )
            self._save()
            return self.public()

    def note_selected(self, frequency: str) -> None:
        """Remember the frequency the bridge was last told to join."""
        with self.lock:
            self.selected = str(frequency or "")
            self.left = False

    def note_left(self) -> None:
        """Remember that the leave key took the pilot out of voice."""
        with self.lock:
            self.selected = ""
            self.left = True

    def public(self) -> dict:
        with self.lock:
            return {
                "mods": list(self.mods),
                "slots": list(self.slots),
                "leave": {"mods": list(self.leave_mods), "key": self.leave_key},
                "selected": self.selected,
                "left": self.left,
                "paused": self.paused and time.monotonic() < self.paused_until,
                "supported": self.supported,
            }

    # -------------------------------------------------------------- keys
    def _key_vks(self) -> set[int]:
        """Every key the watcher follows: modifiers, numbers, leave letter."""
        return (
            set(MOD_VKS.values())
            | set(DIGIT_VKS)
            | {ord(self.leave_key.upper())}
        )

    def step(self, key_state=None) -> list[str]:
        """One look at the keyboard; the frequencies whose keys just went down.

        Separate from the thread so the chord and its edges can be tested
        without a real keyboard.
        """
        if not self.supported:
            return []
        read = key_state or self._key_state
        with self.lock:
            mods = set(self.mods)
            slots = list(self.slots)
            leave_mods = set(self.leave_mods)
            leave_vk = ord(self.leave_key.upper())
        vks = set(MOD_VKS.values()) | set(DIGIT_VKS) | {leave_vk}
        states = {vk: int(read(vk) or 0) for vk in vks}
        if self.paused and time.monotonic() < self.paused_until:
            # Keys held during a pause must be let go before they can fire.
            for vk in vks:
                self._was_down[vk] = bool(states[vk] & 0x8000)
            return []
        exact = True
        for name, vk in MOD_VKS.items():
            down = bool(states[vk] & 0x8000)
            if down != (name in mods):
                exact = False
        fired: list[str] = []
        for vk, index in DIGIT_VKS.items():
            state = states[vk]
            down = bool(state & 0x8000)
            tapped = bool(state & 0x0001)
            fresh = (tapped or down) and not self._was_down.get(vk, False)
            self._was_down[vk] = down
            if fresh and exact:
                freq = slots[index] if index < len(slots) else ""
                if freq:
                    fired.append(freq)
        leave_exact = True
        for name, vk in MOD_VKS.items():
            down = bool(states[vk] & 0x8000)
            if down != (name in leave_mods):
                leave_exact = False
        state = states[leave_vk]
        down = bool(state & 0x8000)
        tapped = bool(state & 0x0001)
        fresh = (tapped or down) and not self._was_down.get(leave_vk, False)
        self._was_down[leave_vk] = down
        if fresh and leave_exact:
            fired.append(LEAVE_EVENT)
        for vk in MOD_VKS.values():
            self._was_down[vk] = bool(states[vk] & 0x8000)
        return fired

    def start(self, on_fire) -> None:
        self.stop()
        self._on_fire = on_fire
        self._stop = threading.Event()
        self._was_down = {vk: False for vk in self._key_vks()}
        if not self.supported:
            return
        self._thread = threading.Thread(
            target=self._run,
            args=(self._stop,),
            name="meridian-voice-hotkeys",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        self._thread = None
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=1.0)

    def _run(self, stop: threading.Event) -> None:
        while not stop.is_set():
            for frequency in self.step():
                callback = self._on_fire
                if callback is None:
                    continue
                try:
                    callback(frequency)
                except Exception:
                    pass
            stop.wait(POLL_S)
