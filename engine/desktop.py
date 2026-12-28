"""Meridian 24 desktop shell.

This is the windowed application, not a browser shortcut. It opens a native
Windows window owned by this process (Edge WebView2 inside, so the frontend is
still plain HTML/CSS/JS) with no tabs, address bar or browser menu. WebView2 is
started in production mode: DevTools, F12, browser accelerators and the default
context menu are all switched off by the backend, and the page adds its own
guard for the same keys.

The aiohttp server is a child process, hidden, logging to server.log - the one
log this project keeps, shell failures included. If one is already answering on
the port - a previous window - the window simply
attaches to it and leaves it alone on exit.

``meridian24.pyw`` is the only entry point here: ``efb_main()`` parks the bag in
the corner of the desktop and answers ``--stop`` and ``--help``.
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes

import json
import math
import os
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
from pathlib import Path

from . import paths

ROOT = Path(__file__).resolve().parents[1]
PORT = 8425
TITLE = "Meridian 24"
HEALTH_URL = f"http://127.0.0.1:{PORT}/api/health"
SERVER_LOG = paths.user_dir() / "server.log"
ERROR_ALREADY_EXISTS = 183

# The evidence recorder. The game is a shared world, and a disagreement about
# what happened is settled by a clip rather than by memory, so the shell offers
# one the first time Roblox is up: light enough (480 lines, 10 fps) to run under
# the sim without being the reason it stutters. The flight bag is the window that
# asks whenever it is open (the deck starts it on every launch), and the deck asks
# only when the bag is not running - so one question, from one window, and the
# name below is what keeps it to one clip.
EVIDENCE_MUTEX = "Meridian24.EvidenceRecorder"
# How many times a run may try to open a clip before it gives up. One failure is
# worth another try; a recorder that cannot record is not asked a third time.
EVIDENCE_TRIES = 2
# How long the deck waits for the bag it started to bring its window up before
# taking the question for itself: the deck launches the bag, so its window is a
# few seconds behind the deck's own, not missing.
EVIDENCE_BAG_WAIT_S = 15.0


# The flight bag as an overlay on the game window. It is its own window: only
# the Roblox window is ever attached to, and the collapsed state is the edge of
# the tablet and nothing else, so the game stays clickable around it.
EFB_TITLE = TITLE  # the tablet app's own name, not the category
# The deck's overlay is the same tablet, but it is a different window and it has
# to be named as one. Sharing the name meant the deck's tracker went looking for
# "Meridian 24" and found the pilot's own bag - the deck's window is hidden
# whenever the game is not in front, so opening any other window used to take the
# standalone bag away with it. The overlay is frameless, tool-windowed and never
# on screen alone, so its name is only ever read by this file.
EFB_OVERLAY_TITLE = "Meridian 24 overlay"
EFB_URL = f"http://127.0.0.1:{PORT}/tablet"

# The bag's window is the tablet: no deck, no game to attach to, and no window
# frame either - the tablet's own rail is its handle, parked in the corner of
# the desktop, and clicking that rail slides the sheet out. Its own
# single-instance name and WebView2 profile keep it separate from the deck app.
# There is no title bar to drag; the rail on the tablet's left is how it opens,
# and the top and right edges are how it is made bigger.
EFB_MUTEX_NAME = "Meridian24App.SingleInstance"
_LOCAL = Path(os.environ.get("LOCALAPPDATA", str(ROOT)))
# Its own folder: two shells sharing one WebView2 profile
# would lock each other out of their sessions.
EFB_INSTANCE_FILE = _LOCAL / "Meridian24App" / "instance.pid"
EFB_STORAGE = _LOCAL / "Meridian24App" / "webview"
# The sheet size the pilot dragged the tablet to, kept between launches.
EFB_SIZE_FILE = _LOCAL / "Meridian24App" / "size.json"
EFB_USAGE =     """Meridian 24 - the flight bag on its own.

  python meridian24.pyw           park the flight bag in the corner of the desktop
  python meridian24.pyw --stop    close it again
  python meridian24.pyw --help    this text

The window opens as the bag's own edge, in the bottom left corner of the
desktop; click it and the tablet slides out. Use the move and resize button to
drag it anywhere, or to drag its edges to a new size - it opens at that size
from then on, and the window snaps cleanly to a monitor's corners. On a multiple
monitor desktop it can be carried to any monitor.

It is the bag on its own: its own engine, its own port (8425) and its own
album, so it runs on its own and never sees another app's data.
"""
# The window is created once at the sheet's size, anchored by its bottom left
# corner to the game (or to the desktop), and it never moves after that. Opening
# the bag is not a window gesture at all: the page slides its own sheet out
# inside a window that was already there, so there is nothing to watch grow and
# nothing that can drift mid-animation. The parked state is the same window cut
# down to its rail by a window region, which is also what keeps the game beside
# the rail clickable.
#
# The size is deliberately a tablet and not a second deck: it has to be readable
# at arm's length while the game is still visible beside it, so the sheet is the
# width of a real EFB (about eight inches) and no wider. Everything it does - the
# plan, the plates, the map, the tools - is laid out for this size rather than
# for a desktop window.
#
# A pilot can move and resize the tablet in its placement mode: the sheet's top
# and right edges resize it, and the middle moves it. The drag is measured by
# the page and applied by the host, because a frameless window never sees the
# mouse over its own border. Placement is kept where the pilot leaves it, and
# dragging near an edge or corner of a monitor snaps the window flush to it.
EFB_EDGE_CSS = 30
EFB_OPEN_SIZE = (770, 530)
# Below this the page's own layout starts to fold onto itself, and the rail has
# to stay a rail rather than become the whole window.
EFB_SHEET_MIN = (560, 400)
# The bag's own window opens at the same size the overlay is cut to: the page is
# laid out for one tablet, and a bigger window would only stretch its margins.
EFB_APP_SIZE = EFB_OPEN_SIZE
# The slide. Twelve frames over a fifth of a second: fast enough to feel like a
# drawer, slow enough that the eye sees the tablet come out of its rail rather
# than appear beside it.
EFB_SLIDE_FRAMES = 12
EFB_SLIDE_MS = 180
# How close a dragged window edge must be to a monitor's work-area edge before
# it snaps flush to that edge or corner, in CSS pixels.
EFB_SNAP_CSS = 14
# How much of the window has to stay inside a monitor's work area while it is
# being dragged, so a window can always be grabbed back.
EFB_KEEP_CSS = 80
# The sheet's CSS radius (--t-r-sheet), kept here so the shell and the
# page agree on how round a tablet is.
EFB_SHEET_RADIUS_CSS = 20
# The game's flight-plan channel. The tablet hands this straight to Windows so
# a pilot can copy the command and paste it without hunting through Discord.
DISCORD_CHANNEL_URL = "discord:///channels/919656909563371600/919751812909781092"

# Docking: the deck and the game share the screen instead of fighting for it.
# The deck is the instrument panel - the ND, the PFD and the ECAM, with no EFB
# inside it - so it docks as a strip of one fixed width rather than as a share
# of the screen. The flight bag plans, plates and notes live in their own
# tablet window; every pixel the deck does not need goes to the game.
#
# The widths are written in CSS pixels, because that is what the page and its
# breakpoints care about. Windows works in physical ones, so every rectangle
# the shell applies is scaled by the display's device pixel ratio - on a 125%
# display a 380 px deck is 475 physical pixels, not 380.
DOCK_APP_CSS = 380
# The width the cockpit panel is drawn for. The slide is ``min(1040px, 100vw)``
# over the deck, so the panel reads the same whether the deck is the pilot's own
# window or is being lent the game's rectangle for as long as it is open.
COCKPIT_MIN_CSS = 1040
# The game is never squeezed below this; if the screen cannot hold both widths
# the deck takes the remainder, because a cockpit cannot be flown in a slit.
DOCK_MIN_GAME = 620
DOCK_SIDES = ("right", "left")
DOCK_POLL_S = 0.5
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
SWP_FRAMECHANGED = 0x0020
SW_HIDE = 0
SW_SHOWNOACTIVATE = 4
SW_MINIMIZE = 6
SW_RESTORE = 9
SW_MAXIMIZE = 3
# Window styles used to take the taskbar button away while the deck is docked,
# and to give it back on undock.
GWL_EXSTYLE = -20
GWL_STYLE = -16
GWLP_WNDPROC = -4
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_APPWINDOW = 0x00040000
WS_CAPTION = 0x00C00000
WS_THICKFRAME = 0x00040000
# Messages that move a window. The flight bag is furniture pinned to the game,
# not a window to be arranged, so these are answered rather than passed on.
WM_NCHITTEST = 0x0084
# A click on the tablet is a click on the tablet. Over a fullscreen game, Windows
# hands the mouse to the overlay and keeps the keyboard with the game, because
# the game never gave up the foreground - which is why the bag could be clicked
# and never typed into. The press is the pilot saying where the keyboard goes.
WM_LBUTTONDOWN = 0x0201
WM_MOUSEACTIVATE = 0x0021
# WM_APP + 1: focus the page, once the window it lives in is active.
WM_MERIDIAN_KEYBOARD = 0x8001
MA_ACTIVATE = 1
WS_EX_NOACTIVATE = 0x08000000
# The overlay is a part of the game, not an app of its own, so it must never
# own a taskbar button. Windows hands one to any window it sees shown, and it
# hands it over flashing when that show did not come with the foreground - which
# is exactly how the overlay appears. The overlay is also never activated (that
# is what keeps the game's keyboard), so a click on that button activates
# nothing and the flash never ends: a red entry, pinned, saying "open me" over a
# game nobody has left. The button is deleted outright, and the flash cancelled.
CLSID_TASKBAR_LIST = "{56FDF344-FD6D-11d0-958A-006097C9A090}"
IID_TASKBAR_LIST = "{56FDF342-FD6D-11d0-958A-006097C9A090}"
FLASHW_STOP = 0x00000000
WM_LBUTTONDBLCLK = 0x0203
WM_SYSCOMMAND = 0x0112
SC_SIZE = 0xF000
SC_MOVE = 0xF010
HTCLIENT = 1
# One keyboard read rate: at 30 ms a tap is never missed.
KEY_POLL_S = 0.03
ROBLOX_EXES = (
    "robloxplayerbeta.exe",
    "robloxstudiobeta.exe",
    "robloxplayerlauncher.exe",
)
# The running player, not Studio or the launcher, owns the foreground when the
# bag's return key is listened for.
ROBLOX_PLAYER_EXES = ("robloxplayerbeta.exe",)
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000


def _message(text: str, error: bool = True) -> None:
    if os.name == "nt":
        ctypes.windll.user32.MessageBoxW(None, text, TITLE, 0x10 if error else 0x40)
    else:
        print(text, file=sys.stderr)


def _log_error(exc: BaseException) -> None:
    try:
        with SERVER_LOG.open("a", encoding="utf-8") as handle:
            handle.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} [shell] {type(exc).__name__}: {exc}\n")
    except OSError:
        pass


def _log_note(text: str) -> None:
    """One line about what the shell did to a window, for the log.

    A dock that puts the deck somewhere the pilot cannot see it leaves no
    traceback behind, so the two window states it drives - the deck down and
    up, the game minimized or not - are written down when they change.
    """
    try:
        with SERVER_LOG.open("a", encoding="utf-8") as handle:
            stamp = time.strftime("%Y-%m-%d %H:%M:%S")
            handle.write(stamp + " [shell] " + text + chr(10))
    except OSError:
        pass


def _log_exception(where: str) -> None:
    """The traceback of a failure a window procedure swallowed.

    A procedure answers Windows, and anything it raises is reported to whoever
    sent the message rather than printed: the log kept an exception's name and
    nothing else, which is how a stack overflow inside a message went
    unexplained. One line per frame is what makes the next one obvious.
    """
    try:
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        with SERVER_LOG.open("a", encoding="utf-8") as handle:
            for line in traceback.format_exc().splitlines():
                handle.write(f"{stamp} [shell] {where}: {line.strip()}{chr(10)}")
    except OSError:
        pass


def _healthy(timeout: float = 0.5) -> bool:
    try:
        with urllib.request.urlopen(HEALTH_URL, timeout=timeout) as response:
            return response.status == 200
    except Exception:
        return False


def _server_python() -> str:
    """python.exe even when the shell runs under pythonw.

    pythonw has no console, so the child would have nowhere to send its output
    unless it is launched through the console interpreter with its window
    hidden.
    """
    exe = sys.executable
    if exe.lower().endswith("pythonw.exe"):
        candidate = exe[: -len("pythonw.exe")] + "python.exe"
        if os.path.exists(candidate):
            return candidate
    return exe


class _ThreadServer:
    """An in-process engine with the small Popen surface the shell uses."""

    def __init__(self, stop: threading.Event, thread: threading.Thread) -> None:
        self._stop = stop
        self._thread = thread

    def poll(self):
        return None if self._thread.is_alive() else 0

    def terminate(self) -> None:
        self._stop.set()

    def wait(self, timeout=None):
        self._thread.join(timeout)
        return self.poll()

    def kill(self) -> None:
        self._stop.set()


def _start_server() -> tuple[subprocess.Popen | _ThreadServer | None, object | None]:
    if paths.FROZEN:
        # The frozen app carries its own Python and engine, so the server runs
        # in a thread of this process instead of launching a second copy of the
        # whole executable (and unpacking a second bundle).
        SERVER_LOG.parent.mkdir(parents=True, exist_ok=True)
        log = SERVER_LOG.open("a", encoding="utf-8", buffering=1)
        from engine import app as engine_app

        stop = threading.Event()

        def run() -> None:
            try:
                engine_app.serve_in_thread(stop)
            except Exception:
                traceback.print_exc(file=log)

        thread = threading.Thread(target=run, name="meridian-engine", daemon=True)
        thread.start()
        return _ThreadServer(stop, thread), log
    log = SERVER_LOG.open("a", encoding="utf-8", buffering=1)
    flags = 0
    if os.name == "nt":
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    try:
        proc = subprocess.Popen(
            [_server_python(), "-u", "-m", "engine.app"],
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            creationflags=flags,
            env={**os.environ, "PYTHONUNBUFFERED": "1"},
        )
    except Exception:
        log.close()
        raise
    return proc, log


def _profile_in_use(folder: Path) -> bool:
    """True while a process still holds WebView2's user-data folder.

    WebView2 opens its profile with sharing denied and keeps a file in it open
    for as long as it runs, so a folder that cannot be renamed out of the way
    is a folder in use. The probe puts the name back before it returns - it
    observes the lock through the rename, it does not move anything.
    """
    if os.name != "nt" or not folder.is_dir():
        return False
    probe = folder.with_name(folder.name + ".probe")
    try:
        os.rename(folder, probe)
    except OSError:
        return True
    try:
        os.rename(probe, folder)
    except OSError as exc:
        _log_error(exc)
    return False


def _release_stale_webview(folder: Path) -> None:
    """End the WebView2 processes a dead shell left holding its profile.

    WebView2's browser, renderer and GPU processes outlive the shell that
    started them when that shell is killed - a crash, a `taskkill`, a --smoke
    run ended from a console. They keep the user-data folder open, and the next
    launch's WebView2 init then fails for every window with 0x800700AA ("the
    requested resource is in use"): pywebview raises, main() shows the "could
    not open its app window" dialog, and a double-click reads as a crash that
    leaves no deck behind, over and over, until the leftovers are cleared by
    hand.

    Nothing of this shell's is running yet when this is called - the
    single-instance name is held and no window exists - so a msedgewebview2.exe
    whose command line names this profile is a leftover of an earlier one, and
    ending it is what makes the launch work. The folder is probed first, so a
    launch that is not blocked never pays for the process list.
    """
    if not _profile_in_use(folder):
        return
    script = (
        "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | "
        "ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.CommandLine }"
    )
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    try:
        listing = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            text=True,
            timeout=20,
            creationflags=flags,
        ).stdout
    except Exception as exc:
        _log_error(exc)
        return
    marker = str(folder).casefold()
    ended = 0
    for line in listing.splitlines():
        pid, _, command = line.partition(" ")
        if not command or marker not in command.casefold():
            continue
        try:
            # TerminateProcess: the shell that owned the process is already gone.
            os.kill(int(pid), 9)
            ended += 1
        except (OSError, ValueError):
            pass
    if not ended:
        return
    deadline = time.time() + 5
    while time.time() < deadline and _profile_in_use(folder):
        time.sleep(0.2)
    _log_note(f"webview: ended {ended} leftover process(es) holding {folder.name}")


def _window_exists(hwnd: int) -> bool:
    """Whether the handle is still a window, closed windows included out."""
    if os.name != "nt" or not hwnd:
        return False
    try:
        return bool(ctypes.windll.user32.IsWindow(hwnd))
    except Exception:
        return False


def _is_visible(hwnd: int) -> bool:
    """Whether a window is on the desktop at all, minimized or not."""
    if os.name != "nt" or not hwnd:
        return False
    try:
        return bool(ctypes.windll.user32.IsWindowVisible(hwnd))
    except Exception:
        return False


def _window_pid(hwnd: int) -> int:
    """The process id behind a window, or 0 when Windows will not say."""
    if os.name != "nt" or not hwnd:
        return 0
    try:
        pid = ctypes.c_ulong()
        ctypes.windll.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return int(pid.value)
    except Exception:
        return 0


_GAME_PID = {"at": 0.0, "pid": 0}


def _game_pid() -> int:
    """The running game's process id, asked at most once a second.

    Only reached when the foreground window's own image cannot be read, and it
    is cached because the alternative is a walk of every window at the key
    poll's 30 ms - more work than the press it is deciding about. A game that
    is minimized is not the game in front, which is what the plain search
    answers, so it needs no special case here.
    """
    now = time.monotonic()
    if now - float(_GAME_PID["at"]) < 1.0:
        return int(_GAME_PID["pid"])
    _GAME_PID["at"] = now
    found = _find_roblox()
    _GAME_PID["pid"] = _window_pid(int(found[0])) if found else 0
    return int(_GAME_PID["pid"])


def _foreground_is_roblox() -> bool:
    """True when the window in front of everything is the running game.

    This is the whole "in Roblox only" rule: an "r" or "f" typed into this deck,
    a browser, a chat window - or Roblox Studio - is not an autopilot command,
    and the keys are only read as one while the player has the keyboard.

    The process image is the honest test and it is asked for first, but it is
    not the only one: an image whose name this build has never seen still says
    "robloxplayer", and one that cannot be read at all - the game protects
    itself, and a shell without the rights reads nothing - is still the game
    when it is the very window the dock found and glued the deck to. Either
    way the answer is the game the pilot is flying, and a key pressed in front
    of it is a key pressed in front of the game.
    """
    if os.name != "nt":
        return False
    hwnd = _foreground_window()
    if not hwnd:
        return False
    pid = _window_pid(hwnd)
    if not pid:
        return False
    image = os.path.basename(_process_image(pid)).lower()
    if image in ROBLOX_PLAYER_EXES or image.startswith("robloxplayer"):
        return True
    if image:
        return False
    return pid == _game_pid()


def _app_window():
    """The bag's own pywebview window, or None when this is not the app shell."""
    try:
        import webview

        windows = getattr(webview, "windows", None) or []
        return windows[0] if windows else None
    except Exception:
        return None


