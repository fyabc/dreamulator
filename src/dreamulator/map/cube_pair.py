"""Content-addressed inland terrain and monthly water on the cube tile tree."""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import re
import shutil
import zlib
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import numpy as np

from .cube_drainage import CubeDrainage, export_trial, water_coverage
from .cube_grid import Tile
from .cube_refinement import adoption_tiles
from .models import DEFAULT_VALLEY_RECIPE, Terrain720m, ValleyRecipe, WaterMode
from .region_inputs import file_sha256
from .terrain_pyramid import _encode, _sources

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable

    from .cube_refinement import CubeTerrain
    from .terrain_pyramid import TerrainPyramid

SCHEMA = "cube-inland-pair-v2"
LEGACY_SCHEMA = "cube-inland-pair-v1"
DISPLAY_SCHEMA = "cube-display-pair-v1"
SIMPLE_SCHEMA = "cube-simple-pair-v1"


def _packed(path: Path) -> Path:
    return path.with_suffix(".npz.gz")


def _pack_level(path: Path, checksum: str, base: CubePair | None) -> None:
    """Keep the canonical trial bytes and revision independent of storage encoding."""
    target = _packed(path)
    if base is not None and any(
        item["file"] == path.name and item["sha256"] == checksum for item in base.manifest["levels"]
    ):
        original = base.directory / target.name
        if original.is_file():
            try:
                target.hardlink_to(original)
            except OSError:
                shutil.copyfile(original, target)
            path.unlink()
            return
    with (
        path.open("rb") as source,
        target.open("xb") as output,
        gzip.GzipFile(filename="", fileobj=output, mode="wb", compresslevel=1, mtime=0) as archive,
    ):
        shutil.copyfileobj(source, archive, length=2**20)
    path.unlink()


