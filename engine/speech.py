"""Offline voice for the ATIS broadcast, made with Piper.

A controller reading an ATIS should sound like a man on a radio, not like the
speech engine that shipped with Windows. Piper is a small neural text-to-speech
engine that runs on the CPU, needs no network, and writes plain WAV. The voice
that ships here is ``en_US-joe-medium`` (63 MB), published as CC0, so the app
can carry it and hand it on with the rest of the program. The engine itself is
GPL-3.0-or-later, the same licence as this app.

The voice loads on the first request and stays in memory. Broadcasts repeat, so
the last few WAVs are kept by their exact text; only a new ATIS or a new field
pays for synthesis again.
"""

from __future__ import annotations

import io
import re
import threading
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VOICE_PATH = ROOT / "assets" / "tts" / "en_US-joe-medium.onnx"

# A controller's voice, not an announcement system's: a little slower and a
# little steadier than the model's own default reading.
LENGTH_SCALE = 1.08
SENTENCE_SILENCE = 0.12

# Words a pilot says differently from the spelling: the ATIS script writes the
# sound in plain words, and Piper gets raw phonemes so it cannot read it wrong.
PRONOUNCE = {
    "ping ay ree": "[[pˈɪŋ eɪ ɹˈiː]]",
}

CACHE_LIMIT = 8

_lock = threading.Lock()
_voice = None
_cache: dict[str, bytes] = {}
_order: list[str] = []


def available() -> bool:
    """True when the voice file is present on this machine."""
    return VOICE_PATH.is_file()


def _load_voice():
    global _voice
    if _voice is None:
        from piper_tts import PiperVoice

        _voice = PiperVoice.load(str(VOICE_PATH))
    return _voice


def _for_voice(text: str) -> str:
    """Swap the written sounds for raw phonemes before Piper reads them."""
    spoken = text
    for words, phonemes in PRONOUNCE.items():
        spoken = re.sub(
            r"\b" + re.escape(words) + r"\b",
            lambda _hit, value=phonemes: value,
            spoken,
            flags=re.IGNORECASE,
        )
    return spoken


def synthesize(text: str) -> bytes:
    """One broadcast as 16-bit mono WAV, synthesised on the CPU."""
    spoken = str(text or "").strip()
    if not spoken:
        raise ValueError("no text to speak")
    if not available():
        raise FileNotFoundError(f"voice not found: {VOICE_PATH}")
    with _lock:
        cached = _cache.get(spoken)
        if cached is not None:
            return cached
        from piper_tts.config import SynthesisConfig

        config = SynthesisConfig(
            length_scale=LENGTH_SCALE,
            sentence_silence=SENTENCE_SILENCE,
        )
        voice = _load_voice()
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(22050)
            first = True
            for chunk in voice.synthesize(_for_voice(spoken), syn_config=config):
                if first:
                    wav.setframerate(chunk.sample_rate)
                    first = False
                wav.writeframes(chunk.audio_int16_bytes)
        data = buffer.getvalue()
        _cache[spoken] = data
        _order.append(spoken)
        while len(_order) > CACHE_LIMIT:
            old = _order.pop(0)
            _cache.pop(old, None)
        return data