def _foreground_is_app() -> bool:
    """True when the window in front is the bag's own window.

    The way back from the Roblox link belongs to the bag and not to the game: a
    pilot flying Roblox presses F9 in Roblox, where the key is the game's, and
    the page that would answer it is not on screen at all.
    """
    if os.name != "nt":
        return False
    hwnd = _foreground_window()
    return bool(hwnd) and hwnd == _title_window(TITLE)


RETURN_KEY = 0x78  # VK_F9


def _watch_app_return(window) -> None:
    """Wait for one F9 over the bag, then put the bag's own page back.

    The Roblox link is a page this window takes over, and a page that is not
    ours has no bag to go back to - no address bar, no back button, no app
    behind it. One press restores it and the thread ends with the page it
    restored; a second START ROBLOX installs a new one.
    """
    keys = KeyTaps((RETURN_KEY,), in_front=_foreground_is_app)
    while True:
        try:
            if keys.poll():
                window.load_url(EFB_URL)
                _log_note("roblox link: bag restored")
                return
        except Exception as exc:
            _log_error(exc)
        time.sleep(KEY_POLL_S)


def _foreground_window() -> int:
    """The window in front of everything, or 0 when Windows will not say."""
    if os.name != "nt":
        return 0
    try:
        return int(ctypes.windll.user32.GetForegroundWindow() or 0)
    except Exception:
        return 0


def _window_process(hwnd: int) -> str:
    """The executable that owns a window, or "" when it cannot be read."""
    pid = _window_pid(hwnd)
    return os.path.basename(_process_image(pid)).lower() if pid else ""


def _allow_sound_without_a_click() -> None:
    """Let the page make a sound before anyone has clicked in it.

    Chromium keeps its media blocked until the page has seen a user gesture.
    The pilot starts the aircraft by pressing E in the game, where this window
    cannot hear it, so the cabin would come up only after a click nobody makes -
    and a real cockpit is not silent under two running engines. The shell's own
    switches and engines are the gesture, as far as this app is concerned.
    """
    flag = "--autoplay-policy=no-user-gesture-required"
    current = os.environ.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "")
    if flag in current:
        return
    os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"{current} {flag}".strip()


def _on_the_shells_thread(work) -> bool:
    """Hand `work` to the thread that owns this app's windows.

    Windows does not allow one thread to restyle, move or subclass a window
    another thread created: each of those calls puts a message in the owning
    thread's queue and waits for the answer. The trackers run every 0.4 s
    beside a UI thread that is also bringing up WebView2, so a pass that leans
    on that thread can wait seconds for its answer - long enough for Windows to
    decide the deck has stopped responding and close it. pywebview keeps a form
    per window and every one of them lives on that one thread, so its Invoke is
    the hand-off that puts the work where it is allowed to happen. Answers
    False when there is no shell thread to ask - a test harness, or a shell
    whose windows never came up - and the caller does the work itself.
    """
    if os.name != "nt":
        return False
    try:
        from webview.platforms.winforms import BrowserView, Func, Type

        views = list(BrowserView.instances.values())
        if not views:
            return False

        def run() -> None:
            try:
                work()
            except Exception as exc:
                _log_error(exc)

        views[0].Invoke(Func[Type](run))
        return True
    except Exception as exc:
        _log_error(exc)
        return False


def _window_call(work) -> bool:
    """Run one window operation where it belongs, and say how it went.

    Every operation that talks to a window - a style, a z-order, a place, a
    procedure - goes through here so that it happens on the window's own
    thread. The fallback is for the decks with no shell thread to ask; there
    the call goes out from here, which is what they all did before.
    """
    outcome = {"ok": False}

    def run() -> None:
        try:
            outcome["ok"] = bool(work())
        except Exception as exc:
            _log_error(exc)

    if not _on_the_shells_thread(run):
        run()
    return outcome["ok"]


def _assert_topmost(hwnd: int) -> bool:
    """Keep the overlay above the game, every pass rather than once.

    ``on_top`` is a property of the window at creation, and a game that runs
    fullscreen puts itself back at the top of the z-order whenever it feels like
    it - which leaves the tablet drawn behind the game it belongs to: visible in
    the taskbar, useless under the mouse. Re-asserting it costs one call and
    never activates anything, so the keyboard stays with the game.
    """
    if os.name != "nt" or not hwnd:
        return False
    return _window_call(
        lambda: ctypes.windll.user32.SetWindowPos(
            hwnd,
            -1,  # HWND_TOPMOST
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
    )


def _game_in_front(game_hwnd: int) -> bool:
    """Is the game the window the pilot is looking at?

    The handle alone is not enough: Roblox keeps a launcher and a splash screen
    besides the game, and any of them can be the foreground window. The process
    behind the foreground window is the honest test.
    """
    if os.name != "nt" or not game_hwnd:
        return False
    foreground = _foreground_window()
    if not foreground:
        return False
    if foreground == int(game_hwnd):
        return True
    pid = _window_pid(foreground)
    return bool(pid and pid == _window_pid(int(game_hwnd)))


def _set_companion_front(hwnd: int, in_front: bool) -> bool:
    """Put the docked deck above the game, or back into the ordinary stack.

    Docked, the deck is a companion to the game rather than a desktop widget.
    When the game comes forward the deck comes with it - a browser that covered
    the strip while the pilot was elsewhere does not stay over it just because
    Roblox was clicked next - and when the game is not in front the deck drops
    out of the top band, so it never floats over the pilot's other windows.
    Neither call activates anything, so the keyboard stays where it was.
    """
    if os.name != "nt" or not hwnd:
        return False
    try:
        return bool(
            ctypes.windll.user32.SetWindowPos(
                hwnd,
                -1 if in_front else -2,  # HWND_TOPMOST / HWND_NOTOPMOST
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            )
        )
    except Exception as exc:
        _log_error(exc)
        return False


def _show_overlay(window, state: dict) -> None:
    """Put the overlay on screen without taking the keyboard out of the game.

    It appears when the game comes forward, which is exactly when the pilot is
    using the keyboard: a plain show() that activates the window would cost a
    click and, in a turn, more than that. SW_SHOWNOACTIVATE shows it and leaves
    the foreground where it was.
    """
    hwnd = int(state.get("hwnd") or 0)
    if os.name == "nt" and hwnd:
        # SW_SHOWNOACTIVATE: shown without the foreground, which is what makes
        # Windows flash a button for it - no flash, nothing to click at. A
        # window that is already visible answers zero and falls through to
        # pywebview's own show, which does no harm a second time.
        if _window_call(lambda: ctypes.windll.user32.ShowWindow(hwnd, 4)):
            _stop_flashing(hwnd)
            return
    window.show()
    _stop_flashing(hwnd)


def _efb_in_front(efb_hwnd: int) -> bool:
    """Is the flight bag still on the game's business?

    The tablet is an overlay over Roblox, not a desktop widget. It belongs on
    screen while the game - or the tablet itself, since clicking it is a way of
    using it - is the window in front, and it goes away as soon as anything
    else is: after an alt-tab to the desktop or a browser, a piece of glass
    floating over the wallpaper is exactly what nobody asked for. When the game
    comes back, so does the edge.
    """
    hwnd = _foreground_window()
    if not hwnd:
        return True
    if efb_hwnd and hwnd == efb_hwnd:
        return True
    return _window_process(hwnd) in ROBLOX_EXES


def _key_down(vk: int) -> bool:
    """Is this virtual key down right now, whatever has the keyboard?"""
    if os.name != "nt":
        return False
    return bool(ctypes.windll.user32.GetAsyncKeyState(vk) & 0x8000)


def _key_state(vk: int) -> int:
    """The raw GetAsyncKeyState word: bit 15 is "down now", bit 0 is
    "pressed since the last call" - the second one is Windows remembering a tap
    for us, however short it was."""
    if os.name != "nt":
        return 0
    return int(ctypes.windll.user32.GetAsyncKeyState(vk) & 0xFFFF)


class KeyTaps:
    """Edge detection for keys the game owns.

    One press counts once - not once per poll - and only when the game is the
    window in front. Each key is tracked separately, so holding one while
    tapping another still gives exactly two presses. A press made anywhere
    else is spent, so the same hold cannot be counted later by tabbing into the
    game.

    Reading "down now" is not enough on its own: a tap shorter than the gap
    between two polls - and a poll can be late, because handing a press to the
    page is a script call into the WebView - happens entirely between two looks
    and is never seen. Windows keeps the press on bit 0 of the same word until
    the next call, so the tap is caught even though the key is already up when
    the poll arrives.
    """

    def __init__(
        self, vks, key_down=None, key_state=None, in_front=None
    ) -> None:
        self.vks = tuple(vks)
        if key_state is not None:
            self._key_state = key_state
        elif key_down is not None:
            # A test drives the key directly; there is no tap latch to read.
            self._key_state = None
        else:
            self._key_state = _key_state
        self._key_down = key_down or _key_down
        self._in_front = in_front or _foreground_is_roblox
        self._was_down = {vk: False for vk in self.vks}

    def poll(self) -> list[int]:
        """The virtual keys that have just been pressed in front of the game."""
        down: dict[int, bool] = {}
        tapped: dict[int, bool] = {}
        for vk in self.vks:
            if self._key_state is not None:
                # One call, not two: the tap latch is cleared by reading it.
                state = self._key_state(vk)
                down[vk] = bool(state & 0x8000)
                tapped[vk] = bool(state & 0x0001)
            else:
                down[vk] = bool(self._key_down(vk))
        fresh = [
            vk
            for vk in self.vks
            if not self._was_down.get(vk, False)
            and (tapped.get(vk, False) or down.get(vk, False))
        ]
        self._was_down = down
        if not fresh or not self._in_front():
            return []
        return fresh






















def _efb_window_px(scale: float) -> tuple[int, int]:
    """The sheet's size in CSS pixels, in the device pixels Windows wants.

    One size for the whole life of the window: the rail is a region of this
    rectangle, not a smaller window, so nothing about the frame changes when the
    bag opens.
    """
    width, height = EFB_OPEN_SIZE
    return round(width * scale), round(height * scale)


# The game window the last full scan settled on, with the process behind it.
# The dock looks for the game twice a second and the tablet more often, and a
# full scan opens every visible window's process to read its image name - dozens
# of process handles a second, to find a window that has not moved. A handle and
# a pid are enough to recognise the same window later, and both are re-checked
# on every hit, so a recycled handle is never mistaken for the game.
_GAME_HWND = 0
_GAME_PID = 0


def _remember_game(hwnd: int) -> None:
    """Record the window a full scan chose, with the process that owns it."""
    global _GAME_HWND, _GAME_PID
    _GAME_HWND = int(hwnd or 0)
    _GAME_PID = _window_pid(_GAME_HWND)


def _remembered_game(
    include_minimized: bool,
) -> tuple[int, tuple[int, int, int, int]] | None:
    """The remembered game window, if it is still that same live window.

    A remembered window is trusted only while its handle still exists, is still
    visible, and still belongs to the process that owned it. That last check is
    the one that makes the memo safe: handles are recycled by Windows, and a new
    window must never be handed to the dock because it reused an old number.
    """
    if not _GAME_HWND or not _is_visible(_GAME_HWND):
        return None
    if _GAME_PID and _window_pid(_GAME_HWND) != _GAME_PID:
        return None
    if not include_minimized and _is_minimized(_GAME_HWND):
        return None
    rect = _window_rect(_GAME_HWND)
    if not rect:
        return None
    return _GAME_HWND, rect


def _roblox_process_running() -> bool:
    """True while any of the game's executables is running.

    The window comes later than the process: Roblox loads for a while before it
    has anything to attach a tablet to, so the flight bag is allowed to start
    with the process instead of waiting for the window. Meridian 24's overlay
    is only ever built on this answer - a launch with the game closed leaves the
    desktop exactly as it was.
    """
    if os.name != "nt":
        return False
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32)]
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == -1:
        return False
    wanted = {name.casefold() for name in ROBLOX_EXES}
    entry = _PROCESSENTRY32()
    entry.dwSize = ctypes.sizeof(_PROCESSENTRY32)
    try:
        more = kernel32.Process32FirstW(snap, ctypes.byref(entry))
        while more:
            if str(entry.szExeFile).casefold() in wanted:
                return True
            more = kernel32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snap)
    return False


_EVIDENCE_HANDLE = None


def _window_on_screen(title: str) -> bool:
    """Is that window something a question can actually be shown on right now?

    The deck opens the flight bag as a hidden overlay window that is only shown
    once the tracker has cut it down and parked it, and the standalone bag is a
    rail in the corner. A confirmation owned by a window that is hidden, or
    minimized to the taskbar, is a question nobody sees - so a shell whose
    window is not on screen does not ask it, and leaves the offer to the one
    that is.
    """
    if os.name != "nt":
        return True
    hwnd = _title_window(title)
    if not hwnd:
        return False
    try:
        user32 = ctypes.windll.user32
        return bool(user32.IsWindowVisible(hwnd)) and not bool(user32.IsIconic(hwnd))
    except Exception as exc:
        _log_error(exc)
        return False


def _claim_evidence() -> bool:
    """One prompt and one recorder per desktop, not one per window.

    The deck starts the bag, so both shells can be up at once and both can see
    the game. Whatever the pilot meant by "start it", they meant one clip: the
    first shell to take this name shows the prompt and owns the recorder, and
    the second leaves the whole thing alone. The handle is kept for the life of
    the process - letting it be collected would give the name back.
    """
    global _EVIDENCE_HANDLE
    if os.name != "nt":
        return True
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateMutexW(None, False, EVIDENCE_MUTEX)
        if not handle:
            return False
        if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
            return False
        _EVIDENCE_HANDLE = handle
        return True
    except Exception as exc:
        _log_error(exc)
        return False


def _game_open() -> bool:
    """Is Roblox up? The trigger for the clip question, and nothing else."""
    try:
        return _find_roblox() is not None
    except Exception as exc:
        _log_error(exc)
        return False


class EvidenceOffer:
    """The clip question: when it is due, and what the pilot answered.

    The recorder itself belongs to the engine (see engine/evidence.py), because
    one clip is the pilot's, not a window's: the deck's card, the bag's card and
    the bag's Tools page all reach the same recording. This is only the shell's
    half - whether the question is due, and the one answer given to it - because
    the shell is the thing that can see whether Roblox is open.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.ask = False
        self.answer: str | None = None  # "start", "decline", or None

    def answer_with(self, answer: str) -> None:
        """Take the pilot's answer, once: a second click cannot change a yes."""
        with self._lock:
            if self.answer is None:
                self.answer = answer
            self.ask = False


# The engine's door for the recorder. The deck and the bag are clients of it, and
# so is the Tools page: one clip, whoever started it, and one answer to ask about.
EVIDENCE_URL = f"http://127.0.0.1:{PORT}/api/evidence"


