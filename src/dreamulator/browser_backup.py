"""Validate the browser backup envelope and restore its creation snapshot and private Markdown."""

from __future__ import annotations

import hashlib
import json
import re
import tarfile
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import IO, Any

from dreamulator import setting_files
from dreamulator.browser_creation import (
    MAX_CREATION_BYTES,
    browser_pin_files,
    validate_browser_creation,
)
from dreamulator.io.loader import load_world
from dreamulator.world_creation import STARTER_TAG, validate_creation_id
from dreamulator.world_snapshot import _SnapshotEntry, restore_snapshot

# The web writer emits plain USTAR files. Only these small descriptors need parsing.
_LIMITS = {"world-data.json": 16 * 1024, "world.yaml": 16 * 1024, "checksums.json": 256 * 1024}
_CREATION = "creation.tar.gz"
_INDEX = "checksums.json"
_Digest = dict[str, tuple[int, str]]


def _verify_index(index: dict[str, Any], actual: _Digest) -> None:
    entries = index.get("entries")
    if (
        type(index.get("version")) is not int
        or index["version"] != 1
        or not isinstance(entries, list)
    ):
        raise ValueError("Unsupported browser backup checksum index")
    seen = set()
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(path := entry.get("path"), str):
            raise ValueError("Invalid browser backup checksum entry")
        if (
            path in seen
            or type(entry.get("bytes")) is not int
            or actual.get(path) != (entry["bytes"], entry.get("sha256"))
        ):
            raise ValueError(f"Browser backup checksum mismatch: {path!r}")
        seen.add(path)
    if seen != actual.keys():
        raise ValueError("Browser backup contains unlisted files")


def _digest_member(stream: IO[bytes], destination: Path | None) -> str:
    hasher = hashlib.sha256()
    with destination.open("xb") if destination else nullcontext() as output:
        while chunk := stream.read(1024 * 1024):
            hasher.update(chunk)
            if output is not None:
                output.write(chunk)
    return hasher.hexdigest()


def _read_envelope(source: Path, inner: Path, notes: dict[str, str]) -> tuple[str, str, str]:
    headers: dict[str, dict[str, Any]] = {}
    actual: _Digest = {}
    remaining = setting_files.MAX_TOTAL
    # Keep the browser's exact two-block terminator. Do not accept appended archives.
    size = source.stat().st_size
    if size > 512 * 1024**2:  # 256 MiB of project data plus headers and metadata.
        raise ValueError("Browser backup exceeds size limits")
    with tarfile.open(source, "r:", tarinfo=_SnapshotEntry) as archive:
        for entry in archive:
            path = entry.name
            if (
                len(actual) >= 4096
                or entry.type != tarfile.REGTYPE
                or entry.size < 0
                or path in actual
                or (not path.endswith(".md") and not re.fullmatch(r"[a-zA-Z0-9_./-]{1,256}", path))
                or any(part in ("", ".", "..") for part in path.split("/"))
            ):
                raise ValueError("Invalid or duplicate browser backup entry")
            # No member path is ever used as a filesystem destination.
            stream = archive.extractfile(entry)
            if stream is None:
                raise ValueError("Unreadable browser backup entry")
            with stream:
                if path.endswith(".md"):
                    setting_files.note_key(path)
                    if (
                        entry.size > min(setting_files.MAX_NOTE_BYTES, remaining)
                        or len(notes) >= setting_files.MAX_NOTES
                    ):
                        raise ValueError("Oversized browser documents")
                    data = stream.read()
                    remaining -= len(data)
                    digest = hashlib.sha256(data).hexdigest()
                    notes[path] = data.decode("utf-8")
                elif path in _LIMITS:
                    if entry.size > _LIMITS[path]:
                        raise ValueError(f"Oversized browser backup metadata: {path}")
                    data = stream.read()
                    header = json.loads(data.decode("utf-8"))
                    if not isinstance(header, dict):
                        raise ValueError(f"Invalid browser backup metadata: {path}")
                    headers[path] = header
                    digest = hashlib.sha256(data).hexdigest()
                else:
                    if path == _CREATION and entry.size > MAX_CREATION_BYTES:
                        raise ValueError("Browser creation snapshot is too large")
                    digest = _digest_member(stream, inner if path == _CREATION else None)
            actual[path] = (entry.size, digest)
        archive.fileobj.seek(archive.offset)
        if size != archive.offset + 1024 or archive.fileobj.read(1024) != bytes(1024):
            raise ValueError("Invalid end of browser backup")

    if notes and _INDEX not in actual:
        raise ValueError("Missing document checksums")
    setting_files.validate_notes(notes)
    return _validate_envelope(headers, actual)


