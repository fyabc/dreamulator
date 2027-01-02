"""Joint terrain and drainage authority on the native grid of the refinement store."""

from __future__ import annotations

import hashlib
import json
import math
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar
from dataclasses import fields
from functools import lru_cache
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import numpy as np

from dreamulator.build_origin import CONTRACT
from dreamulator.utils.resources import cpu_quota, worker_budget

from .cube_grid import DEFAULT_FACE_PIXELS, ROOT, CubeGrid, Tile
from .layout import PlanetLayout
from .pipeline_types import ValleySettings
from .published_terrain import pyramid_root
from .region_inputs import file_sha256
from .terrain_truth import (
    TruthRaster,
    decode_metres,
    read_cube_codes,
    read_truth,
    truth_pixel_sha256,
)
from .water_columns import (
    column_buffer,
    column_digest,
    column_path,
    read_column,
    release_pages,
    write_columns,
)
from .water_snapshot import SCHEMA
from .window_catalog import registered, revision_dir
from .world_hydrology import OCEAN, RIVER_AREA_KM2, RIVER_Q_M3S, WorldWater, solve_world_water
from .world_runoff import ClimateRunoff

WORLD_SCHEMA = "terrain-pyramid-root-v1"
CUBE_SCHEMA = "terrain-pyramid-cube-v1"
CUBE_ROUTING: str = CONTRACT["cube_routing"]
ROUTING = "spherical-two-ring-v1"
TILE_PX = 256
_CUBE_FIELDS = ("catchment_km2", "lake_basins", "lake_shores")
_FIELDS = tuple(
    field.name for field in fields(WorldWater) if field.name not in ("budget", *_CUBE_FIELDS)
)
_INPUTS = (
    "truth_json",
    "mesh_combined",
    "climate_metadata_json",
    "climate_monthly_msgpack",
    "climate_monthly_npz",
)


def _encode(data: dict[str, Any]) -> bytes:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _tile_index(truth: TruthRaster, water: WorldWater) -> dict[str, str]:
    """Address native tile views without copying the TIFF or breaking the drainage graph."""
    result = {}
    channels = (
        truth.values,
        water.bodies,
        water.receiver,
        water.discharge_m3s,
        water.active_months,
    )
    for top in range(0, truth.height, TILE_PX):
        for left in range(0, truth.width, TILE_PX):
            digest = hashlib.sha256()
            for channel in channels:
                digest.update(channel[top : top + TILE_PX, left : left + TILE_PX].tobytes())
            result[f"truth/{top // TILE_PX}/{left // TILE_PX}"] = digest.hexdigest()
    return result


def tile_key(tile: Tile) -> str:
    return f"{tile.depth}/{tile.x}/{tile.y}"


def _cube_index(grid: CubeGrid, ground: np.ndarray, water: WorldWater) -> dict[str, str]:
    if water.catchment_km2 is None:
        raise ValueError("Missing contributing areas for cube drainage")
    channels = (
        ground,
        water.bodies,
        water.receiver,
        water.discharge_m3s,
        water.active_months,
        water.catchment_km2,
    )
    size = grid.level(1).size
    if any(channel.shape != (6, size, size) for channel in channels):
        raise ValueError("Inconsistent cube root shapes")

    def fingerprint(tile: Tile) -> tuple[str, str]:
        face, left, top, right, bottom = grid.bounds(tile)
        digest = hashlib.sha256()
        for channel in channels:
            digest.update(np.ascontiguousarray(channel[face, top:bottom, left:right]))
        return tile_key(tile), digest.hexdigest()

    tiles = grid.children(ROOT)
    if ground.nbytes < 2**20 or cpu_quota() == 1:
        return dict(map(fingerprint, tiles))
    with ThreadPoolExecutor(max_workers=min(6, cpu_quota())) as pool:
        return dict(pool.map(fingerprint, tiles))


def _native_identity(meta: dict[str, Any]) -> str:
    """Bind native heights and their climate registration, not solver diagnostics."""
    fields = (
        "planet_id",
        "radius_km",
        "sea_level_m",
        "encoding",
        "cube",
        "projection",
        "width",
        "height",
        "sha256",
    )
    identity = {name: meta[name] for name in fields}
    derived = meta.get("derived", {})
    identity["simulation_grid"] = derived.get("simulation_grid")
    identity["mesh"] = derived.get("mesh")
    identity["seed"] = (meta.get("provisional") or {}).get("seed")
    if "valleys_720m" in meta:
        identity["valleys_720m"] = meta["valleys_720m"]
    return hashlib.sha256(_encode(identity)).hexdigest()


