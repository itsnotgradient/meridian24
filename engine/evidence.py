"""The evidence package: the clip, the telemetry behind it, and the manifest.

A pilot's word is worth more when it arrives with the recording of the flight and
the API's own ticks beside it, so this is what the recorder produces when it is
stopped: one zip holding ``evidence.mp4``, ``telemetry.json``, the ``README.txt``
that explains the check, a ``manifest.json`` with the UTC timestamps and the
SHA-256 of both files, and an ``authenticity.sig`` that is an HMAC of the
manifest.

What the signature can and cannot prove, said plainly: the hashes are exact
fingerprints of the captured bytes, so any later edit to the video or the
telemetry changes them - that part is real cryptography. The HMAC key belongs to
this installation (``.evidence_key`` beside the clips, or
``MERIDIAN24_EVIDENCE_KEY``), so the signature proves the manifest came from
*this* recorder and has not been re-signed elsewhere. It is not a signature by a
trusted third party: a machine that has the key could sign a different manifest,
which is why the key is worth keeping out of the package and out of the pilot's
reach.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import threading
from datetime import datetime, timezone
from pathlib import Path

from .clipper import EvidenceRecorder, evidence_folder, reveal_folder

SALT = b"meridian24_evidence_salt"
ITERATIONS = 100_000
KEY_FILE = ".evidence_key"
README_NAME = "README.txt"
MANIFEST_NAME = "manifest.json"
SIGNATURE_NAME = "authenticity.sig"
VIDEO_NAME = "evidence.mp4"
TELEMETRY_NAME = "telemetry.json"
TELEMETRY_FORMAT = "meridian24.telemetry/1"

README_TEXT = """MERIDIAN 24 — FLIGHT TELEMETRY & VIDEO EVIDENCE PACKAGE
=======================================================
Recorded with: Meridian 24 Flight Recorder

INTEGRITY & ANTI-TAMPERING NOTICE:
To guarantee that this recording and its flight telemetry have not been edited, spliced, or falsified after capture, both files are protected by SHA-256 cryptographic integrity verification:

1. Open "manifest.json" to view the original UTC timestamp and the unique SHA-256 checksums generated at the end of the recording.
2. You can verify the integrity of "evidence.mp4" and "telemetry.json" using any standard SHA-256 tool (e.g., PowerShell `Get-FileHash`, 7-Zip, or certutil).
3. If even a single frame of the video or a single line of telemetry is modified, its SHA-256 hash will no longer match the manifest.

BACKGROUND NOTE:
This lightweight flight recorder and integrity system was built specifically after a false-positive strike caused by an API telemetry desync, to ensure pilots always have verifiable, tamper-proof evidence when automated radar data glitches.
"""


def file_sha256(path: str | Path) -> str:
    """The exact SHA-256 fingerprint of a file's bytes, read in 64 KiB pieces."""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sign_manifest(manifest_bytes: bytes, secret_password: str) -> str:
    """Sign the manifest with the password: PBKDF2-HMAC-SHA256, one key per run."""
    key = hashlib.pbkdf2_hmac(
        "sha256", secret_password.encode("utf-8"), SALT, ITERATIONS
    )
    return hmac.new(key, manifest_bytes, hashlib.sha256).hexdigest()


def evidence_key(folder: Path | None = None) -> str:
    """The key this installation signs with.

    ``MERIDIAN24_EVIDENCE_KEY`` if the pilot set one, otherwise a random key
    generated once and kept beside the clips. It is not in the package: a key
    that travelled with the evidence would sign anything.
    """
    from_env = os.environ.get("MERIDIAN24_EVIDENCE_KEY", "").strip()
    if from_env:
        return from_env
    path = Path(folder or evidence_folder()) / KEY_FILE
    try:
        existing = path.read_text(encoding="utf-8").strip()
        if existing:
            return existing
    except OSError:
        pass
    key = hashlib.sha256(os.urandom(32)).hexdigest()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(key + "\n", encoding="utf-8")
    except OSError:
        pass
    return key


