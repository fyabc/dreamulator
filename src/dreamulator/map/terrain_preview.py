"""Explicit, immutable native terrain previews anchored to a joint pyramid revision."""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import numpy as np

from .published_terrain import ASSET_NAME, SCHEMA, pyramid_root
from .td_core import native_subdivision_plan
from .terrain_pyramid import TerrainPyramid, _encode
from .window_catalog import revision_dir

if TYPE_CHECKING:
    from .manager import MapManager

Box = tuple[int, int, int, int]


def _digest(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _put(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=path.parent) as staging:
        temporary = Path(staging) / path.name
        temporary.write_bytes(payload)
        temporary.replace(path)


class TerrainPreview:
    """Build a complete preview set. Never update the joint pointer or adoption manifest."""

    def __init__(self, store: TerrainPyramid) -> None:
        self.store = store
        self.directory = store.directory / "preview"
        truth = store.truth
        plan = native_subdivision_plan(store.meta["radius_km"], truth.height)
        self.scales: dict[str, int] = plan["subdivisions_per_native_pixel"]
        self.records: dict[str, dict[str, Any]] = {}
        self.manifest = {
            "schema": SCHEMA,
            "registration": "global-equirectangular-pixel-centre",
            "native_shape_yx": [truth.height, truth.width],
            "radius_km": store.meta["radius_km"],
            "source_elevation_sha256": store.meta["pixels_sha256"],
            "grid_version": _digest(_encode(plan)),
            "root_revision": store.revision,
            "planet": store.meta["planet"],
            "subdivisions_per_native_pixel": self.scales,
            "records": self.records,
        }

    def _validate(self, key: str, record: dict[str, Any]) -> None:
        level = record["level"]
        factor = self.scales[level]
        box = record["box_yx"]
        top, left, bottom, right = box
        truth = self.store.truth
        if (
            not key
            or any(type(value) is not int for value in box)
            or not 0 <= top < bottom <= truth.height * factor
            or not 0 <= left < right <= truth.width * factor
            or record["encoding"] != "float32-le-m"
            or record["path"] != f"assets/{record['sha256']}.f32"
            or not ASSET_NAME.fullmatch(record["path"])
        ):
            raise ValueError("Invalid native preview tile")
        for other_key, other in self.records.items():
            if other_key == key or other["level"] != level:
                continue
            north, west, south, east = other["box_yx"]
            if north < bottom and top < south and west < right and left < east:
                raise ValueError("Overlapping preview tiles")
        if level == "overview":
            if record["state"] != "reference" or any(
                record[field] is not None for field in ("parent", "parent_sha256", "parent_version")
            ):
                raise ValueError("Invalid preview root")
            return
        parent = self.records[record["parent"]]
        if (
            record["state"] != "candidate"
            or not isinstance(record["inference"], dict)
            or not record["inference"]
            or parent["level"] != list(self.scales)[list(self.scales).index(level) - 1]
            or record["parent_sha256"] != parent["sha256"]
            or record["parent_version"] != _digest(_encode(parent))
        ):
            raise ValueError("Stale preview parent or missing inference configuration")
        ratio, remainder = divmod(factor, self.scales[parent["level"]])
        north, west, south, east = parent["box_yx"]
        if (
            remainder
            or any(value % ratio for value in box)
            or not north * ratio <= top < bottom <= south * ratio
            or not west * ratio <= left < right <= east * ratio
        ):
            raise ValueError("Unaligned preview tile")

    def add(
        self,
        key: str,
        level: str,
        box: Box,
        elevation_m: np.ndarray,
        *,
        parent: str | None = None,
        inference: dict[str, Any] | None = None,
    ) -> None:
        if key in self.records:
            raise ValueError("Duplicate preview tile")
        top, left, bottom, right = box
        values = np.asarray(elevation_m, dtype="<f4")
        if values.shape != (bottom - top, right - left) or not np.isfinite(values).all():
            raise ValueError("Invalid preview elevation grid")
        payload = values.tobytes()
        digest = _digest(payload)
        source = self.records[parent] if parent is not None else None
        record: dict[str, Any] = {
            "level": level,
            "box_yx": list(box),
            "encoding": "float32-le-m",
            "state": "reference" if parent is None else "candidate",
            "parent": parent,
            "parent_sha256": source["sha256"] if source else None,
            "parent_version": _digest(_encode(source)) if source else None,
            "sha256": digest,
            "path": f"assets/{digest}.f32",
            "inference": inference,
        }
        self._validate(key, record)
        _put(self.directory / record["path"], payload)
        self.records[key] = json.loads(_encode(record))

    def read(self, key: str) -> np.ndarray:
        record = self.records[key]
        self._validate(key, record)
        top, left, bottom, right = record["box_yx"]
        payload = (self.directory / record["path"]).read_bytes()
        if _digest(payload) != record["sha256"]:
            raise ValueError("Corrupt preview elevation")
        values = np.frombuffer(payload, dtype="<f4").reshape(bottom - top, right - left)
        if not np.isfinite(values).all():
            raise ValueError("Non-finite preview elevation")
        if record["level"] == "overview":
            truth = self.store.truth
            expected = truth.metres(truth.values[top:bottom, left:right]).astype("<f4")
            if not np.array_equal(values, expected):
                raise ValueError("Preview reference differs from the joint root")
        return values

    def _check(self) -> None:
        if not any(record["state"] == "candidate" for record in self.records.values()):
            raise ValueError("Empty preview")
        for key in self.records:
            self.read(key)
        current = self.store.directory.parent / "current"
        if current.read_text(encoding="utf-8").strip() != self.store.revision:
            raise ValueError("Stale joint root")

    def publish(self) -> str:
        self._check()
        payload = _encode(self.manifest)
        revision = _digest(payload)
        _put(self.directory / f"{revision}.json", payload)
        index = {"parent": self.store.revision, "revision": revision}
        _put(self.directory / "index.json", _encode(index))
        return revision

    @classmethod
    def open(cls, store: TerrainPyramid) -> TerrainPreview:
        preview = cls(store)
        index = json.loads((preview.directory / "index.json").read_bytes())
        revision = index["revision"]
        if index["parent"] != store.revision or not re.fullmatch("[0-9a-f]{64}", revision):
            raise ValueError("Invalid preview index")
        payload = (preview.directory / f"{revision}.json").read_bytes()
        preview.records.update(json.loads(payload)["records"])
        if _digest(payload) != revision or _encode(preview.manifest) != payload:
            raise ValueError("Stale or corrupt terrain preview")
        preview._check()
        return preview


def published_preview(manager: MapManager, planet: str) -> dict[str, Path]:
    """Fail closed as one set, including every neighbour used for inference."""
    scope = manager.world_dir
    if manager.branch:
        if manager.branch in {".", ".."} or "/" in manager.branch or "\\" in manager.branch:
            return {}
        scope = scope / "branches" / manager.branch
    directory = scope / "maps" / planet
    root = pyramid_root(directory)
    try:
        current = (root / "current").read_text(encoding="utf-8").strip()
        if not re.fullmatch("[0-9a-f]{64}", current):
            return {}
        if not (revision_dir(root, current) / "preview/index.json").is_file():
            return {}
        preview = TerrainPreview.open(TerrainPyramid.for_preview(directory, current))
        if preview.manifest["planet"] != planet:
            return {}
        revision = _digest(_encode(preview.manifest))
        names = [
            "index.json",
            f"{revision}.json",
            *(item["path"] for item in preview.records.values()),
        ]
        return {f"preview/{name}": preview.directory / name for name in names}
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        AttributeError,
        RuntimeError,
        subprocess.SubprocessError,
    ):
        return {}