@lru_cache(maxsize=4)
def _mesh_identity(
    path: Path, checksum: str, source: str | None
) -> tuple[str | None, str, str | None]:
    from .export import load_surface_grid
    from .models import CubeSurfaceGrid
    from .truth_sampling import truth_mesh_sha256

    mesh = load_surface_grid(path)
    if file_sha256(path) != checksum:
        raise ValueError("Climate simulation grid changed while reading")
    if isinstance(mesh, CubeSurfaceGrid):
        bound = truth_mesh_sha256(mesh, source=source) if source else None
        return mesh.grid_id, truth_mesh_sha256(mesh), bound
    positions = hashlib.sha256(np.ascontiguousarray(mesh.cell_xyz, dtype="<f8").tobytes())
    return None, positions.hexdigest(), None


def _native_ground(planet: Path, meta: dict[str, Any], *, regional: bool = False) -> np.ndarray:
    codes = read_cube_codes(planet, meta)
    ground = column_buffer(np.dtype("<f4"), codes.shape[1], regional)
    for face, values in enumerate(codes):
        ground[face] = decode_metres(values, meta)
    ground.setflags(write=False)
    return ground


def _sources(
    planet: Path, registered: dict[str, str] | None = None, *, cube_target: bool = False
) -> dict[str, str]:
    """Check older roots against the exact metadata contract they registered."""
    layout = PlanetLayout.for_planet(planet)
    result = {}
    for key in _INPUTS:
        path = layout.read_path(key)
        if path is None:
            if key == "climate_monthly_npz":
                continue
            raise FileNotFoundError(f"Missing {key}; build geology and monthly climate first")
        if key == "mesh_combined" and (registered is None or "mesh_combined" not in registered):
            from .cube_grid import GEOMETRY_DIGEST

            manifest = layout.read_path("truth_json")
            assert manifest is not None
            terrain = json.loads(manifest.read_bytes())
            source = terrain.get("cube", terrain).get("sha256")
            grid_id, identity, bound = _mesh_identity(path, file_sha256(path), source)
            if grid_id is not None:
                result["climate_grid"] = grid_id
                result["climate_geometry"] = GEOMETRY_DIGEST
                result["climate_terrain"] = identity
                result["climate_overlap"] = "eac-area-v1" if cube_target else "eac-center-v1"
                if registered is None and (
                    not source or terrain.get("derived", {}).get("mesh") != bound
                ):
                    raise ValueError("Climate simulation grid does not match native terrain")
            else:
                result["climate_positions"] = identity
        elif key.endswith("_json"):
            meta = json.loads(path.read_bytes())
            if key == "climate_metadata_json":
                fields = ("derived_from_truth", "grid_id", "grid_terrain_sha256")
                meta = {name: meta[name] for name in fields if name in meta}
            if key == "truth_json" and "cube" in meta:
                cube_path = layout.read_path("truth_cube")
                if cube_path is None:
                    raise ValueError("Missing native cube terrain; rebuild geology")
                result["truth_cube"] = file_sha256(cube_path)
                if registered is None or "native_truth" in registered:
                    result["native_truth"] = _native_identity(meta)
                    continue
            result[key] = hashlib.sha256(_encode(meta)).hexdigest()
        else:
            result[key] = file_sha256(path)
    return result


def _retained_truth(planet: Path, meta: dict[str, Any]) -> TruthRaster:
    """Use the author's image and mapping. Never treat the exchange PNG as elevation."""
    from .elevation_input import read_elevation_source, world_elevation_source

    world = planet.parent.parent
    branch = None
    if world.parent.name == "branches":
        world, branch = world.parent.parent, world.name
    original = world_elevation_source(world, branch, planet.name)
    if original is None or original[0].sha256 != meta["sha256"]:
        raise ValueError("Missing or changed source heightmap; rebuild geology")
    mapping = original[0].provenance.mapping
    if mapping is None or mapping.model_dump(mode="json") != meta.get("mapping"):
        raise ValueError("Changed heightmap mapping; rebuild geology")
    values = read_elevation_source(*original).metres
    if values.shape != (meta["height"], meta["width"]):
        raise ValueError("Changed heightmap dimensions; rebuild geology")
    # The retained source decoder has already converted every sample to metres.
    return TruthRaster(values, {**meta, "encoding": {"scale_m": 1.0, "offset_m": 0.0}})


def _checked_truth(planet: Path) -> tuple[dict[str, Any], TruthRaster | None]:
    manifest = PlanetLayout.for_planet(planet).read_path("truth_json")
    if manifest is not None:
        meta = json.loads(manifest.read_bytes())
        if "cube" in meta:
            return meta, None
        if meta.get("encoding", {}).get("kind") == "retained_source":
            return meta, _retained_truth(planet, meta)
    truth = read_truth(planet)
    if (
        truth is None
        or truth.values.dtype != np.uint16
        or truth.values.shape != (truth.height, truth.width)
        or truth_pixel_sha256(truth.values) != truth.meta["sha256"]
    ):
        raise ValueError("Invalid terrain truth or pixel digest")
    return truth.meta, truth


