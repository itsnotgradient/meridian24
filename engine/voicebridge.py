"""Meridian 24 voice bridge, ported from the 24Scope Bridge (Rust).

A small loopback HTTP service and Discord IPC client. It signs in with the
pilot's own Discord application and switches voice channels by frequency. It
has no fixed port: it binds a random free loopback port and writes that port to
``port.json`` in the bridge data folder, so the app can find it without taking
another app's port (57330).

The token and its refresh token stay in this machine's app-data folder, in
``token-voice.json`` beside the credentials. They are sent only to Discord's
own token endpoint over HTTPS, never to this app's server or any log, and are
never returned by the bridge's HTTP API. A refreshed token replaces the stored
one, so the pilot does not sign in again every week.
"""

from __future__ import annotations

import asyncio
import json
import os
import queue
import random
import signal
import socket
import struct
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from aiohttp import web

if os.name == "nt":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _KERNEL32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _PEEK_NAMED_PIPE = _KERNEL32.PeekNamedPipe
    _PEEK_NAMED_PIPE.argtypes = [
        wintypes.HANDLE,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.LPVOID,
        ctypes.POINTER(wintypes.DWORD),
        wintypes.LPVOID,
    ]
    _PEEK_NAMED_PIPE.restype = wintypes.BOOL

SERVER_VERSION = "2.0.0"
BRIDGE_VERSION = "1.0.11-python"
REDIRECT_URI = "http://localhost:45732/callback"
RECONNECT_DELAY_S = 5.0
SCOPES = ["rpc", "rpc.voice.read", "identify"]
DEFAULT_EXPIRES_IN = 604_800
OP_HANDSHAKE = 0
OP_FRAME = 1
OP_CLOSE = 2
OP_PING = 3
OP_PONG = 4
DEFAULT_PORT = 45_732
PORT_MIN = 20_000
PORT_MAX = 60_000
RESERVED_PORT = 57_330
SESSION_EVENTS = (
    "VOICE_CONNECTION_STATUS",
    "VOICE_CHANNEL_SELECT",
    "CURRENT_USER_UPDATE",
)
ORIGINS = (
    "https://zedruc.net",
    "https://24client.zedruc.net",
    "https://24scope.zedruc.net",
    "http://localhost:5173",
    "http://localhost:5174",
    "http://127.0.0.1:8424",
    "http://localhost:8424",
    "http://127.0.0.1:8425",
    "http://localhost:8425",
)


# ------------------------------------------------------------------ paths
def data_dir() -> Path:
    """The bridge's own folder under the app data directory."""
    override = os.environ.get("MERIDIAN24_VOICE_BRIDGE_DIR", "").strip()
    if override:
        folder = Path(override)
    else:
        base = (
            os.environ.get("LOCALAPPDATA")
            or os.environ.get("XDG_CONFIG_HOME")
            or str(Path.home() / ".config")
        )
        folder = Path(base) / "Meridian24" / "voice-bridge"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    os.replace(temp, path)


def read_creds() -> dict | None:
    data = _read_json(data_dir() / "voice-creds.json")
    if not isinstance(data, dict):
        return None
    client_id = str(data.get("client_id") or "").strip()
    client_secret = str(data.get("client_secret") or "").strip()
    if not client_id or not client_secret:
        return None
    return {"client_id": client_id, "client_secret": client_secret}


def write_creds(client_id: str, client_secret: str) -> None:
    _write_json(
        data_dir() / "voice-creds.json",
        {"client_id": client_id, "client_secret": client_secret},
    )


def clear_creds() -> None:
    try:
        (data_dir() / "voice-creds.json").unlink()
    except OSError:
        pass


def _now_ms() -> int:
    return int(time.time() * 1000)


TOKEN_FILE = "token-voice.json"
TOKEN_MARGIN_MS = 60_000


def read_token_record() -> dict | None:
    """The stored token pair, or None; it never leaves this machine."""
    data = _read_json(data_dir() / TOKEN_FILE)
    if not isinstance(data, dict):
        return None
    token = str(data.get("access_token") or "")
    refresh = str(data.get("refresh_token") or "")
    if not token and not refresh:
        return None
    try:
        expires_at = int(data.get("expires_at") or 0)
    except (TypeError, ValueError):
        expires_at = 0
    return {
        "access_token": token,
        "refresh_token": refresh,
        "expires_at": expires_at,
    }


