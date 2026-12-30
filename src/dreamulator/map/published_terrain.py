"""Read the optional, content-addressed terrain pyramid for a map scope."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from .window_catalog import catalog, collect, record, revision_dir

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.manager import MapManager

    from .terrain_pyramid import TerrainPyramid

PYRAMID_DIRECTORY = "terrain-pyramid"
SCHEMA = "dreamulator-terrain-native-authority-v1"
ASSET_NAME = re.compile(r"assets/([a-f0-9]{64})\.(?:f32|json)")


def pyramid_root(planet_dir: Path) -> Path:
    return planet_dir / "refinement" / PYRAMID_DIRECTORY / "root"


def overview_revision(directory: Path) -> str | None:
    """Cheap discovery only. region_overview checks the root and its inputs before use."""
    from .water_columns import column_path

    root = pyramid_root(directory)
    try:
        revision = (root / "current").read_text(encoding="utf-8").strip()
        if not re.fullmatch("[0-9a-f]{64}", revision):
            return None
        folder = revision_dir(root, revision)
        if column_path(folder, "catchment_km2").is_file() and (folder / "manifest.json").is_file():
            return revision
    except OSError:
        pass
    return None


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
    try:
        result = collect(revision_dir(root, revision), revision, planet)
        if (root / "current").read_text(encoding="utf-8").strip() == revision:
            return result
    except (OSError, KeyError, TypeError, ValueError):
        pass
    return None


def verified_window(
    store: TerrainPyramid, planet: str, digest: str
) -> tuple[bytes, dict[str, Any]]:
    """Reconstruct the pinned view from the current pair before trusting its contents."""
    from .terrain_pyramid import _encode
    from .water_snapshot import CUBE_SCHEMA, SCHEMA

    if not re.fullmatch("[a-f0-9]{64}", digest):
        raise ValueError("Expected a full window SHA-256")
    payload = (store.directory / "windows" / f"{digest}.json").read_bytes()
    if hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError("Corrupt registered window")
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
        raise ValueError("Window does not match the current terrain and water pair")
    return payload, data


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
    from .terrain_pyramid import TerrainPyramid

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
            digest = path.stem
            payload, data = verified_window(store, planet, digest)
            records[digest] = record(data, len(payload))
        except (OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError):
            continue
        if not index_only:
            result[f"windows/{path.name}"] = payload
    if records and (not asset or index_only):
        index = catalog(planet, store.revision, store.meta.get("grid_id"), records)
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