def _links(water: WorldWater) -> np.ndarray:
    """Two columns sorted by downstream ID, including links across snapshot boundaries."""
    codes = water.bodies.ravel()
    pixels = np.flatnonzero(codes > 0)
    mouths = pixels[codes[pixels] == pixels + 1]
    sources = codes[mouths]
    targets = codes[water.receiver.ravel()[mouths]]
    spills = np.flatnonzero(water.lake_outflow_m3s > 0)
    downstream = water.lake_outlets[spills].copy()
    while np.any(dry := (codes[downstream] == 0) & (water.receiver.ravel()[downstream] >= 0)):
        downstream[dry] = water.receiver.ravel()[downstream[dry]]
    sources = np.concatenate((sources, -spills.astype(np.int32) - 1))
    targets = np.concatenate((targets, codes[downstream]))
    if water.lake_shores is not None and np.any(targets == 0):
        ends = np.concatenate((water.receiver.ravel()[mouths], downstream))[targets == 0]
        if not np.isin(ends, water.dry_ends()["pixel"]).all():
            raise ValueError("Unregistered dry river endpoint")
        sources, targets = sources[targets != 0], targets[targets != 0]
    if np.any(targets == 0) or np.any(sources == targets):
        raise ValueError("Broken river or lake connection")
    return np.column_stack((targets, sources))[np.argsort(targets, kind="stable")]


def _check_root_budget(width: int, height: int, cube_size: int | None, *, native: bool) -> None:
    """Budget the peak phase, not the sum of non-overlapping flood and runoff buffers."""
    if native and cube_size is not None:
        memory = 80 * 6 * cube_size**2
    else:
        memory = max(128 * width * height, 192 * 6 * (cube_size or 0) ** 2)
    worker_budget(memory + 2**30, cap=1)