def read_cached_token(record: dict | None = None) -> str | None:
    if record is None:
        record = read_token_record()
    if record is None:
        return None
    token = record["access_token"]
    if token and _now_ms() < record["expires_at"] - TOKEN_MARGIN_MS:
        return token
    return None


def write_cached_token(
    access_token: str, expires_in: int, refresh_token: str | None = None
) -> None:
    data = {
        "access_token": access_token,
        "expires_at": _now_ms() + int(expires_in) * 1000,
    }
    if refresh_token:
        data["refresh_token"] = refresh_token
    else:
        # A refresh that returns no new refresh token keeps the one on disk.
        previous = read_token_record()
        if previous and previous.get("refresh_token"):
            data["refresh_token"] = previous["refresh_token"]
    _write_json(data_dir() / TOKEN_FILE, data)


# --------------------------------------------------------------- channels
def _load_channels() -> list[dict]:
    path = Path(__file__).with_name("voicechannels.json")
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"[bridge] channels file unreadable: {exc}", flush=True)
        return []
    if not isinstance(rows, list):
        return []
    return [
        {
            "position": str(row.get("position") or ""),
            "frequency": str(row.get("frequency") or ""),
            "channelId": str(row.get("channelId") or ""),
        }
        for row in rows
        if isinstance(row, dict)
    ]


CHANNELS = _load_channels()


def channel_by_frequency(frequency: str) -> dict | None:
    for channel in CHANNELS:
        if channel["frequency"] == frequency:
            return channel
    return None


# ---------------------------------------------------------------- ports
def _random_port() -> int:
    while True:
        port = random.randrange(PORT_MIN, PORT_MAX)
        if port != RESERVED_PORT:
            return port


def _try_bind(host: str, port: int):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if os.name != "nt":
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.bind((host, port))
        sock.listen(128)
        sock.setblocking(False)
        return sock
    except OSError:
        sock.close()
        return None


def bind_free_port(host: str = "127.0.0.1", attempts: int = 64):
    """Bind the default loopback port, or a random free one if it is taken."""
    preferred = _try_bind(host, DEFAULT_PORT)
    if preferred is not None:
        return preferred, DEFAULT_PORT
    for _ in range(attempts):
        port = _random_port()
        sock = _try_bind(host, port)
        if sock is not None:
            return sock, port
    # The operating system's own free-port pick, as a last resort.
    for _ in range(4):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if os.name != "nt":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((host, 0))
            port = sock.getsockname()[1]
            if port == RESERVED_PORT:
                sock.close()
                continue
            sock.listen(128)
            sock.setblocking(False)
            return sock, port
        except OSError:
            sock.close()
    raise RuntimeError("No free loopback port found")


def _existing_bridge_port() -> int | None:
    """The port of a Python bridge already running for this data folder."""
    data = _read_json(data_dir() / "port.json")
    if not isinstance(data, dict):
        return None
    try:
        port = int(data.get("port") or 0)
    except (TypeError, ValueError):
        return None
    if not 0 < port < 65536:
        return None
    try:
        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/", timeout=0.6
        ) as response:
            body = json.loads(response.read().decode("utf-8"))
            if isinstance(body, dict) and body.get("runtime") == "python":
                return port
    except Exception:
        return None
    return None


