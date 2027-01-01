"""Retain authored elevation images as inputs and sample them onto build meshes."""

from __future__ import annotations

import hashlib
import logging
import math
from typing import TYPE_CHECKING
from uuid import uuid4

import yaml
from pydantic import TypeAdapter

from dreamulator.models.branch import BranchMetadata
from dreamulator.models.layers import Layer, get_layer_index
from dreamulator.resolver import LayerResolver

from .models import ElevationImportSource

if TYPE_CHECKING:
    from pathlib import Path

    import numpy as np

    from .importer import MetricImport
    from .models import ElevationImportProvenance, MapMetadata, SurfaceGrid

SOURCE_MANIFEST = "elevation_imports.yaml"
_SOURCES = TypeAdapter(dict[str, ElevationImportSource])
logger = logging.getLogger(__name__)


def load_elevation_sources(path: Path | None) -> dict[str, ElevationImportSource]:
    if path is None:
        return {}
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as e:
        raise ValueError(f"invalid elevation import manifest: {path.name}") from e
    return _SOURCES.validate_python(data)


def world_elevation_source(
    world_dir: Path, branch: str | None, planet_id: str
) -> tuple[ElevationImportSource, Path] | None:
    """Resolve the retained heightmap through the same geological inputs as a build."""
    resolver = LayerResolver(world_dir, branch)
    manifest = resolver.find_input_file(Layer.GEOLOGICAL, SOURCE_MANIFEST)
    source = load_elevation_sources(manifest).get(planet_id)
    if source is None:
        return None
    blob = resolver.find_input_file(Layer.GEOLOGICAL, source.relative_path)
    if blob is None:
        raise ValueError(
            f"retained elevation image is missing: {source.relative_path}; re-import it"
        )
    return source, blob


def native_elevation_spacing_km(source: ElevationImportSource, radius_km: float) -> float:
    """Return the nominal equatorial pitch along the coarser image axis."""
    size = source.provenance.source_resolution
    if len(size) != 2 or min(size) <= 0:
        size = source.provenance.output_resolution
    width, height = size
    return math.pi * radius_km * max(2 / width, 1 / height)


def validate_elevation_input_target(world_dir: Path, branch: str | None) -> None:
    """An elevation change must belong to a writable geological layer."""
    world_yaml = world_dir / "world.yaml"
    world = yaml.safe_load(world_yaml.read_text(encoding="utf-8")) if world_yaml.exists() else {}
    if branch is None and (world_dir.name == "earth" or (world or {}).get("reference_anchor")):
        raise ValueError("reference world root is read-only; import into a geological branch")
    if branch is not None:
        path = world_dir / "branches" / branch / "branch.yaml"
        if not path.exists():
            raise ValueError(f"branch '{branch}' does not exist")
        metadata = BranchMetadata.model_validate(yaml.safe_load(path.read_text(encoding="utf-8")))
        if metadata.fork_layer is None or get_layer_index(metadata.fork_layer) > get_layer_index(
            Layer.GEOLOGICAL
        ):
            raise ValueError("elevation imports require a branch that owns the geological layer")


def save_elevation_source(
    world_dir: Path,
    branch: str | None,
    planet_id: str,
    data: bytes,
    provenance: ElevationImportProvenance,
) -> None:
    """Write immutable image bytes first, then atomically publish the import contract."""
    validate_elevation_input_target(world_dir, branch)
    resolver = LayerResolver(world_dir, branch)
    sources = load_elevation_sources(resolver.find_input_file(Layer.GEOLOGICAL, SOURCE_MANIFEST))
    source = ElevationImportSource(sha256=hashlib.sha256(data).hexdigest(), provenance=provenance)
    base = world_dir if branch is None else world_dir / "branches" / branch
    input_dir = base / "layers" / "geological" / "input"
    blob = input_dir / source.relative_path
    blob.parent.mkdir(parents=True, exist_ok=True)
    # Content addressing keeps the previous manifest valid until the replacement is published.
    if not blob.exists() or blob.read_bytes() != data:
        temp = blob.with_name(f".{uuid4().hex}.tmp")
        temp.write_bytes(data)
        temp.replace(blob)
    sources[planet_id] = source
    manifest = input_dir / SOURCE_MANIFEST
    temp = manifest.with_name(f".{uuid4().hex}.tmp")
    temp.write_text(
        yaml.safe_dump(_SOURCES.dump_python(sources, mode="json"), allow_unicode=True),
        encoding="utf-8",
    )
    temp.replace(manifest)


def read_elevation_source(
    source: ElevationImportSource, blob: Path | None, *, native: bool = False
) -> MetricImport:
    """Decode the retained original, refusing missing or corrupted input even if a mesh exists."""
    from .importer import import_heightmap_metres

    if blob is None or not blob.is_file():
        raise ValueError(
            f"retained elevation image is missing: {source.relative_path}; re-import it"
        )
    data = blob.read_bytes()
    if hashlib.sha256(data).hexdigest() != source.sha256:
        raise ValueError(f"retained elevation image checksum mismatch: {source.relative_path}")
    provenance = source.provenance
    assert provenance.mapping is not None
    width, height = provenance.output_resolution
    return import_heightmap_metres(
        data,
        provenance.mapping,
        filename=provenance.source_filename,
        target_width=None if native else width,
        target_height=None if native else height,
    )