def _evidence_call(method: str = "GET", body: dict | None = None) -> dict | None:
    """One request to the recorder, or None when the engine cannot answer.

    A loopback call to the server this app already runs, made off the UI thread:
    the page's poll gets an answer in a millisecond, and an engine that is not up
    is a status the page shows rather than an exception a window has to catch.
    """
    try:
        import json as jsonlib
        import urllib.error
        import urllib.request

        data = None if method == "GET" else jsonlib.dumps(body or {}).encode("utf-8")
        request = urllib.request.Request(EVIDENCE_URL, data=data, method=method)
        if data is not None:
            request.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(request, timeout=10) as reply:
                return jsonlib.loads(reply.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as exc:
            # A refusal carries its reason in the body, not in a stack trace.
            try:
                return jsonlib.loads(exc.read().decode("utf-8") or "{}")
            except (ValueError, OSError):
                return None
    except Exception as exc:
        _log_error(exc)
        return None


def _evidence_status(offer: EvidenceOffer | None = None) -> dict:
    """The recorder's state, plus whether this window is holding the question."""
    status = _evidence_call("GET") or {
        "available": False,
        "recording": False,
        "paused": False,
        "error": "the engine is not answering",
    }
    status["ask"] = bool(offer and offer.ask)
    return status


def _offer_evidence(
    stop: threading.Event,
    title: str = TITLE,
    offer: EvidenceOffer | None = None,
):
    """Ask once, the first time the game is open, whether to clip the screen.

    The question is drawn by the page (the deck's card, the bag's card) and not
    by a Windows box: this thread only decides when it is due - the game open,
    the asking window on screen, no answer yet - and reads the yes or no back
    from the offer the page answered. A pilot who says no is not asked again at
    every pass, and one who says yes is not asked a second time either. The clip
    is the session with the game: it opens on the yes and closes when the game
    goes away, because a file that outlives it is a recording of the desktop
    nobody asked for, and because ffmpeg only writes a playable index on a close.

    The flight bag is the window that asks whenever it is open, and the deck
    asks only when the bag is not running: a deck launch starts the bag itself,
    so a pilot with both up has the bag to answer on. Either way the question
    waits for the game to be open - a shell that is up before Roblox is a shell
    that asks the moment it appears - and for the asking window to be on screen.
    """
    if title != EFB_TITLE:
        # Not the bag: give the bag its moment first. The deck starts it on every
        # launch, so its window is a few seconds behind the deck's own, and taking
        # the question before it arrives would put it in the wrong window.
        deadline = time.monotonic() + EVIDENCE_BAG_WAIT_S
        while not stop.is_set() and time.monotonic() < deadline:
            if _any_title_window(EFB_TITLE):
                return None
            stop.wait(0.5)
    if not _claim_evidence():
        return None
    offer = offer or EvidenceOffer()

    def ask() -> None:
        # A window that is hidden, or minimized to the taskbar, has nowhere to
        # put the question: wait for one that is on screen rather than raising it
        # in a window nobody can see.
        while not stop.is_set() and not _window_on_screen(title):
            stop.wait(1.5)
        if stop.is_set():
            return
        asked = False
        fails = 0

        def start_clip() -> None:
            """One attempt, and the reason it failed in the log when it does."""
            nonlocal fails
            if fails >= EVIDENCE_TRIES:
                return
            status = _evidence_call("POST", {}) or {}
            if status.get("recording"):
                fails = 0
                _log_note(f"evidence recorder on: {status.get('file')}")
                return
            fails += 1
            reason = status.get("error") or "the engine did not answer"
            _log_note(f"evidence recorder failed ({fails}/{EVIDENCE_TRIES}): {reason}")
            if fails >= EVIDENCE_TRIES:
                _log_note("evidence recorder: giving up for this run")
                _message(
                    "The evidence recorder could not record the screen, and has "
                    "stopped trying for this session.\n\n" + reason[:500]
                )

        seen = False  # the clip was running at the last pass
        by_hand = False  # the pilot ended it from a button

        while not stop.is_set():
            game = _game_open()
            if offer.answer is None:
                if game and not asked:
                    # Due: the page draws it. There is no Windows box here - the
                    # question belongs to the app, not to the desktop.
                    asked = True
                    offer.ask = True
                    _log_note("evidence recorder: asked")
                stop.wait(1.5)
                continue
            if offer.answer != "start":
                stop.wait(1.5)
                continue
            status = _evidence_status(offer)
            recording = bool(status.get("recording"))
            if recording and not game:
                # The clip is the session with the game: when the game goes, so
                # does it, and the engine closes the file and writes the package
                # in the same call rather than leaving an mp4 with no telemetry.
                closed = _evidence_call("DELETE") or {}
                _log_note(
                    f"evidence recorder off: {closed.get('package') or 'no package'}"
                )
                recording = False
            elif seen and not recording:
                # It stopped while the game is still up, so a button ended it: a
                # pilot who presses STOP is not asking for it back.
                by_hand = True
            elif game and not recording and not by_hand and fails < EVIDENCE_TRIES:
                # The game came back after the clip was closed with it: the answer
                # was already yes, so the session resumes rather than asking the
                # same question again. A clip stopped by hand is not one of those
                # answers, and a recorder that failed its tries is not woken.
                start_clip()
                recording = bool((_evidence_status(offer) or {}).get("recording"))
            seen = recording
            stop.wait(1.5)

    threading.Thread(target=ask, name="meridian-evidence-offer", daemon=True).start()
    return offer


class EvidenceBridge:
    """The clip's controls, for whichever window owns the question.

    The deck and the bag draw the same card, so they answer through the same
    calls: ``evidence()`` is what the page polls, ``start_evidence()`` and
    ``decline_evidence()`` are its two buttons, and ``stop_evidence()`` ends a
    clip that is already running. Private attributes on purpose - pywebview
    publishes every public attribute of a bridge to the page, and a public one
    walks the recorder's Path objects into the log on every launch.
    """

    _offer: EvidenceOffer | None = None

    def evidence(self) -> dict:
        """Whether the question is due, whether a clip is running, and where it goes.

        One call for both of the page's jobs: the card is drawn while ``ask`` is
        true and the stop pill while ``recording`` is, so a poll answers both and
        they cannot disagree about whether something is being recorded.
        """
        return _evidence_status(self._offer)

    def start_evidence(self) -> dict:
        """The card's yes: the engine opens the clip, and this answers once."""
        offer = self._offer
        if offer is not None:
            _log_note("evidence recorder: accepted")
            offer.answer_with("start")
        return _evidence_call("POST", {}) or _evidence_status(None)

    def decline_evidence(self) -> dict:
        """The card's no, which is an answer for the whole run."""
        offer = self._offer
        if offer is None:
            return _evidence_status(None)
        _log_note("evidence recorder: declined")
        offer.answer_with("decline")
        return _evidence_status(offer)

    def stop_evidence(self) -> dict:
        """End a clip from the page's own pill.

        The engine closes ffmpeg and writes the package, and waiting for that
        here would hold the page's call open for as long as the file takes to
        finish: the call goes to the engine, and the page polls the status it
        already polls.
        """
        _log_note("evidence recorder: stopped from the page")
        return _evidence_call("DELETE") or _evidence_status(self._offer)


def _find_roblox(include_minimized: bool = False) -> tuple[int, tuple[int, int, int, int]] | None:
    """The Roblox window and its rectangle, or None when it is not on screen.

    Every top level window is checked against the process image name, so a
    window belonging to anything else is never attached to. A minimized game
    is still a game: the dock needs its handle to know when it comes back, so
    ``include_minimized`` returns it too. Minimized windows keep a zero or
    off-screen rectangle, which is why they are excluded from the normal
    viewport search and why no size test is applied to them.

    The window found by the last walk is remembered, and while it is still the
    same live window it answers on its own: a full walk is for finding the
    game, not for re-finding it every half second.
    """
    if os.name != "nt":
        return None
    remembered = _remembered_game(include_minimized)
    if remembered:
        return remembered
    user32 = ctypes.windll.user32
    found: list[tuple[int, tuple[int, int, int, int], bool]] = []
    enum_proc = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

    def callback(hwnd, _lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        iconic = bool(user32.IsIconic(hwnd))
        if iconic and not include_minimized:
            return True
        pid = ctypes.c_ulong()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if not pid.value:
            return True
        if os.path.basename(_process_image(pid.value)).lower() not in ROBLOX_EXES:
            return True
        rect = wintypes.RECT()
        if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            return True
        width = rect.right - rect.left
        height = rect.bottom - rect.top
        # Ignore launcher splash windows: the game window is the big one. A
        # minimized window has no meaningful rectangle, so do not judge it by
        # one - it is only being returned so the dock can follow its state.
        if not iconic and (width < 240 or height < 200):
            return True
        found.append((hwnd, (rect.left, rect.top, rect.right, rect.bottom), iconic))
        return True

    try:
        user32.EnumWindows(enum_proc(callback), None)
    except Exception as exc:
        _log_error(exc)
        return None
    if not found:
        return None
    # Prefer a real, restored game window over any minimized or splash window.
    found.sort(
        key=lambda item: (
            not item[2],
            (item[1][2] - item[1][0]) * (item[1][3] - item[1][1]),
        ),
        reverse=True,
    )
    hwnd, rect, _iconic = found[0]
    _remember_game(hwnd)
    return hwnd, rect


class WINDOWPLACEMENT(ctypes.Structure):
    """Where a window was, and in which state, for SetWindowPlacement."""

    _fields_ = [
        ("length", ctypes.c_uint),
        ("flags", ctypes.c_uint),
        ("showCmd", ctypes.c_uint),
        ("ptMinPosition", wintypes.POINT),
        ("ptMaxPosition", wintypes.POINT),
        ("rcNormalPosition", wintypes.RECT),
    ]


def _is_minimized(hwnd: int) -> bool:
    """Whether a window is minimized, without asking about its rectangle."""
    if os.name != "nt" or not hwnd:
        return False
    try:
        return bool(ctypes.windll.user32.IsIconic(hwnd))
    except Exception:
        return False


def _minimize_window(hwnd: int) -> None:
    """Minimize the deck with the game, without stealing focus on the way out."""
    if os.name != "nt" or not hwnd:
        return
    try:
        ctypes.windll.user32.ShowWindow(hwnd, SW_MINIMIZE)
        _log_note(f"dock: deck down hwnd={hwnd}")
    except Exception as exc:
        _log_error(exc)


def _restore_window_no_activate(hwnd: int) -> None:
    """Bring the deck back when the game is restored, keeping the game's focus.

    ``ShowWindow(SW_SHOWNOACTIVATE)`` shows a hidden window but leaves a
    *minimized* one minimized, which is how a deck that went down with the game
    stayed down for the rest of the session: still running, still docked, and
    nowhere on screen - and, with no taskbar button while docked, with no way
    back short of undocking from a panel nobody can see. ``SetWindowPlacement``
    restores the placement and the show command in one call and, unlike
    ``SW_RESTORE``, never makes the window the foreground one: the keyboard is
    in the game and stays there.
    """
    if os.name != "nt" or not hwnd:
        return
    user32 = ctypes.windll.user32
    try:
        place = WINDOWPLACEMENT()
        place.length = ctypes.sizeof(WINDOWPLACEMENT)
        if user32.GetWindowPlacement(hwnd, ctypes.byref(place)):
            place.showCmd = SW_SHOWNOACTIVATE
            user32.SetWindowPlacement(hwnd, ctypes.byref(place))
            return
        user32.ShowWindow(hwnd, SW_SHOWNOACTIVATE)
    except Exception as exc:
        _log_error(exc)


def _get_ex_style(hwnd: int) -> int:
    """The window's extended style, as a 64-bit LONG_PTR on Windows."""
    if os.name != "nt" or not hwnd:
        return 0
    user32 = ctypes.windll.user32
    try:
        getter = getattr(user32, "GetWindowLongPtrW", None)
        if getter is not None:
            getter.argtypes = [wintypes.HWND, ctypes.c_int]
            getter.restype = ctypes.c_ssize_t
            return int(getter(hwnd, GWL_EXSTYLE))
        return int(user32.GetWindowLongW(hwnd, GWL_EXSTYLE))
    except Exception as exc:
        _log_error(exc)
        return 0


def _set_ex_style(hwnd: int, style: int) -> bool:
    """Write a window's extended style, with the pointer-sized call Windows needs."""
    if os.name != "nt" or not hwnd:
        return False
    user32 = ctypes.windll.user32
    try:
        setter = getattr(user32, "SetWindowLongPtrW", None)
        if setter is not None:
            setter.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
            setter.restype = ctypes.c_ssize_t
            setter(hwnd, GWL_EXSTYLE, style)
        else:
            user32.SetWindowLongW(hwnd, GWL_EXSTYLE, style)
        return _get_ex_style(hwnd) == style
    except Exception as exc:
        _log_error(exc)
        return False


class _GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wintypes.DWORD),
        ("Data2", wintypes.WORD),
        ("Data3", wintypes.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]


class _FLASHWINFO(ctypes.Structure):
    _fields_ = [
        ("cbSize", ctypes.c_uint),
        ("hwnd", wintypes.HWND),
        ("dwFlags", ctypes.c_uint),
        ("uCount", ctypes.c_uint),
        ("dwTimeout", ctypes.c_uint),
    ]


_USER32 = None


def _user32():
    """A user32 handle of our own.

    ``ctypes.windll.user32`` is not the plain library in this process: the shell
    comes up with a facade over it that answers the calls made through it and
    has no ``FlashWindowEx`` at all - which is how stopping a flash failed with
    an AttributeError nobody saw, since swallowing it is what keeps a broken
    shell from ending the session. A handle loaded here always has the whole
    library.
    """
    global _USER32
    if _USER32 is None:
        _USER32 = ctypes.WinDLL("user32", use_last_error=True)
    return _USER32


_DWMAPI = None


def _dwmapi():
    """A dwmapi handle of our own.

    ``ctypes.windll`` in this process answers only the libraries the shell was
    given a facade for, and ``dwmapi`` is not one of them: the corner call
    failed with an AttributeError launch after launch, and the window that is
    cut to its own outline was left rounded by Windows. A handle loaded here
    always has the whole library, the way ``_user32`` does.
    """
    global _DWMAPI
    if _DWMAPI is None:
        _DWMAPI = ctypes.WinDLL("dwmapi", use_last_error=True)
    return _DWMAPI


def _stop_flashing(hwnd: int) -> bool:
    """Cancel the taskbar flash the shell started on one of our windows.

    A window shown without activation while another one has the foreground is
    given a button that flashes for attention. The overlay is shown that way on
    purpose and is never activated, so nothing a pilot clicks ever answers that
    flash: asking for the stop is the only way it ends.
    """
    if os.name != "nt" or not hwnd:
        return False
    try:
        info = _FLASHWINFO(
            ctypes.sizeof(_FLASHWINFO), int(hwnd), FLASHW_STOP, 0, 0
        )
        return bool(_user32().FlashWindowEx(ctypes.byref(info)))
    except Exception as exc:
        _log_error(exc)
        return False


_COM_READY = False


def _com_started() -> bool:
    """Put this thread in a COM apartment, once: the taskbar is a COM object."""
    global _COM_READY
    if _COM_READY:
        return True
    try:
        result = int(ctypes.windll.ole32.CoInitializeEx(None, 2))  # APARTMENTTHREADED
        # S_OK, S_FALSE or RPC_E_CHANGED_MODE - already in an apartment, which is
        # just as good. Anything else and the shell object is out of reach.
        _COM_READY = result in (0, 1, -2147417850)
    except Exception as exc:
        _log_error(exc)
        _COM_READY = False
    return _COM_READY


def _taskbar_tab(hwnd: int, add: bool = False) -> bool:
    """Take a window's taskbar button away, or give it back.

    ``WS_EX_TOOLWINDOW`` keeps Explorer from making a button in the first place,
    but only for a window it has not seen shown yet: a window shown before the
    style went on keeps the button it has, because the shell never reads that
    style again. ``ITaskbarList`` is the call that settles both directions, and
    it is the only way to stop a button flashing at a window no click can ever
    activate.
    """
    if os.name != "nt" or not hwnd or not _com_started():
        return False
    try:
        # A handle that is not a window is not the shell's business: AddTab and
        # DeleteTab both wait on Explorer, and a dead handle is a call that
        # never has to be made.
        if not ctypes.windll.user32.IsWindow(int(hwnd)):
            return False
    except Exception:
        return False
    try:
        ole32 = ctypes.windll.ole32
        ole32.CLSIDFromString.argtypes = [
            wintypes.LPCWSTR,
            ctypes.POINTER(_GUID),
        ]
        clsid = _GUID()
        iid = _GUID()
        if ole32.CLSIDFromString(CLSID_TASKBAR_LIST, ctypes.byref(clsid)) != 0:
            return False
        if ole32.CLSIDFromString(IID_TASKBAR_LIST, ctypes.byref(iid)) != 0:
            return False
        shell = ctypes.c_void_p()
        created = ole32.CoCreateInstance(
            ctypes.byref(clsid), None, 1, ctypes.byref(iid), ctypes.byref(shell)
        )
        if created != 0 or not shell.value:
            return False
        table = ctypes.cast(shell, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
        release = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(table[2])
        init = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p)(table[3])
        # ITaskbarList: 4 is AddTab, 5 is DeleteTab.
        entry = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, wintypes.HWND)(
            table[4] if add else table[5]
        )
        try:
            return init(shell) == 0 and entry(shell, int(hwnd)) == 0
        finally:
            release(shell)
    except Exception as exc:
        _log_error(exc)
        return False


def _delete_taskbar_tab(hwnd: int) -> bool:
    """Remove a window's taskbar button, and the flash that lives on it."""
    return _taskbar_tab(hwnd)


def _add_taskbar_tab(hwnd: int) -> bool:
    """Give a window its taskbar button back.

    Explorer makes the button of an app window itself - unless it was taken
    away, which is what the dock does while the deck is glued to the game. Undock
    has to put it back, or the deck is a window with no caption, no button and,
    once it follows the game down, no way back: the app that disappeared.
    """
    return _taskbar_tab(hwnd, add=True)