# --------------------------------------------------------------- Discord IPC
class DiscordIpcStream:
    def __init__(self, stream) -> None:
        self.stream = stream
        self.lock = threading.Lock()

    def write_frame(self, op: int, payload: dict) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        packet = struct.pack("<II", op, len(body)) + body
        with self.lock:
            stream = self.stream
            if stream is None:
                raise RuntimeError("Discord IPC closed")
            if hasattr(stream, "sendall"):
                stream.sendall(packet)
            else:
                stream.write(packet)
                stream.flush()

    def _read_exact(self, count: int) -> bytes:
        chunks: list[bytes] = []
        got = 0
        while got < count:
            stream = self.stream
            if stream is None:
                raise EOFError("Discord IPC closed")
            if hasattr(stream, "recv"):
                chunk = stream.recv(count - got)
            else:
                chunk = stream.read(count - got)
            if not chunk:
                raise EOFError("Discord IPC closed")
            chunks.append(chunk)
            got += len(chunk)
        return b"".join(chunks)

    def has_frame(self) -> bool:
        """Whether data is waiting, without blocking a write on Windows."""
        with self.lock:
            stream = self.stream
        if stream is None:
            raise EOFError("Discord IPC closed")
        if os.name != "nt":
            return True
        try:
            handle = wintypes.HANDLE(msvcrt.get_osfhandle(stream.fileno()))
            available = wintypes.DWORD(0)
            ok = _PEEK_NAMED_PIPE(
                handle, None, 0, None, ctypes.byref(available), None
            )
        except Exception:
            return True
        if not ok:
            raise EOFError("Discord IPC closed")
        return available.value > 0

    def read_frame(self) -> tuple[int, dict]:
        header = self._read_exact(8)
        op, length = struct.unpack("<II", header)
        if length > 16 * 1024 * 1024:
            raise ValueError("Discord IPC frame too large")
        body = self._read_exact(length)
        payload = json.loads(body.decode("utf-8"))
        if not isinstance(payload, dict):
            payload = {}
        return op, payload

    def close(self) -> None:
        with self.lock:
            stream = self.stream
            self.stream = None
        if stream is not None:
            try:
                stream.close()
            except Exception:
                pass


def open_ipc() -> DiscordIpcStream:
    if os.name == "nt":
        for index in range(10):
            path = rf"\\.\pipe\discord-ipc-{index}"
            try:
                return DiscordIpcStream(open(path, "r+b", buffering=0))
            except OSError:
                continue
        raise RuntimeError("No Discord IPC pipe found")

    bases: list[str] = []
    for key in ("XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"):
        value = os.environ.get(key)
        if value and value not in bases:
            bases.append(value)
    if "/tmp" not in bases:
        bases.append("/tmp")
    for index in range(10):
        for base in bases:
            path = os.path.join(base, f"discord-ipc-{index}")
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                sock.connect(path)
                return DiscordIpcStream(sock)
            except OSError:
                sock.close()
    raise RuntimeError("No Discord IPC pipe found")


class RpcWaiter:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.response: dict | None = None


class DiscordRpc:
    """One Discord IPC connection: requests by nonce, dispatches by queue."""

    def __init__(self, stream: DiscordIpcStream, client_id: str) -> None:
        self.stream = stream
        self.client_id = client_id
        self.pending: dict[str, RpcWaiter] = {}
        self.pending_lock = threading.Lock()
        self.events: queue.Queue = queue.Queue()
        self.reader = threading.Thread(
            target=self._read_loop, name="discord-rpc-reader", daemon=True
        )
        self.reader.start()

    @classmethod
    def connect(cls, client_id: str) -> "DiscordRpc":
        stream = open_ipc()
        # Send the handshake before the reader thread starts: a pending read on
        # the Windows pipe can make Discord miss the handshake and time it out.
        stream.write_frame(OP_HANDSHAKE, {"v": 1, "client_id": client_id})
        return cls(stream, client_id)

    def _read_loop(self) -> None:
        try:
            while True:
                stream = self.stream
                if not stream.has_frame():
                    time.sleep(0.02)
                    continue
                with stream.lock:
                    if stream.stream is None:
                        raise EOFError("Discord IPC closed")
                    op, payload = stream.read_frame()
                if op == OP_CLOSE:
                    break
                if op == OP_PING:
                    try:
                        self.stream.write_frame(OP_PONG, payload)
                    except Exception:
                        break
                    continue
                if op == OP_PONG:
                    continue
                if payload.get("cmd") == "DISPATCH":
                    self.events.put(payload)
                    continue
                nonce = payload.get("nonce")
                if not nonce:
                    continue
                with self.pending_lock:
                    waiter = self.pending.pop(str(nonce), None)
                if waiter is not None:
                    waiter.response = payload
                    waiter.event.set()
        except Exception:
            pass
        finally:
            with self.pending_lock:
                waiters = list(self.pending.values())
                self.pending.clear()
            for waiter in waiters:
                waiter.response = None
                waiter.event.set()
            self.events.put(None)

    def request(
        self,
        cmd: str,
        args: dict,
        *,
        evt: str | None = None,
        timeout: float = 10.0,
    ) -> dict:
        nonce = str(uuid.uuid4())
        waiter = RpcWaiter()
        with self.pending_lock:
            self.pending[nonce] = waiter
        frame: dict = {"cmd": cmd, "args": args, "nonce": nonce}
        if evt:
            frame["evt"] = evt
        try:
            self.stream.write_frame(OP_FRAME, frame)
        except Exception:
            with self.pending_lock:
                self.pending.pop(nonce, None)
            raise
        if not waiter.event.wait(timeout):
            with self.pending_lock:
                self.pending.pop(nonce, None)
            raise TimeoutError(f"Discord did not respond within {timeout}s")
        if waiter.response is None:
            raise RuntimeError("Discord disconnected before responding")
        if waiter.response.get("evt") == "ERROR":
            raise RuntimeError(f"Discord error: {waiter.response.get('data')}")
        return waiter.response

    def subscribe(self, event_name: str) -> dict:
        return self.request("SUBSCRIBE", {}, evt=event_name)

    def close(self) -> None:
        self.stream.close()