def build_world_hydrology(
    planet: Path, *, cube_size: int | None = None, activate: bool = True
) -> str:
    """Publish nothing until all outputs and the original inputs have been checked."""
    meta, truth = _checked_truth(planet)
    native = meta.get("cube")
    if meta.get("encoding", {}).get("kind") == "retained_source":
        expected = meta.get("water_face_pixels")
        if type(expected) is not int or (cube_size is not None and expected != cube_size):
            raise ValueError("Expected the registered heightmap water grid; rebuild geology")
        cube_size = expected
    if native is not None:
        if cube_size is not None and cube_size != native["face_pixels"]:
            raise ValueError("Native cube terrain cannot be resized during hydrology registration")
        cube_size = int(native["face_pixels"])
    inputs = _sources(planet, cube_target=cube_size is not None)
    if meta["width"] != 2 * meta["height"]:
        raise ValueError("Expected a registered 2:1 terrain truth")
    if meta["width"] > 8192 or meta["projection"] != "equirectangular":
        raise ValueError("Whole-world hydrology supports equirectangular truth up to 8192 pixels")
    if cube_size is not None and not 2 <= cube_size <= DEFAULT_FACE_PIXELS:
        raise ValueError("Unsupported cube face size")
    _check_root_budget(meta["width"], meta["height"], cube_size, native=native is not None)
    meta_path = PlanetLayout.for_planet(planet).read_path("climate_metadata_json")
    if meta_path is None:
        raise FileNotFoundError("Missing climate metadata")
    climate_meta = json.loads(meta_path.read_text(encoding="utf-8"))
    if climate_meta.get("derived_from_truth") != meta["sha256"]:
        raise ValueError("Stale or unregistered climate; rebuild climate for this terrain")
    if "climate_grid" in inputs and (
        climate_meta.get("grid_id") != inputs["climate_grid"]
        or climate_meta.get("grid_terrain_sha256") != inputs["climate_terrain"]
    ):
        raise ValueError("Stale climate grid or terrain; rebuild climate before hydrology")
    radius = float(meta["radius_km"])
    sea = float(meta["sea_level_m"])
    climate = ClimateRunoff.read(planet)
    extra = {}
    layout: dict[str, Any]
    if cube_size is None:
        assert truth is not None
        water = solve_world_water(truth.metres(), radius, sea, climate)
        layout = {
            "schema": WORLD_SCHEMA,
            "routing": ROUTING,
            "width": truth.width,
            "height": truth.height,
            "tile_px": TILE_PX,
            "tiles": _tile_index(truth, water),
        }
    else:
        from .cube_hydrology import solve_cube_water
        from .cube_remap import remap_truth

        grid = CubeGrid.plan(radius, cube_size)
        if native is None:
            assert truth is not None
            ground = remap_truth(truth, cube_size)
        else:
            ground = _native_ground(planet, meta)
        water, areas, months = solve_cube_water(ground, radius, climate, sea)
        del areas
        for name in _CUBE_FIELDS:
            extra[name] = getattr(water, name)
        if native is None or sys.platform == "emscripten":
            extra["elevation_m"] = ground
        layout = {
            "schema": CUBE_SCHEMA,
            "routing": CUBE_ROUTING,
            "river_area_km2": RIVER_AREA_KM2,
            "projection": "eac-v1",
            "registration": "native-eac-v1" if native else "spherical-overlap-v1",
            "grid_id": grid.grid_id,
            "face_pixels": cube_size,
            "tiles": _cube_index(grid, ground, water),
            "monthly_routing": months,
        }
    links = _links(water)
    root = pyramid_root(planet)
    root.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=root) as temporary:
        staging = Path(temporary) / "product"
        staging.mkdir()
        channels = {name: getattr(water, name) for name in _FIELDS}
        hashes = write_columns(
            staging, {**channels, "links": links, **extra}, native=native is not None
        )
        if native is not None and "elevation_m" not in hashes:
            hashes["elevation_m"] = column_digest(ground)
            del ground
        manifest = {
            **layout,
            "planet": meta["planet_id"],
            "inputs": inputs,
            "pixels_sha256": (native or meta)["sha256"],
            "radius_km": radius,
            "sea_level_m": sea,
            "channel_q_m3s": RIVER_Q_M3S["truth"],
            "river_q_m3s": RIVER_Q_M3S,
            "budget": water.budget,
            "river_reaches": int(np.count_nonzero(links[:, 1] > 0)),
            "files": hashes,
        }
        del channels, water, extra, climate
        payload = _encode(manifest)
        revision = hashlib.sha256(payload).hexdigest()
        (staging / "manifest.json").write_bytes(payload)
        if _sources(planet, cube_target=cube_size is not None) != inputs:
            raise ValueError("The terrain or climate changed during the calculation")
        target = revision_dir(root, revision)
        if not target.exists():
            staging.rename(target)
        else:
            manifest_path = target / "manifest.json"
            if manifest_path.exists() and manifest_path.read_bytes() != payload:
                raise ValueError("Conflicting hydrology root at the same revision path")
            for name, expected in hashes.items():
                if native is not None and name == "elevation_m":
                    cached = column_path(target, name)
                    if cached.is_file() and file_sha256(cached) != expected:
                        cached.unlink()
                    continue
                try:
                    read_column(target, name, expected, cube_size or 0)
                except (FileNotFoundError, ValueError):
                    fresh = column_path(staging, name)
                    fresh.replace(target / fresh.name)
            if not manifest_path.exists():
                (staging / "manifest.json").replace(manifest_path)
        TerrainPyramid(planet, revision)
        if activate:
            pointer = Path(temporary) / "current"
            pointer.write_text(revision, encoding="utf-8")
            pointer.replace(root / "current")
    return revision


def _ref(code: int) -> str | None:
    if code == OCEAN:
        return "ocean"
    if code < 0:
        return f"lake/{-code}"
    return f"river/{code - 1}" if code else None


_Stamps = tuple[tuple[Path, int, int, int, int], ...]
_verified_native: ContextVar[tuple[str, _Stamps] | None] = ContextVar(
    "verified_native", default=None
)


def _root_paths(directory: Path) -> list[Path]:
    paths = [
        directory / "manifest.json",
        *(column_path(directory, key) for key in (*_FIELDS, "links")),
    ]
    catchment = column_path(directory, "catchment_km2")
    elevation = directory / "elevation_m.npy"
    if elevation.exists() or catchment.exists():
        if not catchment.is_file():
            raise ValueError("Missing cube catchments; run region hydrology-build")
        paths.append(catchment)
        if elevation.exists():
            paths.append(elevation)
        paths.extend(
            directory / f"{key}.npy"
            for key in _CUBE_FIELDS[1:]
            if (directory / f"{key}.npy").exists()
        )
    return paths


def _stamps(paths: list[Path]) -> _Stamps:
    stamps = []
    for path in paths:
        info = path.stat()
        stamps.append((path, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns))
    return tuple(stamps)


@lru_cache(maxsize=1)
def _open_checked(planet: Path, revision: str, stamps: _Stamps) -> TerrainPyramid:
    return TerrainPyramid(planet, revision)


class StaleHydrologyError(ValueError):
    """A registered global solution no longer matches its source data."""