def _set_taskbar_hidden_here(hwnd: int, hidden: bool) -> bool:
    """Take the deck's taskbar button away while it is attached to the game.

    ``WS_EX_TOOLWINDOW`` is what Windows uses for a window that belongs to
    another window rather than to the desktop: it has no taskbar button and no
    Alt-Tab entry. It is removed again on undock, or as soon as the game is
    gone, so a closed game never leaves the deck invisible in the taskbar.
    """
    if os.name != "nt" or not hwnd:
        return False
    style = _get_ex_style(hwnd)
    if hidden:
        wanted = (style | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW
    else:
        wanted = (style & ~WS_EX_TOOLWINDOW) | WS_EX_APPWINDOW
    if wanted == style:
        return True
    if not _set_ex_style(hwnd, wanted):
        return False
    try:
        ctypes.windll.user32.SetWindowPos(
            hwnd,
            0,
            0,
            0,
            0,
            0,
            SWP_NOMOVE
            | SWP_NOSIZE
            | SWP_NOZORDER
            | SWP_NOACTIVATE
            | SWP_FRAMECHANGED,
        )
        if not hidden:
            # Explorer does not always create the taskbar button from a style
            # change alone. A non-activating hide/show is the one extra nudge it
            # understands; it runs only on undock or game close.
            ctypes.windll.user32.ShowWindow(hwnd, SW_HIDE)
            ctypes.windll.user32.ShowWindow(hwnd, SW_SHOWNOACTIVATE)
    except Exception as exc:
            _log_error(exc)
    return True


def _set_taskbar_hidden(hwnd: int, hidden: bool) -> bool:
    """A window's taskbar style, changed on the thread that owns it.

    ``WS_EX_TOOLWINDOW`` and the frame change that follows it are messages to
    the owning thread; asking for them from a tracker means waiting on a UI
    thread that is busy with WebView2.
    """
    if os.name != "nt" or not hwnd:
        return False
    return _window_call(lambda: _set_taskbar_hidden_here(int(hwnd), hidden))


def _release_dock_attachment(app_hwnd: int, state: dict) -> None:
    """Undo what dock mode did to the deck's own window: frame, restore, taskbar."""
    if state.get("glued"):
        # The caption, the edges and the taskbar button come back together:
        # the deck is a window the pilot can move, resize and close again.
        state["glued"] = False
        if _release_anchor(app_hwnd):
            state["taskbarHidden"] = False
    if state.get("appMinimizedByGame"):
        _restore_window_no_activate(app_hwnd)
        state["appMinimizedByGame"] = False
    # A deck that leaves the front band has to say so: left topmost it would
    # float over whatever the pilot opened next, with no dock to explain why.
    if state.get("inFront"):
        _set_companion_front(app_hwnd, False)
        state["inFront"] = False
    if state.get("taskbarHidden"):
        _set_taskbar_hidden(app_hwnd, False)
        state["taskbarHidden"] = False


def _launch_uri(url: str) -> None:
    """Hand a custom URI to the desktop's default handler."""
    if sys.platform.startswith("win"):
        os.startfile(url)  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", url])
    else:
        subprocess.Popen(["xdg-open", url])


class EfbBridge(EvidenceBridge):
    """What the tablet page is allowed to ask its host window for."""

    def __init__(
        self,
        state: dict,
        offer: EvidenceOffer | None = None,
    ) -> None:
        self.state = state
        # When the question is the bag's, this is the answer its card gives.
        self._offer = offer

    def expand(self) -> dict:
        # The window is the rail while parked, so opening gives it the tablet's
        # width at once: no frames, no slide. The page already has the sheet
        # laid out at that width, so nothing reflows on the way out.
        self.state["open"] = True
        _place_bag(None, self.state, True)
        _set_overlay_region(self.state, True)
        return {"open": True}

    def collapse(self) -> dict:
        # Take the window straight back to the rail. The page stays laid out at
        # the tablet's width behind the cut, so the next open is immediate too.
        self.state["open"] = False
        _place_bag(None, self.state, False)
        _set_overlay_region(self.state, False)
        return {"open": False}

    def resize(self, width=0, height=0) -> dict:
        """The page's grip: the pilot dragged the sheet's edge to a new size.

        The tablet has no frame, and a frameless window with a WebView2 child in
        it never sees the mouse over its own edges - the child is the window, as
        far as the mouse is concerned - so the page is the handle. It measures
        the drag and asks for a size; this is what makes that a size the tablet
        keeps, applied at once so the sheet follows the mouse rather than
        catching up on the tracker's next pass.
        """
        try:
            wanted = float(width), float(height)
        except (TypeError, ValueError):
            return {"size": list(_sheet_size(self.state))}
        if wanted[0] <= 0 or wanted[1] <= 0:
            return {"size": list(_sheet_size(self.state))}
        scale = _scale_for(self.state)
        size = _clamp_size(
            wanted[0], wanted[1], _work_area(_overlay_handle(self.state)), scale
        )
        if size != _sheet_size(self.state):
            self.state["size"] = size
            _remember_size(*size)
        open_now = bool(self.state.get("open"))
        _resize_overlay(self.state, open_now)
        _set_overlay_region(self.state, open_now)
        return {"size": list(size)}

    def manage(self, on=True) -> dict:
        """Take the pin out: the pilot places the tablet where they want it.

        The bag normally sits in its corner and the window refuses every drag
        Windows offers it. This is the one exception, and it is chosen: the
        page greys itself out, says so, and from here until the pilot is done
        the host moves and sizes the window exactly as asked. Leaving the mode
        keeps the window where the pilot put it; it does not send it back to its
        old corner.
        """
        was = bool(self.state.get("manage"))
        self.state["manage"] = bool(on) and bool(self.state.get("open"))
        # Either way the region is re-cut: the whole rectangle while placing, the
        # tablet's own shape again once the placement is settled.
        self.state["regionFor"] = None
        self.state.pop("frameDrag", None)
        if self.state["manage"]:
            hwnd = _overlay_handle(self.state)
            rect = _window_rect(hwnd) if hwnd else None
            if rect:
                # The tracker leaves the window alone from here on, so it has to
                # start from where the window actually is.
                self.state["rect"] = (
                    int(rect[0]),
                    int(rect[1]),
                    int(rect[2]) - int(rect[0]),
                    int(rect[3]) - int(rect[1]),
                )
            _set_overlay_region(self.state, True)
        elif was:
            hwnd = _overlay_handle(self.state)
            window_rect = _window_rect(hwnd) if hwnd else None
            box = None
            if window_rect:
                left, top, right, bottom = (int(value) for value in window_rect)
                box = (left, top, right - left, bottom - top)
            elif isinstance(self.state.get("rect"), (list, tuple)):
                values = self.state["rect"]
                if len(values) == 4:
                    box = tuple(int(value) for value in values)
            if box and self.state.get("free"):
                left, top, width, height = box
                right, bottom = left + width, top + height
                work = _work_area_at_point(
                    (left + right) // 2, (top + bottom) // 2
                ) or _work_area(hwnd)
                side = _placement_side(box, work)
                self.state["anchorSide"] = side
                self.state["anchor"] = (
                    right if side == "right" else left,
                    bottom,
                )
                self.state["rect"] = box
            else:
                self.state["rect"] = None
        return {"manage": self.state["manage"], "geometry": self.geometry()}

    def geometry(self) -> dict:
        """The window's rectangle, in the page's own pixels.

        A drag is measured in screen coordinates and asked for as a rectangle, so
        the page needs to know where the window started and how big a CSS pixel
        is here. Both come from the same scale the overlay is laid out with, so a
        tablet on a 125% display is not placed a quarter of a screen away.
        """
        hwnd = _overlay_handle(self.state)
        scale = _scale_for(self.state)
        rect = _window_rect(hwnd) if hwnd else None
        if rect:
            left, top, right, bottom = (int(value) for value in rect)
        else:
            box = tuple(self.state.get("rect") or (0, 0, 0, 0))
            left, top = int(box[0] or 0), int(box[1] or 0)
            right, bottom = left + int(box[2] or 0), top + int(box[3] or 0)
        work = _work_area(hwnd) or (0, 0, 0, 0)
        return {
            "x": left / scale,
            "y": top / scale,
            "w": (right - left) / scale,
            "h": (bottom - top) / scale,
            "min": list(EFB_SHEET_MIN),
            "work": [
                work[0] / scale,
                work[1] / scale,
                work[2] / scale,
                work[3] / scale,
            ],
            "scale": scale,
        }

    def frame_begin(self, edge="") -> dict:
        """Remember the mouse grab in the physical pixels Windows reports.

        The page's CSS delta changes size when the pointer crosses a monitor
        with another scale, so the host records the starting pointer and window
        rectangle here and follows the cursor itself until ``frame_end``.
        """
        if not self.state.get("manage"):
            return {"ok": False}
        hwnd = _overlay_handle(self.state)
        rect = _window_rect(hwnd) if hwnd else None
        cursor = _cursor_pos()
        if not rect or not cursor:
            self.state.pop("frameDrag", None)
            return {"ok": False}
        left, top, right, bottom = (int(value) for value in rect)
        self.state["frameDrag"] = {
            "edge": str(edge or ""),
            "cursor": cursor,
            "rect": (left, top, right - left, bottom - top),
        }
        return {"ok": True}

    def frame_end(self) -> dict:
        """The drag is over: the next frame falls back to the page rectangle."""
        self.state.pop("frameDrag", None)
        return {"ok": True}

    def frame(
        self,
        x=0,
        y=0,
        width=0,
        height=0,
        edge="",
        pointer_x=None,
        pointer_y=None,
        source_scale=0,
    ) -> dict:
        """Move and size the tablet, for as long as the pilot is placing it.

        Called from the page on every frame of a drag. The real drag path uses
        the physical pointer recorded in ``frame_begin`` so a monitor boundary
        with another display scale cannot bend the pointer or the size. Without
        that gesture the page rectangle is used, with its own scale and the
        scale of the monitor the pointer reaches. The monitor under the pointer
        supplies the work area, so the bag snaps to that monitor's corners.
        """
        if not self.state.get("manage"):
            # Only ever inside the mode: a page that could move the window at any
            # time would be the loose window this bag is not.
            return {"size": list(_sheet_size(self.state))}
        try:
            wanted = float(x), float(y), float(width), float(height)
        except (TypeError, ValueError):
            return {"size": list(_sheet_size(self.state))}
        hwnd = _overlay_handle(self.state)
        drag = self.state.get("frameDrag")
        cursor = _cursor_pos() if drag else None
        if drag and cursor:
            rect, size, scale, work = _gesture_rect(
                drag, cursor, _sheet_size(self.state), hwnd, self.state
            )
            if size != _sheet_size(self.state):
                self.state["size"] = size
                _remember_size(*size)
            self.state["scale"] = scale
            if work:
                self.state["anchorSide"] = _placement_side(rect, work)
            else:
                self.state.setdefault("anchorSide", "left")
            left, top, pixel_w, pixel_h = rect
            _place_overlay(None, self.state, rect)
            self.state["rect"] = rect
            self.state["free"] = True
            return {
                "size": list(size),
                "rect": [left, top, pixel_w, pixel_h],
                "box": [
                    left / scale,
                    top / scale,
                    pixel_w / scale,
                    pixel_h / scale,
                ],
                "scale": scale,
            }
        scale = _scale_for(self.state)
        try:
            declared = float(source_scale or 0)
        except (TypeError, ValueError):
            declared = 0.0
        if not 0.5 < declared < 4:
            declared = scale
        pointer = None
        try:
            if pointer_x is not None and pointer_y is not None:
                pointer = (
                    int(round(float(pointer_x) * declared)),
                    int(round(float(pointer_y) * declared)),
                )
        except (TypeError, ValueError):
            pointer = None
        centre_x = int(round((wanted[0] + wanted[2] / 2) * declared))
        centre_y = int(round((wanted[1] + wanted[3] / 2) * declared))
        probe = pointer or (centre_x, centre_y)
        work = _work_area_at_point(probe[0], probe[1])
        target = _pointer_scale(
            self.state, _monitor_scale_at_point(probe[0], probe[1]) or scale
        )
        if not work:
            work = _work_area(hwnd)
        size = _clamp_size(wanted[2], wanted[3], work, target)
        if size != _sheet_size(self.state):
            # Written only for a new size: a drag asks for a rectangle on every
            # frame, and most of them are the same size in a new place.
            self.state["size"] = size
            _remember_size(*size)
        pixel = (round(size[0] * target), round(size[1] * target))
        left, top = int(round(wanted[0] * declared)), int(round(wanted[1] * declared))
        rect = (left, top, pixel[0], pixel[1])
        edge_text = str(edge or "")
        if work:
            if not edge_text:
                rect = _keep_reachable(rect, work, EFB_KEEP_CSS * target)
            rect = _snap_rect(rect, work, EFB_SNAP_CSS * target, edge_text, pointer)
            self.state["anchorSide"] = _placement_side(rect, work)
            if edge_text:
                min_w, min_h = EFB_SHEET_MIN
                snapped = (
                    max(min_w, int(round(rect[2] / target))),
                    max(min_h, int(round(rect[3] / target))),
                )
                if snapped != _sheet_size(self.state):
                    self.state["size"] = snapped
                    _remember_size(*snapped)
                size = snapped
        else:
            self.state.setdefault("anchorSide", "left")
        scale = target
        self.state["scale"] = scale
        left, top, pixel_w, pixel_h = rect
        _place_overlay(None, self.state, rect)
        self.state["rect"] = rect
        self.state["free"] = True
        return {
            "size": list(size),
            "rect": [left, top, pixel_w, pixel_h],
            "box": [left / scale, top / scale, pixel_w / scale, pixel_h / scale],
            "scale": scale,
        }

    def grab(self) -> dict:
        """The pilot pressed into a field: let this window have the keyboard.

        The overlay appears without activation, so it never takes the keyboard
        away from the game by showing up - and for the same reason a press does
        not always route the keys to the page. Windows only lets the foreground
        process make this move, so the two input threads are joined for the
        length of the call. The focus itself is moved by the window, on its own
        thread, when the press reaches it as an activation.
        """
        if os.name != "nt":
            return {"ok": False}
        hwnd = _overlay_handle(self.state)
        if not hwnd:
            return {"ok": False}
        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        try:
            user32.GetWindowThreadProcessId.argtypes = [
                wintypes.HWND,
                ctypes.POINTER(wintypes.DWORD),
            ]
            user32.GetWindowThreadProcessId.restype = wintypes.DWORD
            foreground = _foreground_window()
            if foreground == hwnd:
                # Already ours: touching it again would move the focus the page
                # has just given the field, and a caret that jumps is a field
                # that cannot be typed in.
                return {"ok": True}
            mine = kernel32.GetCurrentThreadId()
            theirs = (
                int(user32.GetWindowThreadProcessId(foreground, None))
                if foreground
                else 0
            )
            joined = bool(theirs) and theirs != mine and bool(
                user32.AttachThreadInput(mine, theirs, True)
            )
            try:
                user32.SetForegroundWindow(hwnd)
                user32.BringWindowToTop(hwnd)
            finally:
                if joined:
                    user32.AttachThreadInput(mine, theirs, False)
            return {"ok": True}
        except Exception as exc:
            _log_error(exc)
            return {"ok": False}

    def status(self) -> dict:
        return {
            "open": bool(self.state.get("open")),
            "attached": bool(self.state.get("attached")),
            "rect": list(self.state.get("rect") or []),
            "size": list(_sheet_size(self.state)),
        }

    def open_discord(self) -> dict:
        """Open the flight-plan channel in the Discord app."""
        try:
            _launch_uri(DISCORD_CHANNEL_URL)
        except (OSError, AttributeError) as exc:
            return {"opened": False, "error": str(exc)}
        return {"opened": True}


def _sheet_size(state: dict) -> tuple[int, int]:
    """The sheet's size in CSS pixels: the tablet's, or the pilot's.

    Kept in the state rather than read from the window because the window is
    parked most of the time, and a parked window is the rail's width by design -
    reading it back would make the pilot's size disappear every time the bag was
    put away.
    """
    size = state.get("size")
    if isinstance(size, (list, tuple)) and len(size) == 2:
        try:
            width, height = int(size[0]), int(size[1])
        except (TypeError, ValueError):
            return EFB_OPEN_SIZE
        if width > 0 and height > 0:
            return width, height
    return EFB_OPEN_SIZE


def _placement_side(rect, work) -> str:
    """Which side of the window is pinned when its width changes.

    A tablet snapped to the right-hand corner of a monitor has to keep its right
    edge while opening and closing, so its sheet grows leftwards. Anywhere else
    the left edge is the anchor and the sheet grows rightwards.
    """
    if not work:
        return "left"
    x, _y, width, _height = (int(value) for value in rect)
    left, _top, right, _bottom = (int(value) for value in work)
    if width < right - left and x + width >= right - 1:
        return "right"
    return "left"


def _keep_reachable(
    rect, work, margin: float
) -> tuple[int, int, int, int]:
    """Keep a strip of the window inside the work area while it is dragged.

    Multi-monitor desktops are not one rectangle: a window is free to straddle
    two monitors, and the monitor it belongs to is the one under its centre.
    The clamp only stops a window being pushed completely out of reach, which a
    frame with no taskbar button could never be pulled back from.
    """
    x, y, width, height = (int(value) for value in rect)
    if not work:
        return (x, y, width, height)
    left, top, right, bottom = (int(value) for value in work)
    keep_x = max(1, min(width, int(round(margin))))
    keep_y = max(1, min(height, int(round(margin))))
    x = min(max(x, left - width + keep_x), right - keep_x)
    y = min(max(y, top - height + keep_y), bottom - keep_y)
    return (x, y, width, height)


def _snap_rect(
    rect, work, snap: float, edge: str = "", pointer=None
) -> tuple[int, int, int, int]:
    """Snap a dragged rectangle flush to the work-area edges it is near.

    ``edge`` is the resize handle the pilot is dragging, if any: an empty
    string means the window is being moved. A move uses the pointer when the
    page supplies it, so dragging the mouse into a corner snaps the whole
    window cleanly to that corner even when the window was grabbed away from
    its centre. A resize snaps the dragged edge and keeps the opposite edge.
    When both axes are close to the edges of a monitor, both snap, which lands
    the window cleanly in that corner.
    """
    x, y, width, height = (int(value) for value in rect)
    if not work or snap <= 0:
        return (x, y, width, height)
    left, top, right, bottom = (int(value) for value in work)
    edge_text = str(edge or "")
    far_right, far_bottom = x + width, y + height
    pointer_x = pointer_y = None
    if pointer is not None:
        try:
            pointer_x, pointer_y = int(pointer[0]), int(pointer[1])
        except (TypeError, ValueError, IndexError):
            pointer_x = pointer_y = None
    if "w" in edge_text:
        if x <= left + snap:
            x = left
            width = far_right - x
    elif "e" in edge_text:
        if far_right >= right - snap:
            width = right - x
    elif not edge_text:
        # Only a move snaps a monitor edge by pointer position; a resize
        # snaps its dragged edge and leaves the other axis where it is.
        if pointer_x is not None:
            if pointer_x <= left + snap:
                x = left
            elif pointer_x >= right - snap:
                x = right - width
            elif abs(x - left) <= snap:
                x = left
            elif abs(far_right - right) <= snap:
                x = right - width
        elif abs(x - left) <= snap:
            x = left
        elif abs(far_right - right) <= snap:
            x = right - width
    if "n" in edge_text:
        if y <= top + snap:
            y = top
            height = far_bottom - y
    elif "s" in edge_text:
        if far_bottom >= bottom - snap:
            height = bottom - y
    elif not edge_text:
        if pointer_y is not None:
            if pointer_y <= top + snap:
                y = top
            elif pointer_y >= bottom - snap:
                y = bottom - height
            elif abs(y - top) <= snap:
                y = top
            elif abs(far_bottom - bottom) <= snap:
                y = bottom - height
        elif abs(y - top) <= snap:
            y = top
        elif abs(far_bottom - bottom) <= snap:
            y = bottom - height
    return (x, y, width, height)


def _gesture_rect(drag, cursor, css_size, hwnd: int = 0, state: dict | None = None):
    """The rectangle a drag asks for, measured from the real pointer pixels.

    The page cannot measure a drag across two scaled monitors because its CSS
    pixels change size at the boundary. The host records where the mouse took
    hold (``frame_begin``) and follows GetCursorPos in Windows' one physical
    grid. The window keeps its CSS size on the target monitor, so its physical
    size changes with that monitor's scale; a move snaps its corner by the
    pointer, and a resize snaps only the dragged edge.
    """
    start_left, start_top, start_w, start_h = (int(v) for v in drag["rect"])
    edge = str(drag.get("edge") or "")
    start_x, start_y = int(drag["cursor"][0]), int(drag["cursor"][1])
    pointer_x, pointer_y = int(cursor[0]), int(cursor[1])
    start_right, start_bottom = start_left + start_w, start_top + start_h
    work = _work_area_at_point(pointer_x, pointer_y) or _work_area(hwnd)
    monitor_scale = _monitor_scale_at_point(pointer_x, pointer_y) or _window_scale(hwnd)
    scale = _pointer_scale(state, monitor_scale)
    grabbed_x = "w" in edge or "e" in edge
    grabbed_y = "n" in edge or "s" in edge
    if grabbed_x:
        if "w" in edge:
            width_px = start_right - (pointer_x + start_left - start_x)
        else:
            width_px = (pointer_x + start_right - start_x) - start_left
        want_w = max(1.0, width_px / scale)
    else:
        want_w = float(css_size[0])
    if grabbed_y:
        if "n" in edge:
            height_px = start_bottom - (pointer_y + start_top - start_y)
        else:
            height_px = (pointer_y + start_bottom - start_y) - start_top
        want_h = max(1.0, height_px / scale)
    else:
        want_h = float(css_size[1])
    size = _clamp_size(want_w, want_h, work, scale)
    width_px = int(round(size[0] * scale))
    height_px = int(round(size[1] * scale))
    if not edge:
        # Moving follows the pointer on both axes; resizing keeps the far edges.
        left = start_left + (pointer_x - start_x)
        top = start_top + (pointer_y - start_y)
    else:
        if grabbed_x and "w" in edge:
            left = start_right - width_px
        else:
            left = start_left
        if grabbed_y and "n" in edge:
            top = start_bottom - height_px
        else:
            top = start_top
    rect = (left, top, width_px, height_px)
    if work:
        if not edge:
            rect = _keep_reachable(rect, work, EFB_KEEP_CSS * scale)
        rect = _snap_rect(
            rect,
            work,
            EFB_SNAP_CSS * scale,
            edge,
            (pointer_x, pointer_y) if not edge else None,
        )
    if edge:
        min_w, min_h = EFB_SHEET_MIN
        size = (
            max(min_w, int(round(rect[2] / scale))),
            max(min_h, int(round(rect[3] / scale))),
        )
    return rect, size, scale, work


def _clamp_size(
    width: float,
    height: float,
    work: tuple[int, int, int, int] | None,
    scale: float,
) -> tuple[int, int]:
    """A dragged size, inside the screen and above the page's own floor.

    A tablet dragged halfway off the desktop, or down to a strip too narrow for
    its own plan page, is not a size the pilot can use - and the anchor is the
    bottom left corner, so an oversized sheet would grow off the top of the
    screen rather than off the side.
    """
    dpi = float(scale or 1) or 1.0
    max_width = max(EFB_SHEET_MIN[0], int(round((work[2] - work[0]) / dpi)))
    max_height = max(EFB_SHEET_MIN[1], int(round((work[3] - work[1]) / dpi)))
    return (
        max(EFB_SHEET_MIN[0], min(int(round(width)), max_width)),
        max(EFB_SHEET_MIN[1], min(int(round(height)), max_height)),
    )


def _recall_size() -> tuple[int, int]:
    """The size the pilot last dragged the tablet to, or the tablet's own."""
    try:
        stored = json.loads(EFB_SIZE_FILE.read_text(encoding="utf-8"))
        width, height = int(stored["width"]), int(stored["height"])
    except (OSError, ValueError, TypeError, KeyError):
        return EFB_OPEN_SIZE
    if width <= 0 or height <= 0:
        return EFB_OPEN_SIZE
    return width, height


def _remember_size(width: int, height: int) -> None:
    """Write the pilot's size down, quietly: a failed save is not a crash."""
    try:
        EFB_SIZE_FILE.parent.mkdir(parents=True, exist_ok=True)
        EFB_SIZE_FILE.write_text(
            json.dumps({"width": int(width), "height": int(height)}),
            encoding="utf-8",
        )
    except (OSError, ValueError) as exc:
        _log_error(exc)


def _overlay_size(
    scale: float, open_now: bool, size: tuple[int, int] | None = None
) -> tuple[int, int]:
    """The window's physical size for the state it is in.

    Parked, the window is only as wide as its rail. That is not a preference:
    WebView2 paints its own surface and does not honour a window region, so a
    window the width of the sheet would show a slab of its own background beside
    the tablet however it was clipped. The width is what changes; the height,
    and with it the bottom edge the tablet is anchored by, does not.
    """
    width, height = size or EFB_OPEN_SIZE
    if not open_now:
        width = EFB_EDGE_CSS
    return round(width * scale), round(height * scale)


def _resize_overlay(state: dict, open_now: bool) -> bool:
    """Give the window the width of the state it is in, without moving it.

    The pinned side and the bottom edge stay where they are: opening the bag
    widens the tablet away from that side and closing it takes the width back,
    so the window never jumps.
    """
    hwnd = _overlay_handle(state)
    if os.name != "nt" or not hwnd:
        return False
    rect = _window_rect(hwnd)
    if not rect:
        return False
    left, _top, right, bottom = (int(value) for value in rect)
    scale = _scale_for(state)
    width, height = _overlay_size(scale, open_now, _sheet_size(state))
    x = right - width if state.get("anchorSide") == "right" else left
    return _place_overlay(None, state, (x, bottom - height, width, height))


def _slide_overlay(state: dict, open_now: bool) -> bool:
    """Give the window the width of its new state one frame at a time.

    The page is drawn at the tablet's width and the window is what uncovers it,
    so growing the window is a slide out of the rail rather than a page that
    stretches: each frame shows more of a sheet that has not moved. Closing is
    the same frames backwards, which is why the page keeps the sheet drawn until
    the window is back to the rail.
    """
    hwnd = _overlay_handle(state)
    if os.name != "nt" or not hwnd:
        return False
    rect = _window_rect(hwnd)
    if not rect:
        return False
    left, _top, right, bottom = (int(value) for value in rect)
    scale = _scale_for(state)
    width, height = _overlay_size(scale, open_now, _sheet_size(state))
    top = int(bottom) - height
    pinned_right = state.get("anchorSide") == "right"
    start = max(1, int(right) - int(left))

    def size_at(step: int) -> tuple[int, int, int, int]:
        x = int(right) - step if pinned_right else int(left)
        return (x, top, step, height)

    if start == width:
        return _place_overlay(None, state, size_at(width))
    # The pass that keeps the bag in its corner must not fight the frames: for
    # these two hundred milliseconds the window is between two sizes on purpose.
    state["sliding"] = True
    state["rect"] = size_at(width)
    try:
        for frame in range(1, EFB_SLIDE_FRAMES + 1):
            # Ease out: most of the distance in the first half of the slide, so
            # it leaves the rail quickly and settles into place.
            eased = 1 - (1 - frame / EFB_SLIDE_FRAMES) ** 3
            step = int(round(start + (width - start) * eased))
            _place_overlay(None, state, size_at(max(1, step)))
            time.sleep(EFB_SLIDE_MS / 1000 / EFB_SLIDE_FRAMES)
    finally:
        state["sliding"] = False
    return _place_overlay(None, state, size_at(width))


def _overlay_handle(state: dict) -> int:
    """The overlay's own window handle, resolved once and re-checked after.

    Clicking the tablet makes it the foreground window, so the tracker has to
    know which window that is; a handle to a window that has since been closed
    would make every click look like a stranger.
    """
    hwnd = int(state.get("hwnd") or 0)
    if hwnd and os.name == "nt":
        try:
            if not ctypes.windll.user32.IsWindow(hwnd):
                hwnd = 0
        except Exception:
            hwnd = 0
    if not hwnd and os.name == "nt":
        # Named, and ours: both shells can have a Meridian window up, and a
        # handle to the other process's window would have this one hiding,
        # moving and parking somebody else's tablet.
        name = state.get("title")
        try:
            # Only ever by name: FindWindowW with no title at all answers with
            # the first window on the desktop, which is nobody's tablet.
            hwnd = int(ctypes.windll.user32.FindWindowW(None, name) or 0) if name else 0
            if hwnd and _window_pid(hwnd) != os.getpid():
                hwnd = 0
        except Exception as exc:
            _log_error(exc)
            hwnd = 0
    state["hwnd"] = hwnd
    return hwnd


def _client_size(hwnd: int) -> tuple[int, int] | None:
    """The window's client area in physical pixels, which is what it paints.

    The frame is not in it on purpose: a region is measured from the client
    corner, so the outer rectangle would cut the tablet shifted by the border.
    """
    if os.name != "nt" or not hwnd:
        return None
    rect = wintypes.RECT()
    user32 = ctypes.windll.user32
    user32.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user32.GetClientRect.restype = wintypes.BOOL
    try:
        if not user32.GetClientRect(hwnd, ctypes.byref(rect)):
            return None
    except Exception as exc:
        _log_error(exc)
        return None
    return max(0, rect.right - rect.left), max(0, rect.bottom - rect.top)


def _overlay_scale(window, hwnd: int) -> float | None:
    """Physical pixels per CSS pixel, measured rather than assumed.

    The display's device pixel ratio is not the answer. This WebView2 reports,
    on some Windows builds, a CSS width equal to the device width and a DPI of
    1.25 at the same time: multiplying the sheet by the DPI then made the window
    a quarter wider than the page inside it, and the part of the window the
    page never painted was the slab that sat around the tablet. Comparing the
    width the page believes it has with the width Windows gave the window is
    exact in both worlds.

    None is not a ratio: it is the page having nothing to answer with yet. The
    overlay is built hidden and pywebview has no page to evaluate until it is
    shown, so the caller has to be able to say "not measured" and come back to
    it. The 1:1 this used to return for that case was cached as the truth for
    the window's whole life, which on a 125% display drew a 24 px sliver where
    the rail belongs and a clipped tablet where the sheet belongs.
    """
    try:
        css = float(window.evaluate_js("window.innerWidth") or 0)
    except Exception:
        css = 0.0
    size = _client_size(hwnd)
    if css < 20 or not size or size[0] < 20:
        return None
    scale = size[0] / css
    if css < 200:
        # Only the rail is on screen, and the ratio is then a division of two
        # small integers: 39 device px over 31 CSS px is 1.26. Read to the
        # nearest quarter, which is the whole of what this measurement has to
        # tell apart - 1:1 from a display that scales.
        scale = max(0.25, round(scale * 4) / 4)
    return scale if 0.5 < scale < 4 else None


def _scale_for(state: dict) -> float:
    """Physical pixels per CSS pixel for the window the state describes.

    The page's own measurement once the shell has one - some WebView2 builds
    report a CSS width that ignores the display's scaling, and the sheet then
    belongs at 1:1 - and Windows' ratio for the window until then. What it is
    never is a bare 1:1 guess: the rail is 30 CSS px, and on a display drawn at
    125% a rail sized in the wrong pixels is a sliver at the edge of the game.
    """
    scale = float(state.get("scale") or 0)
    if 0.5 < scale < 4:
        return scale
    return _window_scale(int(state.get("hwnd") or 0)) or 1.0


def _measure_scale(window, hwnd: int, state: dict) -> float:
    """The scale this window is drawn at, measured whenever it can be.

    Kept in the state only once the page has answered, because the overlay is
    built hidden and a page that has not loaded is not a page that says 1:1.
    Until then every size is worked out with Windows' own ratio for the window,
    so the first pass on screen is already the right size.
    """
    stored = float(state.get("scale") or 0)
    current = _window_scale(hwnd)
    settled = float(state.get("winScale") or 0)
    if not stored or (current and abs(current - settled) > 0.01):
        measured = _overlay_scale(window, hwnd)
        if measured:
            state["scale"] = measured
            if current:
                state["winScale"] = current
                if abs(measured - current) > 0.05:
                    # A page that ignores Windows scaling keeps its own ratio
                    # when the pointer crosses to another monitor.
                    state["pageScale"] = measured
                    state["pageQuirk"] = True
    return _scale_for(state)


def _pointer_scale(state: dict | None, monitor_scale: float) -> float:
    """Physical pixels per CSS pixel for the monitor under the pointer."""
    state = state or {}
    if state.get("pageQuirk"):
        page = float(state.get("pageScale") or 0)
        if 0.5 < page < 4:
            return page
    if 0.5 < monitor_scale < 4:
        return monitor_scale
    stored = float(state.get("scale") or 0)
    return stored if 0.5 < stored < 4 else 1.0


DWMWA_WINDOW_CORNER_PREFERENCE = 33
DWMWCP_DONOTROUND = 1
# A little rounder than the 8 Windows 11 rounds its own frames with: the rail
# is only 30 px wide, and at 8 its corner was a detail nobody could see. Parked,
# the radius is clamped to half the rail, so the rail reads as a rounded tab.
EFB_CORNER_CSS = 14


def _no_frame_rounding(hwnd: int) -> bool:
    """Tell Windows not to round this window: the region draws the shape.

    DWM rounds all four corners of a window and the bag has two. Its left edge
    stands on the screen's left side, where a round corner is a notch cut out of
    the bag rather than a corner of it, so the frame is left square and the
    window is cut to its own outline below instead.
    """
    if os.name != "nt" or not hwnd:
        return False
    try:
        value = ctypes.c_int(DWMWCP_DONOTROUND)
        result = _dwmapi().DwmSetWindowAttribute(
            wintypes.HWND(hwnd),
            ctypes.c_uint(DWMWA_WINDOW_CORNER_PREFERENCE),
            ctypes.byref(value),
            ctypes.sizeof(value),
        )
        return result == 0
    except Exception as exc:
        _log_error(exc)
        return False


def _corner_radius(scale: float) -> int:
    """The corner radius in window pixels, for this display's scale."""
    return max(1, int(round(EFB_CORNER_CSS * (float(scale or 1) or 1))))


def _corner_points(width: int, height: int, radius: int, bottom: bool) -> list[tuple[int, int]]:
    """The window's outline: square down the left, round down the right.

    `bottom` says whether the bottom-right corner is round as well - the parked
    rail shows one corner, the open sheet two. The left corners are always
    square: that edge stands on the screen's left side, and rounding it there
    takes a bite out of the bag instead of shaping it.
    """
    r = max(1, min(radius, width // 2, height // 2))
    steps = 6
    points = [(0, 0), (width - r, 0)]
    for step in range(1, steps + 1):
        angle = -math.pi / 2 + (math.pi / 2) * (step / steps)
        points.append(
            (
                width - r + int(round(r * math.cos(angle))),
                r + int(round(r * math.sin(angle))),
            )
        )
    if bottom:
        points.append((width, height - r))
        for step in range(1, steps + 1):
            angle = (math.pi / 2) * (step / steps)
            points.append(
                (
                    width - r + int(round(r * math.cos(angle))),
                    height - r + int(round(r * math.sin(angle))),
                )
            )
    points.append((width - r if bottom else width, height))
    points.append((0, height))
    return points


def _set_overlay_region(
    state: dict, open_now: bool, size: tuple[int, int] | None = None
) -> bool:
    """Cut the window down to what is showing: the whole sheet, or its rail.

    The overlay keeps one fixed rectangle for its whole life, so opening the bag
    cannot move it. What changes is this region: parked, the window is only as
    wide as the rail, and the rest of the rectangle does not exist as far as
    Windows is concerned - which is what keeps the game beside it clickable.
    """
    if os.name != "nt":
        return False
    hwnd = _overlay_handle(state)
    if not hwnd:
        return False
    # Windows rounds four corners or none, and the bag is round on its right
    # side only: the frame is left square and the cut below is its shape.
    _no_frame_rounding(hwnd)
    if state.get("manage"):
        # While the tablet is being placed there is nothing to reveal: the page
        # covers the whole window, and a window cut down to the tablet's outline
        # cannot be grabbed by the edges it is being resized with.
        try:
            user32 = ctypes.windll.user32
            user32.SetWindowRgn.argtypes = [
                wintypes.HWND,
                wintypes.HANDLE,
                wintypes.BOOL,
            ]
            user32.SetWindowRgn.restype = ctypes.c_int
            user32.SetWindowRgn(hwnd, None, True)
        except Exception as exc:
            _log_error(exc)
            return False
        return True
    scale = _scale_for(state)
    # The region is cut from the client area, not from the size the shell asked
    # for: the window and the page inside it are the same pixels, and asking
    # Windows is the one answer that cannot drift. A slide is the exception, and
    # the reason for the size argument: while the frames run the window is still
    # the rail, and a cut made for the rail would hide every frame until the
    # window had already grown.
    cut = size or _client_size(hwnd)
    width, height = cut if cut and cut[0] > 0 and cut[1] > 0 else _efb_window_px(scale)
    rail = max(1, int(round(EFB_EDGE_CSS * scale)))
    try:
        gdi32 = ctypes.windll.gdi32
        user32 = ctypes.windll.user32
        gdi32.CreatePolygonRgn.argtypes = [
            ctypes.POINTER(wintypes.POINT),
            ctypes.c_int,
            ctypes.c_int,
        ]
        gdi32.CreatePolygonRgn.restype = wintypes.HANDLE
        gdi32.DeleteObject.argtypes = [wintypes.HANDLE]
        gdi32.DeleteObject.restype = wintypes.BOOL
        user32.SetWindowRgn.argtypes = [wintypes.HWND, wintypes.HANDLE, wintypes.BOOL]
        user32.SetWindowRgn.restype = ctypes.c_int
        # The page is square and fills whatever window it is given, so the shape
        # cut here is the whole shape: what is outside it is the game.
        points = _corner_points(
            rail + 1 if not open_now else width + 1,
            height + 1,
            _corner_radius(scale),
            bottom=open_now,
        )
        array = (wintypes.POINT * len(points))(*[wintypes.POINT(x, y) for x, y in points])
        region = gdi32.CreatePolygonRgn(array, len(points), 1)
        if not region:
            return False
        if not user32.SetWindowRgn(hwnd, region, True):
            # A refused region is still ours to free; an accepted one is not.
            gdi32.DeleteObject(region)
            return False
        return True
    except Exception as exc:
        _log_error(exc)
        return False


def _window_region_size(hwnd: int) -> list[int] | None:
    """The window's clip region, as [width, height], for the smoke report.

    The rectangle of the overlay never changes, so the region is the only thing
    that says whether the bag is parked (the rail) or out (the whole sheet).
    Asking Windows beats asking the shell's own flags.
    """
    if os.name != "nt" or not hwnd:
        return None
    gdi32 = ctypes.windll.gdi32
    user32 = ctypes.windll.user32
    gdi32.CreateRectRgn.argtypes = [ctypes.c_int] * 4
    gdi32.CreateRectRgn.restype = wintypes.HANDLE
    gdi32.DeleteObject.argtypes = [wintypes.HANDLE]
    gdi32.DeleteObject.restype = wintypes.BOOL
    gdi32.GetRgnBox.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.RECT)]
    gdi32.GetRgnBox.restype = ctypes.c_int
    user32.GetWindowRgn.argtypes = [wintypes.HWND, wintypes.HANDLE]
    user32.GetWindowRgn.restype = ctypes.c_int
    region = gdi32.CreateRectRgn(0, 0, 0, 0)
    try:
        if user32.GetWindowRgn(hwnd, region) <= 0:
            return None
        box = wintypes.RECT()
        if not gdi32.GetRgnBox(region, ctypes.byref(box)):
            return None
        return [box.right - box.left, box.bottom - box.top]
    except Exception as exc:
        _log_error(exc)
        return None
    finally:
        gdi32.DeleteObject(region)


def _overlay_visible(state: dict) -> bool:
    """Is the tablet on screen, asked of Windows rather than of a flag.

    The shell cannot trust its own record here: pywebview shows a transparent
    window by itself as the page navigates (it cannot render otherwise), which
    happens at every launch. A window the shell never showed is still a window
    on the desktop, and it has to be taken away again.
    """
    if os.name != "nt":
        return bool(state.get("shown"))
    return _is_visible(int(state.get("hwnd") or 0))




def _release_minimum_size(window) -> bool:
    """Let the tablet window be as narrow as its edge actually is.

    WinForms refuses to size a form below its MinimumSize, and pywebview sets
    that to 200x100 - nearly twice the width of the parked tablet. The leftover
    strip draws nothing but is still a window: it lies over the game and takes
    the clicks meant for the cockpit beside it. The minimum belongs to the
    host, not to the page, so it is lifted once, on the form's own thread.
    """
    try:
        from System import Action
        from System.Drawing import Size

        done = threading.Event()

        def relax() -> None:
            try:
                window.native.MinimumSize = Size(1, 1)
            finally:
                done.set()

        window.native.BeginInvoke(Action(relax))
        done.wait(2)
        return True
    except Exception as exc:
        _log_error(exc)
        return False


def _place_overlay(window, state: dict, rect: tuple[int, int, int, int]) -> bool:
    """Size and place the tablet window, in the physical pixels Windows uses.

    pywebview's move() multiplies its arguments by the display scale, but the
    rectangle comes from GetWindowRect, which is already physical: on a 125%
    display that parks the tablet a quarter of a screen away from the corner of
    the game it belongs to. SetWindowPos takes the rectangle as it is.
    """
    x, y, width, height = (int(value) for value in rect)
    hwnd = int(state.get("hwnd") or 0)
    if os.name != "nt" or not hwnd:
        try:
            window.resize(width, height)
            window.move(x, y)
            return True
        except Exception as exc:
            _log_error(exc)
            return False
    return _window_call(
        lambda: ctypes.windll.user32.SetWindowPos(
            hwnd, 0, x, y, width, height, SWP_NOZORDER | SWP_NOACTIVATE
        )
    )


_WNDPROC = ctypes.WINFUNCTYPE(
    ctypes.c_ssize_t, wintypes.HWND, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t
)
# Subclassed windows, and the procedure each one had before. Kept for the life
# of the process: ctypes callbacks are collected like any object, and a window
# whose procedure has been collected cannot be told anything again.
# Subclassed windows, the procedure each one had before, and the styles it
# wore at the time: a frame that is taken away has to be given back exactly,
# which is what makes anchoring reversible.
_ANCHORED: dict[int, tuple[object, int, int, int]] = {}
# Every procedure this shell has put on a window, and the procedure it was
# chained to. An address in here is a window that is already being spoken for,
# and a chain that leads back into it is a message loop that cannot end: each
# hop is another Python frame, and Windows ends the app when the stack is gone.
_OUR_PROCS: dict[int, int] = {}


def _anchor_reply(message: int, command: int = 0) -> int | None:
    """What an anchored window answers, or None to pass the message on.

    A borderless window can still be moved by Windows itself - a caption drag,
    Alt+Space and Move, a snap layout - and being put back on the next pass is
    not the same as staying put: the pilot sees the tablet jump away and home.
    The hit test therefore answers "client", so a drag is a drag on the page,
    and the two commands that start a move or a resize are swallowed: the size
    of the tablet is the pilot's, but it is a size the page asks for through
    ``EfbBridge.resize``, not one Windows drags it into.
    """
    if message == WM_NCHITTEST:
        return HTCLIENT
    if message == WM_SYSCOMMAND and (command & 0xFFF0) in (SC_MOVE, SC_SIZE):
        return 0
    return None


def _deepest_child(hwnd: int) -> int:
    """The innermost child of a window: the surface WebView2 paints into.

    Chromium nests its widget a few levels down, and the focus belongs at the
    bottom of that stack: giving it to the host window leaves the page lit but
    deaf, which is a caret that blinks and takes no letters.
    """
    if os.name != "nt" or not hwnd:
        return 0
    try:
        user32 = ctypes.windll.user32
        user32.GetWindow.argtypes = [wintypes.HWND, ctypes.c_uint]
        user32.GetWindow.restype = wintypes.HWND
        child = user32.GetWindow(hwnd, 5)  # GW_CHILD
        deepest = 0
        while child:
            deepest = child
            child = user32.GetWindow(child, 5)
        return int(deepest or 0)
    except Exception as exc:
        _log_error(exc)
        return 0


def _anchor_window(hwnd: int, keep_taskbar: bool = False) -> bool:
    """Anchor a window, on the thread that owns its procedure.

    Subclassing and restyling another thread's window is not allowed: the
    window procedure runs on the owning thread anyway, so the whole job is
    handed to that thread instead of being posted at it from a tracker.
    """
    if os.name != "nt" or not hwnd:
        return False
    hwnd = int(hwnd)
    if hwnd in _ANCHORED:
        if _window_exists(hwnd):
            return True
        # Windows has recycled the handle: the record is about a window that is
        # gone, and anchoring a new window with it would point it at a
        # procedure that was already restored.
        _forget_anchor(hwnd)
    return _window_call(lambda: _anchor_window_here(hwnd, keep_taskbar))


def _proc_address(callback) -> int:
    """Where a window procedure this shell made lives, as Windows holds it."""
    try:
        return int(ctypes.cast(callback, ctypes.c_void_p).value or 0)
    except Exception:
        return 0


def _forget_anchor(hwnd: int) -> None:
    """Drop one window's record, and the note of the procedure made for it."""
    saved = _ANCHORED.pop(int(hwnd), None)
    if saved:
        _OUR_PROCS.pop(_proc_address(saved[0]), None)


_DEF_WINDOW_PROC_READY = False


def _default_proc(hwnd: int, message: int, wparam: int, lparam: int) -> int:
    """What Windows answers a message nobody here wants.

    A window procedure cannot run out of answers: ctypes reports whatever it
    raises as a failure of the call that sent the message, and a message loop
    that cannot be answered ends the shell. This is the answer of last resort.

    The prototype is declared here, and that is not housekeeping: wparam and
    lparam are pointer-sized, and without it ctypes hands them over as 32-bit
    integers. A message whose lparam is an address - the layout questions
    Windows asks every window, WM_NCCALCSIZE among them - then failed with
    ``argument 4: OverflowError``, the procedure answered zero instead, and a
    window told nothing about its own frame drew itself into the corner: the
    mush beside the game, three times a second in the log.
    """
    global _DEF_WINDOW_PROC_READY
    try:
        user32 = _user32()
        if not _DEF_WINDOW_PROC_READY:
            user32.DefWindowProcW.argtypes = [
                wintypes.HWND,
                ctypes.c_uint,
                ctypes.c_size_t,
                ctypes.c_ssize_t,
            ]
            user32.DefWindowProcW.restype = ctypes.c_ssize_t
            _DEF_WINDOW_PROC_READY = True
        return int(
            user32.DefWindowProcW(int(hwnd), int(message), int(wparam), int(lparam))
        )
    except Exception as exc:
        _log_error(exc)
        return 0


def _anchor_window_here(hwnd: int, keep_taskbar: bool = False) -> bool:
    """Anchor a window: no caption, no drag, no system move.

    ``keep_taskbar`` is for the flight bag's own window: the overlay over the
    game belongs to the game and must not appear in the taskbar or Alt-Tab, but
    the bag as a standalone app is a window the pilot opens and closes like any
    other - it needs a way back to it that is not a hidden edge.
    """
    if os.name != "nt" or not hwnd:
        return False
    hwnd = int(hwnd)
    if hwnd in _ANCHORED:
        return True
    user32 = ctypes.windll.user32
    get_long = getattr(user32, "GetWindowLongPtrW", user32.GetWindowLongW)
    set_long = getattr(user32, "SetWindowLongPtrW", user32.SetWindowLongW)
    get_long.restype = ctypes.c_ssize_t
    get_long.argtypes = [wintypes.HWND, ctypes.c_int]
    set_long.restype = ctypes.c_ssize_t
    set_long.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
    user32.CallWindowProcW.restype = ctypes.c_ssize_t
    user32.CallWindowProcW.argtypes = [
        ctypes.c_void_p,
        wintypes.HWND,
        ctypes.c_uint,
        ctypes.c_size_t,
        ctypes.c_ssize_t,
    ]
    # A record for a handle Windows has since recycled says nothing about the
    # window wearing that number now: the procedure it names belongs to a window
    # that is gone. A window whose procedure is not the one on record is a
    # window to anchor afresh, not one to trust.
    saved = _ANCHORED.get(hwnd)
    if saved is not None:
        try:
            if int(get_long(hwnd, GWLP_WNDPROC) or 0) != _proc_address(saved[0]):
                _forget_anchor(hwnd)
        except Exception as exc:
            _log_error(exc)
    try:
        style = get_long(hwnd, GWL_STYLE)
        set_long(hwnd, GWL_STYLE, style & ~(WS_CAPTION | WS_THICKFRAME))
        extended = get_long(hwnd, GWL_EXSTYLE)
        if keep_taskbar:
            wanted = (extended | WS_EX_APPWINDOW) & ~WS_EX_TOOLWINDOW
        else:
            wanted = (extended | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW
        # A click has to be able to give the bag the keyboard. With this style on
        # it, Windows activates nothing at all, so the caret blinks in the notes
        # and takes no letters. The window is still *shown* without activation,
        # which is what keeps it out of the game's way when it appears.
        wanted &= ~WS_EX_NOACTIVATE
        set_long(hwnd, GWL_EXSTYLE, wanted)
        if not keep_taskbar:
            # A button Explorer has already made is not removed by the style:
            # the tab itself has to go, and with it the flash the pilot could
            # click at forever without it ever clearing.
            _delete_taskbar_tab(hwnd)
            _stop_flashing(hwnd)
        previous = int(get_long(hwnd, GWLP_WNDPROC) or 0)
        # Windows can still be holding a procedure of ours on this window - a
        # record lost to a restore it refused, a window re-created under a
        # handle it had before - and chaining to it would point the window's
        # procedure at itself. The predecessor that procedure was chained to is
        # remembered, so it is recovered here instead of stacked on: a chain of
        # one is the only chain a message loop can walk.
        if previous in _OUR_PROCS:
            _log_note(
                f"anchor: hwnd={hwnd} already wore our procedure; "
                f"chained to {_OUR_PROCS[previous]:#x}"
            )
            previous = _OUR_PROCS[previous]

        # One pass of this procedure's own work per window at a time, on each
        # thread. A message can arrive while the procedure is already answering
        # one - a focus change inside SetForegroundWindow, a layout inside a
        # resize - and this procedure's own actions must not run twice.
        # The message itself still goes to the window's own procedure: WinForms
        # asks for WM_SIZE while it handles the move that resized it, and a
        # nested WM_SIZE answered by DefWindowProc is a layout that never ran -
        # which left the page inside the bag at the size it had before the
        # pilot resized it. Only this procedure's actions are skipped, never the
        # window's own handling.
        inside = threading.local()

        def window_proc(h, message, wparam, lparam):
            marks = getattr(inside, "windows", None)
            if marks is None:
                marks = inside.windows = set()
            mark = int(h)
            nested = mark in marks
            if not nested:
                marks.add(mark)
            try:
                code = int(message)
                if nested:
                    # Windows asked while this window's procedure was already
                    # answering a message. Skip this procedure's own actions, but
                    # still let the window's own procedure handle the message.
                    if previous in _OUR_PROCS:
                        return _default_proc(h, message, wparam, lparam)
                    try:
                        return user32.CallWindowProcW(
                            previous, h, message, wparam, lparam
                        )
                    except Exception as exc:
                        _log_error(exc)
                        return _default_proc(h, message, wparam, lparam)
                if code in (WM_LBUTTONDOWN, WM_LBUTTONDBLCLK):
                    # Passed on as well: this asks for the keyboard, it does not
                    # swallow the press that asked for it.
                    try:
                        user32.SetForegroundWindow(h)
                    except Exception as exc:
                        _log_error(exc)
                if code == WM_MOUSEACTIVATE:
                    # The bag is shown without activation so that appearing
                    # never costs the game its keyboard - but a press on the bag
                    # is the pilot picking it up, and picking it up means typing
                    # in it. Windows asks this question at exactly that moment,
                    # and a click that leaves the caret dead is the answer it
                    # got until now.
                    try:
                        user32.PostMessageW(h, WM_MERIDIAN_KEYBOARD, 0, 0)
                    except Exception as exc:
                        _log_error(exc)
                    return MA_ACTIVATE
                if code == WM_MERIDIAN_KEYBOARD:
                    # On the window's own thread, which is the only one allowed
                    # to move the focus, and after the activation has happened:
                    # posted rather than sent, so it lands behind it in the queue.
                    child = _deepest_child(h)
                    if child:
                        try:
                            user32.GetFocus.restype = wintypes.HWND
                            user32.SetFocus.argtypes = [wintypes.HWND]
                            user32.SetFocus.restype = wintypes.HWND
                            if int(user32.GetFocus() or 0) != child:
                                user32.SetFocus(child)
                        except Exception as exc:
                            _log_error(exc)
                    return 0
                reply = _anchor_reply(code, int(wparam))
                if reply is not None:
                    return reply
                if previous in _OUR_PROCS:
                    # The chain points back at us: passing the message down it
                    # is the same recursion by another name.
                    return _default_proc(h, message, wparam, lparam)
                try:
                    return user32.CallWindowProcW(previous, h, message, wparam, lparam)
                except Exception as exc:
                    _log_error(exc)
                    return _default_proc(h, message, wparam, lparam)
            except Exception as exc:
                # Nothing may escape a window procedure: ctypes turns it into a
                # failure of the call that sent the message, and a message loop
                # that cannot be answered ends the shell. The traceback is worth
                # more than the exception's name here - this procedure has no
                # console, and a silent but recurring failure is what took the
                # app down with nothing in the log to say where.
                _log_error(exc)
                _log_exception("anchor")
                return 0
            finally:
                if not nested:
                    marks.discard(mark)

        callback = _WNDPROC(window_proc)
        address = _proc_address(callback)
        set_long(hwnd, GWLP_WNDPROC, address)
        _ANCHORED[hwnd] = (callback, previous, int(style), int(extended))
        _OUR_PROCS[address] = previous
    except Exception as exc:
        _log_error(exc)
        return False
    return True


def _release_anchor(hwnd: int) -> bool:
    """Give an anchored window its frame back, on the window's thread.

    The styles and the procedure it had before belong to the owning thread;
    undocking from the dock tracker has to hand that work back to it.
    """
    if os.name != "nt" or not hwnd:
        return False
    return _window_call(lambda: _release_anchor_here(int(hwnd)))


def _release_anchor_here(hwnd: int) -> bool:
    """Give an anchored window its own frame back.

    Anchoring is how the deck stops being a window while it is docked: no
    caption, no edges, no taskbar button. Undocking has to undo all three, or
    the deck is left as a picture with nothing to grab - and the pilot would
    have no way to close the app but the task manager.
    """
    if os.name != "nt" or not hwnd:
        return False
    hwnd = int(hwnd)
    saved = _ANCHORED.get(hwnd)
    if not saved:
        return False
    callback, previous, style, extended = saved
    address = _proc_address(callback)
    user32 = ctypes.windll.user32
    get_long = getattr(user32, "GetWindowLongPtrW", user32.GetWindowLongW)
    set_long = getattr(user32, "SetWindowLongPtrW", user32.SetWindowLongW)
    get_long.restype = ctypes.c_ssize_t
    get_long.argtypes = [wintypes.HWND, ctypes.c_int]
    set_long.restype = ctypes.c_ssize_t
    set_long.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
    try:
        set_long(hwnd, GWL_STYLE, style)
        set_long(hwnd, GWL_EXSTYLE, extended)
        set_long(hwnd, GWLP_WNDPROC, previous)
        # Look at what the window wears now rather than at what was asked for.
        # Windows can refuse the write - a window re-created under the same
        # handle, a call made from the wrong thread - and a record dropped
        # anyway leaves a window wearing a procedure of ours that nothing knows
        # about: the next anchor chains that procedure to itself, and the first
        # message it passes on recurses until the stack is gone. The record
        # stays until the window gives the procedure back.
        if int(get_long(hwnd, GWLP_WNDPROC) or 0) == address:
            _log_note(f"anchor: hwnd={hwnd} kept its procedure; record kept")
            return False
        _forget_anchor(hwnd)
        user32.SetWindowPos(
            hwnd,
            0,
            0,
            0,
            0,
            0,
            SWP_NOMOVE
            | SWP_NOSIZE
            | SWP_NOZORDER
            | SWP_NOACTIVATE
            | SWP_FRAMECHANGED,
        )
        # Explorer only learns about the button from a show and a hide: the
        # started-from-the-game window has to come back to the taskbar.
        user32.ShowWindow(hwnd, SW_HIDE)
        user32.ShowWindow(hwnd, SW_SHOWNOACTIVATE)
        # And asked outright, because the button was deleted while the deck
        # was glued and Explorer does not always make a new one from the
        # style alone. A deck with no button is a deck nobody can find.
        _add_taskbar_tab(hwnd)
    except Exception as exc:
        _log_error(exc)
        return False
    return True








def _place_bag(window, state: dict, open_now: bool) -> bool:
    """Put the bag at its anchor: the tablet, or its rail.

    The anchor is the bottom left corner of the desktop work area until the
    pilot places the window somewhere else, and then it is the bottom and the
    pinned side of that placement. Opening the sheet widens it away from the
    pinned side instead of moving it.
    """
    hwnd = _overlay_handle(state)
    if os.name != "nt" or not hwnd:
        return False
    anchor = state.get("anchor")
    if not anchor:
        work = _work_area(hwnd)
        if not work:
            return False
        left, _top, _right, bottom = work
        anchor = (int(left), int(bottom))
        state["anchor"] = anchor
        state["anchorSide"] = "left"
    scale = _scale_for(state)
    width, height = _overlay_size(scale, open_now, _sheet_size(state))
    x_ref, bottom = anchor
    x = int(x_ref) - width if state.get("anchorSide") == "right" else int(x_ref)
    rect = (x, int(bottom) - height, width, height)
    wanted = (rect[0], rect[1], rect[0] + rect[2], rect[1] + rect[3])
    if rect == state.get("rect") and (not hwnd or _window_rect(hwnd) == wanted):
        return True
    state["rect"] = rect
    return _place_overlay(window, state, rect)


def _track_bag(window, state: dict, stop: threading.Event) -> None:
    """Keep Meridian 24's own window at its anchor and clipped to its shape.

    The bag is the tablet, not a window with a page in it: there is no title
    bar to drag, and the page's move and resize mode asks the host for each new
    rectangle. This thread takes the frame off, lets the window be narrower than
    the host's minimum, cuts it down to the rail and keeps it at its anchor.
    While the pilot is placing it, the tracker leaves the window alone; once the
    placement is done, the anchor is where they left it, not the old corner.
    """
    while not stop.is_set():
        try:
            hwnd = _overlay_handle(state)
            # The slide is the window being between two sizes on purpose, so the
            # pass that keeps it in its corner waits for the frames to finish.
            if hwnd and not state.get("sliding"):
                if not state.get("anchored"):
                    state["anchored"] = True
                    _anchor_window(hwnd, keep_taskbar=True)
                if not state.get("minChecked"):
                    # Once, as soon as the window exists: a rail 30 px wide is
                    # below what the host will let a form be.
                    state["minChecked"] = True
                    state["minReleased"] = _release_minimum_size(window)
                _measure_scale(window, hwnd, state)
                open_now = bool(state.get("open"))
                if state.get("manage"):
                    # The pilot is placing the window: frame() owns its
                    # rectangle, so the tracker leaves it where it is put.
                    pass
                elif _place_bag(window, state, open_now):
                    # The region is cut from the client area, so a tablet the
                    # pilot has just resized needs it cutting again - otherwise
                    # the new part of the sheet is not part of the window.
                    cut = (open_now, _client_size(hwnd))
                    if cut != state.get("regionFor") or _window_region_size(hwnd) is None:
                        if _set_overlay_region(state, open_now):
                            state["regionFor"] = cut
                    if not _overlay_visible(state):
                        # Only once it is in place and cut to the rail, so the
                        # sheet is never seen where the rail should be.
                        _show_overlay(window, state)
        except Exception as exc:
            _log_error(exc)
        time.sleep(0.3)






def _fit_to_work_area(hwnd: int) -> bool:
    """Keep a window that opened larger than the screen inside it.

    The deck is created at a comfortable desktop size in CSS pixels. On a
    scaled display that can be wider or taller than the work area, which opens
    the app with its edge - or its bottom - off the desktop. It is clamped once,
    at launch, and left alone afterwards: a window the pilot sizes is theirs.
    """
    work = _work_area(hwnd)
    rect = _window_rect(hwnd)
    if not work or not rect:
        return False
    x, y, width, height = _as_box(rect)
    margin = 24
    limit_w = max(320, (work[2] - work[0]) - margin * 2)
    limit_h = max(240, (work[3] - work[1]) - margin * 2)
    if (
        x >= work[0]
        and y >= work[1]
        and x + width <= work[2]
        and y + height <= work[3]
        and width <= limit_w
        and height <= limit_h
    ):
        return False
    width = min(width, limit_w)
    height = min(height, limit_h)
    left = work[0] + ((work[2] - work[0]) - width) // 2
    top = work[1] + ((work[3] - work[1]) - height) // 2
    return _place_window(hwnd, (left, top, width, height))


def _window_rect(hwnd: int) -> tuple[int, int, int, int] | None:
    """A window's screen rectangle as (left, top, right, bottom)."""
    if os.name != "nt" or not hwnd:
        return None
    rect = wintypes.RECT()
    try:
        if not ctypes.windll.user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            return None
    except Exception as exc:
        _log_error(exc)
        return None
    return (rect.left, rect.top, rect.right, rect.bottom)


class _MonitorInfo(ctypes.Structure):
    """What Windows reports about a monitor: its box and the work area in it."""

    _fields_ = [
        ("cbSize", wintypes.DWORD),
        ("rcMonitor", wintypes.RECT),
        ("rcWork", wintypes.RECT),
        ("dwFlags", wintypes.DWORD),
    ]


def _monitor_from_point(x: int, y: int) -> int:
    """The monitor nearest a point, with the handle kept whole on 64-bit."""
    if os.name != "nt":
        return 0
    try:
        user32 = ctypes.windll.user32
        user32.MonitorFromPoint.argtypes = [wintypes.POINT, wintypes.DWORD]
        user32.MonitorFromPoint.restype = wintypes.HANDLE
        return int(user32.MonitorFromPoint(wintypes.POINT(int(x), int(y)), 2) or 0)
    except Exception as exc:
        _log_error(exc)
        return 0


def _monitor_work(monitor: int) -> tuple[int, int, int, int] | None:
    """The work rectangle of a monitor handle, in physical pixels."""
    if not monitor:
        return None
    try:
        user32 = ctypes.windll.user32
        user32.GetMonitorInfoW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
        user32.GetMonitorInfoW.restype = wintypes.BOOL
        info = _MonitorInfo()
        info.cbSize = ctypes.sizeof(_MonitorInfo)
        if not user32.GetMonitorInfoW(monitor, ctypes.byref(info)):
            return None
    except Exception as exc:
        _log_error(exc)
        return None
    work = info.rcWork
    return (work.left, work.top, work.right, work.bottom)


def _work_area(hwnd: int) -> tuple[int, int, int, int] | None:
    """The desktop rectangle left for windows on a window's monitor.

    The work area, not the monitor: the taskbar is not somewhere a cockpit can
    be drawn, so the deck and the game both stop above it.
    """
    if os.name != "nt":
        return None
    monitor = 0
    if hwnd:
        try:
            user32 = ctypes.windll.user32
            user32.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
            user32.MonitorFromWindow.restype = wintypes.HANDLE
            monitor = int(user32.MonitorFromWindow(wintypes.HWND(hwnd), 2) or 0)
        except Exception as exc:
            _log_error(exc)
    if not monitor:
        monitor = _monitor_from_point(0, 0)
    return _monitor_work(monitor)


def _work_area_at_point(x: int, y: int) -> tuple[int, int, int, int] | None:
    """The work area of the monitor nearest a point, in physical pixels.

    Windows arranges monitors in one virtual desktop whose coordinates can be
    negative, so a window dragged to a monitor above or to the left of the
    primary one has negative coordinates. Asking Windows for the monitor at the
    window's centre is what makes snapping land on that monitor's corners.
    """
    if os.name != "nt":
        return None
    return _monitor_work(_monitor_from_point(x, y))


def _as_box(rect) -> list[int]:
    """Windows gives a rectangle as two corners; placing one wants x, y, w, h."""
    left, top, right, bottom = (int(value) for value in rect)
    return [left, top, right - left, bottom - top]


def _to_corners(box) -> tuple[int, int, int, int]:
    x, y, width, height = (int(value) for value in box)
    return (x, y, x + width, y + height)


def _restore_rect(rect, work):
    """A remembered box, nudged and trimmed so it lands on the screen again.

    Undocking gives a window back the shape it had, but the desktop may have
    changed underneath it - a monitor unplugged, the taskbar moved - and a
    window restored to where nothing is any more is a window lost. The size is
    trimmed to the work area and the place pulled inside it.
    """
    if not rect or not work:
        return None
    x, y, width, height = (int(value) for value in rect)
    left, top, right, bottom = (int(value) for value in work)
    width = max(240, min(width, right - left))
    height = max(200, min(height, bottom - top))
    x = min(max(x, left), right - width)
    y = min(max(y, top), bottom - height)
    return (x, y, width, height)


def _place_window(hwnd: int, rect: tuple[int, int, int, int]) -> bool:
    """Move and resize a window without taking the keyboard away from it."""
    if os.name != "nt" or not hwnd or not rect:
        return False
    x, y, width, height = (int(value) for value in rect)
    try:
        return bool(
            ctypes.windll.user32.SetWindowPos(
                hwnd, 0, x, y, width, height, SWP_NOZORDER | SWP_NOACTIVATE
            )
        )
    except Exception as exc:
        _log_error(exc)
        return False


def _client_insets(hwnd: int) -> tuple[int, int, int, int] | None:
    """How far a window's client area sits inside its window rectangle.

    (left, top, right, bottom) in physical pixels: the caption above, the
    resize border around it. A window with no frame answers zeros, which is
    exactly what the deck is while it is glued to the game.
    """
    if os.name != "nt" or not hwnd:
        return None
    user32 = ctypes.windll.user32
    try:
        outer = wintypes.RECT()
        if not user32.GetWindowRect(hwnd, ctypes.byref(outer)):
            return None
        client = wintypes.RECT()
        if not user32.GetClientRect(hwnd, ctypes.byref(client)):
            return None
        origin = wintypes.POINT(0, 0)
        if not user32.ClientToScreen(hwnd, ctypes.byref(origin)):
            return None
    except Exception as exc:
        _log_error(exc)
        return None
    width = client.right - client.left
    height = client.bottom - client.top
    return (
        origin.x - outer.left,
        origin.y - outer.top,
        outer.right - (origin.x + width),
        outer.bottom - (origin.y + height),
    )


def _client_box(hwnd: int) -> tuple[int, int, int, int] | None:
    """The area of a window a pilot actually sees, as x, y, width, height."""
    insets = _client_insets(hwnd)
    rect = _window_rect(hwnd)
    if not insets or not rect:
        return None
    left, top, right, bottom = (int(value) for value in rect)
    inset_left, inset_top, inset_right, inset_bottom = insets
    width = (right - left) - inset_left - inset_right
    height = (bottom - top) - inset_top - inset_bottom
    if width <= 0 or height <= 0:
        return None
    return (left + inset_left, top + inset_top, width, height)








def _is_zoomed(hwnd: int) -> bool:
    if os.name != "nt" or not hwnd:
        return False
    try:
        return bool(ctypes.windll.user32.IsZoomed(hwnd))
    except Exception:
        return False


def _show_state(hwnd: int, command: int) -> None:
    """Restore or maximise a window. Used only for the two states a dock cannot
    move: a maximised window ignores SetWindowPos, so it is unmaximised first."""
    if os.name != "nt" or not hwnd:
        return
    try:
        ctypes.windll.user32.ShowWindow(hwnd, command)
    except Exception as exc:
        _log_error(exc)




_DPI_AWARE = {"done": False}


def _enable_dpi_awareness() -> None:
    """Let this process see every monitor in its own physical pixels.

    A DPI-unaware process is shown a scaled, virtual desktop: points on a
    150% monitor come back in the primary monitor's pixels, so a pointer and a
    work area from two differently scaled monitors cannot be compared. Per
    monitor awareness makes GetCursorPos, the monitor work areas and
    GetDpiForMonitor share one physical grid.
    """
    if os.name != "nt" or _DPI_AWARE["done"]:
        return
    _DPI_AWARE["done"] = True
    try:
        set_context = getattr(ctypes.windll.user32, "SetProcessDpiAwarenessContext", None)
        if set_context is not None:
            set_context.argtypes = [ctypes.c_void_p]
            set_context.restype = wintypes.BOOL
            if set_context(ctypes.c_void_p(-4)):  # PER_MONITOR_AWARE_V2
                return
    except Exception as exc:
        _log_error(exc)
    try:
        shcore = ctypes.windll.shcore
        if hasattr(shcore, "SetProcessDpiAwareness"):
            shcore.SetProcessDpiAwareness.argtypes = [ctypes.c_int]
            shcore.SetProcessDpiAwareness.restype = ctypes.c_long
            if shcore.SetProcessDpiAwareness(2) == 0:  # PER_MONITOR_DPI_AWARE
                return
    except Exception as exc:
        _log_error(exc)
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception as exc:
        _log_error(exc)


def _cursor_pos() -> tuple[int, int] | None:
    """The mouse pointer in the physical pixels of the virtual desktop."""
    if os.name != "nt":
        return None
    try:
        point = wintypes.POINT()
        user32 = ctypes.windll.user32
        user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
        user32.GetCursorPos.restype = wintypes.BOOL
        if user32.GetCursorPos(ctypes.byref(point)):
            return (int(point.x), int(point.y))
    except Exception as exc:
        _log_error(exc)
    return None


def _monitor_scale_at_point(x: int, y: int) -> float:
    """Physical pixels per CSS pixel for the monitor nearest a point.

    The scale belongs to the monitor, not to the window: a window carried from
    a 100% display to a 150% display must change its physical size and keep its
    CSS size. GetDpiForMonitor answers for the monitor under a point even
    before the window has been placed there.
    """
    if os.name != "nt":
        return 0.0
    monitor = _monitor_from_point(x, y)
    if not monitor:
        return 0.0
    try:
        shcore = ctypes.windll.shcore
        shcore.GetDpiForMonitor.argtypes = [
            wintypes.HANDLE,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_uint),
            ctypes.POINTER(ctypes.c_uint),
        ]
        shcore.GetDpiForMonitor.restype = ctypes.c_long
        dpi_x = ctypes.c_uint()
        dpi_y = ctypes.c_uint()
        if shcore.GetDpiForMonitor(
            monitor, 0, ctypes.byref(dpi_x), ctypes.byref(dpi_y)
        ) == 0:
            dpi = int(dpi_x.value or dpi_y.value)
            if dpi:
                scale = dpi / 96.0
                return scale if 0.5 < scale < 4 else 0.0
    except Exception:
        pass
    return 0.0


def _window_scale(hwnd: int) -> float:
    """Physical pixels per CSS pixel, as Windows draws this window.

    ``GetDpiForWindow`` is the monitor's effective DPI for the window, and the
    ratio the window's physical rectangle and the page's CSS pixels are related
    by. It answers 0 on a build without it (before Windows 10 1607) or for a
    handle that is not a window yet, which the caller reads as "not known".
    """
    if os.name != "nt" or not hwnd:
        return 0.0
    try:
        user32 = ctypes.windll.user32
        get_dpi = getattr(user32, "GetDpiForWindow", None)
        if get_dpi is None:
            return 0.0
        get_dpi.argtypes = [wintypes.HWND]
        get_dpi.restype = ctypes.c_uint
        dpi = int(get_dpi(wintypes.HWND(hwnd)) or 0)
    except Exception:
        return 0.0
    if not dpi:
        return 0.0
    scale = dpi / 96.0
    return scale if 0.5 < scale < 4 else 0.0


def _display_scale(window, state: dict, work=None) -> float:
    """The scale the dock sizes its panels with.

    Windows places windows in physical pixels; the dock's minimums are written
    in the CSS pixels the page is laid out in. The monitor under the game is
    the answer while it is known, then the deck's own window, and the page is
    asked once before a window exists.
    """
    if work:
        measured = _monitor_scale_at_point(
            (int(work[0]) + int(work[2])) // 2,
            (int(work[1]) + int(work[3])) // 2,
        )
        if measured:
            state["scale"] = measured
            return measured
    hwnd = int(state.get("hwnd") or 0)
    measured = _window_scale(hwnd)
    if measured:
        state["scale"] = measured
        return measured
    if not hwnd and not state.get("scaleAsked"):
        state["scaleAsked"] = True
        try:
            value = float(window.evaluate_js("window.devicePixelRatio") or 0)
        except Exception:
            value = 0.0
        if 0.5 < value < 4:
            state["scale"] = value
            return value
    scale = float(state.get("scale") or 0)
    return scale if 0.5 < scale < 4 else 1.0




def _title_window(name: str) -> int:
    """The handle of a window this process owns, found by its title."""
    if os.name != "nt" or not name:
        return 0
    try:
        hwnd = int(ctypes.windll.user32.FindWindowW(None, name) or 0)
    except Exception as exc:
        _log_error(exc)
        return 0
    # Named, and ours: another Meridian 24 window may be up, and a
    # handle to that one would have this process moving somebody else's deck.
    return hwnd if hwnd and _window_pid(hwnd) == os.getpid() else 0


def _any_title_window(name: str) -> int:
    """The handle of a window by its title, whoever owns it.

    The flight bag is a process of its own, so the deck cannot find its window
    with `_title_window`: that one answers only for this process's windows, and
    asked about the bag it said "no" for ever. The wait in `_offer_evidence` is
    meant to give the bag its moment before the deck takes the question, and
    with an answer that never came it ran to its full fifteen seconds on the
    thread that has not opened the deck yet - a launch with no window at all,
    the bag on the desktop and the deck arriving fifteen seconds later.
    """
    if os.name != "nt" or not name:
        return 0
    try:
        return int(ctypes.windll.user32.FindWindowW(None, name) or 0)
    except Exception as exc:
        _log_error(exc)
        return 0


















def _shut_down_overlay(overlay, stops=()) -> None:
    """Close the flight bag when the deck closes.

    pywebview keeps its loop running until every window is destroyed. The
    overlay spends its life hidden, so leaving it behind meant the X closed the
    deck but the process ran on with nothing to show - and, with it, the
    single-instance name and the server. Closing the deck ends the whole app.
    """
    try:
        with SERVER_LOG.open("a", encoding="utf-8") as handle:
            handle.write(
                f"{time.strftime('%Y-%m-%d %H:%M:%S')} [shell] deck closed; flight bag closed\n"
            )
    except OSError:
        pass
    for stop in stops:
        try:
            stop.set()
        except Exception as exc:
            _log_error(exc)
    if overlay is None:
        # A deck opened with the game closed never built one.
        return
    try:
        overlay.destroy()
    except Exception as exc:
        # A smoke run has already closed it; asking twice is harmless.
        _log_error(exc)


def _close_windows() -> int:
    """Ask our window to close, the way its title bar's X does."""
    if os.name != "nt":
        return 0
    user32 = ctypes.windll.user32
    titles = {EFB_TITLE}
    found: list[int] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _):
        length = user32.GetWindowTextLengthW(hwnd)
        if length:
            buffer = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buffer, length + 1)
            if buffer.value in titles:
                found.append(hwnd)
        return True

    user32.EnumWindows(visit, 0)
    for hwnd in found:
        user32.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE
    return len(found)


