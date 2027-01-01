"""Read-only admission check for reusing a saved astronomical and geological baseline."""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
from pathlib import Path
from typing import Any

import msgpack
import yaml

from dreamulator.build_origin import CONTRACT, ORIGIN, read_origin
from dreamulator.io.loader import load_world
from dreamulator.map.cube_grid import GEOMETRY_DIGEST
from dreamulator.map.export import DYNAMIC_CELL_FIELDS, MESH_FILENAME
from dreamulator.map.mesh_columns import CUBE_FORMAT, column_surface
from dreamulator.map.models import CubeSurfaceGrid, MapMetadata
from dreamulator.map.truth_sampling import truth_mesh_sha256
from dreamulator.models.layers import Layer
from dreamulator.parameter_projection import InputProjection, current_input_projection
from dreamulator.resolver import LayerResolver

logger = logging.getLogger(__name__)
# Do not decompress arbitrary legacy uploads as an unbounded diagnostic job.
_MAX_GRID = 256 * 1024 * 1024


def _file(root: Path, relative: str) -> Path:
    if Path(relative).anchor or ".." in Path(relative).parts:
        raise ValueError("Invalid artifact name")
    path = root / relative
    if not path.is_relative_to(root) or path.resolve() != root.resolve() / path.relative_to(root):
        raise ValueError("Invalid artifact path")
    if not path.is_file():
        raise FileNotFoundError(relative)
    return path


def _grid(planet: Path) -> tuple[CubeSurfaceGrid, str]:
    with gzip.open(_file(planet, f"mesh/{MESH_FILENAME}"), "rb") as stream:
        # Stream the archive instead of reserving the whole limit in Pyodide.
        decoder = msgpack.Unpacker(stream, raw=False, max_buffer_size=_MAX_GRID)
        payload = next(decoder, None)
        if not isinstance(payload, dict) or decoder.tell() != stream.tell() or stream.read(1):
            raise ValueError("Invalid grid archive")
    if payload["format"] != CUBE_FORMAT:
        raise ValueError("Unsupported grid")
    mesh = column_surface(payload, DYNAMIC_CELL_FIELDS)
    if not isinstance(mesh, CubeSurfaceGrid):
        raise ValueError("Expected a cube grid")
    # Hash topology and the lossless packed columns individually, never a second
    # full copy of the grid. Climate, ecology and civilization write back later.
    columns = payload.pop("columns")
    digest = hashlib.sha256()
    for fields in (payload, columns):
        for name in sorted(fields):
            if fields is columns and name in DYNAMIC_CELL_FIELDS:
                continue
            digest.update(msgpack.packb((name, fields[name]), use_bin_type=True))
    return mesh, digest.hexdigest()


class _TerrainMap(MapMetadata):
    # Generated map.yaml includes this field beyond the viewer's minimal schema.
    radius_km: float


def _metadata(planet: Path) -> _TerrainMap:
    meta = _TerrainMap.model_validate(yaml.safe_load(_file(planet, "map.yaml").read_bytes()))
    if meta.planet_id != planet.name:
        raise ValueError("Unexpected planet")
    return meta


def _surface(meta: _TerrainMap, mesh: CubeSurfaceGrid, digest: str) -> dict[str, Any]:
    if mesh.metadata() != meta.simulation_grid or mesh.radius_km != meta.radius_km:
        raise ValueError("Map and grid do not match")
    return {
        "planet": meta.planet_id,
        "geometry": GEOMETRY_DIGEST,
        "grid": mesh.grid_id,
        # JSON string so JS and Python hash the same payload even at sea level 0.0.
        "sea_level_m": str(meta.sea_level_m),
        "product": meta.terrain_product.model_dump() if meta.terrain_product else None,
        "sha256": digest,
    }


def record_surface(maps: Path, planet_id: str) -> dict[str, Any] | None:
    """Capture evidence only at geological production, never on opening old worlds."""
    try:
        if Path(planet_id).name != planet_id or planet_id in {".", ".."}:
            raise ValueError("Invalid planet")
        planet = maps / planet_id
        meta = _metadata(planet)
        product = meta.terrain_product
        if not product or product.authority not in {"simulation", "cube", "retained"}:
            return None
        return _surface(meta, *_grid(planet))
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
        msgpack.BufferFull,
        yaml.YAMLError,
        EOFError,
    ):
        # Optional evidence must not prevent an otherwise supported build.
        logger.warning("Terrain evidence unavailable for %s", planet_id, exc_info=True)
        return None


def _outputs(directory: Path, record: dict[str, Any], required: set[str]) -> bool:
    files = record["outputs"]
    if not required.issubset(files):
        return False
    for key, expected in files.items():
        root = directory.parents[2] if key.startswith("maps/") else directory
        with _file(root, key).open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                return False
    return True


def _native(planet: Path, mesh: CubeSurfaceGrid, product: dict[str, Any], sea: float) -> bool:
    from dreamulator.map.terrain_truth import read_cube_codes

    truth = json.loads(_file(planet, "terrain/truth.json").read_bytes())
    _file(planet, "terrain/truth.cube.npy")
    read_cube_codes(planet, truth)
    cube = truth["cube"]
    link = truth["derived"]["simulation_grid"]
    return bool(
        truth["source"] == "generated"
        and truth["planet_id"] == planet.name
        and link["id"] == mesh.grid_id
        and link["num_cells"] == mesh.num_cells
        and link["source_sha256"] == cube["sha256"]
        and link["resampler"] == "eac-overlap-v1"
        and truth["radius_km"] == mesh.radius_km
        and truth["sea_level_m"] == sea
        and cube["sha256"] == product["cube_sha256"]
        and cube["face_pixels"] == product["face_pixels"]
        and truth["derived"]["mesh"] == truth_mesh_sha256(mesh, source=cube["sha256"])
    )


