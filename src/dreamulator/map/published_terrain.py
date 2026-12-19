"""Read the optional, content-addressed terrain pyramid for a map scope."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.manager import MapManager

PYRAMID_DIRECTORY = "terrain-pyramid"
SCHEMA = "dreamulator-terrain-native-authority-v1"
ASSET_NAME = re.compile(r"assets/([a-f0-9]{64})\.(?:f32|json)")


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