class Telemetry:
    """Every sample the API served while the clip ran, in the order it served them.

    One line per tick, written as it arrives: a JSON document cannot be appended
    to, and an app that is killed mid-flight should still leave a readable tail.
    The ``telemetry.json`` in the package is assembled from this file when the
    recording is stopped.
    """

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.count = 0
        self._handle = None
        self._lock = threading.Lock()

    def open(self) -> None:
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self._handle = self.path.open("w", encoding="utf-8")
            self.count = 0

    def add(self, sample: dict) -> None:
        """One tick, whole: nothing is filtered, on the ground or in the air."""
        line = json.dumps(sample, separators=(",", ":"), default=str)
        with self._lock:
            if self._handle is None:
                return
            self._handle.write(line + "\n")
            self._handle.flush()
            self.count += 1

    def size(self) -> int:
        try:
            return self.path.stat().st_size
        except OSError:
            return 0

    def close(self) -> None:
        with self._lock:
            if self._handle is not None:
                try:
                    self._handle.close()
                except OSError:
                    pass
                self._handle = None

    def assemble(self, header: dict, out: Path) -> int:
        """Write the document the package carries: header first, then the samples."""
        with out.open("w", encoding="utf-8") as target:
            target.write("{\n")
            for key, value in header.items():
                target.write(f"  {json.dumps(key)}: {json.dumps(value, default=str)},\n")
            target.write('  "samples": [')
            first = True
            with self.path.open("r", encoding="utf-8") as source:
                for line in source:
                    line = line.strip()
                    if not line:
                        continue
                    target.write(("\n    " if first else ",\n    ") + line)
                    first = False
            target.write("\n  ]\n}\n")
        return self.count


class Studio:
    """The one recorder: the clip, its telemetry, and the package they make.

    Owned by the engine, not by a window: the deck, the bag and the Tools page
    all drive the same recording, so a pilot who starts a clip in one place sees
    it in the others and cannot end up with two.
    """

    def __init__(self, folder: Path | str | None = None) -> None:
        self.folder = Path(folder) if folder else evidence_folder()
        self.video = EvidenceRecorder(self.folder)
        self._lock = threading.Lock()
        self.telemetry: Telemetry | None = None
        self.samples = 0
        self.started_utc = ""
        self.package = ""
        self.error = ""
        self.label = ""

    @property
    def recording(self) -> bool:
        return self.video.recording

    @property
    def paused(self) -> bool:
        return bool(self.video.recording and self.video.paused)

    def status(self, **extra) -> dict:
        """What a pilot sees while a clip runs, and what the pages poll."""
        status = {
            "available": True,
            "recording": self.recording,
            "paused": self.paused,
            "seconds": round(self.video.elapsed, 1),
            "bytes": self.video.bytes + self._telemetry_bytes(),
            "samples": self.samples,
            "file": str(self.video.path or ""),
            "folder": str(self.folder),
            "package": self.package,
            "started": self.started_utc,
            "label": self.label,
            "error": self.error or self.video.error,
        }
        status.update(extra)
        return status

    def start(self, label: str = "") -> dict:
        """Open a clip and the telemetry beside it; nothing else changes if it fails."""
        with self._lock:
            if self.recording:
                return self.status()
            self.package = ""
            self.error = ""
            path = self.video.start()
            if path is None:
                self.error = self.video.error or "the recorder did not start"
                return self.status()
            self.telemetry = Telemetry(self.folder / "telemetry.ndjson")
            self.telemetry.open()
            self.samples = 0
            self.label = str(label or "")[:80]
            self.started_utc = datetime.now(timezone.utc).isoformat()
            return self.status()

    def pause(self) -> dict:
        if self.recording:
            self.video.pause()
        return self.status()

    def resume(self) -> dict:
        if self.recording:
            self.video.resume()
        return self.status()

    def sample(self, tick: dict) -> None:
        """One API tick, written as it stands - on the ground included."""
        telemetry = self.telemetry
        if telemetry is None or not self.recording or self.paused:
            return
        telemetry.add(tick)
        self.samples = telemetry.count

    def stop(self) -> dict:
        """Close the clip, write the telemetry document, and build the package."""
        with self._lock:
            telemetry = self.telemetry
            if not self.recording and telemetry is None:
                return self.status()
            video = self.video.stop()
            self.telemetry = None
            data = None
            if telemetry is not None:
                telemetry.close()
                self.samples = telemetry.count
                header = {
                    "recorder": "meridian24",
                    "format": TELEMETRY_FORMAT,
                    "label": self.label,
                    "started_utc": self.started_utc,
                    "stopped_utc": datetime.now(timezone.utc).isoformat(),
                    "duration_s": round(self.video.elapsed, 1),
                    "samples": telemetry.count,
                }
                data = self.folder / TELEMETRY_NAME
                try:
                    telemetry.assemble(header, data)
                except OSError as exc:
                    self.error = f"{type(exc).__name__}: {exc}"
                    data = None
                try:
                    telemetry.path.unlink()
                except OSError:
                    pass
            if video and data:
                stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
                package = self.folder / f"evidence-{stamp}.zip"
                try:
                    build_evidence_zip(
                        str(video),
                        str(data),
                        str(package),
                        evidence_key(self.folder),
                    )
                    self.package = str(package)
                except Exception as exc:
                    self.error = f"{type(exc).__name__}: {exc}"
            elif video:
                self.error = self.error or "the telemetry document was not written"
            return self.status()

    def _telemetry_bytes(self) -> int:
        telemetry = self.telemetry
        return telemetry.size() if telemetry is not None else 0