def checked_water_manifest(payload: bytes, revision: str) -> dict[str, Any]:
    """Check the root identity and routing contract without reading the terrain or columns."""
    if hashlib.sha256(payload).hexdigest() != revision:
        raise ValueError("Corrupt hydrology manifest")
    meta: dict[str, Any] = json.loads(payload)
    if not isinstance(meta, dict):
        raise ValueError("Invalid hydrology manifest")
    cube = meta.get("schema") == CUBE_SCHEMA
    if (
        meta.get("schema") not in (WORLD_SCHEMA, CUBE_SCHEMA)
        or meta.get("routing") != (CUBE_ROUTING if cube else ROUTING)
        or (
            cube
            and (
                meta.get("river_area_km2") != RIVER_AREA_KM2
                or meta.get("river_q_m3s") != RIVER_Q_M3S
            )
        )
    ):
        raise StaleHydrologyError("Stale hydrology: rebuild with the current routing algorithm")
    return meta


def _registered_meta(planet: Path, directory: Path, revision: str) -> dict[str, Any]:
    meta = checked_water_manifest((directory / "manifest.json").read_bytes(), revision)
    cube = meta["schema"] == CUBE_SCHEMA
    if meta["inputs"] != _sources(planet, meta["inputs"], cube_target=cube):
        raise StaleHydrologyError("Stale hydrology: rebuild for the current terrain and climate")
    return meta