def _port_owner(port: int = PORT) -> int:
    """The process listening on the port, read from netstat rather than hooked."""
    try:
        # Bytes, not text: netstat prints the table in the console's own code
        # page, which is not UTF-8 on a localised Windows and would raise
        # mid-decode there.
        listing = subprocess.run(
            ["netstat", "-ano", "-p", "TCP"], capture_output=True, timeout=10
        ).stdout.decode("utf-8", errors="replace")
    except (OSError, subprocess.SubprocessError):
        return 0
    for line in listing.splitlines():
        fields = line.split()
        if len(fields) < 5 or fields[0].upper() != "TCP" or fields[3].upper() != "LISTENING":
            continue
        if fields[1].rsplit(":", 1)[-1] == str(port):
            try:
                return int(fields[4])
            except ValueError:
                return 0
    return 0


def _free_the_port(wait: float = 5.0) -> bool:
    """Wait for the engine to go, then end whatever still holds the port.

    A window that closes takes its own server child with it, but a server it
    joined - one left by an earlier window that is already gone - has
    no reason to know the window has left. The owner of the port is the engine
    itself, so it is ended by pid rather than by name. Answers True when the
    port is free at the end.
    """
    deadline = time.time() + wait
    while time.time() < deadline and _healthy(0.3):
        time.sleep(0.15)
    if _healthy(0.3):
        owner = _port_owner()
        if owner and owner != os.getpid():
            _end_process(owner)
            deadline = time.time() + 3
            while time.time() < deadline and _healthy(0.3):
                time.sleep(0.15)
    return not _healthy(0.3)