def _level_digest(path: Path) -> str:
    if path.is_file():
        if _packed(path).exists():
            raise ValueError("Corrupt cube pair level: duplicate encodings")
        return file_sha256(path)
    try:
        with gzip.open(_packed(path), "rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()
    except (OSError, EOFError, zlib.error) as error:
        raise ValueError("Corrupt cube pair level") from error


@dataclass(frozen=True)
class CubePair:
    revision: str
    directory: Path
    manifest: dict[str, Any]

    @property
    def water_mode(self) -> WaterMode:
        return WaterMode(self.manifest.get("water_mode", WaterMode.STRICT))

    @staticmethod
    def recipe_for(base: CubePair | None) -> ValleyRecipe | None:
        if base is None:
            return DEFAULT_VALLEY_RECIPE
        recipe = base.manifest.get("valley_recipe")
        return ValleyRecipe(recipe) if recipe is not None else None

    @classmethod
    def build(
        cls,
        terrain: CubeTerrain,
        tiles: Iterable[Tile],
        *,
        base: CubePair | None = None,
        progress: Callable[[int], None] | None = None,
        scratch: Path | None = None,
    ) -> CubePair:
        """Only a fresh recomputation can create a pair. Never import a trial directory."""
        store = terrain.store
        directory = store.directory / "pairs"
        directory.mkdir(exist_ok=True)
        with TemporaryDirectory(dir=scratch or directory) as temporary:
            staged = Path(temporary) / "pair"
            report = export_trial(terrain, tiles, staged, base=base, progress=progress)
            if not report["passed"]:
                failed = [
                    entry["depth"] for entry in report["levels"] if not entry["audit"]["passed"]
                ]
                reason = f"depths {failed}" if failed else "lake spill feedback"
                raise ValueError(
                    f"Cube water rejected at {reason}; use --trial-output for diagnostics"
                )
            if terrain.water_mode == WaterMode.SIMPLE:
                report.update(schema=SIMPLE_SCHEMA, state="display")
            elif terrain.water_mode == WaterMode.DISPLAY:
                report.update(schema=DISPLAY_SCHEMA, state="display")
            else:
                report.update(schema=SCHEMA, state="accepted")
            payload = _encode(report)
            revision = hashlib.sha256(payload).hexdigest()
            target = directory / revision
            if not target.exists():
                for level in report["levels"]:
                    _pack_level(staged / level["file"], level["sha256"], base)
            (staged / "trial.json").unlink()
            (staged / "manifest.json").write_bytes(payload)
            cls._read(store, revision, staged)
            inputs = store.meta["inputs"]
            if _sources(store.planet, inputs, cube_target=True) != inputs:
                raise ValueError("Stale terrain or climate during cube refinement")
            if not target.exists():
                staged.rename(target)
        return cls.open(store, revision)

    @classmethod
    def open(cls, store: TerrainPyramid, revision: str) -> CubePair:
        if not re.fullmatch("[0-9a-f]{64}", revision):
            raise ValueError("Expected a full cube pair revision")
        return cls._read(store, revision, store.directory / "pairs" / revision)

    @classmethod
    def _read(cls, store: TerrainPyramid, revision: str, directory: Path) -> CubePair:
        payload = (directory / "manifest.json").read_bytes()
        if hashlib.sha256(payload).hexdigest() != revision:
            raise ValueError("Corrupt cube pair manifest")
        manifest = json.loads(payload)
        mode = {DISPLAY_SCHEMA: WaterMode.DISPLAY, SIMPLE_SCHEMA: WaterMode.SIMPLE}.get(
            manifest.get("schema"), WaterMode.STRICT
        )
        display = mode != WaterMode.STRICT
        if (
            store.grid is None
            or manifest.get("schema") not in (SCHEMA, LEGACY_SCHEMA, DISPLAY_SCHEMA, SIMPLE_SCHEMA)
            or manifest.get("state") != ("display" if display else "accepted")
            or manifest.get("water_mode", "strict") != mode
            or manifest.get("valley_recipe") not in (None, *ValleyRecipe)
            or (
                manifest.get("valley_recipe") is not None
                and manifest.get("terrain_720m") != Terrain720m.VALLEYS
            )
            or (display and manifest.get("strict_verified") is not False)
            or manifest.get("root") != store.revision
            or manifest.get("grid_id") != store.grid.grid_id
            or manifest.get("passed") is not True
            or not manifest.get("levels")
            or any(not item["passed"] for item in manifest["lakes"])
        ):
            raise ValueError("Stale or incomplete cube pair")
        levels = manifest["levels"]
        legacy = manifest["schema"] == LEGACY_SCHEMA
        key = "tiles" if legacy else "cores"
        if any(not level.get(key) for level in levels):
            raise ValueError("Missing cube core coverage")
        plan = water_coverage(
            store.grid,
            (Tile(*entry) for entry in levels[-1][key]),
            retained=(Tile(*entry) for level in levels[:-1] for entry in level[key]),
        )
        if list(plan) != [level["depth"] for level in levels]:
            raise ValueError("Incomplete cube parent coverage")
        for level in levels:
            depth = level["depth"]
            filename = f"depth-{depth}.npz"
            cores = plan[depth]
            tiles = cores if legacy else tuple(sorted(adoption_tiles(store.grid, cores)))
            if "td" in level and (depth not in (3, 4) or len(level["td"]) != len(tiles)):
                raise ValueError("Incomplete cube TD provenance")
            if (
                tuple(Tile(*entry) for entry in level[key]) != cores
                or tuple(Tile(*entry) for entry in level["tiles"]) != tiles
                or level["audit"]["passed"] is not True
                or (display and level["audit"].get("strict_verified") is not False)
                or (mode == WaterMode.SIMPLE and "repair" not in level["audit"])
                or level["file"] != filename
                or _level_digest(directory / filename) != level["sha256"]
            ):
                raise ValueError("Corrupt cube pair level")
        return cls(revision, directory, manifest)

    def cores(self) -> tuple[Tile, ...]:
        return tuple(
            Tile(*entry)
            for level in self.manifest["levels"]
            for entry in level.get("cores", level["tiles"])
        )

    def restore(self, terrain: CubeTerrain, plan: dict[int, tuple[Tile, ...]]) -> None:
        """Reuse cores, recomputing the transition when its core or parent changes."""
        if self.manifest["root"] != terrain.store.revision or (
            self.manifest["terrain_720m"] != terrain.method.value
        ):
            raise ValueError("Mismatched cube root or terrain generator")
        verified = self.open(terrain.store, self.revision)
        if (
            verified.water_mode != terrain.water_mode
            or self.recipe_for(verified) != terrain.valley_recipe
        ):
            raise ValueError("Cannot mix cube water modes or valley recipes")
        unchanged = verified.manifest["schema"] != LEGACY_SCHEMA
        for level in verified.manifest["levels"]:
            cores = {Tile(*entry) for entry in level.get("cores", level["tiles"])}
            unchanged = unchanged and cores == set(plan[level["depth"]])
            field = terrain.fields.get(level["depth"])
            if (field is not None) != ("td" in level):
                raise ValueError("Cannot change an existing cube terrain generator")
            if field is not None:
                for entry, record in zip(level["tiles"], level["td"], strict=True):
                    if any(record.get(key) != value for key, value in field.identity.items()):
                        raise ValueError("Mismatched cube TD recipe")
                    terrain.records[Tile(*entry)] = record
            patch = verified.read(level["depth"])
            size = terrain.grid.level(patch.depth).size
            for entry in level["tiles"]:
                tile = Tile(*entry)
                if not unchanged and tile not in cores:
                    continue
                face, left, top, right, bottom = terrain.grid.bounds(tile)
                rows = face * size + np.arange(top, bottom)[:, None]
                pixels = rows * size + np.arange(left, right)
                indices = np.searchsorted(patch.pixels, pixels)
                if np.any(indices >= len(patch.pixels)) or not np.array_equal(
                    patch.pixels[indices], pixels
                ):
                    raise ValueError("Incomplete cube terrain tile")
                ground = patch.ground_m[indices]
                ground.flags.writeable = False
                terrain.cache[tile] = ground
                terrain.pinned.add(tile)

    def archive(self, depth: int) -> np.lib.npyio.NpzFile:
        if not 2 <= depth <= len(self.manifest["levels"]) + 1:
            raise ValueError("No cube pair coverage at this depth")
        level = self.manifest["levels"][depth - 2]
        path = self.directory / level["file"]
        if path.is_file():
            return np.lib.npyio.NpzFile(path, allow_pickle=False)
        buffer = io.BytesIO()
        with gzip.open(_packed(path), "rb") as source:
            shutil.copyfileobj(source, buffer, length=2**20)
        buffer.seek(0)
        return np.lib.npyio.NpzFile(buffer, allow_pickle=False, own_fid=True)

    def read(self, depth: int) -> CubeDrainage:
        with self.archive(depth) as data:
            fields = {name: data[name] for name in data.files}
        level = self.manifest["levels"][depth - 2]
        for values in fields.values():
            values.flags.writeable = False
        return CubeDrainage(
            self.manifest["root"],
            self.manifest["terrain_720m"],
            depth,
            audit=level["audit"],
            **fields,
        )