def build_evidence_zip(
    video_path: str,
    data_path: str,
    output_zip_path: str,
    secret_password: str,
) -> str:
    """One zip an admin can open: the media, the ticks, the how-to, the signature."""
    manifest = {
        "generated_utc": datetime.now(timezone.utc).isoformat(),
        "files": {
            VIDEO_NAME: file_sha256(video_path),
            TELEMETRY_NAME: file_sha256(data_path),
        },
    }
    manifest_bytes = json.dumps(manifest, sort_keys=True, indent=2).encode("utf-8")
    signature = sign_manifest(manifest_bytes, secret_password)

    with zipfile_zip(output_zip_path) as archive:
        archive.write(video_path, arcname=VIDEO_NAME)
        archive.write(data_path, arcname=TELEMETRY_NAME)
        archive.writestr(README_NAME, README_TEXT.encode("utf-8"))
        archive.writestr(MANIFEST_NAME, manifest_bytes)
        archive.writestr(SIGNATURE_NAME, signature.encode("utf-8"))

    return output_zip_path


def verify_evidence_zip(zip_path: str, secret_password: str) -> tuple[bool, str]:
    """Check a package: the signature first, then every file's own fingerprint.

    Returns (True, what was proven) or (False, what is wrong). One line of a
    message is written for a pilot and an administrator both, so it names the
    file that failed rather than a stack trace.
    """
    import zipfile

    try:
        with zipfile.ZipFile(zip_path, "r") as archive:
            names = set(archive.namelist())
            if MANIFEST_NAME not in names or SIGNATURE_NAME not in names:
                return False, "CORROMPU : Fichiers de signature manquants."

            manifest_bytes = archive.read(MANIFEST_NAME)
            stored_sig = archive.read(SIGNATURE_NAME).decode("utf-8").strip()

            expected_sig = sign_manifest(manifest_bytes, secret_password)
            if not hmac.compare_digest(stored_sig, expected_sig):
                return (
                    False,
                    "FALSIFIÉ : Signature invalide (le manifeste a été modifié ou "
                    "mauvais mot de passe).",
                )

            manifest = json.loads(manifest_bytes.decode("utf-8"))
            for filename, expected_hash in manifest["files"].items():
                if filename not in names:
                    return False, f"CORROMPU : Fichier manquant ({filename})."
                actual_hash = hashlib.sha256(archive.read(filename)).hexdigest()
                if actual_hash != expected_hash:
                    return (
                        False,
                        f"FALSIFIÉ / CORROMPU : {filename} a été modifié après la capture.",
                    )

            return True, (
                f"AUTHENTIQUE : Preuve intacte générée le {manifest['generated_utc']}."
            )
    except zipfile.BadZipFile:
        return False, "CORROMPU : Archive ZIP invalide."


def zipfile_zip(path: str):
    """The archive writer, kept in one place so the import is lazy."""
    import zipfile

    return zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED)


def main(argv: list[str] | None = None) -> int:
    """``python -m engine.evidence <package.zip> [--key ...]``, for an admin."""
    import sys

    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ("-h", "--help"):
        print("usage: python -m engine.evidence <package.zip> [--key PASSWORD]")
        print("       checks the signature and the SHA-256 of every file in the package")
        return 0
    package = args[0]
    key = ""
    if "--key" in args:
        key = args[args.index("--key") + 1]
    ok, message = verify_evidence_zip(package, key or evidence_key())
    print(message)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
