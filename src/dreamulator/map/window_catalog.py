"""Discardable metadata for registered windows. Never authorize a sheet from the catalog."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import re
from functools import lru_cache
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

SCHEMA = "terrain-window-index-v1"
NAME = "window-index.json"
_DIGEST = re.compile("[0-9a-f]{64}")
_LIMIT = 64 * 2**20
Record = dict[str, Any]


def revision_dir(root: Path, revision: str) -> Path:
    """The locator is short on every OS. Callers verify the entire manifest digest."""
    if not _DIGEST.fullmatch(revision):
        raise ValueError("Invalid root revision")
    legacy = root / revision
    return legacy if legacy.is_dir() else root / ("r-" + revision[:24])


def record(data: Record, size: int) -> Record:
    keys = ("view", "tier", "requested_tier", "fallback")
    result = {key: data[key] for key in keys}
    for key in ("rejection", "pair"):
        if key in data:
            result[key] = data[key]
    if data.get("strict_verified") is False:
        result.update(water_mode=data["water_mode"], strict_verified=False)
    result.update(bytes=size, tiles=sorted(data["tiles"]))
    return result


def catalog(planet: str, revision: str, grid: str | None, windows: Record) -> Record:
    return dict(schema=SCHEMA, planet=planet, parent=revision, grid_id=grid, windows=windows)


def _load(path: Path, scope: Record) -> tuple[Record, Record]:
    try:
        if path.stat().st_size > _LIMIT:
            return {}, {}
        envelope = json.loads(path.read_bytes())
        raw = envelope["payload"]
        if hashlib.sha256(raw.encode()).hexdigest() != envelope["sha256"]:
            return {}, {}
        data = json.loads(raw)
        if any(data[k] != scope[k] for k in ("schema", "planet", "parent", "grid_id")):
            return {}, {}
        if isinstance(data["windows"], dict) and isinstance(data["stamps"], dict):
            return data["windows"], data["stamps"]
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        pass
    return {}, {}


def _save(directory: Path, data: Record, stamps: Record) -> None:
    raw = json.dumps(dict(data, stamps=stamps), separators=(",", ":"), allow_nan=False)
    payload = json.dumps({"sha256": hashlib.sha256(raw.encode()).hexdigest(), "payload": raw})
    if len(payload) > _LIMIT:
        raise ValueError("Window index exceeds 64 MiB")
    with TemporaryDirectory(dir=directory) as temp:
        from pathlib import Path

        staging = Path(temp) / NAME
        staging.write_text(payload, encoding="utf-8")
        staging.replace(directory / NAME)


@lru_cache(maxsize=4096)
def _candidate(
    path: Path, revision: str, planet: str, grid: str | None, _stamp: tuple[int, ...]
) -> Record:
    payload = path.read_bytes()
    if hashlib.sha256(payload).hexdigest() != path.stem:
        raise ValueError("Stale digest")
    data = json.loads(payload)
    view = data["view"]
    if (
        data["parent"] != revision
        or data["planet"] != planet
        or data["state"] not in ("accepted", "display")
        or (grid and data["grid"]["grid_id"] != grid)
        or not (-90 <= view["lat"] <= 90 and -180 <= view["lon"] <= 180)
        or not all(view[k] > 0 and math.isfinite(view[k]) for k in ("span_km", "span_km_y"))
    ):
        raise ValueError("Stale view")
    return record(data, len(payload))


def collect(
    directory: Path,
    revision: str,
    planet: str,
    *,
    persist: bool = False,
    rebuild: bool = False,
    added: tuple[str, Record, int] | None = None,
) -> Record:
    """Reconcile by file name and stamp. Missing entries are read once, never on pan."""
    manifest = (directory / "manifest.json").read_bytes()
    if hashlib.sha256(manifest).hexdigest() != revision:
        raise ValueError("Corrupt root manifest")
    meta = json.loads(manifest)
    if meta["planet"] != planet:
        raise ValueError("Wrong planet")
    grid = meta.get("grid_id")
    windows: Record = {}
    stamps: Record = {}
    data = catalog(planet, revision, grid, windows)
    old, previous = ({}, {}) if rebuild else _load(directory / NAME, data)
    for path in (directory / "windows").glob("*.json"):
        key = path.stem
        if not _DIGEST.fullmatch(key):
            continue
        try:
            stat = path.stat()
            stamp = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
            saved = old.get(key)
            if added and added[0] == key and added[2] == stat.st_size:
                entry = record(added[1], added[2])
            elif (
                previous.get(key) == list(stamp)
                and isinstance(saved, dict)
                and saved.get("bytes") == stat.st_size
                and isinstance(saved.get("view"), dict)
            ):
                entry = saved
            elif rebuild:
                entry = _candidate.__wrapped__(path, revision, planet, grid, stamp)
            else:
                entry = _candidate(path, revision, planet, grid, stamp)
            windows[key] = entry
            stamps[key] = stamp
        except (OSError, KeyError, ValueError, TypeError, AttributeError, OverflowError):
            continue
    if persist:
        _save(directory, data, stamps)
    return data


def registered(directory: Path, digest: str, data: Record, size: int) -> None:
    """A failed cache write must not invalidate an already committed window."""
    try:
        collect(directory, data["parent"], data["planet"], persist=True, added=(digest, data, size))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        logging.getLogger(__name__).warning("Cannot update optional window index: %s", exc)