def imported_face_pixels(width: int, height: int, simulation_size: int) -> int:
    """Use one even cube resolution for drainage and the settlement evidence."""
    from .cube_grid import DEFAULT_FACE_PIXELS

    edge = max(simulation_size, min(DEFAULT_FACE_PIXELS, height // 2, width // 4))
    return edge + edge % 2


def raster_indices(
    lon: np.ndarray, lat: np.ndarray, width: int, height: int
) -> tuple[np.ndarray, np.ndarray]:
    """Find the containing top-down image pixel without interpolating over water."""
    import numpy as np

    from .cube_grid import snap_pixel_edges

    x = snap_pixel_edges((lon + 180) / 360 * width, width)
    y = snap_pixel_edges((90 - lat) / 180 * height, height)
    return np.clip(x.astype(int), 0, width - 1), np.clip(y.astype(int), 0, height - 1)


def sample_elevation_import(mesh: SurfaceGrid, imported: MetricImport) -> None:
    """Use the containing raster pixel for both height and class, without mixing across coasts.

    This matches the map viewer's equirectangular pixel convention. The input declares every
    non-land pixel as water; separate inland-water masks and geology are not inferred here.
    """
    import numpy as np

    from .grid_columns import set_cell_column

    height, width = imported.metres.shape
    x, y = raster_indices(mesh.cell_lon, mesh.cell_lat, width, height)
    set_cell_column(mesh.cells, "elevation", imported.metres[y, x])
    set_cell_column(mesh.cells, "water_class", np.where(imported.land[y, x], "land", "ocean"))
    _sample_mean_land_elevation(mesh, imported.metres, imported.land)


def _sample_mean_land_elevation(
    mesh: SurfaceGrid, metres: np.ndarray, pixels_land: np.ndarray, *, gridline: bool = False
) -> None:
    """Assign dry pixels to simulation cells and integrate by spherical area in strips."""
    import numpy as np
    from scipy.spatial import cKDTree

    from .pipeline_types import lonlat_to_xyz
    from .water_bodies import resolve_land_mask

    height, width = metres.shape
    if gridline:
        lat = np.linspace(90, -90, height)
        edges = np.r_[90, (lat[1:] + lat[:-1]) / 2, -90]
        lon = -180 + np.arange(width) * (360 / width)
    else:
        edges = np.linspace(90, -90, height + 1)
        lat = (edges[1:] + edges[:-1]) / 2
        lon = -180 + (np.arange(width) + 0.5) * (360 / width)
    area_per_row = -np.diff(np.sin(np.radians(edges)))
    from .cube_grid import cell_index, from_engine_xyz
    from .models import CubeSurfaceGrid

    tree = None
    if not isinstance(mesh, CubeSurfaceGrid):
        tree = cKDTree(np.column_stack(lonlat_to_xyz(mesh.cell_lon, mesh.cell_lat)))
    area = np.zeros(mesh.num_cells)
    height_moment = np.zeros(mesh.num_cells)
    for first in range(0, height, 64):
        y, x = np.nonzero(pixels_land[first : first + 64])
        xy = lonlat_to_xyz(lon[x], lat[first + y])
        xyz = np.column_stack(xy)
        if isinstance(mesh, CubeSurfaceGrid):
            cells = cell_index(from_engine_xyz(xyz), mesh.face_size)
        else:
            assert tree is not None
            cells = tree.query(xyz)[1]
        weight = area_per_row[first + y]
        area += np.bincount(cells, weights=weight, minlength=mesh.num_cells)
        height_moment += np.bincount(
            cells, weights=weight * metres[first + y, x], minlength=mesh.num_cells
        )
    land = resolve_land_mask(mesh.cells)
    samples = land & (area > 0)
    means = np.divide(height_moment, area, out=np.zeros_like(area), where=samples)
    mesh.land_mean_elevation_m = [
        float(value) if valid else None for value, valid in zip(means, samples, strict=True)
    ]


def legacy_elevation_image(mesh_path: Path) -> tuple[Path, MapMetadata, bool] | None:
    """Resolve the locally paired raster for legacy point-sampled imports."""
    from .layout import PlanetLayout
    from .models import MapMetadata

    folder = mesh_path.parent
    layout = PlanetLayout.for_planet(folder.parent if folder.name == "mesh" else folder)
    meta_path = layout.read_path("map_yaml")
    if meta_path is None:
        return None
    try:
        raw = yaml.safe_load(meta_path.read_text(encoding="utf-8"))
    except yaml.YAMLError as error:
        raise ValueError("Invalid metadata for the source elevation image") from error
    if not isinstance(raw, dict):
        return None
    gridline = raw.get("pipeline_version") == "etopo1-import"
    if not gridline and not raw.get("elevation_import"):
        # Generated terrain already provides representative elevations on the mesh.
        return None
    path = layout.read_path("exchange_png")
    if path is None:
        logger.warning("No source elevation image beside point-sampled mesh %s", mesh_path.name)
        return None
    return path, MapMetadata.model_validate(raw), gridline


def sample_legacy_land_elevation(
    mesh: SurfaceGrid, source: tuple[Path, MapMetadata, bool] | None
) -> None:
    """Populate an older point-sampled mesh for temperature projection."""
    if mesh.land_mean_elevation_m is not None or source is None:
        return

    from .elevation_codec import decode_elevation

    path, meta, gridline = source
    heights = decode_elevation(path.read_bytes())
    if heights.shape != (meta.height, meta.width):
        raise ValueError("Elevation image dimensions do not match its map metadata")
    heights *= meta.elevation_max_m - meta.elevation_min_m
    heights += meta.elevation_min_m
    _sample_mean_land_elevation(mesh, heights, heights > meta.sea_level_m, gridline=gridline)