def _stop() -> int:
    """--stop: close the window, and free the port if a server outlived it.

    Stopping is the other half of the bag's entry point. It closes the window
    the way its own X does, waits for the shell to take its server child with
    it, and only then, if something is still holding the port, ends that one
    process.
    """
    closed = _close_windows()
    # A window that closed but did not take its process with it is still
    # running, and without this it stays behind holding the instance name.
    stale = _instance_pid()
    if stale and stale != os.getpid() and _is_our_shell(stale):
        _end_process(stale)
        if _instance_pid() == stale:
            try:
                EFB_INSTANCE_FILE.unlink()
            except OSError:
                pass
    quiet = _free_the_port()
    print(
        "[stop] "
        + ("closed the window; " if closed else "no window to close; ")
        + (f"port {PORT} free" if quiet else f"port {PORT} is still in use")
    )
    return 0 if quiet else 1


def _shut_down_engine(started, log) -> None:
    """Close the engine when the bag closes, whoever started it.

    The bag is the way in while it is open, so the engine is part of it:
    closing the window - the X, Alt+F4, anything that ends the webview loop -
    ends the server with it and frees the port. Until now only a server this
    shell had started was taken away; one that an earlier window had started
    stayed behind, listening on 8425 with no window on
    screen, and the next launch quietly joined a process nobody could see.
    """
    if started is not None:
        try:
            started.terminate()
            try:
                started.wait(timeout=5)
            except subprocess.TimeoutExpired:
                started.kill()
        except Exception as exc:
            _log_error(exc)
    if log is not None:
        try:
            log.close()
        except Exception as exc:
            _log_error(exc)
    quiet = _free_the_port()
    _log_note(f"engine stopped; port {PORT} " + ("free" if quiet else "is still in use"))