class TerrainPyramid:
    """Open a specific checked version; subsequent requests reuse its read-only mappings."""

    @staticmethod
    def for_preview(planet: Path, revision: str) -> TerrainPyramid:
        """Reuse one checked root across asset requests until any of its files changes."""
        if not re.fullmatch("[0-9a-f]{64}", revision):
            raise ValueError("Expected a full hydrology revision")
        directory = revision_dir(pyramid_root(planet), revision)
        layout = PlanetLayout.for_planet(planet)
        paths = _root_paths(directory)
        paths.extend(
            path for key in (*_INPUTS, "truth_tif", "truth_cube") if (path := layout.read_path(key))
        )
        return _open_checked(planet, revision, _stamps(paths))

    @classmethod
    def siting_columns(cls, planet: Path, revision: str) -> tuple[np.ndarray, np.ndarray]:
        """Read only bodies and spill after a full native check in this execution context."""
        checked = _verified_native.get()
        if checked is not None and revision == checked[0]:
            directory = revision_dir(pyramid_root(planet), revision)
            if _stamps(_root_paths(directory)) == checked[1]:
                meta = _registered_meta(planet, directory, revision)
                size = meta["face_pixels"]
                return (
                    read_column(directory, "bodies", meta["files"]["bodies"], size),
                    read_column(
                        directory, "lake_outflow_m3s", meta["files"]["lake_outflow_m3s"], size
                    ),
                )
        water = cls(planet, revision).water
        return water.bodies, water.lake_outflow_m3s

    def __init__(
        self, planet: Path, revision: str | None = None, *, regional: bool = False
    ) -> None:
        root = pyramid_root(planet)
        if revision is None:
            if not (root / "current").is_file():
                raise FileNotFoundError(
                    "No joint terrain and water root; run region hydrology-build"
                )
            revision = (root / "current").read_text(encoding="utf-8").strip()
        if not re.fullmatch("[0-9a-f]{64}", revision):
            raise ValueError("Expected a full hydrology revision")
        directory = revision_dir(root, revision)
        self.revision = revision
        self.meta = _registered_meta(planet, directory, revision)
        cube = self.meta["schema"] == CUBE_SCHEMA
        terrain, truth = _checked_truth(planet)
        native = terrain.get("cube")
        if native is not None and (
            not cube
            or self.meta.get("registration") != "native-eac-v1"
            or self.meta["face_pixels"] != native["face_pixels"]
        ):
            raise ValueError("The root does not match the native cube grid")
        if (native or terrain)["sha256"] != self.meta["pixels_sha256"]:
            raise ValueError("The elevation does not match this water revision")
        self._truth = None if cube else truth
        self.valleys_720m = ValleySettings.from_dict(terrain.get("valleys_720m", {}))
        self.terrain_seed = int(
            (terrain.get("provisional") or {}).get("seed", int(self.meta["pixels_sha256"][:16], 16))
        )
        self.grid: CubeGrid | None = None
        self.elevation_m: np.ndarray | None = None
        names = (*_FIELDS, "links", "elevation_m", *_CUBE_FIELDS) if cube else (*_FIELDS, "links")
        size = self.meta["face_pixels"] if cube else 0
        if cube and not 2 <= size <= DEFAULT_FACE_PIXELS:
            raise ValueError("Unsupported cube face size")
        stamps = _stamps(_root_paths(directory)) if native is not None else None
        regional = regional and size >= 256 and native is not None

        def load(name: str) -> tuple[str, np.ndarray]:
            if (
                name == "elevation_m"
                and native is not None
                and not column_path(directory, name).exists()
            ):
                ground = _native_ground(planet, terrain, regional=regional)
                if column_digest(ground) != self.meta["files"][name]:
                    raise ValueError("Corrupt hydrology data: elevation_m")
                return name, ground
            return name, read_column(
                directory, name, self.meta["files"][name], size, regional=regional
            )

        if size >= 256 and cpu_quota() > 1:
            with ThreadPoolExecutor(max_workers=min(4, cpu_quota())) as pool:
                arrays = dict(pool.map(load, names))
        else:
            arrays = dict(map(load, names))
        self.links = arrays.pop("links")
        if cube:
            self.elevation_m = arrays.pop("elevation_m")
            self.grid = CubeGrid.plan(self.meta["radius_km"], self.meta["face_pixels"])
            if self.meta["grid_id"] != self.grid.grid_id or self.meta["projection"] != "eac-v1":
                raise ValueError("Incompatible cube grid")
        self.water = WorldWater(**arrays, budget=self.meta["budget"])
        if self.grid is not None and self.elevation_m is not None:
            tiles = _cube_index(self.grid, self.elevation_m, self.water)
        else:
            if truth is None or self.meta["tile_px"] != TILE_PX:
                raise ValueError("Corrupt terrain and water tile size")
            tiles = _tile_index(truth, self.water)
        if self.meta["tiles"] != tiles:
            raise ValueError("Corrupt terrain and water tile index")
        self._scratch = (self.elevation_m, *arrays.values()) if regional else ()
        self.release_root_pages()
        if stamps is not None and stamps == _stamps(_root_paths(directory)):
            _verified_native.set((revision, stamps))
        self.directory = directory
        self.planet = planet

    def release_root_pages(self) -> None:
        """Discard resident file pages after whole-world verification or catchment replay."""
        for values in self._scratch:
            if isinstance(values, np.ndarray):
                release_pages(values)

    @property
    def truth(self) -> TruthRaster:
        if self._truth is None:
            raise ValueError("This operation requires a longitude-latitude root, not cube tiles")
        return self._truth

    @property
    def step(self) -> float:
        return 360 / self.truth.width

    def review_inland(
        self,
        box: tuple[int, int, int, int],
        split: int,
        intermediate: np.ndarray,
        surface: np.ndarray,
        *,
        fine: tuple[tuple[int, int, int, int], np.ndarray] | None = None,
    ) -> str:
        """Pin the recomputed water audit, without promoting any candidate to a water source."""
        from .inland_review import review_inland

        report = review_inland(self, box, split, intermediate, surface, fine=fine)
        payload = _encode(report)
        revision = hashlib.sha256(payload).hexdigest()
        directory = self.directory / "reviews"
        directory.mkdir(exist_ok=True)
        with TemporaryDirectory(dir=directory) as temporary:
            staged = Path(temporary) / "review.json"
            staged.write_bytes(payload)
            current = (self.directory.parent / "current").read_text(encoding="utf-8").strip()
            inputs = self.meta["inputs"]
            if (
                current != self.revision
                or _sources(self.planet, inputs, cube_target=self.grid is not None) != inputs
            ):
                raise ValueError("Stale review parent")
            staged.replace(directory / f"{revision}.json")
        return revision

    def _rejection(
        self, revision: str, tier: str, lat: float, lon: float, pair: str | None
    ) -> dict[str, Any]:
        if not re.fullmatch("[a-f0-9]{64}", revision) or tier not in {"90m", "30m"}:
            raise ValueError("Expected a pinned fine review")
        payload = (self.directory / "reviews" / f"{revision}.json").read_bytes()
        if hashlib.sha256(payload).hexdigest() != revision:
            raise ValueError("Corrupt terrain and water review")
        report = json.loads(payload)
        if report["root"] != self.revision or report["schema"] != "inland-water-review-v1":
            raise ValueError("Stale terrain and water review")
        if pair is not None:
            from .inland_pair import InlandPair

            accepted = InlandPair.open(self, pair)
            if accepted.report["schema"] != report["schema"] or any(
                report[key] != accepted.report[key] for key in ("box", "split")
            ):
                raise ValueError("Rejected trial uses a different footprint or split")
            for level in accepted.tiers:
                expected = accepted.report["tiers"][level]
                actual = report["tiers"].get(level, {})
                if actual.get("failures") or any(
                    actual.get(key) != expected[key]
                    for key in ("ground", "receiver", "discharge_m3s", "season")
                ):
                    raise ValueError("Rejected trial does not descend from the selected pair")
        row, col = (90 - lat) / self.step, (lon + 180) / self.step
        for level in ("720m", "90m", "30m"):
            record = report["tiers"].get(level)
            if not record:
                break
            top, left, bottom, right = report["fine_box"] if level == "30m" else report["box"]
            if not (top <= row < bottom and (col - left) % self.truth.width < right - left):
                raise ValueError("View centre outside the reviewed footprint")
            if record["failures"]:
                return {"revision": revision, "tier": level, "failures": record["failures"]}
            if level == tier:
                break
        raise ValueError("No rejected ancestor in this review")

    def export_view(
        self,
        lat: float,
        lon: float,
        span_km: float,
        *,
        tier: str,
        output: Path,
        publish: bool,
        span_km_y: float | None = None,
        review: str | None = None,
        pair: str | None = None,
        allow_fallback: bool = False,
    ) -> str:
        """Pin a joint native cut; only explicitly published cuts are visible to other clients."""
        data = self.around(
            lat,
            lon,
            span_km,
            span_km_y=span_km_y,
            tier=tier,
            review=review,
            pair=pair,
            allow_fallback=allow_fallback,
        )
        data["view"] = {
            key: int(value) if float(value).is_integer() else float(value)
            for key, value in data["view"].items()
        }
        payload = _encode(data)
        digest = hashlib.sha256(payload).hexdigest()
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(payload)
        if publish:
            windows = self.directory / "windows"
            windows.mkdir(exist_ok=True)
            with TemporaryDirectory(dir=windows) as temporary:
                staging = Path(temporary) / "window.json"
                staging.write_bytes(payload)
                staging.replace(windows / f"{digest}.json")
            registered(self.directory, digest, data, len(payload))
        return digest

    def _body(self, code: int) -> dict[str, Any]:
        water = self.water
        if code == OCEAN:
            return {"kind": "ocean", "level_m": self.meta["sea_level_m"]}
        start, stop = self.links[:, 0].searchsorted([code, code + 1])
        upstream = [_ref(int(item)) for item in self.links[start:stop, 1]]
        if code < 0:
            lake = -code - 1
            outflow = float(water.lake_outflow_m3s[lake])
            target = int(water.lake_outlets[lake])
            while outflow > 0 and target >= 0 and water.bodies.flat[target] == 0:
                target = int(water.receiver.flat[target])
            resolved = outflow > 0 or water.lake_basins is not None
            return {
                "kind": "lake" if resolved else "unresolved_basin",
                "level_m": float(water.lake_levels_m[lake]) if resolved else None,
                "q_m3s": outflow,
                "upstream": upstream,
                "downstream": _ref(int(water.bodies.flat[target]))
                if outflow > 0 and target >= 0
                else None,
            }
        pixel = code - 1
        months = int(water.active_months.flat[pixel])
        target = int(water.receiver.flat[pixel])
        return {
            "kind": "perennial_river" if months == 12 else "seasonal_river",
            "regime_basis": "model_monthly_runoff",
            "active_months": months,
            "q_m3s": float(water.discharge_m3s.flat[pixel]),
            "upstream": upstream,
            "downstream": _ref(int(water.bodies.flat[target])),
        }

    def _sections(self, top: int, left: int, bottom: int, right: int) -> list[dict[str, Any]]:
        """A crossing has the same directed global endpoints and source flux on either side."""
        width = self.truth.width
        rows = np.arange(max(0, top - 2), min(self.truth.height, bottom + 2))
        cols = np.arange(left - 2, right + 2) % width
        source = (rows[:, None] * width + cols).ravel()
        source = source[self.water.bodies.ravel()[source] > 0]
        targets = self.water.receiver.ravel()[source]

        def inside(pixels: np.ndarray) -> np.ndarray:
            row, col = np.divmod(pixels, width)
            return np.asarray((top <= row) & (row < bottom) & ((col - left) % width < right - left))

        local = inside(source)
        return [
            {
                "from_pixel": int(source[index]),
                "to_pixel": int(targets[index]),
                "direction": "out" if local[index] else "in",
                "ref": _ref(int(self.water.bodies.flat[source[index]])),
                "q_m3s": float(self.water.discharge_m3s.flat[source[index]]),
            }
            for index in np.flatnonzero(local != inside(targets))
        ]

    def around(
        self,
        lat: float,
        lon: float,
        span_km: float,
        *,
        tier: str = "truth",
        span_km_y: float | None = None,
        review: str | None = None,
        pair: str | None = None,
        allow_fallback: bool = False,
    ) -> dict[str, Any]:
        """Cover the display rectangle's circumcircle plus an interpolation and river halo."""
        height = span_km if span_km_y is None else span_km_y
        if self.grid is not None:
            from .cube_view import cube_window

            if review is not None:
                raise ValueError("Longitude-latitude reviews cannot be used with cube roots")
            view = {"lat": lat, "lon": lon, "span_km": span_km, "span_km_y": height}
            return cube_window(self, view, tier, pair, allow_fallback)
        if not (
            -90 < lat < 90
            and -180 <= lon <= 180
            and 0 < span_km < math.inf
            and 0 < height < math.inf
        ):
            raise ValueError("Invalid window centre or span")
        angle = math.hypot(span_km, height) / (2 * self.meta["radius_km"])
        dy = math.degrees(angle)
        if abs(lat) + dy >= 90:
            raise ValueError("Polar snapshot export is not supported")
        dx = math.degrees(math.asin(math.sin(angle) / math.cos(math.radians(lat))))
        extent = (
            (90 - lat - dy) / self.step,
            (180 + lon - dx) / self.step,
            (90 - lat + dy) / self.step,
            (180 + lon + dx) / self.step,
        )
        result = self._native_window(extent, tier, pair, halo=2, allow_fallback=allow_fallback)
        result["view"] = {"lat": lat, "lon": lon, "span_km": span_km, "span_km_y": height}
        if review is not None:
            result["rejection"] = self._rejection(review, tier, lat, lon, pair)
            result["fallback"] = "joint_water_rejected"
        return result

    def window(
        self,
        *,
        top: int,
        left: int,
        bottom: int,
        right: int,
        tier: str = "truth",
        pair: str | None = None,
        allow_fallback: bool = False,
    ) -> dict[str, Any]:
        """Export a half-open native rectangle with global reach identities and flows."""
        return self._native_window(
            (top, left, bottom, right), tier, pair, halo=0, allow_fallback=allow_fallback
        )

    def _native_window(
        self,
        extent: tuple[float, float, float, float],
        tier: str,
        pair: str | None,
        *,
        halo: int,
        allow_fallback: bool,
    ) -> dict[str, Any]:
        truth = self.truth
        if tier not in {"truth", "720m", "90m", "30m"}:
            raise ValueError("Unknown requested tier")
        if pair is not None:
            from .inland_pair import InlandPair
            from .inland_view import inland_window

            if tier == "truth":
                raise ValueError("A pinned native pair requires a fine tier")
            fine = inland_window(
                self,
                InlandPair.open(self, pair),
                tier,
                extent,
                halo=halo,
                allow_fallback=allow_fallback,
            )
            if fine is not None:
                return fine
        if tier != "truth" and not allow_fallback:
            raise ValueError(
                f"No verified {tier} coverage for the entire window and halo. "
                "Pin a covering pair, reduce the window or explicitly allow fallback."
            )
        top, left = (math.floor(value) - halo for value in extent[:2])
        bottom, right = (math.ceil(value) + halo for value in extent[2:])
        if not (
            0 < top < bottom < truth.height and left < right and left < truth.width and right > 0
        ):
            raise ValueError("Choose a rectangle away from the poles intersecting the root grid")
        if max(bottom - top, right - left) > 512 or 2 * (right - left) >= truth.width:
            raise ValueError("Snapshot limit is 512 pixels per side and less than half a globe")
        columns = np.arange(left, right) % truth.width
        selection = np.s_[top:bottom, columns]
        codes = self.water.bodies[selection]
        unique = np.unique(codes)
        refs = {int(code): _ref(int(code)) for code in unique}
        tiles = [
            f"truth/{row}/{col}"
            for row in range(top // TILE_PX, (bottom - 1) // TILE_PX + 1)
            for col in np.unique(columns // TILE_PX)
        ]
        return {
            "schema": SCHEMA,
            "parent": self.revision,
            "state": "accepted",
            "tier": "truth",
            "requested_tier": tier,
            "fallback": "no_joint_fine_coverage" if tier != "truth" else None,
            "planet": self.meta["planet"],
            "sea_level_m": self.meta["sea_level_m"],
            "tiles": {key: self.meta["tiles"][key] for key in tiles},
            "tile_px": TILE_PX,
            "resampling": "native",
            "river_sections": self._sections(top, left, bottom, right),
            "grid": {
                "north_deg": 90 - top * self.step,
                "west_deg": left % truth.width * self.step - 180,
                "step_deg": self.step,
                "radius_km": self.meta["radius_km"],
            },
            "elevation_m": truth.metres(truth.values[selection]).tolist(),
            "water": [[refs[int(code)] for code in row] for row in codes],
            "bodies": {ref: self._body(code) for code, ref in refs.items() if ref},
            "discharge_m3s": self.water.discharge_m3s[selection].tolist(),
            "receiver_pixel": self.water.receiver[selection].tolist(),
            "global_width": truth.width,
        }
