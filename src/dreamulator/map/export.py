"""Export CVT mesh data to equirectangular raster grids.

Converts scattered CVT cell data (on the sphere) to regular lat/lon grids
suitable for PNG export, map visualization, and Gaea import.

See ``docs/design/pipelines/geology/geological-pipeline.md`` §10 for algorithm details.
"""

from __future__ import annotations

import logging
import math
import re
from contextlib import contextmanager
from contextvars import ContextVar
from typing import TYPE_CHECKING, Any, Union

import numpy as np
from PIL import Image

from .grid_columns import IndexRows, cell_column
from .layout import LAYOUT_VERSION, PlanetLayout
from .mesh_columns import (
    CUBE_FORMAT,
    MESH_FORMAT,
    MeshColumns,
    SharedAdjacency,
    column_mesh,
    column_surface,
    pack_mesh,
    unpack_mesh,
)
from .palettes import ColorStop, hex_to_rgb, sequential_color
from .pipeline_types import TerrainPipelineConfig, make_equirect_grid

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator
    from pathlib import Path

    from scipy.spatial import cKDTree

    from .models import CubeSurfaceGrid, CVTMesh, SurfaceGrid, TectonicPlate

logger = logging.getLogger(__name__)

# Mesh payloads are either a validated model or the plain dict form used by
# the importers (which assemble cell dicts before any model validation).
CVTMeshLike = Union["CVTMesh", dict[str, Any]]


# ---------------------------------------------------------------------------
# Equirectangular interpolation
# ---------------------------------------------------------------------------