def _focus_existing(title: str) -> None:
    """Bring the window of an earlier launch forward instead of stacking."""
    user32 = ctypes.windll.user32
    hwnd = user32.FindWindowW(None, title)
    if hwnd:
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        user32.SetForegroundWindow(hwnd)


def _instance_pid() -> int:
    """The pid the last shell wrote down, or 0 when there is none."""
    try:
        return int(EFB_INSTANCE_FILE.read_text(encoding="utf-8").strip() or 0)
    except (OSError, ValueError):
        return 0


def _remember_instance() -> None:
    try:
        EFB_INSTANCE_FILE.parent.mkdir(parents=True, exist_ok=True)
        EFB_INSTANCE_FILE.write_text(str(os.getpid()), encoding="utf-8")
    except OSError as exc:
        _log_error(exc)


def _forget_instance() -> None:
    """Remove our own note, never one a newer launch has already replaced."""
    if _instance_pid() != os.getpid():
        return
    try:
        EFB_INSTANCE_FILE.unlink()
    except OSError:
        pass


def _process_image(pid: int) -> str:
    """The executable behind a pid (``pythonw.exe``), or "" when it is gone.

    Only used to be sure a pid taken from our own note still belongs to a
    Python process before anything is done to it.
    """
    if os.name != "nt" or pid <= 0:
        return ""
    kernel32 = ctypes.windll.kernel32
    query_limited = 0x1000
    handle = kernel32.OpenProcess(query_limited, False, pid)
    if not handle:
        return ""
    try:
        size = wintypes.DWORD(1024)
        buffer = ctypes.create_unicode_buffer(size.value)
        if not kernel32.QueryFullProcessImageNameW(
            handle, 0, buffer, ctypes.byref(size)
        ):
            return ""
        return os.path.basename(buffer.value)
    finally:
        kernel32.CloseHandle(handle)


