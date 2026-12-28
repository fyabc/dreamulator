"""Read the optional, content-addressed terrain pyramid for a map scope."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from functools import lru_cache
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.manager import MapManager

PYRAMID_DIRECTORY = "terrain-pyramid"
SCHEMA = "dreamulator-terrain-native-authority-v1"
ASSET_NAME = re.compile(r"assets/([a-f0-9]{64})\.(?:f32|json)")


def pyramid_root(planet_dir: Path) -> Path:
    return planet_dir / "refinement" / PYRAMID_DIRECTORY / "root"


def _record(data: dict[str, Any]) -> dict[str, Any]:
    keys = ("view", "tier", "requested_tier", "fallback")
    record = {key: data[key] for key in keys}
    for key in ("rejection", "pair"):
        if key in data:
            record[key] = data[key]
    if data.get("water_mode") == "display":
        record.update(water_mode="display", strict_verified=False)
    return record


@lru_cache(maxsize=4096)
def _candidate(path: Path, revision: str, planet: str, _stamp: tuple[int, ...]) -> dict[str, Any]:
    # Cache only directory metadata. Opening the sheet always rechecks the current pair.
    payload = path.read_bytes()
    if hashlib.sha256(payload).hexdigest() != path.stem:
        raise ValueError("Stale digest")
    data = json.loads(payload)
    view = data["view"]
    if (
        data["parent"] != revision
        or data["planet"] != planet
        or data["state"] not in ("accepted", "display")
        or not (-90 <= view["lat"] <= 90 and -180 <= view["lon"] <= 180)
        or not (view["span_km"] > 0 and view["span_km_y"] > 0)
    ):
        raise ValueError("Stale view")
    return _record(data)


def region_candidates(manager: MapManager, planet: str) -> dict[str, Any] | None:
    """Discover candidates without reconstructing every joint window or publishing assets."""
    scope = manager.world_dir
    if manager.branch:
        if manager.branch in {".", ".."} or "/" in manager.branch or "\\" in manager.branch:
            return None
        scope = scope / "branches" / manager.branch
    if planet in {".", ".."} or "/" in planet or "\\" in planet:
        return None
    root = pyramid_root(scope / "maps" / planet)
    try:
        revision = (root / "current").read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return None
    if not re.fullmatch("[a-f0-9]{64}", revision):
        return None
    entries = {}
    for path in (root / revision / "windows").glob("*.json"):
        if not re.fullmatch("[a-f0-9]{64}", path.stem):
            continue
        try:
            stat = path.stat()
            stamp = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
            entries[path.stem] = _candidate(path, revision, planet, stamp)
        except (OSError, KeyError, ValueError, TypeError, AttributeError):
            continue
    return {"planet": planet, "parent": revision, "windows": entries}


def published_windows(
    manager: MapManager, planet: str, *, asset: str | None = None
) -> dict[str, bytes]:
    """Expose only complete, explicitly published windows in the current map scope."""
    scope = manager.world_dir
    if manager.branch:
        if manager.branch in {".", ".."} or "/" in manager.branch or "\\" in manager.branch:
            return {}
        scope = scope / "branches" / manager.branch
    directory = scope / "maps" / planet
    root = pyramid_root(directory)
    index_only = asset == "windows/index.json"
    if asset and not index_only and not re.fullmatch(r"windows/[a-f0-9]{64}\.json", asset):
        return {}
    if not (root / "current").is_file():
        return {}
    from .terrain_pyramid import TerrainPyramid, _encode
    from .water_snapshot import CUBE_SCHEMA, SCHEMA

    try:
        revision = (root / "current").read_text(encoding="utf-8").strip()
        store = TerrainPyramid.for_preview(directory, revision)
    except (OSError, ValueError, KeyError):
        return {}
    result = {}
    records = {}
    paths = (
        [store.directory / asset]
        if asset and not index_only
        else sorted((store.directory / "windows").glob("*.json"))
    )
    for path in paths:
        try:
            payload = path.read_bytes()
            digest = hashlib.sha256(payload).hexdigest()
            if path.stem != digest:
                continue
            data = json.loads(payload)
            if (
                data["schema"] not in {SCHEMA, CUBE_SCHEMA}
                or data["parent"] != store.revision
                or data["planet"] != planet
                or data["state"] not in {"accepted", "display"}
                or not isinstance(data["river_sections"], list)
                or not data["tiles"]
                or _encode(
                    store.around(
                        **data["view"],
                        tier=data["requested_tier"],
                        review=data.get("rejection", {}).get("revision"),
                        pair=data.get("pair"),
                        allow_fallback=bool(data.get("fallback")),
                    )
                )
                != payload
            ):
                continue
            records[digest] = _record(data)
        except (OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError):
            continue
        if not index_only:
            result[f"windows/{path.name}"] = payload
    if records and (not asset or index_only):
        index = {"parent": store.revision, "planet": planet, "windows": records}
        result["windows/index.json"] = json.dumps(index, sort_keys=True).encode("utf-8")
    return result


@dataclass(frozen=True)
class PublishedTerrain:
    root: Path
    manifest: bytes
    revision: str
    assets: frozenset[str]
    counts: dict[str, int]

    @property
    def metadata(self) -> dict[str, Any]:
        return {"revision": self.revision, "tiles": self.counts}


def published_terrain(manager: MapManager, planet: str) -> PublishedTerrain | None:
    """Use the current scope's adoption and the effective terrain source."""
    scope = manager.world_dir
    if manager.branch:
        if manager.branch in {".", ".."} or "/" in manager.branch or "\\" in manager.branch:
            return None
        scope = scope / "branches" / manager.branch
    root = scope / "maps" / planet / "refinement" / PYRAMID_DIRECTORY
    truth = manager.find_map_artifact(planet, "truth_json")
    if truth is None or not (manifest_path := root / "native.json").is_file():
        return None
    try:
        payload = manifest_path.read_bytes()
        manifest = json.loads(payload)
        source = json.loads(truth.read_text(encoding="utf-8"))
        if (
            manifest["schema"] != SCHEMA
            or manifest["registration"] != "global-equirectangular-pixel-centre"
            or manifest["source_elevation_sha256"] != source["sha256"]
            or manifest["native_shape_yx"] != [source["height"], source["width"]]
            or manifest["radius_km"] != source["radius_km"]
        ):
            return None
        assets = set()
        counts = {"90m": 0, "30m": 0}
        records = manifest["records"]
        for record in records.values():
            path, digest = record["path"], record["sha256"]
            if path != f"assets/{digest}.f32" or not ASSET_NAME.fullmatch(path):
                return None
            if not (root / path).is_file():
                return None
            assets.add(path)
            if record["state"] == "adopted" and record["level"] in counts:
                counts[record["level"]] += 1
        proof = manifest.get("water_readback")
        if proof is not None:
            path, digest = proof["path"], proof["sha256"]
            if path != f"assets/{digest}.json" or not ASSET_NAME.fullmatch(path):
                return None
            if not (root / path).is_file():
                return None
            assets.add(path)
    except (OSError, UnicodeError, ValueError, AttributeError, KeyError, TypeError):
        return None
    if not any(counts.values()):
        return None
    return PublishedTerrain(
        root, payload, hashlib.sha256(payload).hexdigest(), frozenset(assets), counts
    )