def inspect_terrain_reuse(world: Path, branch: str | None = None) -> dict[str, Any]:
    """Stop at the first unverified dependency. Never authorize a write with this report."""
    from dreamulator.world_snapshot import snapshot_world_id

    report: dict[str, Any] = {"status": "unknown", "step": "origin"}
    try:
        resolver = LayerResolver(world, snapshot_world_id(branch) if branch is not None else None)
        config = load_world(world)
        if config.reference_anchor or world.name == "earth":
            return dict(report, status="unsupported")
        if world.is_symlink() or any(
            scope.resolve() != world.resolve() / scope.relative_to(world)
            for scope in resolver.iter_scope_dirs()
        ):
            raise ValueError("Linked branch")
        records: dict[str, dict[str, Any]] = {}
        dirs: dict[str, Path] = {}
        for name, version in CONTRACT["terrain_reuse"].items():
            directory = resolver.find_derived_dir(Layer(name))
            if directory is None:
                return report
            path = _file(world, (directory / ORIGIN).relative_to(world).as_posix())
            record = read_origin(path, name)
            if "reuse_contract" not in record:
                return report
            if (
                type(record["format"]) is not int
                or record["format"] != CONTRACT["format"]
                or type(record["reuse_contract"]) is not int
                or record["reuse_contract"] != version
            ):
                return dict(report, status="unsupported")
            records[name] = record
            dirs[name] = directory

        astro, geo = records["astronomy"], records["geological"]
        if geo["upstream"].get("astronomy") != astro["revision"]:
            return dict(report, status="changed", step="upstream")
        report["step"] = "inputs"
        for name, record in records.items():
            saved = InputProjection.model_validate(record["inputs"])
            current = current_input_projection(world, name, branch, config.seed.seed, record=saved)
            if record["seed"] != str(config.seed.seed) or saved != current:
                return dict(report, status="changed", layer=name)

        report["step"] = "astronomy"
        if not _outputs(
            dirs["astronomy"],
            astro,
            {"stellar_derived.yaml", "system_catalog.yaml", "habitable_zones.yaml"},
        ):
            return dict(report, status="changed")
        report["step"] = "grid"
        surface = geo.get("surface")
        if not surface:
            return report
        planet_id = snapshot_world_id(surface["planet"])
        if planet_id not in config.planet_ids or surface["geometry"] != GEOMETRY_DIGEST:
            return dict(report, status="changed")
        base = dirs["geological"].parents[2]
        planet = base / "maps" / planet_id
        _file(world, (planet / "map.yaml").relative_to(world).as_posix())
        meta = _metadata(planet)
        mesh, digest = _grid(planet)
        if _surface(meta, mesh, digest) != surface:
            return dict(report, status="changed")
        # Climate branches may have a private write-back of the inherited grid.
        # A different baseline there is ambiguous even if the parent still validates.
        for scope in resolver.iter_scope_dirs():
            if scope == base:
                break
            candidate = scope / "maps" / planet_id
            if (candidate / "terrain/truth.json").exists():
                if (
                    _file(candidate, "terrain/truth.json").read_bytes()
                    != _file(planet, "terrain/truth.json").read_bytes()
                ):
                    return dict(report, status="changed")
                if surface["product"]["authority"] == "cube" and not _native(
                    candidate, mesh, surface["product"], meta.sea_level_m
                ):
                    return dict(report, status="changed")
            archive = candidate / "mesh" / MESH_FILENAME
            if archive.exists():
                _file(world, archive.relative_to(world).as_posix())
                if _grid(candidate)[1] != digest:
                    return dict(report, status="changed")
        report.update(planet=planet_id, face_size=mesh.face_size)
        product = surface["product"]
        authority = product["authority"]
        if authority not in {"cube", "simulation", "retained"}:
            return dict(report, status="unsupported")
        report["step"] = "geological"
        required = {"terrain/exchange.png", "geology/plates.json"}
        if authority == "retained":
            required.add("terrain/truth.json")
        else:
            required.add("geology/continents.json")
        if authority == "cube":
            required.update(("terrain/truth.json", "terrain/truth.cube.npy"))
        if not _outputs(dirs["geological"], geo, {f"maps/{planet_id}/{p}" for p in required}):
            return dict(report, status="changed")
        if authority == "cube":
            report["step"] = "native"
            if not _native(planet, mesh, product, meta.sea_level_m):
                return dict(report, status="changed")
            report["face_pixels"] = product["face_pixels"]
        if authority == "retained":
            from dreamulator.map.terrain_pyramid import _checked_truth

            report["step"] = "retained"
            truth, raster = _checked_truth(planet)
            if (
                raster is None
                or truth["planet_id"] != planet_id
                or truth["radius_km"] != mesh.radius_km
                or truth["sea_level_m"] != meta.sea_level_m
                or truth["derived"]["mesh"] != truth_mesh_sha256(mesh, source=truth["sha256"])
            ):
                return dict(report, status="changed")
            report["face_pixels"] = truth["water_face_pixels"]
        return dict(report, status="ready", step="complete")
    except FileNotFoundError:
        return report
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        AttributeError,
        EOFError,
        yaml.YAMLError,
        RecursionError,
        msgpack.BufferFull,
    ):
        return dict(report, status="invalid")