class CubeLookup:
    """Lookup with the same query shape as the legacy point index."""

    def __init__(self, grid: CubeSurfaceGrid) -> None:
        self.grid = grid

    def query(self, xyz: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        from .cube_grid import cell_index, from_engine_xyz

        ids = cell_index(from_engine_xyz(xyz), self.grid.face_size)
        return np.linalg.norm(self.grid.cell_xyz[ids] - xyz, axis=-1), ids


def build_export_tree(mesh: SurfaceGrid) -> cKDTree | CubeLookup:
    """Resolve containing cells. Only unstructured historical grids need a tree."""
    from scipy.spatial import cKDTree

    from .models import CubeSurfaceGrid

    if isinstance(mesh, CubeSurfaceGrid):
        return CubeLookup(mesh)
    return cKDTree(mesh.cell_xyz)


def export_cell_index_grid(
    mesh: SurfaceGrid,
    width: int = 4096,
    height: int = 2048,
    tree: cKDTree | CubeLookup | None = None,
    *,
    pixel_centers: bool = False,
) -> np.ndarray:
    """Map each pixel to its containing cube cell or nearest CVT site.

    Returns a 2D integer array of shape ``(height, width)``.  This is the
    shared rasterization primitive for numeric fields (see
    ``export_equirectangular``) and coloured/categorical layer export.
    """
    from .cube_grid import cell_index, from_engine_xyz
    from .models import CubeSurfaceGrid

    cube = isinstance(mesh, CubeSurfaceGrid)
    if not cube and tree is None:
        tree = build_export_tree(mesh)

    # Bound memory at high resolutions while retaining the same raster coordinates.
    if pixel_centers:
        from .layer_contract import grid_metadata

        grid = grid_metadata(width, height)["pixel_center_deg"]
        lat = np.radians(grid["y0"] + np.arange(height)[:, None] * grid["dy"])
        lon = np.radians(grid["x0"] + np.arange(width)[None, :] * grid["dx"])
    else:
        lat, _ = make_equirect_grid(1, height)
        _, lon = make_equirect_grid(width, 1)
    cos_lon, sin_lon = np.cos(lon), np.sin(lon)
    index_grid = np.empty((height, width), dtype=np.intp)
    rows_per_query = max(1, 262_144 // width)
    for start in range(0, height, rows_per_query):
        rows = slice(start, start + rows_per_query)
        latitude = lat[rows]
        cos_lat = np.cos(latitude)
        coordinates = np.empty((len(latitude), width, 3))
        coordinates[..., 0] = cos_lat * cos_lon
        coordinates[..., 1] = np.sin(latitude)
        coordinates[..., 2] = cos_lat * sin_lon
        if isinstance(mesh, CubeSurfaceGrid):
            index_grid[rows] = cell_index(from_engine_xyz(coordinates), mesh.face_size)
        else:
            assert tree is not None
            index_grid[rows] = tree.query(coordinates)[1]
    return index_grid


def export_equirectangular(
    mesh: SurfaceGrid,
    width: int = 4096,
    height: int = 2048,
    field: str = "elevation",
    tree: cKDTree | CubeLookup | None = None,
) -> np.ndarray:
    """Rasterize cell data using the grid's native pixel lookup.

    Args:
        mesh: The simulation grid.
        width: Output grid width in pixels.
        height: Output grid height in pixels.
        field: Cell attribute to export (e.g. "elevation", "temperature_C").

    Returns:
        2D array of shape (height, width).
    """
    logger.info(
        "Exporting '%s' to equirectangular grid (%d×%d)",
        field,
        width,
        height,
    )

    indices = export_cell_index_grid(mesh, width, height, tree=tree)

    # Extract field values
    cell_values = np.array(
        [getattr(mesh.cells[i], field, 0.0) for i in range(mesh.num_cells)],
        dtype=np.float64,
    )
    result = cell_values[indices]

    logger.info(
        "  Export complete: range [%.2f, %.2f]",
        np.min(result),
        np.max(result),
    )
    return np.asarray(result)


def export_multiple_fields(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    fields: list[str] | None = None,
) -> dict[str, np.ndarray]:
    """Export multiple cell fields to equirectangular grids.

    Args:
        mesh: The CVT mesh.
        config: Pipeline configuration.
        fields: List of field names. Defaults to ["elevation"].

    Returns:
        Dict of field_name → 2D grid.
    """
    if fields is None:
        fields = ["elevation"]

    indices = export_cell_index_grid(mesh, config.export_width, config.export_height)
    return {
        field: np.array([getattr(cell, field, 0.0) for cell in mesh.cells], dtype=float)[indices]
        for field in fields
    }


# ---------------------------------------------------------------------------
# Coloured layer export (single-source palettes, shared with the frontend)
# ---------------------------------------------------------------------------


def render_categorical_layer(
    mesh: SurfaceGrid,
    indices: np.ndarray,
    field: str,
    palette: dict[str, str],
    ocean_fallback: str | None = None,
) -> np.ndarray:
    """Render a categorical cell field (str) to an RGBA ``(h, w, 4)`` uint8 array.

    Cells whose field value is absent/unknown are transparent (alpha 0).  When
    ``ocean_fallback`` is given, ocean cells (``elevation < 0``, matching the
    frontend hardcoded threshold) with no class get that palette entry.
    """
    cell_colors = np.zeros((mesh.num_cells, 4), dtype=np.uint8)
    for i, cell in enumerate(mesh.cells):
        value = getattr(cell, field, None)
        if value is not None and value in palette:
            rgb = hex_to_rgb(palette[value])
        elif ocean_fallback is not None and cell.elevation < 0:
            rgb = hex_to_rgb(palette[ocean_fallback])
        else:
            continue
        cell_colors[i, 0], cell_colors[i, 1], cell_colors[i, 2] = rgb
        cell_colors[i, 3] = 255
    return np.asarray(cell_colors[indices])


def render_continuous_layer(
    mesh: SurfaceGrid,
    indices: np.ndarray,
    field: str,
    scale: list[ColorStop],
    normalize: Callable[[float], float],
    land_only: bool = True,
    sea_level: float = 0.0,
) -> np.ndarray:
    """Render a numeric cell field through a continuous scale to RGBA.

    ``normalize`` maps the raw field value to ``[0, 1]``.  With ``land_only``,
    ocean cells (``elevation < sea_level``) stay transparent.
    """
    cell_colors = np.zeros((mesh.num_cells, 4), dtype=np.uint8)
    for i, cell in enumerate(mesh.cells):
        value = getattr(cell, field, None)
        if value is None:
            continue
        if land_only and cell.elevation < sea_level:
            continue
        rgb = sequential_color(normalize(float(value)), scale)
        cell_colors[i, 0], cell_colors[i, 1], cell_colors[i, 2] = rgb
        cell_colors[i, 3] = 255
    return np.asarray(cell_colors[indices])


def render_value_layer(
    values: np.ndarray,
    indices: np.ndarray,
    scale: list[ColorStop],
    normalize: Callable[[np.ndarray], np.ndarray],
    mask: np.ndarray | None = None,
) -> np.ndarray:
    """Render per-cell numeric ``values`` (shape ``(num_cells,)``) through a scale.

    Like :func:`render_continuous_layer` but for values that are not a mesh
    field (e.g. a difference between two meshes).  Cells with non-finite values
    or ``mask == False`` stay transparent.
    """
    values = np.asarray(values, dtype=float)
    keep = np.isfinite(values) if mask is None else (np.isfinite(values) & mask)
    cell_colors = np.zeros((values.size, 4), dtype=np.uint8)
    norm = normalize(np.where(keep, values, 0.0))
    for i in np.flatnonzero(keep):
        cell_colors[i, :3] = sequential_color(float(norm[i]), scale)
        cell_colors[i, 3] = 255
    return np.asarray(cell_colors[indices])


def render_terrain_layer(
    mesh: SurfaceGrid,
    indices: np.ndarray,
    lut: np.ndarray,
    min_elev: float,
    max_elev: float,
    sea_level: float,
    water_depth_factor: float = 0.5,
) -> np.ndarray:
    """Render the adaptive hypsometric terrain tint to an RGBA array.

    ``lut`` is the ``(lut_size, 3)`` uint8 RGB table from
    ``build_adaptive_terrain_lut``.  Ocean depths are darkened in place,
    matching the frontend ``waterDepthFactor`` behaviour.
    """
    lut_size = lut.shape[0]
    elev_range = max_elev - min_elev or 1.0
    cell_colors = np.zeros((mesh.num_cells, 4), dtype=np.uint8)
    for i, cell in enumerate(mesh.cells):
        elev = float(cell.elevation)
        idx = int((elev - min_elev) / elev_range * (lut_size - 1) + 0.5)
        idx = max(0, min(lut_size - 1, idx))
        r, g, b = int(lut[idx, 0]), int(lut[idx, 1]), int(lut[idx, 2])
        if elev < sea_level:
            depth_frac = min(1.0, (sea_level - elev) / max(1.0, sea_level - min_elev))
            f = 1.0 - water_depth_factor * depth_frac
            r, g, b = int(r * f + 0.5), int(g * f + 0.5), int(b * f + 0.5)
        cell_colors[i, 0], cell_colors[i, 1], cell_colors[i, 2] = r, g, b
        cell_colors[i, 3] = 255
    return np.asarray(cell_colors[indices])


def save_rgba_png(rgba: np.ndarray, path: Path) -> None:
    """Write an RGBA ``(h, w, 4)`` uint8 array to a colour PNG."""
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba, "RGBA").save(str(path))


def draw_graticule(rgba: np.ndarray, step_deg: float, *, pixel_centers: bool = False) -> np.ndarray:
    """Overlay a labelled longitude/latitude graticule on an equirectangular RGBA image.

    Lines every ``step_deg`` degrees in translucent white, the equator and prime meridian
    brighter; labels along the left and bottom edges.  Uses the grid of
    ``make_equirect_grid`` (lon −180° at column 0, lat +90° at row 0).
    """
    from PIL import ImageDraw, ImageFont

    h, w = rgba.shape[:2]
    im = Image.fromarray(rgba, "RGBA")
    layer = Image.new("RGBA", im.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    size = max(12, h // 70)
    try:
        font: ImageFont.FreeTypeFont | ImageFont.ImageFont = ImageFont.truetype(
            "DejaVuSans.ttf", size
        )
    except OSError:
        font = ImageFont.load_default()
    thin, bold = (255, 255, 255, 110), (255, 230, 120, 180)
    n_lon = int(round(360.0 / step_deg))
    for k in range(n_lon + 1):
        lon = -180.0 + k * step_deg
        x = (lon + 180.0) / 360.0 * w
        major = abs(lon) < 1e-9
        draw.line([(x, 0), (x, h)], fill=bold if major else thin, width=2 if major else 1)
        if -180.0 < lon < 180.0:
            hemi = "E" if lon > 0 else "W" if lon < 0 else ""
            draw.text((x + 4, h - 1.6 * size), f"{abs(lon):g}°{hemi}", fill="white", font=font)
    n_lat = int(90.0 // step_deg)
    for k in range(-n_lat, n_lat + 1):
        lat = k * step_deg
        if abs(lat) >= 90.0:
            continue
        y = (90.0 - lat) / 180.0 * (h if pixel_centers else h - 1)
        major = abs(lat) < 1e-9
        draw.line([(0, y), (w, y)], fill=bold if major else thin, width=2 if major else 1)
        hemi = "N" if lat > 0 else "S" if lat < 0 else ""
        draw.text((4, y + 2), f"{abs(lat):g}°{hemi}", fill="white", font=font)
    return np.asarray(Image.alpha_composite(im, layer))


def plate_velocity_east_north(
    mesh: SurfaceGrid,
    omega_by_plate: dict[str, tuple[np.ndarray, float]],
    radius_km: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Per-cell surface velocity (east, north) in cm/yr from Euler poles.

    Rigid plate motion ``v(P) = ω × P`` with ``ω = axis · omega_rad_yr`` (unit
    axis, rad/yr), scaled to cm/yr at the surface by the planet radius.  This
    is the same field the tectonic simulator uses to classify boundary types,
    so it is exactly the quantity one wants to see when debugging coherent vs
    diverse plate motion.  Returns ``(v_east, v_north)`` in mesh cell order.
    """
    radius_cm = radius_km * 1e5
    xyz = np.array([[c.x, c.y, c.z] for c in mesh.cells])
    lon = np.radians(np.array([c.lon for c in mesh.cells]))
    lat = np.radians(np.array([c.lat for c in mesh.cells]))
    plate_ids = [c.plate_id for c in mesh.cells]

    v = np.zeros_like(xyz)
    for pid, (axis, omega_rad_yr) in omega_by_plate.items():
        mask = np.array([p == pid for p in plate_ids])
        if mask.any():
            v[mask] = np.cross(axis, xyz[mask]) * (omega_rad_yr * radius_cm)

    e_east = np.stack([-np.sin(lon), np.zeros_like(lon), np.cos(lon)], axis=1)
    e_north = np.stack(
        [-np.sin(lat) * np.cos(lon), np.cos(lat), -np.sin(lat) * np.sin(lon)], axis=1
    )
    v_east = np.einsum("ij,ij->i", v, e_east)
    v_north = np.einsum("ij,ij->i", v, e_north)
    return v_east, v_north


def render_plate_motion_layer(
    mesh: SurfaceGrid,
    indices: np.ndarray,
    omega_by_plate: dict[str, tuple[np.ndarray, float]],
    radius_km: float,
    *,
    step: int = 96,
    pixel_centers: bool = False,
    max_arrow_px: float = 24.0,
    speed_max_cm_yr: float | None = None,
    background: tuple[int, int, int, int] = (0, 0, 0, 255),
) -> np.ndarray:
    """Render plate velocity arrows (``v = ω × r``) to an RGBA array.

    Arrows are drawn on a subsampled equirectangular grid (every ``step`` px),
    length ∝ speed (capped at ``max_arrow_px`` at ``speed_max_cm_yr``), hue by
    direction.  East components are divided by ``cos(lat)`` so arrows keep their
    true bearing despite the equirectangular east-west compression.
    """
    import colorsys

    from PIL import Image, ImageDraw

    v_east, v_north = plate_velocity_east_north(mesh, omega_by_plate, radius_km)
    height, width = indices.shape

    ve_grid = v_east[indices]
    vn_grid = v_north[indices]
    speed = np.hypot(ve_grid, vn_grid)
    if speed_max_cm_yr is None:
        speed_max_cm_yr = float(np.percentile(speed[speed > 0], 95)) if (speed > 0).any() else 1.0
    speed_max_cm_yr = max(speed_max_cm_yr, 1e-6)

    # Latitude per row for east compression and the pole guard.
    offset = 90 / height if pixel_centers else 0.0
    lat_grid = np.radians(np.linspace(90.0 - offset, -90.0 + offset, height))
    cos_lat = np.cos(lat_grid)

    img = Image.new("RGBA", (width, height), background)
    draw = ImageDraw.Draw(img)
    scale = max_arrow_px / speed_max_cm_yr
    for y in range(step // 2, height, step):
        cy = cos_lat[y]
        if abs(cy) < 0.2:  # near poles, east direction is ill-defined
            continue
        for x in range(step // 2, width, step):
            ve = ve_grid[y, x] / cy  # correct equirect east compression
            vn = -vn_grid[y, x]  # north → up (−y)
            s = math.hypot(ve, vn)
            if s < 0.02 * speed_max_cm_yr:
                continue
            length = min(s * scale, max_arrow_px)
            ux, uy = ve / s, vn / s
            dx, dy = ux * length, uy * length
            ex, ey = x + dx * 0.5, y + dy * 0.5
            sx, sy = x - dx * 0.5, y - dy * 0.5
            hue = (math.atan2(vn, ve) % (2 * math.pi)) / (2 * math.pi)
            r, g, b = colorsys.hsv_to_rgb(hue, 0.9, 1.0)
            color = (int(r * 255), int(g * 255), int(b * 255), 255)
            width_px = max(1, int(length * 0.10))
            draw.line([(sx, sy), (ex, ey)], fill=color, width=width_px)
            # arrowhead — two short segments back from the head
            hx, hy = -ux, -uy
            px, py = -uy, ux
            hl = max(3.0, length * 0.35)
            draw.line(
                [(ex, ey), (ex + hx * hl + px * hl, ey + hy * hl + py * hl)],
                fill=color,
                width=width_px,
            )
            draw.line(
                [(ex, ey), (ex + hx * hl - px * hl, ey + hy * hl - py * hl)],
                fill=color,
                width=width_px,
            )
    return np.asarray(img)


# ---------------------------------------------------------------------------
# PNG export
# ---------------------------------------------------------------------------


def export_elevation_png(
    elevation: np.ndarray,
    path: Path,
    min_m: float = -11_000.0,
    max_m: float = 9_000.0,
) -> None:
    """Export elevation grid as 16-bit PNG.

    Elevation is normalized to [0, 65535] using the given range.

    Args:
        elevation: 2D elevation grid in metres.
        path: Output file path.
        min_m: Minimum elevation for normalization.
        max_m: Maximum elevation for normalization.
    """
    # Normalize to [0, 1].  A degenerate range (uniform-height region) maps to
    # the minimum instead of 0/0 (same guard as export_layer_png).
    if max_m - min_m < 1e-12:
        normalized = np.zeros_like(elevation)
    else:
        normalized = np.clip((elevation - min_m) / (max_m - min_m), 0, 1)

    # Convert to 16-bit (uint16 array maps natively to Pillow's I;16 mode;
    # explicit mode= is deprecated and removed in Pillow 13)
    data_16 = (normalized * 65535).astype(np.uint16)

    img = Image.fromarray(data_16)
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(str(path), compress_level=1)
    logger.info("  Saved elevation PNG: %s", path)


def export_layer_png(
    data: np.ndarray,
    path: Path,
    min_val: float = 0.0,
    max_val: float = 1.0,
) -> None:
    """Export a generic layer as 16-bit PNG.

    Args:
        data: 2D data grid.
        path: Output file path.
        min_val: Minimum value for normalization.
        max_val: Maximum value for normalization.
    """
    if max_val - min_val < 1e-12:
        normalized = np.zeros_like(data)
    else:
        normalized = np.clip((data - min_val) / (max_val - min_val), 0, 1)

    data_16 = (normalized * 65535).astype(np.uint16)
    img = Image.fromarray(data_16)
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(str(path), compress_level=1)
    logger.info("  Saved layer PNG: %s", path)


# ---------------------------------------------------------------------------
# JSON export
# ---------------------------------------------------------------------------

# Floats with more than four decimal places are truncated.
# At 71 km/cell, 4 decimal digits of lat/lon ≈ 7.8 m, far below the
# mesh resolution; for elevation / temperature / precipitation this is
# also well under any meaningful precision.  Reduces file size ~20–30%.
_FLOAT_TRUNC_RE = re.compile(rb"([0-9]\.[0-9]{4})[0-9]+")
_FLOAT_TRUNC_DOT_RE = re.compile(rb"(\.(?<=[0-9]\.)[0-9]{4})[0-9]+")
_OVERLAPPING_DECIMALS_RE = re.compile(rb"\.[0-9]{5,}\.[0-9]{5}")


def _truncate_float_precision(data: bytes) -> bytes:
    """Truncate excessive float precision in JSON to four decimal places."""
    if _OVERLAPPING_DECIMALS_RE.search(data):
        # A string can contain adjacent decimal-like substrings. Keep the
        # original match boundaries if both would use the same digit.
        return _FLOAT_TRUNC_RE.sub(rb"\1", data)
    # The literal dot prefix lets the regex engine skip the intervening text.
    return _FLOAT_TRUNC_DOT_RE.sub(rb"\1", data)


# ---------------------------------------------------------------------------
# CVT mesh serialization — gzip-framed MessagePack (canonical), with
# transparent reads of legacy gzip-JSON / plain-JSON files
# ---------------------------------------------------------------------------

MESH_FILENAME = "cvt_mesh.msgpack.gz"
LEGACY_MESH_FILENAME = "cvt_mesh.json"
# Remove the old display copies when rewriting a world's mesh.
GEOMETRY_FILENAME = "mesh_geometry.msgpack.gz"
FIELDS_FILENAME = "mesh_fields.msgpack.gz"

# Climate trials clear these per-cell fields before solving.
DYNAMIC_CELL_FIELDS: dict[str, str] = {
    # climate
    "temperature_C": "f",
    "precipitation_mm": "f",
    "koppen_class": "s",
    "temperature_hottest_month_C": "f",
    "temperature_coldest_month_C": "f",
    "distance_to_coast_km": "f",
    "ocean_current_east_m_s": "f",
    "ocean_current_north_m_s": "f",
    "sst_anomaly_c": "f",
    "wind_east_m_s": "f",
    "wind_north_m_s": "f",
    "slp_annual_hpa": "f",
    "pressure_anomaly_annual_hpa": "f",
    "slp_reduction_unreliable": "b",
    "cloud_total_frac": "f",
    "cloud_low_frac": "f",
    "cloud_mid_frac": "f",
    "cloud_high_frac": "f",
    # ecology
    "biome": "s",
    "npp_gc_m2_yr": "f",
    "domesticable_tags": "S",
    "soil_type": "s",
    "soil_fertility": "s",
    "biogeographic_province": "s",
    "province_id": "s",
    # civilization
    "habitable_coast": "b",
    "agricultural_core": "b",
    "habitability_score": "f",
    "agriculture_score": "f",
}
_MESH_GZIP_LEVEL = 1


def _normalize_cell_column(name: str, values: list[Any]) -> list[Any]:
    """Apply the original JSON precision and field validation to a single column."""
    from types import GenericAlias

    from pydantic import TypeAdapter

    from .models import VoronoiCell

    field = VoronoiCell.model_fields[name]
    if field.default is None and values.count(None) == len(values):
        return values
    if not field.is_required() and field.default is not None and None in values:
        values = [
            field.get_default(call_default_factory=True) if value is None else value
            for value in values
        ]
    adapter: TypeAdapter[list[Any]] = TypeAdapter(GenericAlias(list, field.rebuild_annotation()))
    return adapter.validate_json(_truncate_float_precision(adapter.dump_json(values)))


def _normalize_build_mesh(mesh: CVTMesh) -> CVTMesh:
    """Keep the original model independent and hand off normalized, packed cells."""
    from pydantic import TypeAdapter

    from .models import CVTMesh

    adapter = TypeAdapter(CVTMesh)
    shared = len(mesh.adjacency) == len(mesh.cells) and all(
        mesh.adjacency.get(str(cell.id)) == cell.neighbors for cell in mesh.cells
    )
    excluded = {"cells", "adjacency"} if shared else {"cells"}
    normalized = adapter.validate_json(
        _truncate_float_precision(adapter.dump_json(mesh, exclude=excluded, exclude_none=True))
    )
    normalized.cells = MeshColumns.from_cells(mesh.cells, _normalize_cell_column)
    normalized.regions = IndexRows.from_rows(normalized.regions)
    normalized.vertices = np.asarray(normalized.vertices, dtype="<f8").reshape(-1, 3)
    normalized.vertices.setflags(write=False)
    if shared:
        normalized.adjacency = SharedAdjacency(normalized.cells)
    return normalized


_DEFERRED_MESH_PATHS: ContextVar[set[Path] | None] = ContextVar(
    "_DEFERRED_MESH_PATHS", default=None
)
_BUILD_MESHES: ContextVar[dict[Path, CVTMesh] | None] = ContextVar("_BUILD_MESHES", default=None)


def _write_compressed_mesh(path: Path, packed: bytes, *, compression_level: int) -> None:
    import gzip

    # Keep the gzip header deterministic so identical meshes can share static assets.
    path.write_bytes(gzip.compress(packed, compresslevel=compression_level, mtime=0))


@contextmanager
def reuse_build_meshes() -> Iterator[None]:
    """Share the mesh a producer wrote with later engines in this pipeline."""
    if _BUILD_MESHES.get() is not None:
        yield
        return
    token = _BUILD_MESHES.set({})
    try:
        yield
    finally:
        _BUILD_MESHES.reset(token)


@contextmanager
def defer_cvt_mesh_packing() -> Iterator[None]:
    """Package the final meshes once, after a successful isolated build."""
    paths: set[Path] = set()
    with reuse_build_meshes():
        token = _DEFERRED_MESH_PATHS.set(paths)
        try:
            yield
        finally:
            _DEFERRED_MESH_PATHS.reset(token)
        meshes = _BUILD_MESHES.get()
        assert meshes is not None
        for path in sorted(paths):
            save_cvt_mesh(path, meshes[path])


def save_cvt_mesh(
    path: Path,
    mesh: CVTMeshLike,
    *,
    backup_existing: bool = False,
    compression_level: int = _MESH_GZIP_LEVEL,
    normalize_initial: bool = False,
) -> None:
    """Write the complete columnar mesh as one gzip-framed MessagePack file."""
    import shutil

    import msgpack

    from .models import CVTMesh

    if path.name == LEGACY_MESH_FILENAME:
        path = path.with_name(MESH_FILENAME)
    path.parent.mkdir(parents=True, exist_ok=True)
    deferred = _DEFERRED_MESH_PATHS.get()
    meshes = _BUILD_MESHES.get()
    model = mesh if isinstance(mesh, CVTMesh) else CVTMesh.model_validate(mesh)
    if normalize_initial:
        model = _normalize_build_mesh(model)
    if deferred is not None:
        # The isolated browser workspace exposes the path to the next engine
        # before the final archive is written.
        path.touch()
        deferred.add(path)
    else:
        if backup_existing:
            previous = path if path.exists() else path.with_name(LEGACY_MESH_FILENAME)
            if previous.exists():
                shutil.copy2(previous, path.with_name(MESH_FILENAME + ".prev"))
        _write_compressed_mesh(
            path,
            msgpack.packb(pack_mesh(model), use_bin_type=True),
            compression_level=compression_level,
        )
        for filename in (LEGACY_MESH_FILENAME, GEOMETRY_FILENAME, FIELDS_FILENAME):
            if filename != path.name:
                path.with_name(filename).unlink(missing_ok=True)
    if meshes is not None:
        meshes[path] = model


def save_surface_grid(
    path: Path, mesh: CVTMesh | CubeSurfaceGrid, *, backup_existing: bool = False
) -> None:
    """Save a simulation archive, preserving the geometry-specific format."""
    import msgpack

    from .models import CVTMesh

    if isinstance(mesh, CVTMesh):
        save_cvt_mesh(path, mesh, backup_existing=backup_existing)
        return
    if backup_existing and path.is_file():
        import shutil

        shutil.copy2(path, path.with_name(MESH_FILENAME + ".prev"))
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_compressed_mesh(
        path, msgpack.packb(pack_mesh(mesh), use_bin_type=True), compression_level=_MESH_GZIP_LEVEL
    )


def load_surface_grid(path: Path, *, reset_dynamic: bool = False) -> CVTMesh | CubeSurfaceGrid:
    """Read either layout as columns. Keep old record archives readable."""
    meshes = _BUILD_MESHES.get()
    if meshes is not None and path in meshes:
        return load_cvt_mesh_model(path, reset_dynamic=reset_dynamic, columnar=True)
    payload = decode_mesh_payload(path.read_bytes())
    if payload.get("format") in (MESH_FORMAT, CUBE_FORMAT):
        return column_surface(payload, DYNAMIC_CELL_FIELDS if reset_dynamic else ())
    return load_cvt_mesh_model(path, reset_dynamic=reset_dynamic, columnar=True)


def decode_mesh_payload(raw: bytes) -> dict[str, Any]:
    """Decode the file envelope, retaining columns when present."""
    import gzip
    import json

    import msgpack

    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    if raw.lstrip().startswith(b"{"):
        data: dict[str, Any] = json.loads(raw)
        return data
    payload: dict[str, Any] = msgpack.unpackb(raw, raw=False)
    return payload


def decode_mesh_bytes(raw: bytes) -> dict[str, Any]:
    """Decode a mesh file and expand its typed columns into cell records."""
    payload = decode_mesh_payload(raw)
    if payload.get("format") == CUBE_FORMAT:
        column_surface(payload)
    return unpack_mesh(payload) if payload.get("format") in (MESH_FORMAT, CUBE_FORMAT) else payload


def load_cvt_mesh(path: Path) -> dict[str, Any]:
    """Load a complete mesh as plain data."""
    from .models import sanitize_nonfinite

    meshes = _BUILD_MESHES.get()
    if meshes is not None and path in meshes:
        model = meshes[path]
        if isinstance(model.cells, MeshColumns):
            return unpack_mesh(pack_mesh(model))
        payload: dict[str, Any] = sanitize_nonfinite(model.model_dump(mode="json"))
        return payload
    return decode_mesh_bytes(path.read_bytes())


def read_cvt_mesh_cell_count(path: Path) -> int | None:
    """Read only the columnar mesh prefix for admission checks, never the cell arrays."""
    import gzip

    import msgpack

    meshes = _BUILD_MESHES.get()
    if meshes is not None and path in meshes:
        return meshes[path].num_cells
    # A legacy JSON file or reordered payload may not expose a count here.
    # The worker always checks the loaded model too.
    limit = 4096
    try:
        with path.open("rb") as stream:
            if stream.peek(2)[:2] == b"\x1f\x8b":
                with gzip.GzipFile(fileobj=stream) as compressed:
                    prefix = compressed.read(limit)
            else:
                prefix = stream.read(limit)
        reader = msgpack.Unpacker(raw=False, max_buffer_size=limit)
        reader.feed(prefix)
        for _ in range(reader.read_map_header()):
            key = reader.unpack()
            if key == "num_cells":
                count = reader.unpack()
                return count if type(count) is int and count > 0 else None
            reader.skip()
    except (EOFError, OSError, ValueError, msgpack.UnpackException):
        return None
    return None


def load_cvt_mesh_model(
    path: Path, *, reset_dynamic: bool = False, columnar: bool = False
) -> CVTMesh:
    """Load a validated mesh. Trials start with model defaults for derived fields."""
    from .models import CVTMesh

    meshes = _BUILD_MESHES.get()
    if meshes is not None and path in meshes:
        model = meshes[path]
        if not reset_dynamic:
            return model
        payload = pack_mesh(model) if isinstance(model.cells, MeshColumns) else model.model_dump()
    else:
        payload = decode_mesh_payload(path.read_bytes())
    if payload.get("format") == CUBE_FORMAT:
        raise ValueError("A cube grid requires load_surface_grid")
    if payload.get("format") == MESH_FORMAT:
        if meshes is not None or columnar:
            return column_mesh(payload, DYNAMIC_CELL_FIELDS if reset_dynamic else ())
        if reset_dynamic:
            # Drop whole columns before expanding rows. Pydantic supplies fresh defaults.
            for name in DYNAMIC_CELL_FIELDS:
                payload["columns"].pop(name, None)
        payload = unpack_mesh(payload)
    elif reset_dynamic:
        for cell in payload.get("cells", []):
            for name in DYNAMIC_CELL_FIELDS:
                cell.pop(name, None)
    return CVTMesh.model_validate(payload)


def find_mesh_file(directory: Path) -> Path | None:
    """Mesh file inside a planet map dir — canonical layout first, legacy next."""
    layout = PlanetLayout.for_planet(directory)
    return layout.read_path("mesh_combined")


def iter_mesh_files(base: Path) -> list[Path]:
    """All planet mesh files under a maps root, canonical preferred per planet."""
    from .layout import iter_planet_dirs

    return [
        mesh for planet in iter_planet_dirs(base) if (mesh := find_mesh_file(planet)) is not None
    ]


def save_outputs(
    mesh: CVTMesh | CubeSurfaceGrid,
    plates: list[TectonicPlate],
    elevation_grid: np.ndarray,
    output_dir: Path,
    config: TerrainPipelineConfig,
    *,
    planet_id: str | None = None,
    truth_meta: dict[str, Any] | None = None,
) -> None:
    """Save all pipeline outputs to the given directory.

    Output files:
        - elevation.png (16-bit PNG)
        - cvt_mesh.msgpack.gz (simulation grid, gzip-framed MessagePack)
        - plates.json (tectonic plates)
        - metadata.json (generation parameters)

    Args:
        mesh: The simulation grid.
        plates: List of TectonicPlate.
        elevation_grid: 2D elevation grid.
        output_dir: Output directory.
        config: Pipeline configuration.
    """
    from .plate_io import write_plates

    output_dir.mkdir(parents=True, exist_ok=True)
    layout = PlanetLayout.for_planet(output_dir, planet_id)

    # 1. Elevation PNG (the derived exchange raster)
    elev_min = float(np.min(elevation_grid))
    elev_max = float(np.max(elevation_grid))
    # Round to nice values for PNG encoding
    png_min = min(-11_000, elev_min)
    png_max = max(9_000, elev_max)
    exchange_path = layout.path("exchange_png", for_write=True)
    export_elevation_png(elevation_grid, exchange_path, png_min, png_max)

    from .models import CVTMesh, TerrainProduct
    from .plate_generator import uses_material_plates

    mesh_path = layout.path("mesh_combined", for_write=True)
    if isinstance(mesh, CVTMesh):
        save_cvt_mesh(mesh_path, mesh, backup_existing=True, normalize_initial=True)
    else:
        save_surface_grid(mesh_path, mesh)
    logger.info("  Saved simulation grid: %s", mesh_path)

    # 3. Plates JSON
    plates_path = layout.path("plates_json", for_write=True)
    write_plates(plates_path, plates)
    logger.info("  Saved plates: %s", plates_path)

    # 4. Write map.yaml with full generation metadata (replaces metadata.json).
    #    All identity/provenance fields are (re)written on every export:
    #    regenerating a world from scratch must produce a map.yaml that
    #    satisfies MapMetadata on its own (the old "update-only" behaviour
    #    left out planet_id etc. when no prior map.yaml existed, crashing
    #    the API with a pydantic ValidationError).
    import yaml as _yaml

    map_yaml_path = output_dir / "map.yaml"
    map_data: dict[str, Any] = {}
    if map_yaml_path.exists():
        with map_yaml_path.open("r", encoding="utf-8") as _f:
            map_data = _yaml.safe_load(_f) or {}

    # Identity + generation provenance; planet_id is explicit because a
    # caller may sit in a subdirectory of the planet map.
    map_data["planet_id"] = layout.planet_id
    map_data["projection"] = "equirectangular"
    map_data["width"] = config.export_width
    map_data["height"] = config.export_height
    map_data["voronoi_seed"] = config.seed
    map_data["voronoi_num_cells"] = mesh.num_cells
    if isinstance(mesh, CVTMesh):
        map_data["cvt_jitter_sigma"] = mesh.jitter_sigma
        map_data["cvt_lloyd_iterations"] = mesh.lloyd_iterations
        map_data.pop("simulation_grid", None)
    else:
        map_data["simulation_grid"] = mesh.metadata().model_dump()
        map_data.pop("cvt_jitter_sigma", None)
        map_data.pop("cvt_lloyd_iterations", None)
    # Sync PNG encoding range (frontend uses these to decode elevation.png)
    map_data["elevation_min_m"] = png_min
    map_data["elevation_max_m"] = png_max
    map_data["sea_level_m"] = config.sea_level_offset_m
    # Generation provenance (formerly metadata.json)
    # Actual plate count (post tectonic evolution), not the requested seed
    # count — plates.json is the single source of truth for plate facts.
    map_data["num_plates"] = len(plates)
    map_data["radius_km"] = config.radius_km
    map_data["elevation_range_m"] = [round(elev_min, 1), round(elev_max, 1)]
    map_data["pipeline_version"] = "2.0-cvt" if isinstance(mesh, CVTMesh) else "3.0-eac"
    data_model = map_data.get("data_model")
    if not isinstance(data_model, dict):
        data_model = {}
    data_model["layout_version"] = LAYOUT_VERSION
    map_data["data_model"] = data_model
    cube = (truth_meta or {}).get("cube")
    map_data.pop("terrain_product", None)
    if truth_meta or not isinstance(mesh, CVTMesh):
        map_data["terrain_product"] = TerrainProduct(
            source="material" if uses_material_plates(config) else "cortial2019",
            authority="cube" if cube else "raster" if truth_meta else "simulation",
            face_pixels=cube["face_pixels"] if cube else None,
            cube_sha256=cube["sha256"] if cube else None,
        ).model_dump()
    map_data.pop("elevation_import", None)
    previous_truth = map_data.pop("truth", None)
    if truth_meta is not None:
        map_data["truth"] = {
            "source": truth_meta.get("source"),
            "hash": truth_meta.get("sha256"),
            "path": None if cube else "terrain/truth.tif",
            "width": truth_meta.get("width"),
            "height": truth_meta.get("height"),
            "encoding": truth_meta.get("encoding"),
            "sea_level_m": truth_meta.get("sea_level_m"),
        }
    elif isinstance(previous_truth, dict) and previous_truth.get("source") == "generated":
        for key in ("truth_json", "truth_tif", "truth_cube", "truth_png"):
            layout.path(key).unlink(missing_ok=True)

    with map_yaml_path.open("w", encoding="utf-8") as _f:
        _yaml.dump(map_data, _f, default_flow_style=False, allow_unicode=True, sort_keys=False)
    logger.info("  Updated map.yaml (elevation range + metadata)")
    for key in ("exchange_png", "mesh_combined", "mesh_geometry", "mesh_fields", "plates_json"):
        layout.remove_legacy(key)

    # 5. Climate layers (if available)
    if isinstance(mesh, CVTMesh) and _climate_data_available(mesh):
        export_climate_layers(mesh, layout.path("temperature_png").parent, config)


# ---------------------------------------------------------------------------
# Climate layer export (Phase 3A)
# ---------------------------------------------------------------------------


def _climate_data_available(mesh: CVTMesh) -> bool:
    """Check if climate simulation has populated the mesh cells."""
    if mesh.num_cells == 0:
        return False
    return mesh.cells[0].temperature_C is not None


#: World-level declarations for engine-built worlds (axis F + the -H modifier's
#: declared lapse rate).  climate_state names the bulk regime (vocabulary in
#: ucc.CLIMATE_STATES); the lapse rate is an observed/model-fitted
#: environmental value — Earth's ISA 6.5 K/km, applied to engine worlds as the
#: moist N2-O2 analog (epistemology: observation-fitted, calibration domain
#: "Earth-like moist atmospheres"; overridable per call for future worlds).
ENGINE_CLIMATE_STATE = "temperate"
ENGINE_LAPSE_RATE_C_PER_KM = 6.5


def write_engine_climate_yearly(
    mesh: SurfaceGrid,
    output_dir: Path,
    *,
    t_monthly: np.ndarray | None = None,
    p_monthly: np.ndarray | None = None,
    climate_state: str = ENGINE_CLIMATE_STATE,
    lapse_rate_c_per_km: float | None = ENGINE_LAPSE_RATE_C_PER_KM,
    climate_source: str | None = None,
) -> None:
    """Write ``climate_yearly.msgpack`` for an engine-built world.

    The engine-side counterpart of ``import_solar_common.write_ucc_yearly``:
    same per-cell computation (shared :func:`ucc.yearly_cell_arrays`),
    engine-specific declarations — the 365.25 d reference-year time basis
    (12 equal reference months), the Hamon demand model, ``data_source:
    "model"``, and the world-level climate-state + lapse-rate declarations.
    ``climate_source`` optionally records where the monthly series came from
    (e.g. ``"gcm pack import (<branch>)"`` for a branch whose mesh climate
    is GCM-derived) — the engine declaration alone does not distinguish an
    engine-built root from a GCM-imported branch.  Called from
    :func:`export_climate_layers` during a build; the
    regeneration script calls it directly with persisted scientific monthly
    arrays, or legacy display arrays (the in-memory ``_t_*``
    stash does not survive a mesh save/load round trip).
    """
    import msgpack

    from dreamulator.engine.climate_physics import (
        potential_evapotranspiration_hamon_monthly,
    )
    from dreamulator.result_contract import REFERENCE_MONTH_DAYS, result_metadata

    from .ucc import (
        PHASE_CODE_LETTERS_V2,
        PROFILE_CURRENT,
        SHAPE_CODE_LETTERS_V2,
        STATUS_CODES,
        SUPPLY_BANDS_CURRENT,
        THERMAL_BANDS_CURRENT,
        yearly_cell_arrays,
    )

    if t_monthly is None:
        t_monthly = getattr(mesh, "_t_monthly_c", None)
    if p_monthly is None:
        p_monthly = getattr(mesh, "_p_monthly_mm", None)
    if t_monthly is None or p_monthly is None:
        return

    is_land = cell_column(mesh.cells, "water_class", object) == "land"
    elevation_m = cell_column(mesh.cells, "elevation")
    et_monthly = potential_evapotranspiration_hamon_monthly(t_monthly, REFERENCE_MONTH_DAYS)
    arrays = yearly_cell_arrays(
        t_monthly,
        p_monthly,
        et_monthly,
        is_land,
        elevation_m=elevation_m,
        lapse_rate_c_per_km=lapse_rate_c_per_km,
    )

    payload: dict[str, object] = {
        **result_metadata(),
        "num_cells": mesh.num_cells,
        "months": 12,
        "dtype": "float32",
        "demand_model": "hamon-1961",
        "demand_daylength_h": 12.0,
        "freeze_threshold_c": 0.0,
        "status_codes": list(STATUS_CODES),
        "profile": PROFILE_CURRENT,
        "thermal_bands": list(THERMAL_BANDS_CURRENT),
        "supply_bands": list(SUPPLY_BANDS_CURRENT),
        "shape_codes": list(SHAPE_CODE_LETTERS_V2),
        "phase_codes": list(PHASE_CODE_LETTERS_V2),
        # Engine output — the earth root's obs-derived counterpart (written
        # by scripts/earth/export_earth_yearly.py) carries "observation".
        "data_source": "model",
        "climate_state": climate_state,
        "lapse_rate_c_per_km": lapse_rate_c_per_km,
        "provenance": {
            "climate_state_basis": "engine default declaration",
            "lapse_rate_basis": (
                "declared default 6.5 K/km — Earth ISA observed environmental"
                " value, applied to engine worlds as the moist N2-O2 analog"
            ),
            **({"climate_source": climate_source} if climate_source else {}),
        },
        # p_total dual-basis closure (astra ledger #9): p_total_mm follows
        # the file's declared time basis (engine = the 365.25 d reference
        # year, so here they coincide); p_total_ref365_mm is the always-
        # reference-year view for cross-world comparison.
        "p_total_basis": "reference_year",
        **{k: v.tobytes() for k, v in arrays.items()},
        "p_total_ref365_mm": arrays["p_total_mm"].tobytes(),
    }
    payload.update(_climate_grid_identity(mesh))
    yearly_path = output_dir / "climate_yearly.msgpack"
    with yearly_path.open("wb") as _f:
        _f.write(msgpack.packb(payload))
    logger.info("  Exported climate_yearly.msgpack (%d cells)", mesh.num_cells)


def _climate_grid_identity(mesh: SurfaceGrid) -> dict[str, str]:
    from .models import CubeSurfaceGrid
    from .truth_sampling import truth_mesh_sha256

    if not isinstance(mesh, CubeSurfaceGrid):
        return {}
    return {"grid_id": mesh.grid_id, "grid_terrain_sha256": truth_mesh_sha256(mesh)}


def write_climate_monthly_scientific(
    output_dir: Path, t_monthly: np.ndarray, p_monthly: np.ndarray
) -> None:
    """Keep float32 science inputs alongside the int16 display encoding."""
    import hashlib

    path = output_dir / "climate_monthly.msgpack"
    np.savez_compressed(
        output_dir / "climate_monthly.npz",
        format="climate-monthly-f32-v1",
        source_monthly_sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
        t_monthly_c=t_monthly.astype(np.float32),
        p_monthly_mm=p_monthly.astype(np.float32),
    )


def load_climate_monthly(
    map_dir: Path, *, grid: SurfaceGrid | None = None
) -> tuple[np.ndarray, np.ndarray]:
    """Read float32 scientific months, or dequantize a legacy monthly file.

    Returns ``(t_monthly_c, p_monthly_mm)``: per-cell monthly-mean temperature
    in °C and monthly precipitation in mm per month, both float64 of shape
    (num_cells, 12) in mesh-cell order. The scientific companion is tied to
    its display file by SHA-256; legacy files use int16 scale/offset. Raises
    FileNotFoundError naming the path when the file is missing. Pass grid
    to check the monthly dimensions and native grid and terrain identity.
    """
    import hashlib

    import msgpack

    layout = PlanetLayout.for_planet(map_dir)
    monthly_path = layout.read_path("climate_monthly_msgpack")
    if monthly_path is None:
        raise FileNotFoundError(f"monthly climate series missing under {map_dir}")
    raw = monthly_path.read_bytes()
    scientific = layout.read_path("climate_monthly_npz")
    if grid is not None or scientific is None:
        d = msgpack.unpackb(raw)
        if d.get("time_kind") in ("steady", "solar-day-phase"):
            raise FileNotFoundError(f"orbital-month climate series missing under {map_dir}")
        if grid is not None:
            expected = _climate_grid_identity(grid)
            if (
                d.get("grid_id") != expected.get("grid_id")
                or d.get("num_cells") != grid.num_cells
                or d.get("months") != 12
                or any(d.get(key) != value for key, value in expected.items())
            ):
                raise ValueError("Monthly climate does not match the simulation grid or terrain")
    if scientific is not None:
        with np.load(scientific, allow_pickle=False) as arrays:
            if (
                str(arrays["format"]) != "climate-monthly-f32-v1"
                or str(arrays["source_monthly_sha256"]) != hashlib.sha256(raw).hexdigest()
            ):
                raise ValueError("scientific monthly climate does not match its display file")
            t, p = arrays["t_monthly_c"], arrays["p_monthly_mm"]
            if grid is not None and (t.shape != (grid.num_cells, 12) or p.shape != t.shape):
                raise ValueError("Invalid monthly series dimensions for this simulation grid")
            return t.astype(np.float64), p.astype(np.float64)
    n, m = int(d["num_cells"]), int(d["months"])

    def deq(prefix: str) -> np.ndarray:
        q = np.frombuffer(d[f"{prefix}_monthly"], dtype="<i2").astype(np.float64)
        return (q * float(d[f"{prefix}_scale"]) + float(d[f"{prefix}_offset"])).reshape(n, m)

    return deq("t"), deq("p")


def _export_climate_diagnostic_rasters(
    mesh: SurfaceGrid,
    output_dir: Path,
    width: int,
    height: int,
) -> dict[str, object]:
    """Write temperature and precipitation PNGs and return their encoding metadata."""
    indices = export_cell_index_grid(mesh, width, height)

    # 1. Temperature raster
    temp_grid = cell_column(mesh.cells, "temperature_C")[indices]
    t_min, t_max = _nice_range(
        float(np.nanmin(temp_grid)), float(np.nanmax(temp_grid)), -40.0, 50.0
    )
    export_layer_png(temp_grid, output_dir / "temperature.png", t_min, t_max)
    logger.info("  Exported temperature.png [%.0f, %.0f] °C", t_min, t_max)

    # 2. Precipitation raster
    precip_grid = cell_column(mesh.cells, "precipitation_mm")[indices]
    p_min, p_max = _nice_range(
        float(np.nanmin(precip_grid)), float(np.nanmax(precip_grid)), 0.0, 6000.0
    )
    export_layer_png(precip_grid, output_dir / "precipitation.png", p_min, p_max)
    logger.info("  Exported precipitation.png [%.0f, %.0f] mm/yr", p_min, p_max)

    return {
        "temperature_range_c": [t_min, t_max],
        "precipitation_range_mm": [p_min, p_max],
        "export_resolution": [width, height],
    }


def export_climate_layers(
    mesh: SurfaceGrid,
    output_dir: Path,
    config: TerrainPipelineConfig,
    *,
    climate_provenance: dict[str, object] | None = None,
    diagnostic_pngs: bool = True,
    climate_solver: str | None = None,
    truth_meta_path: Path | None = None,
) -> None:
    """Export climate metadata, classification and monthly and yearly cell data.

    Set ``diagnostic_pngs=False`` to omit the temperature and precipitation
    rasters and their encoding metadata without changing the cell data.
    """
    import json

    raster_meta = (
        _export_climate_diagnostic_rasters(
            mesh, output_dir, config.export_width, config.export_height
        )
        if diagnostic_pngs
        else {}
    )

    # 3. Köppen classification vector data (per cell)
    ids = cell_column(mesh.cells, "id", int).tolist()
    classes = cell_column(mesh.cells, "koppen_class", object)
    koppen_by_cell = {
        str(key): code for key, code in zip(ids, classes, strict=True) if code is not None
    }

    # Aggregate Köppen class counts for climate summary
    from collections import Counter

    koppen_counter = Counter(koppen_by_cell.values())

    identity = _climate_grid_identity(mesh)
    koppen_data = {
        **identity,
        "cells": koppen_by_cell,
        "summary": dict(koppen_counter),
        "num_cells": mesh.num_cells,
    }
    koppen_path = output_dir / "koppen.json"
    with koppen_path.open("w", encoding="utf-8") as _f:
        json.dump(koppen_data, _f, indent=2)
    logger.info("  Exported koppen.json (%d classes)", len(koppen_counter))

    # 4. Climate metadata
    climate_meta = {
        **identity,
        **raster_meta,
        "koppen_source": "model",
        "koppen_classes": sorted(koppen_counter.keys()),
        "stellar_luminosity_sol": config.stellar_luminosity_sol,
        "orbital_distance_au": config.orbital_distance_au,
        "orbital_period_days": config.orbital_period_days,
        "axial_tilt_deg": config.axial_tilt_deg,
        "rotation_period_days": config.rotation_period_days,
        "eccentricity": config.eccentricity,
        "perihelion_day": config.perihelion_day,
    }
    resolved_truth_meta = truth_meta_path or (output_dir.parent / "terrain" / "truth.json")
    if resolved_truth_meta.is_file():
        import contextlib

        with contextlib.suppress(OSError, ValueError):
            climate_meta["derived_from_truth"] = json.loads(
                resolved_truth_meta.read_text(encoding="utf-8")
            ).get("sha256")
    if climate_solver is not None:
        climate_meta["climate_solver"] = climate_solver
    fast_route = getattr(mesh, "_fast_climate_route", None)
    if fast_route is not None:
        climate_meta["fast_climate"] = fast_route
    meta_path = output_dir / "climate_metadata.json"
    with meta_path.open("w", encoding="utf-8") as _f:
        json.dump(climate_meta, _f, indent=2)
    from .layout import PlanetLayout

    planet_layout = PlanetLayout.for_planet(output_dir.parent)
    for _key in (
        "temperature_png",
        "precipitation_png",
        "koppen_json",
        "climate_metadata_json",
        "climate_monthly_msgpack",
        "climate_monthly_npz",
        "climate_yearly_msgpack",
        "koppen_observed_msgpack",
    ):
        planet_layout.remove_legacy(_key)
    logger.info("  Exported climate_metadata.json")

    # 5. Monthly climate (Phase 4 monthly display) — compact MessagePack of the
    # per-cell monthly temperature + precipitation in mesh cell order, so the
    # frontend can bake it with the existing cell-ID map.  Raw bytes keep the
    # file compact (gzip ~10 MB vs JSON text ~40 MB).  Tech debt 24 adds the
    # monthly wind vector (east/north components) and the monthly monsoon
    # pressure anomaly ΔP.  All five N×12 fields are quantized to int16 + a
    # per-field (scale, offset) — halving the file (~48 MB → ~24 MB) with a
    # resolution far below each field's own precision (see `_quantize_int16`).
    t_monthly = getattr(mesh, "_t_monthly_c", None)
    p_monthly = getattr(mesh, "_p_monthly_mm", None)
    if t_monthly is not None and p_monthly is not None:
        import msgpack

        _t_q, _t_scale, _t_offset = _quantize_int16(t_monthly)
        _p_q, _p_scale, _p_offset = _quantize_int16(p_monthly)
        monthly = {
            **identity,
            "num_cells": mesh.num_cells,
            "months": 12,
            "dtype": "int16",
            "t_monthly": _t_q,
            "t_scale": _t_scale,
            "t_offset": _t_offset,
            "p_monthly": _p_q,
            "p_scale": _p_scale,
            "p_offset": _p_offset,
            "temperature_range_c": [float(np.min(t_monthly)), float(np.max(t_monthly))],
            "precipitation_range_mm": [float(np.min(p_monthly)), float(np.max(p_monthly))],
            "month_0": "vernal_equinox",
        }

        we_monthly = getattr(mesh, "_wind_east_monthly", None)
        wn_monthly = getattr(mesh, "_wind_north_monthly", None)
        if we_monthly is not None and wn_monthly is not None:
            _we_q, _we_scale, _we_offset = _quantize_int16(we_monthly)
            _wn_q, _wn_scale, _wn_offset = _quantize_int16(wn_monthly)
            monthly["wind_east_monthly"] = _we_q
            monthly["wind_east_scale"] = _we_scale
            monthly["wind_east_offset"] = _we_offset
            monthly["wind_north_monthly"] = _wn_q
            monthly["wind_north_scale"] = _wn_scale
            monthly["wind_north_offset"] = _wn_offset
            _we64 = we_monthly.astype(np.float64)
            _wn64 = wn_monthly.astype(np.float64)
            monthly["wind_max_speed_m_s"] = float(np.sqrt(_we64**2 + _wn64**2).max())
        pr_monthly = getattr(mesh, "_pressure_monthly", None)
        if pr_monthly is not None:
            _pr_q, _pr_scale, _pr_offset = _quantize_int16(pr_monthly)
            monthly["pressure_monthly"] = _pr_q
            monthly["pressure_scale"] = _pr_scale
            monthly["pressure_offset"] = _pr_offset
            monthly["pressure_range_hpa"] = [float(np.min(pr_monthly)), float(np.max(pr_monthly))]

        monthly_path = output_dir / "climate_monthly.msgpack"
        if climate_provenance is not None:
            monthly["source_provenance"] = climate_provenance
        with monthly_path.open("wb") as _f:
            _f.write(msgpack.packb(monthly))
        write_climate_monthly_scientific(output_dir, t_monthly, p_monthly)
        logger.info("  Exported climate_monthly.msgpack (%d×%d)", mesh.num_cells, 12)

        # 6. Yearly climate descriptors (UCC-01 step 2) — computed by the
        # shared writer (declarations: reference-year basis, Hamon demand,
        # engine climate_state + declared lapse rate for the -H modifier).
        source = None
        if climate_provenance is not None:
            precipitation_source = climate_provenance.get("precipitation_source", {})
            source = "gcm"
            if isinstance(precipitation_source, dict):
                run = precipitation_source.get("source_run_id", "native atmosphere")
                method = precipitation_source.get("terrain_refinement", {}).get(
                    "method_version", "conservative-area-remap"
                )
                source = f"GCM {run}; {method}"
        write_engine_climate_yearly(
            mesh,
            output_dir,
            t_monthly=t_monthly.astype(np.float32).astype(np.float64),
            p_monthly=p_monthly.astype(np.float32).astype(np.float64),
            climate_source=source,
        )


def _nice_range(
    data_min: float,
    data_max: float,
    fallback_min: float,
    fallback_max: float,
) -> tuple[float, float]:
    """Round a data range to nice round numbers for PNG encoding.

    Args:
        data_min: Actual minimum value.
        data_max: Actual maximum value.
        fallback_min: Floor if data is within this range.
        fallback_max: Ceiling if data is within this range.

    Returns:
        (nice_min, nice_max) rounded to the nearest 10.
    """

    rmin = math.floor(min(data_min, fallback_min) / 10.0) * 10.0
    rmax = math.ceil(max(data_max, fallback_max) / 10.0) * 10.0
    return rmin, rmax


def _quantize_int16(arr: np.ndarray) -> tuple[bytes, float, float]:
    """Quantize a float32 array to int16 bytes + (scale, offset) for compact storage.

    Linear map ``float_value = int16_value * scale + offset`` spans the full int16
    range [−32768, 32767] over [min, max].  Resolution is (max−min)/65535 — far
    below the data's own precision for every monthly field (temperature ~0.001 °C,
    precipitation ~0.04 mm, wind ~0.001 m/s, pressure ~0.0005 hPa) — so the loss is
    negligible while halving the file size.  Little-endian, matching the frontend's
    Int16Array decode.
    """
    a = arr.astype(np.float64)
    lo = float(a.min())
    hi = float(a.max())
    span = hi - lo
    if span <= 0.0:
        # Constant field — zeros quantize to 0 and decode back to `lo`.
        return np.zeros(arr.shape, dtype=np.int16).tobytes(), 1.0, lo
    scale = span / 65535.0
    offset = lo + 32768.0 * scale  # lo → −32768, hi → 32767
    q = np.clip(np.round((a - offset) / scale), -32768, 32767).astype(np.int16)
    return q.tobytes(), float(scale), float(offset)
