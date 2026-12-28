"""Windows Night Light: whether the filter is on and how strong it is.

Windows keeps both values in the CloudStore registry under HKCU, as REG_BINARY
blobs named Data. The state blob says whether the filter is on; the settings
blob carries the colour temperature after the 0xCF 0x28 marker:

    kelvin = hi * 64 + ((lo - 128) // 2)

Strength runs from 0 at 6500 K (neutral) to 1 at 1200 K (warmest). The flight
bag uses it to shift only its magenta toward blue, so a normal screen keeps
the true colour. Off Windows, or with a missing key, the filter is off.
"""

from __future__ import annotations

try:
    import winreg
except ImportError:  # not Windows: there is no Night Light to read
    winreg = None

_CLOUD = r"Software\Microsoft\Windows\CurrentVersion\CloudStore\Store\DefaultAccount\Current"
STATE_KEY = (
    _CLOUD
    + r"\default$windows.data.bluelightreduction.bluelightreductionstate"
    + r"\windows.data.bluelightreduction.bluelightreductionstate"
)
SETTINGS_KEY = (
    _CLOUD
    + r"\default$windows.data.bluelightreduction.settings"
    + r"\windows.data.bluelightreduction.settings"
)
MIN_KELVIN = 1200
MAX_KELVIN = 6500


def _read_data(path: str) -> bytes:
    """The Data value of one CloudStore key, or empty bytes when absent."""
    if winreg is None:
        return b""
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, path) as key:
            value, kind = winreg.QueryValueEx(key, "Data")
    except OSError:
        return b""
    if kind != winreg.REG_BINARY or not isinstance(value, (bytes, bytearray)):
        return b""
    return bytes(value)


def state_enabled(raw: bytes) -> bool:
    """Whether a ...bluelightreductionstate Data blob means the filter is on."""
    # Current Windows 10/11 builds put 0x15 at byte 18 and 0x10 0x00 inside the
    # nested state when the filter is on; off has 0x13 and no 10 00 d0 0a 02.
    if len(raw) <= 24:
        return False
    return raw[18] == 0x15 or b"\x10\x00\xd0\x0a\x02\xc6\x14" in raw


def colour_temperature(raw: bytes) -> int | None:
    """Kelvin from a ...bluelightreduction.settings Data blob, or None."""
    marker = raw.find(b"\xcf\x28")
    if marker < 0 or marker + 3 >= len(raw):
        return None
    lo, hi = raw[marker + 2], raw[marker + 3]
    return hi * 64 + ((lo - 128) // 2)


def strength_for(kelvin: int) -> float:
    """Map a Kelvin temperature onto the continuous 0..1 compensation value."""
    kelvin = max(MIN_KELVIN, min(MAX_KELVIN, kelvin))
    return max(0.0, min(1.0, (MAX_KELVIN - kelvin) / (MAX_KELVIN - MIN_KELVIN)))


def read() -> dict:
    """Night Light as the frontend wants it: active, kelvin and strength."""
    enabled = state_enabled(_read_data(STATE_KEY))
    if not enabled:
        return {"active": False, "kelvin": None, "strength": 0.0}
    kelvin = colour_temperature(_read_data(SETTINGS_KEY))
    if kelvin is None:
        return {"active": True, "kelvin": None, "strength": 0.0}
    kelvin = max(MIN_KELVIN, min(MAX_KELVIN, kelvin))
    return {"active": True, "kelvin": kelvin, "strength": round(strength_for(kelvin), 4)}