def _is_our_shell(pid: int) -> bool:
    image = _process_image(pid).lower()
    if image.startswith("python"):
        return True
    return bool(paths.FROZEN and image == os.path.basename(sys.executable).lower())


def _end_process(pid: int) -> None:
    """End one of our own processes; the pid is checked before we get here."""
    try:
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/F"],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        _log_error(exc)
    deadline = time.time() + 3
    while time.time() < deadline and _process_image(pid):
        time.sleep(0.1)


def _claim_instance() -> bool:
    """False only when a Meridian 24 window is already open.

    The name is held while the app runs, but holding it is not proof of a
    window: a window that closed without ending its process kept the name,
    showed nothing and could not be focused, and every later launch gave up on
    it - the app simply did not start again. A shell recorded in the note with
    no window is therefore ended and replaced, so opening the bag always opens
    a window.
    """
    if os.name != "nt":
        return True
    kernel32 = ctypes.windll.kernel32
    kernel32.CreateMutexW(None, False, EFB_MUTEX_NAME)
    if kernel32.GetLastError() != ERROR_ALREADY_EXISTS:
        _remember_instance()
        return True
    if ctypes.windll.user32.FindWindowW(None, EFB_TITLE):
        _focus_existing(EFB_TITLE)
        return False
    stale = _instance_pid()
    if stale and _is_our_shell(stale):
        _end_process(stale)
    # Our own handle keeps the name alive from here, so the next launch sees an
    # open window rather than a leftover, and the note names this process.
    _remember_instance()
    return True


def _system_prefers_dark() -> bool:
    """True when the Windows theme is dark; light is the default."""
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        ) as key:
            value, _kind = winreg.QueryValueEx(key, "AppsUseLightTheme")
        return not bool(value)
    except Exception:
        return False


def _app_icon_path() -> Path:
    """The app icon that matches the Windows theme, with the old one as fallback."""
    name = "meridian_ico_dark.ico" if _system_prefers_dark() else "meridian_ico_white.ico"
    chosen = ROOT / "assets" / "brand" / name
    if chosen.exists():
        return chosen
    return ROOT / "ui" / "static" / "meridian24.ico"


def _name_this_app() -> None:
    """Give the process its own taskbar identity.

    Without an app id Windows groups the window under python.exe and draws
    Python's icon on the taskbar, whatever icon the form carries.
    """
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(
            ctypes.c_wchar_p("Meridian24.FlightBag")
        )
    except Exception as exc:
        _log_error(exc)


def _apply_icon(window, state: dict) -> None:
    """Give the window and its taskbar entry the app icon.

    pywebview only takes an icon path on GTK/QT, so on Windows the WinForms
    form gets it directly, on the UI thread, once the window exists. The icon
    follows the Windows theme: the dark icon for a dark theme, the white one
    for a light theme. The bag is shown through the tracker's own ShowWindow,
    so pywebview's shown event never fires: wait for the native form and the
    window handle instead.
    """
    icon_path = _app_icon_path()
    if not icon_path.exists():
        return
    deadline = time.time() + 20
    while time.time() < deadline:
        native = getattr(window, "native", None)
        hwnd = int(state.get("hwnd") or 0)
        if native is not None and hwnd:
            break
        time.sleep(0.05)
    native = getattr(window, "native", None)
    if native is None:
        return
    hwnd = int(state.get("hwnd") or 0)
    try:
        from System import Action, IntPtr
        from System.Drawing import Icon

        icon = Icon(str(icon_path))

        def apply() -> None:
            native.Icon = icon
            if hwnd:
                handle = icon.Handle.ToInt64()
                user32 = ctypes.windll.user32
                user32.SendMessageW(
                    wintypes.HWND(hwnd), 0x0080, wintypes.WPARAM(0), wintypes.LPARAM(handle)
                )
                user32.SendMessageW(
                    wintypes.HWND(hwnd), 0x0080, wintypes.WPARAM(1), wintypes.LPARAM(handle)
                )

        native.BeginInvoke(Action(apply))
    except Exception as exc:
        _log_error(exc)




def _ensure_server() -> tuple[subprocess.Popen | None, object | None]:
    """The engine, running.

    Returns ``(None, None)`` when one is already answering - a previous window,
    a --server run, or the other shell - and the child process and its log when
    this process had to start it. The caller owns that child: it is ended when
    the window closes. A failure is raised as the message a pilot can act on,
    because both shells report it the same way.
    """
    if _healthy():
        return None, None
    try:
        started, log = _start_server()
    except Exception as exc:
        _log_error(exc)
        raise RuntimeError(f"Meridian 24 could not start its server.\n\n{exc}") from exc

    deadline = time.time() + 40
    while time.time() < deadline and not _healthy():
        time.sleep(0.25)
    if not _healthy():
        if started:
            started.terminate()
        if log:
            log.close()
        raise RuntimeError(
            "Meridian 24 did not start.\n\n"
            f"The reason is at the end of:\n{SERVER_LOG}"
        )
    return started, log


# ------------------------------------------------------------- the machine --
# What this app is willing to take from the game.
#
# The deck and the flight bag are secondary. A window drawing an instrument panel
# must never win the scheduler against the simulator it is flying in, so both
# shells drop to below normal: Windows then gives them the time nobody else
# wants, and Roblox keeps the frames. The webview is a child process and inherits
# the class when it is created, which is why this has to run before any window
# opens - at import, where both entry points have already come through.
BELOW_NORMAL_PRIORITY_CLASS = 0x00004000


def _yield_to_the_game() -> None:
    """Run below normal, so a game in front of the deck keeps the CPU.

    The handles are 64-bit on a 64-bit process and ctypes truncates anything it
    is not told the width of, so an unprototyped SetPriorityClass is handed half
    a handle, refuses, and returns zero without raising: a silent no-op that
    looks exactly like a working call. Hence the argtypes.
    """
    if os.name != "nt":
        return
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.SetPriorityClass.restype = wintypes.BOOL
        kernel32.SetPriorityClass(
            kernel32.GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS
        )
    except Exception:
        # A priority is a courtesy: the app flies either way.
        pass


# --------------------------------------------------------- the webview's own --
# WebView2 raises its browser process to above normal the moment it starts, and
# inherits nothing from us after that. That process is the one drawing the deck
# over the game, so the class has to be put back on it - and on the renderers and
# the GPU process under it - once they exist. Nothing here is on a hot path: one
# pass four seconds in, then a few slower ones to catch the processes that spawn
# late, and then the thread ends.
TH32CS_SNAPPROCESS = 0x00000002
PROCESS_SET_INFORMATION = 0x0200
QUIET_DELAY_S = 4.0
QUIET_PASSES = 5
QUIET_GAP_S = 2.0


class _PROCESSENTRY32(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", ctypes.c_wchar * 260),
    ]


def _descendants(pid: int) -> list[int]:
    """Every live process whose parent chain ends at `pid`."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32)]
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == -1:
        return []
    rows: list[tuple[int, int]] = []
    entry = _PROCESSENTRY32()
    entry.dwSize = ctypes.sizeof(_PROCESSENTRY32)
    try:
        more = kernel32.Process32FirstW(snap, ctypes.byref(entry))
        while more:
            rows.append((entry.th32ProcessID, entry.th32ParentProcessID))
            more = kernel32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snap)
    children: dict[int, list[int]] = {}
    for child, parent in rows:
        children.setdefault(parent, []).append(child)
    found: list[int] = []
    stack = [pid]
    while stack:
        for child in children.get(stack.pop(), []):
            found.append(child)
            stack.append(child)
    return found


def _below_normal(pid: int) -> None:
    """Drop one process a class, if it can be opened."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.SetPriorityClass.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.OpenProcess(PROCESS_SET_INFORMATION, False, pid)
    if not handle:
        return
    try:
        kernel32.SetPriorityClass(handle, BELOW_NORMAL_PRIORITY_CLASS)
    finally:
        kernel32.CloseHandle(handle)


def _quiet_the_children(delay: float = QUIET_DELAY_S, passes: int = QUIET_PASSES) -> None:
    """Walk this process's tree and put every part of it below normal."""
    if os.name != "nt":
        return
    time.sleep(delay)
    me = os.getpid()
    for _ in range(passes):
        try:
            for pid in _descendants(me):
                _below_normal(pid)
        except Exception:
            return
        time.sleep(QUIET_GAP_S)


_yield_to_the_game()
if os.name == "nt":
    threading.Thread(target=_quiet_the_children, name="meridian-priority", daemon=True).start()


def efb_main(argv: list[str] | None = None) -> int:
    """Meridian 24: the flight bag in a window of its own.

    The deck is the aircraft; this is the bag. It opens as the tablet's own rail
    in the bottom left of the desktop, with no title bar and no frame - click the
    rail and the sheet comes out, click it again and it goes away - and it does
    not care whether the game is running, which is what makes it useful for
    planning, for the log, and for working on the bag without a cockpit in the
    way.

    It uses the same engine as the deck: an already-running one is joined, and
    one this window starts is taken away again when the window closes. Its
    webview profile is its own, so the two shells never fight over the same
    session folder and either one can be opened first.
    """
    args = list(sys.argv[1:] if argv is None else argv)
    if "--help" in args or "-h" in args:
        print(EFB_USAGE)
        return 0
    if "--stop" in args:
        # Closing the bag is half the job: a server this window joined, or
        # one left behind by an earlier window, keeps 8425 after the window
        # is gone, and the next launch quietly joins a process nobody can
        # see.
        return _stop()
    if not _claim_instance():
        return 0
    _enable_dpi_awareness()
    _name_this_app()

    try:
        import webview
    except ImportError:
        _message(
            "Meridian 24 needs the pywebview package for its window.\n\n"
            "In this folder, run:\n    pip install -r requirements.txt"
        )
        return 1

    try:
        started, log = _ensure_server()
    except RuntimeError as exc:
        _message(str(exc))
        return 1
    try:
        EFB_STORAGE.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        _log_error(exc)
    _release_stale_webview(EFB_STORAGE)

    # The bag's own window state: parked or out, and where its corner is. The
    # page asks for the two through EfbBridge; the tracker makes them true.
    bag_state: dict = {
        "open": False,
        "hwnd": 0,
        "rect": None,
        "anchor": None,
        "size": _recall_size(),
        "title": EFB_TITLE,
    }
    bag_offer = EvidenceOffer()
    window = webview.create_window(
        EFB_TITLE,
        EFB_URL,
        width=EFB_APP_SIZE[0],
        height=EFB_APP_SIZE[1],
        # The bag is the tablet, so the window is the tablet: no title bar, no
        # frame, nothing behind it that is not the sheet or its rail. It is
        # shown by the tracker once it has been cut down and parked, so the
        # sheet is never seen where the rail should be.
        frameless=True,
        transparent=False,
        background_color="#0a0a0c",
        on_top=True,
        resizable=False,
        hidden=True,
        focus=False,
        text_select=False,
        zoomable=False,
        js_api=EfbBridge(bag_state, bag_offer),
        easy_drag=False,
    )
    threading.Thread(target=_apply_icon, args=(window, bag_state), daemon=True).start()
    stop_bag = threading.Event()
    threading.Thread(
        target=_track_bag,
        args=(window, bag_state, stop_bag),
        daemon=True,
    ).start()
    # The bag offers the same clip the deck does, but only with no deck running:
    # the deck's window is the one the pilot is looking at, and a question from a
    # rail in the corner is a question they are looking somewhere else for.
    evidence = _offer_evidence(stop_bag, EFB_TITLE, bag_offer)

    try:
        _allow_sound_without_a_click()
        webview.start(
            gui="edgechromium",
            debug=False,
            private_mode=False,
            storage_path=str(EFB_STORAGE),
        )
    except Exception as exc:
        _log_error(exc)
        _message(
            "Meridian 24 could not open its window.\n\n"
            f"{type(exc).__name__}: {exc}\n\n"
            "The Microsoft Edge WebView2 runtime is required."
        )
        return 1
    finally:
        stop_bag.set()
        if evidence is not None:
            _evidence_call("DELETE")
        _forget_instance()
        # The engine goes with the bag, including one this window joined: a
        # bag closed on a server it did not start used to leave that server
        # holding the port for good.
        _shut_down_engine(started, log)
    return 0
