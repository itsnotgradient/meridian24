"""The evidence recorder: a light clip of the screen while Roblox is open.

The game is a shared world, and a disagreement about what happened is settled by
a recording rather than by memory. What this keeps is deliberately small -
the whole screen at 6 frames a second, scaled to 360 lines, x264 ``ultrafast`` at
CRF 34 - so it can run underneath the sim without being the reason it stutters:
one grab every sixth of a second through mss, and ffmpeg encodes in a process of
its own. The default microphone is muxed into the same mp4 as mono AAC at
16 kHz and 24 kbps, so the voice in the room is in the clip too. If no capture
device opens, the clip still records with no sound.

It is never on by itself. The shell asks, once, the first time the game is up
(see ``_offer_evidence`` in desktop.py); a clip is opened only on a yes, it is
closed when the game goes away or the app ends, and one shell per desktop owns
it - the deck starts the bag, so both windows can see the game, and the pilot
meant one clip.

A recorder that cannot record says why instead of failing quietly: ffmpeg's own
output is kept in a ``.log`` beside the clip while there is something to read,
``error`` carries the reason back to the shell, and the shell stops trying after
a couple of attempts rather than opening a new file every second and a half.

The folder is the pilot's own: ``Videos\\clips`` in the user profile, one mp4 per
session, named for the moment it started.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

# The clip's own figures. 480 lines is a screen you can follow without reading
# the numbers on it, which is all evidence needs to be.
FPS = 6
HEIGHT = 360
CRF = "34"
PRESET = "ultrafast"
# The sound is one mono track: speech stays clear at this size and a minute
# costs about 180 kB in the clip.
AUDIO_RATE = 16000
AUDIO_BITRATE = "24k"
# How long a closing clip is given to write its index. ffmpeg finishes in a
# fraction of a second; a process that has not is killed rather than waited on.
STOP_GRACE_S = 20.0
START_GRACE_S = 10.0


def _videos_folder() -> Path:
    """The user's Videos folder: the one Windows knows, or ``~/Videos``."""
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            # FOLDERID_Videos: the real folder even when the user moved it
            # (OneDrive, another drive).
            class GUID(ctypes.Structure):
                _fields_ = [
                    ("Data1", wintypes.DWORD),
                    ("Data2", wintypes.WORD),
                    ("Data3", wintypes.WORD),
                    ("Data4", ctypes.c_ubyte * 8),
                ]

            fid = GUID(
                0x18989B1D, 0x99B5, 0x455B,
                (ctypes.c_ubyte * 8)(0x84, 0x1D, 0x7C, 0xAB, 0x7C, 0x5F, 0x1E, 0x05),
            )
            out = ctypes.c_wchar_p()
            shell32 = ctypes.windll.shell32
            shell32.SHGetKnownFolderPath.argtypes = [
                ctypes.POINTER(GUID), wintypes.DWORD, wintypes.HANDLE,
                ctypes.POINTER(ctypes.c_wchar_p),
            ]
            shell32.SHGetKnownFolderPath.restype = ctypes.c_long
            if shell32.SHGetKnownFolderPath(ctypes.byref(fid), 0, None, ctypes.byref(out)) == 0:
                try:
                    if out.value:
                        return Path(out.value)
                finally:
                    ctypes.windll.ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
                    ctypes.windll.ole32.CoTaskMemFree(out)
        except Exception:
            pass
    return Path.home() / "Videos"


def evidence_folder() -> Path:
    """Where the clips go: the ``clips`` folder in the user's Videos."""
    return _videos_folder() / "clips"


def reveal_folder(folder: Path | str | None = None) -> tuple[bool, str]:
    """Show the clips in the system's file manager; whether it opened.

    The folder is the one thing about a recording nobody can guess, so the page
    asks the engine to open it rather than printing a path and hoping. Answering
    a reason instead of raising is what keeps a page's button from throwing.
    """
    path = Path(folder) if folder else evidence_folder()
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        return False, f"{type(exc).__name__}: {exc}"
    try:
        if os.name == "nt":
            os.startfile(str(path))  # noqa: S606 - the pilot's own folder
        else:
            opener = "open" if sys.platform == "darwin" else "xdg-open"
            subprocess.Popen([opener, str(path)])
    except OSError as exc:
        return False, f"{type(exc).__name__}: {exc} (the clips are in {path})"
    return True, str(path)


def _no_console() -> dict:
    """Popen keywords that keep ffmpeg's console off the screen.

    The app is a windowed one (pythonw), so a console child with no window of its
    own is given one by Windows: a black panel opening over the game every time a
    clip starts. CREATE_NO_WINDOW is that console, refused - the recorder is
    meant to be invisible, and a terminal is the one thing it must never put on
    screen.
    """
    if os.name != "nt":
        return {}
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = 0  # SW_HIDE
    return {"startupinfo": info, "creationflags": subprocess.CREATE_NO_WINDOW}