# ------------------------------------------------------------------- auth
def _token_request(payload: dict, label: str) -> dict:
    body = urllib.parse.urlencode(payload).encode("utf-8")
    request = urllib.request.Request(
        "https://discord.com/api/oauth2/token",
        data=body,
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            # Discord's Cloudflare edge blocks the default Python-urllib agent.
            "User-Agent": "DiscordBot (https://localhost, 1.0.0)",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")[:300]
        raise RuntimeError(f"{label} failed: {error.code} {detail}") from error


def _token_from_response(data: dict) -> tuple[str, int, str]:
    token = str(data.get("access_token") or "")
    if not token:
        raise RuntimeError("token exchange returned no access_token")
    try:
        expires_in = int(data.get("expires_in") or DEFAULT_EXPIRES_IN)
    except (TypeError, ValueError):
        expires_in = DEFAULT_EXPIRES_IN
    refresh = str(data.get("refresh_token") or "")
    return token, expires_in, refresh


def exchange_code(creds: dict, code: str) -> tuple[str, int, str]:
    data = _token_request(
        {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": REDIRECT_URI,
            "client_id": creds["client_id"],
            "client_secret": creds["client_secret"],
        },
        "token exchange",
    )
    return _token_from_response(data)


def refresh_access_token(creds: dict, refresh_token: str) -> tuple[str, int, str]:
    """Get a new access token from the local refresh token, without a prompt."""
    data = _token_request(
        {
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
            "client_id": creds["client_id"],
            "client_secret": creds["client_secret"],
        },
        "token refresh",
    )
    return _token_from_response(data)


def authenticate(client: DiscordRpc, creds: dict) -> dict:
    record = read_token_record()
    token = read_cached_token(record)
    if token:
        try:
            response = client.request("AUTHENTICATE", {"access_token": token})
            return (response.get("data") or {}).get("user") or {}
        except Exception as exc:
            print(f"[auth:voice] cached token rejected: {exc}", flush=True)

    # The access token lasted a week; the refresh token keeps the sign-in going
    # without a prompt. It is read from this machine's file and used only here.
    refresh_token = record["refresh_token"] if record else ""
    if refresh_token:
        try:
            token, expires_in, rotated = refresh_access_token(creds, refresh_token)
            write_cached_token(token, expires_in, rotated or refresh_token)
            response = client.request("AUTHENTICATE", {"access_token": token})
            print("[auth:voice] refreshed cached token", flush=True)
            return (response.get("data") or {}).get("user") or {}
        except Exception as exc:
            print(f"[auth:voice] token refresh failed: {exc}", flush=True)

    response = client.request(
        "AUTHORIZE",
        {"client_id": creds["client_id"], "scopes": SCOPES},
        timeout=120.0,
    )
    code = (response.get("data") or {}).get("code")
    if not code:
        raise RuntimeError("AUTHORIZE response had no code")
    token, expires_in, refresh = exchange_code(creds, str(code))
    write_cached_token(token, expires_in, refresh)
    response = client.request("AUTHENTICATE", {"access_token": token})
    return (response.get("data") or {}).get("user") or {}


def wait_for_ready(events: queue.Queue, timeout: float = 10.0) -> dict:
    deadline = time.monotonic() + timeout
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Discord did not become ready")
        try:
            event = events.get(timeout=remaining)
        except queue.Empty as exc:
            raise TimeoutError("Discord did not become ready") from exc
        if event is None:
            raise RuntimeError("Discord disconnected before READY")
        if event.get("evt") == "READY":
            return event


# ------------------------------------------------------------------ state
class VoiceSession:
    def __init__(self, client: DiscordRpc, user: dict) -> None:
        self.client = client
        self.user = user
        self.has_token = True
        self.voice_connection_status = None


class BridgeState:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.started = time.monotonic()
        self.exit_event = threading.Event()
        self.voice_stop = threading.Event()
        self.voice_thread: threading.Thread | None = None
        self.voice_status = "unconfigured"
        self.selected_channel = None
        self.session: VoiceSession | None = None


class VoiceManager:
    """Keeps the voice Discord session alive and handles sign-in restarts."""

    def __init__(self, state: BridgeState) -> None:
        self.state = state

    def restart(self) -> None:
        with self.state.lock:
            old_stop = self.state.voice_stop
            old_session = self.state.session
            self.state.session = None
            self.state.selected_channel = None
        old_stop.set()
        if old_session is not None:
            old_session.client.close()

        creds = read_creds()
        if creds is None:
            with self.state.lock:
                self.state.voice_status = "unconfigured"
            return

        stop = threading.Event()
        with self.state.lock:
            self.state.voice_stop = stop
            self.state.voice_status = "connecting"
            thread = threading.Thread(
                target=self._run,
                args=(creds, stop),
                name="voice-session",
                daemon=True,
            )
            self.state.voice_thread = thread
        thread.start()

    def _run(self, creds: dict, stop: threading.Event) -> None:
        while not stop.is_set():
            with self.state.lock:
                self.state.voice_status = "connecting"
            result = self._session(creds, stop)
            self._end_session(stop)
            if stop.is_set():
                break
            if result == "auth_failed":
                with self.state.lock:
                    self.state.voice_status = "failed"
                return
            stop.wait(RECONNECT_DELAY_S)

    def _end_session(self, stop: threading.Event) -> None:
        with self.state.lock:
            if self.state.voice_stop is not stop:
                return
            session = self.state.session
            self.state.session = None
            self.state.selected_channel = None
        if session is not None:
            session.client.close()

    def _session(self, creds: dict, stop: threading.Event) -> str:
        try:
            client = DiscordRpc.connect(creds["client_id"])
        except Exception as exc:
            print(f"[voice] connect failed: {exc}", flush=True)
            return "retry"

        try:
            try:
                wait_for_ready(client.events)
            except Exception as exc:
                print(f"[voice] ready failed: {exc}", flush=True)
                return "retry"
            print("[voice] Discord ready, starting auth", flush=True)
            try:
                user = authenticate(client, creds)
                print("[voice] authenticated", flush=True)
            except Exception as exc:
                print(f"[voice] auth failed: {exc}", flush=True)
                return "auth_failed"
            if stop.is_set():
                return "stopped"

            session = VoiceSession(client, user)
            with self.state.lock:
                if stop.is_set() or self.state.voice_stop is not stop:
                    return "stopped"
                self.state.session = session

            for event_name in SESSION_EVENTS:
                try:
                    client.subscribe(event_name)
                except Exception as exc:
                    print(f"[voice] {event_name} subscribe failed: {exc}", flush=True)

            with self.state.lock:
                if stop.is_set() or self.state.voice_stop is not stop:
                    return "stopped"
                self.state.voice_status = "connected"
            self.refresh_selected_channel()

            while not stop.is_set():
                try:
                    event = client.events.get(timeout=0.5)
                except queue.Empty:
                    continue
                if event is None:
                    break
                self._handle_event(event, stop)
            print("[voice] Discord disconnected", flush=True)
            return "disconnected"
        finally:
            client.close()

    def _handle_event(self, event: dict, stop: threading.Event) -> None:
        name = event.get("evt")
        if name == "VOICE_CONNECTION_STATUS":
            with self.state.lock:
                if self.state.session is not None and self.state.voice_stop is stop:
                    self.state.session.voice_connection_status = event.get("data")
        elif name == "CURRENT_USER_UPDATE":
            data = event.get("data")
            if isinstance(data, dict):
                with self.state.lock:
                    if self.state.session is not None and self.state.voice_stop is stop:
                        self.state.session.user = data
        elif name == "VOICE_CHANNEL_SELECT":
            self.refresh_selected_channel()

    def refresh_selected_channel(self) -> None:
        with self.state.lock:
            session = self.state.session
        if session is None:
            return
        try:
            response = session.client.request("GET_SELECTED_VOICE_CHANNEL", {})
        except Exception as exc:
            print(f"[voice] GET_SELECTED_VOICE_CHANNEL failed: {exc}", flush=True)
            return
        with self.state.lock:
            if self.state.session is session:
                self.state.selected_channel = response.get("data")


# --------------------------------------------------------------- HTTP API
def _api_error(code: int, message: str) -> web.Response:
    return web.json_response({"status": code, "error": message}, status=code)


def _ok() -> web.Response:
    return web.json_response({"status": 200})


def _ok_data(data) -> web.Response:
    return web.json_response({"status": 200, "data": data})


def _voice_client(state: BridgeState) -> DiscordRpc | None:
    with state.lock:
        if state.voice_status != "connected" or state.session is None:
            return None
        return state.session.client


@web.middleware
async def cors_middleware(request: web.Request, handler):
    if request.method == "OPTIONS":
        response = web.Response(status=204)
    else:
        response = await handler(request)
    origin = request.headers.get("Origin", "")
    if origin in ORIGINS:
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Vary"] = "Origin"
        response.headers["Access-Control-Allow-Headers"] = "*"
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
    return response


async def root(request: web.Request) -> web.Response:
    state: BridgeState = request.app["state"]
    return web.json_response(
        {
            "status": 200,
            "message": "API online",
            "v": SERVER_VERSION,
            "version": BRIDGE_VERSION,
            "runtime": "python",
            "timeOnlineSeconds": int(time.monotonic() - state.started),
        }
    )


async def voice_status(request: web.Request) -> web.Response:
    state: BridgeState = request.app["state"]
    creds = read_creds()
    with state.lock:
        connected = state.voice_status == "connected" and state.session is not None
    return _ok_data(
        {
            "configured": creds is not None,
            "client_id": creds["client_id"] if creds else None,
            "connected": connected,
            "redirect_uri": REDIRECT_URI,
        }
    )


async def save_voice_credentials(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except Exception:
        body = None
    if not isinstance(body, dict):
        return _api_error(400, "client_id and client_secret required")
    client_id = str(body.get("client_id") or "").strip()
    client_secret = str(body.get("client_secret") or "").strip()
    if not client_id or not client_secret:
        return _api_error(400, "client_id and client_secret required")
    write_creds(client_id, client_secret)
    request.app["manager"].restart()
    return web.json_response(
        {"status": 200, "message": "Voice credentials saved. Connecting..."}
    )


async def delete_voice_credentials(request: web.Request) -> web.Response:
    clear_creds()
    request.app["manager"].restart()
    return _ok()


async def select_voice_channel(request: web.Request) -> web.Response:
    state: BridgeState = request.app["state"]
    manager: VoiceManager = request.app["manager"]
    client = _voice_client(state)
    if client is None:
        return _api_error(503, "Voice RPC not configured or not authenticated")
    try:
        body = await request.json()
    except Exception:
        body = None
    if not isinstance(body, dict):
        body = {}
    frequency = str(body.get("frequency") or "").strip()
    if not frequency:
        return _api_error(400, "frequency required")
    entry = channel_by_frequency(frequency)
    if entry is None:
        return _api_error(404, f"unknown frequency: {frequency}")
    args: dict = {"channel_id": entry["channelId"], "force": True}
    if body.get("navigate") is not None:
        args["navigate"] = bool(body.get("navigate"))
    if body.get("timeout") is not None:
        args["timeout"] = body.get("timeout")
    try:
        extra = float(body.get("timeout") or 0)
    except (TypeError, ValueError):
        extra = 0.0
    try:
        response = await asyncio.to_thread(
            client.request,
            "SELECT_VOICE_CHANNEL",
            args,
            timeout=extra + 10.0,
        )
    except Exception as exc:
        return _api_error(500, str(exc))
    data = response.get("data")
    if isinstance(data, dict) and isinstance(data.get("id"), str):
        with state.lock:
            state.selected_channel = data
    threading.Thread(
        target=manager.refresh_selected_channel, daemon=True
    ).start()
    return _ok_data(response)


async def leave_voice_channel(request: web.Request) -> web.Response:
    state: BridgeState = request.app["state"]
    client = _voice_client(state)
    if client is None:
        return _api_error(503, "Voice RPC not configured or not authenticated")
    try:
        await asyncio.to_thread(
            client.request,
            "SELECT_VOICE_CHANNEL",
            {"channel_id": None, "force": True},
        )
    except Exception as exc:
        return _api_error(500, str(exc))
    with state.lock:
        state.selected_channel = None
    return _ok()


async def voice_connection_status(request: web.Request) -> web.Response:
    state: BridgeState = request.app["state"]
    with state.lock:
        session = state.session
        if session is None:
            return _api_error(503, "RPC not authenticated")
        status = session.voice_connection_status
    return _ok_data(status)


async def selected_voice_channel(request: web.Request) -> web.Response:
    state: BridgeState = request.app["state"]
    if _voice_client(state) is None:
        return _api_error(503, "Voice RPC not configured or not authenticated")
    with state.lock:
        selected = state.selected_channel
    return _ok_data(selected)


def create_app(state: BridgeState, manager: VoiceManager) -> web.Application:
    app = web.Application(middlewares=[cors_middleware])
    app["state"] = state
    app["manager"] = manager
    app.router.add_get("/", root)
    app.router.add_get("/voice/status", voice_status)
    app.router.add_post("/voice/credentials", save_voice_credentials)
    app.router.add_delete("/voice/credentials", delete_voice_credentials)
    app.router.add_post("/rpc/select-voice-channel", select_voice_channel)
    app.router.add_post("/rpc/leave-voice-channel", leave_voice_channel)
    app.router.add_get("/rpc/voice-connection-status", voice_connection_status)
    app.router.add_get("/rpc/selected-voice-channel", selected_voice_channel)
    return app


# ------------------------------------------------------------------- main
async def serve(state: BridgeState, manager: VoiceManager) -> None:
    existing = _existing_bridge_port()
    if existing is not None:
        print(
            f"Meridian 24 Voice Bridge already running on 127.0.0.1:{existing}",
            flush=True,
        )
        return

    host = "127.0.0.1"
    sock, port = bind_free_port(host)
    manager.restart()

    app = create_app(state, manager)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.SockSite(runner, sock)
    await site.start()

    port_path = data_dir() / "port.json"
    _write_json(
        port_path,
        {
            "port": port,
            "pid": os.getpid(),
            "url": f"http://127.0.0.1:{port}",
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        },
    )
    print(f"Meridian 24 Voice Bridge listening on 127.0.0.1:{port}", flush=True)
    try:
        while not state.exit_event.is_set():
            await asyncio.sleep(0.5)
    finally:
        state.voice_stop.set()
        await runner.cleanup()
        current = _read_json(port_path)
        if isinstance(current, dict) and current.get("pid") == os.getpid():
            try:
                port_path.unlink()
            except OSError:
                pass


def main() -> int:
    state = BridgeState()
    manager = VoiceManager(state)
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, state.exit_event.set)
        except (NotImplementedError, RuntimeError, ValueError):
            pass
    try:
        loop.run_until_complete(serve(state, manager))
    except KeyboardInterrupt:
        state.exit_event.set()
    finally:
        state.voice_stop.set()
        loop.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