def _validate_envelope(headers: dict[str, dict[str, Any]], actual: _Digest) -> tuple[str, str, str]:
    meta = headers.get("world-data.json", {})
    version = meta.get("version")
    if meta.get("type") != "dreamulator-world-data" or type(version) is not int:
        raise ValueError("Expected a Dreamulator browser backup or a local snapshot")
    if version == 2:
        if _INDEX not in actual:
            raise ValueError("Missing browser backup checksums.json")
        del actual[_INDEX]
        _verify_index(headers[_INDEX], actual)
    elif version != 1:
        raise ValueError(f"Unsupported browser backup version {version}. Update Dreamulator.")
    elif _INDEX in actual or "dreamulatorVersion" in meta or "build_state" in meta:
        raise ValueError("Inconsistent legacy browser backup")
    if meta.get("published") is True or "creation" not in meta:
        raise ValueError(
            "This backup only contains browser data. Import it in the web app for the "
            "original world. To create a local world, use a backup of a browser-created world."
        )
    kind, world_id = meta["creation"], meta.get("id")
    config = headers.get("world.yaml", {}).get("metadata")
    if (
        meta.get("published") is not False
        or kind not in ("starter", "heightmap")
        or not isinstance(world_id, str)
        or not isinstance(config, dict)
        or config.get("name") != world_id
        or _CREATION not in actual
    ):
        raise ValueError("Missing or inconsistent browser world settings or creation.tar.gz")
    return validate_creation_id(world_id), kind, actual["world.yaml"][1]


def restore_browser_backup(source: Path, worlds: Path) -> Path:
    """Never publish browser build results, attachments or an unverified inner snapshot."""
    with TemporaryDirectory(prefix="dreamulator-restore-") as tmp:
        inner = Path(tmp) / _CREATION
        try:
            notes: dict[str, str] = {}
            expected, kind, config_hash = _read_envelope(source, inner, notes)
        except (tarfile.TarError, EOFError, OverflowError, RecursionError) as error:
            raise ValueError("Invalid or truncated browser backup") from error

        def validate_creation(staged: Path, world_id: str) -> None:
            with (staged / "world.yaml").open("rb") as config:
                if (
                    world_id != expected
                    or hashlib.file_digest(config, "sha256").hexdigest() != config_hash
                ):
                    raise ValueError("Browser backup and creation snapshot do not match")
            if kind == "heightmap":
                validate_browser_creation(staged, world_id)
                return
            paths = {p.relative_to(staged).as_posix() for p in staged.rglob("*") if p.is_file()}
            if (
                STARTER_TAG not in load_world(staged).metadata.tags
                or not {
                    "layers/astronomy/input/stellar.yaml",
                    "layers/geological/input/planets.yaml",
                }
                <= paths
                or any(
                    not re.fullmatch(r"layers/[a-z]+/input/[a-z0-9_-]+\.yaml", p)
                    for p in paths - {"world.yaml"} - browser_pin_files(staged)
                )
            ):
                raise ValueError("Invalid browser template snapshot")

        def validate(staged: Path, world_id: str) -> None:
            validate_creation(staged, world_id)
            for key, source_text in notes.items():
                destination = staged / key
                destination.parent.mkdir(parents=True, exist_ok=True)
                with destination.open("xb") as document:
                    document.write(source_text.encode("utf-8"))

        return restore_snapshot(
            inner, worlds, max_bytes=MAX_CREATION_BYTES, max_files=20, validate=validate
        )