def _tail(path: Path, limit: int = 4) -> str:
    """The last few useful lines of a log, for whoever has to read the failure."""
    try:
        lines = [
            line.strip()
            for line in path.read_text(encoding="utf-8", errors="replace").splitlines()
            if line.strip()
        ]
    except OSError:
        return ""
    return " / ".join(lines[-limit:])


def first_audio_device(ffmpeg: str) -> str:
    """The name of the first microphone Windows offers to ffmpeg, or empty.

    DirectShow is the one capture backend the bundled ffmpeg always carries on
    Windows. The listing is read from stderr; a machine with no microphone, or
    an ffmpeg that cannot list devices, simply gets an empty name and a silent
    clip.
    """
    if os.name != "nt":
        return ""
    try:
        result = subprocess.run(
            [ffmpeg, "-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
            capture_output=True,
            text=True,
            timeout=8,
            **_no_console(),
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    text = f"{result.stderr or ''}\n{result.stdout or ''}"
    for line in text.splitlines():
        if "(audio)" not in line:
            continue
        match = re.search(r'"([^"]+)".*\(audio\)', line)
        if match:
            return match.group(1)
    return ""


class EvidenceRecorder:
    """One clip at a time, written by ffmpeg from frames this object grabs."""

    def __init__(self, folder: Path | str | None = None) -> None:
        self.folder = Path(folder) if folder else evidence_folder()
        self._lock = threading.Lock()
        self._process: subprocess.Popen | None = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self.path: Path | None = None
        # Why the last attempt failed, in the shell's words. Empty when there is
        # nothing wrong: a recorder that dies silently is the bug this is for.
        self.error = ""
        # Set when the pilot stopped the clip by hand. The shell offers one clip
        # per session with the game, and a stop is an answer: a recorder that
        # came back on the next pass would argue with the button that stopped it.
        self.stopped = False
        # Paused is not stopped: the pipe and ffmpeg stay where they are and no
        # frames are written, so the file has no gap in it - only less of it.
        self.paused = False
        self._started: float | None = None
        self._paused_at: float | None = None
        self._paused_total = 0.0
        self._elapsed = 0.0

    @property
    def recording(self) -> bool:
        process = self._process
        return process is not None and process.poll() is None

    @property
    def elapsed(self) -> float:
        """Seconds of clip actually captured, with the paused stretches left out."""
        if self._started is None:
            return self._elapsed
        paused = self._paused_total
        if self._paused_at is not None:
            paused += time.monotonic() - self._paused_at
        return max(0.0, time.monotonic() - self._started - paused)

    @property
    def paused_total(self) -> float:
        return self._paused_total

    @property
    def bytes(self) -> int:
        """How big the clip is so far: what a pilot weighs when the disk is full."""
        try:
            return self.path.stat().st_size if self.path else 0
        except OSError:
            return 0

    def pause(self) -> None:
        """Stop taking frames without ending the clip."""
        if self.recording and not self.paused:
            self.paused = True
            self._paused_at = time.monotonic()

    def resume(self) -> None:
        if self.paused:
            now = time.monotonic()
            if self._paused_at is not None:
                self._paused_total += now - self._paused_at
            self._paused_at = None
            self.paused = False

    def start(self) -> Path | None:
        """Open a clip and begin filling it; the file, or None if it cannot run.

        None always comes with a reason in ``error``: the folder that could not
        be made, the ffmpeg that would not launch, or the frames that stopped
        arriving. The shell logs it and counts it.
        """
        with self._lock:
            if self.recording:
                return self.path
            self.error = ""
            try:
                self.folder.mkdir(parents=True, exist_ok=True)
                path = self.folder / f"evidence-{datetime.now():%Y%m%d-%H%M%S}.mp4"
            except OSError as exc:
                self.error = f"{type(exc).__name__}: {exc}"
                return None
            ready = threading.Event()
            self._stop = threading.Event()
            self._process = None
            self.path = path
            self.paused = False
            self._paused_at = None
            self._paused_total = 0.0
            self._elapsed = 0.0
            self._started = time.monotonic()
            self._thread = threading.Thread(
                target=self._record,
                args=(path, ready),
                name="meridian-evidence",
                daemon=True,
            )
            self._thread.start()
            # The frames start in the thread, so "started" is what that thread
            # says: a process that never came up is a refusal, not a clip.
            ready.wait(START_GRACE_S)
            if not self.recording:
                self._stop.set()
                self._thread = None
                self.path = None
                self.error = self.error or "ffmpeg did not start"
                return None
            return path

    def stop(self) -> Path | None:
        """Close the clip and answer what it wrote; the file, or None."""
        with self._lock:
            self._stop.set()
            thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=STOP_GRACE_S + 5)
        with self._lock:
            self._elapsed = self.elapsed
            self._started = None
            self._paused_at = None
            self.paused = False
            self._thread = None
            path = self.path
            self.path = None
            return path

    def request_stop(self) -> None:
        """Ask the grab thread to close the clip, without waiting for it.

        The deck's stop button answers a click on the UI thread, and a clip is
        closed by joining the thread that has been grabbing the screen: waiting
        for ffmpeg there would freeze the window for as long as it takes. This is
        the half that is safe to call from a click, and the recorder's own thread
        is what closes the file and the process.
        """
        self._stop.set()
        self.stopped = True

    def _record(self, path: Path, ready: threading.Event) -> None:
        """Grab the screen at the clip's own rate, into ffmpeg's stdin.

        The whole loop is one pipe: a frame is grabbed, handed over, and the rest
        of the tenth of a second is slept - so the recorder's cost is the grab,
        not a busy wait, and the file's cadence is the one it was asked for even
        when a grab runs late.
        """
        process = None
        log_path = path.with_suffix(".log")
        log_file = None
        try:
            import mss
            from imageio_ffmpeg import get_ffmpeg_exe

            ffmpeg = get_ffmpeg_exe()
            audio = first_audio_device(ffmpeg)
            with mss.mss() as screen:
                monitor = screen.monitors[1]  # the primary screen, whole
                width, height = monitor["width"], monitor["height"]
                log_file = log_path.open("w", encoding="utf-8", errors="replace")

                def run(audio_device: str) -> int:
                    """Run one ffmpeg pass and return how many frames went in."""
                    nonlocal process
                    command = [
                        ffmpeg,
                        "-y",
                        "-f",
                        "rawvideo",
                        "-vcodec",
                        "rawvideo",
                        "-pix_fmt",
                        "bgra",
                        "-s",
                        f"{width}x{height}",
                        "-r",
                        str(FPS),
                        "-i",
                        "-",
                    ]
                    if audio_device:
                        command += ["-f", "dshow", "-i", f"audio={audio_device}"]
                    command += [
                        "-vf",
                        f"scale=-2:{HEIGHT}",
                        "-c:v",
                        "libx264",
                        "-preset",
                        PRESET,
                        "-crf",
                        CRF,
                        "-pix_fmt",
                        "yuv420p",
                    ]
                    if audio_device:
                        # The sound rides in the same mp4 as one mono track.
                        command += [
                            "-map",
                            "0:v:0",
                            "-map",
                            "1:a:0",
                            "-c:a",
                            "aac",
                            "-ac",
                            "1",
                            "-ar",
                            str(AUDIO_RATE),
                            "-b:a",
                            AUDIO_BITRATE,
                        ]
                    command.append(str(path))
                    process = subprocess.Popen(
                        command,
                        stdin=subprocess.PIPE,
                        stdout=subprocess.DEVNULL,
                        # ffmpeg's progress and its complaint live here while the
                        # clip runs; the file is deleted again unless something
                        # went wrong, which is when it is worth reading.
                        stderr=log_file,
                        **_no_console(),
                    )
                    self._process = process
                    ready.set()
                    sent = 0
                    interval = 1.0 / FPS
                    while not self._stop.is_set() and process.poll() is None:
                        if self.paused:
                            # Nothing is grabbed while paused: the screen is not
                            # read, so a paused recorder costs a sleeping thread
                            # and nothing else, and the clip has no frames there.
                            time.sleep(0.1)
                            continue
                        began = time.monotonic()
                        process.stdin.write(screen.grab(monitor).raw)
                        sent += 1
                        spent = time.monotonic() - began
                        if spent < interval:
                            time.sleep(interval - spent)
                    if process.stdin and not process.stdin.closed:
                        process.stdin.close()
                    try:
                        process.wait(timeout=STOP_GRACE_S)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        self.error = "ffmpeg did not finish in time"
                    else:
                        if process.returncode:
                            # It stopped on its own, and not because it was asked
                            # to: that is a failed clip, whatever it wrote.
                            self.error = (
                                f"ffmpeg exited {process.returncode}: "
                                f"{_tail(log_path) or 'no output'}"
                            )
                    return sent

                sent = 0
                try:
                    sent = run(audio)
                except (BrokenPipeError, OSError):
                    sent = 0
                if audio and not sent and not self._stop.is_set():
                    # The capture device would not open (busy, or gone): keep
                    # the clip and drop the sound rather than lose the screen.
                    if process is not None and process.poll() is None:
                        process.kill()
                    if process is not None and process.stdin:
                        try:
                            process.stdin.close()
                        except OSError:
                            pass
                    self.error = ""
                    try:
                        log_file.seek(0)
                        log_file.truncate()
                    except OSError:
                        pass
                    run("")
        except Exception as exc:
            if not self.error:
                detail = _tail(log_path)
                self.error = f"{type(exc).__name__}: {exc}" + (
                    f" | {detail}" if detail else ""
                )
            if process is not None and process.poll() is None:
                process.kill()
        finally:
            if log_file is not None:
                try:
                    log_file.close()
                except OSError:
                    pass
            # The log is worth keeping only when it says something the error does
            # not: an ffmpeg that never launched writes nothing, and an empty log
            # beside a clip is litter.
            if not self.error or not _tail(log_path):
                try:
                    log_path.unlink()
                except OSError:
                    pass
            self._process = None
            ready.set()
