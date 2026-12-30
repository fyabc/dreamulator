"""Global multi-band + two-polar-cap refinement grid and versioned conditioning fields.

Every planet is partitioned into five fixed charts whose coarse cells match
Terrain Diffusion's ~23 km conditioning spacing:

- ``eq``: equatorial equirectangular belt (``[-25°, +25°]``, standard lat 0°).
- ``mid_n`` / ``mid_s``: mid-latitude equirectangular belts (``[±25°, ±55°]``,
  standard lat ±40°, longitude step scaled by ``1 / cos(40°)``).
- ``pole_n`` / ``pole_s``: polar azimuthal equidistant caps (``[±55°, ±90°]``).

All five charts keep ground-scale anisotropy below 1.19x, have zero triple-point
corners (only pure-latitude boundaries), carry an overlap buffer so small local
selections near a boundary still fit inside a single chart, and align belt widths
to an integer multiple of the TD coarse tile stride so longitude wrapping closes
cleanly.
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Literal, cast

import numpy as np
from scipy.spatial import cKDTree

from .export import find_mesh_file, load_climate_monthly, load_surface_grid
from .layout import PlanetLayout
from .models import CubeSurfaceGrid
from .region_inputs import conditioning_fields, td_temperature_lapse_c_per_m
from .terrain_truth import read_truth

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

SCHEMA_VERSION = "global-conditioning-v1"
DEFAULT_COARSE_KM = 23.0
DEFAULT_TILE_STRIDE_CELLS = 48
DEFAULT_OVERLAP_DEG = 2.5
DEFAULT_BLEND_KM = 20.0
DEFAULT_BAND_EDGES_DEG = (25.0, 50.0)
CHANNEL_NAMES: tuple[str, ...] = (
    "elevation_m",
    "temperature_sea_level_c",
    "temperature_std_c",
    "precipitation_mm",
    "precipitation_cv_pct",
)

ChartKind = Literal["belt", "polar_cap"]


@dataclass(frozen=True)
class RefinementChartSpec:
    """Geometry of one fixed chart in a planet's global refinement grid."""

    chart_id: str
    kind: ChartKind
    radius_km: float
    coarse_km: float
    lat_min_deg: float
    lat_max_deg: float
    padded_lat_min_deg: float
    padded_lat_max_deg: float
    standard_lat_deg: float
    height: int
    width: int
    periodic_x: bool
    hemisphere: Literal[1, -1] = 1

    @property
    def max_anisotropy(self) -> float:
        """Worst-case E-W / N-S ground scale ratio inside the primary domain."""
        if self.kind == "belt":
            cos_std = math.cos(math.radians(self.standard_lat_deg))
            ratios = [
                max(cos_std / math.cos(math.radians(lat)), math.cos(math.radians(lat)) / cos_std)
                for lat in (self.lat_min_deg, self.lat_max_deg)
            ]
            return max(ratios)
        colat_rad = math.radians(
            90.0 - (self.lat_min_deg if self.hemisphere > 0 else -self.lat_max_deg)
        )
        return colat_rad / math.sin(colat_rad) if colat_rad > 1e-9 else 1.0

    def latlon_to_cell(
        self, lat_deg: np.ndarray, lon_deg: np.ndarray
    ) -> tuple[np.ndarray, np.ndarray]:
        """Map geographic ``(lat_deg, lon_deg)`` to continuous ``(row, col)`` cell coordinates."""
        lat = np.asarray(lat_deg, dtype=np.float64)
        lon = np.asarray(lon_deg, dtype=np.float64)
        if self.kind == "belt":
            lat_span = self.padded_lat_max_deg - self.padded_lat_min_deg
            row = (self.padded_lat_max_deg - lat) / lat_span * self.height - 0.5
            col = (np.mod(lon + 180.0, 360.0) / 360.0) * self.width - 0.5
            return row, col
        colat_rad = np.radians(90.0 - self.hemisphere * lat)
        r_cells = (colat_rad * self.radius_km) / self.coarse_km
        lon_rad = np.radians(lon)
        half = self.width / 2.0
        col = half + r_cells * np.sin(lon_rad) - 0.5
        row = half + self.hemisphere * r_cells * np.cos(lon_rad) - 0.5
        return row, col

    def cell_to_latlon(self, row: np.ndarray, col: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Map cell coordinates ``(row, col)`` back to geographic ``(lat_deg, lon_deg)``."""
        r = np.asarray(row, dtype=np.float64)
        c = np.asarray(col, dtype=np.float64)
        if self.kind == "belt":
            lat_span = self.padded_lat_max_deg - self.padded_lat_min_deg
            lat = self.padded_lat_max_deg - ((r + 0.5) / self.height) * lat_span
            lon = (np.mod(c + 0.5, self.width) / self.width) * 360.0 - 180.0
            return lat, lon
        half = self.width / 2.0
        dx = c + 0.5 - half
        dy = self.hemisphere * (r + 0.5 - half)
        r_cells = np.hypot(dx, dy)
        colat_deg = np.degrees((r_cells * self.coarse_km) / self.radius_km)
        lat = self.hemisphere * np.clip(90.0 - colat_deg, -90.0, 90.0)
        lon = np.degrees(np.arctan2(dx, dy))
        return lat, lon

    def wrap_tile_col(self, tile_col: int, tile_stride_cells: int) -> int:
        """Wrap a coarse tile column index modulo the belt's tile count."""
        if not self.periodic_x:
            return tile_col
        n_tiles = self.width // tile_stride_cells
        return tile_col % n_tiles if n_tiles > 0 else tile_col


@dataclass(frozen=True)
class RefinementGridSpec:
    """Full five-chart global refinement grid for one planet."""

    radius_km: float
    coarse_km: float
    tile_stride_cells: int
    overlap_deg: float
    band_edges_deg: tuple[float, float]
    charts: tuple[RefinementChartSpec, ...]

    def chart(self, chart_id: str) -> RefinementChartSpec:
        for item in self.charts:
            if item.chart_id == chart_id:
                return item
        raise KeyError(f"Unknown refinement chart: {chart_id}")

    def select_chart(self, lat_deg: float) -> str:
        """Primary chart covering ``lat_deg``."""
        low, high = self.band_edges_deg
        if lat_deg >= high:
            return "pole_n"
        if lat_deg <= -high:
            return "pole_s"
        if lat_deg >= low:
            return "mid_n"
        if lat_deg <= -low:
            return "mid_s"
        return "eq"

    def boundary_weights(
        self, lat_deg: np.ndarray, *, band_km: float = DEFAULT_BLEND_KM
    ) -> dict[str, np.ndarray]:
        """Variance-preserving 1D latitude blend weights across chart boundaries."""
        lat = np.asarray(lat_deg, dtype=np.float64)
        half_deg = math.degrees((0.5 * band_km) / self.radius_km)
        low, high = self.band_edges_deg

        def ramp(edge: float) -> np.ndarray:
            u = np.clip((lat - (edge - half_deg)) / max(2.0 * half_deg, 1e-9), 0.0, 1.0)
            return u * u * (3.0 - 2.0 * u)

        r_sn = ramp(-high)
        r_se = ramp(-low)
        r_en = ramp(low)
        r_np = ramp(high)

        raw = {
            "pole_s": 1.0 - r_sn,
            "mid_s": r_sn * (1.0 - r_se),
            "eq": r_se * (1.0 - r_en),
            "mid_n": r_en * (1.0 - r_np),
            "pole_n": r_np,
        }
        norm = np.sqrt(sum(w * w for w in raw.values()))
        norm = np.where(norm > 1e-12, norm, 1.0)
        return {cid: (w / norm).astype(np.float32) for cid, w in raw.items()}


def _align_belt_width(raw_cells: float, stride: int) -> int:
    return max(stride, int(round(raw_cells / stride)) * stride)


def make_global_grid(
    radius_km: float,
    *,
    coarse_km: float = DEFAULT_COARSE_KM,
    tile_stride_cells: int = DEFAULT_TILE_STRIDE_CELLS,
    overlap_deg: float = DEFAULT_OVERLAP_DEG,
    band_edges_deg: tuple[float, float] = DEFAULT_BAND_EDGES_DEG,
) -> RefinementGridSpec:
    """Build the five-chart multi-band + two-polar-cap grid for a planet."""
    low, high = band_edges_deg
    if not (0.0 < low < high < 90.0):
        raise ValueError(f"Invalid band edges: {band_edges_deg}")
    km_per_deg = math.pi * radius_km / 180.0

    def belt(chart_id: str, lat_min: float, lat_max: float, std_lat: float) -> RefinementChartSpec:
        p_min = max(-85.0, lat_min - overlap_deg)
        p_max = min(85.0, lat_max + overlap_deg)
        height = max(4, int(round((p_max - p_min) * km_per_deg / coarse_km)))
        circumference_km = 2.0 * math.pi * radius_km * math.cos(math.radians(std_lat))
        width = _align_belt_width(circumference_km / coarse_km, tile_stride_cells)
        return RefinementChartSpec(
            chart_id=chart_id,
            kind="belt",
            radius_km=radius_km,
            coarse_km=coarse_km,
            lat_min_deg=lat_min,
            lat_max_deg=lat_max,
            padded_lat_min_deg=p_min,
            padded_lat_max_deg=p_max,
            standard_lat_deg=std_lat,
            height=height,
            width=width,
            periodic_x=True,
        )

    def cap(chart_id: str, hemisphere: Literal[1, -1]) -> RefinementChartSpec:
        edge_lat = high if hemisphere > 0 else -high
        p_edge = max(5.0, high - overlap_deg)
        max_colat_km = math.radians(90.0 - p_edge) * radius_km
        half = max(4, int(math.ceil(max_colat_km / coarse_km)))
        size = 2 * half
        return RefinementChartSpec(
            chart_id=chart_id,
            kind="polar_cap",
            radius_km=radius_km,
            coarse_km=coarse_km,
            lat_min_deg=edge_lat if hemisphere > 0 else -90.0,
            lat_max_deg=90.0 if hemisphere > 0 else edge_lat,
            padded_lat_min_deg=p_edge if hemisphere > 0 else -90.0,
            padded_lat_max_deg=90.0 if hemisphere > 0 else -p_edge,
            standard_lat_deg=90.0 * hemisphere,
            height=size,
            width=size,
            periodic_x=False,
            hemisphere=hemisphere,
        )

    mid_std = math.degrees(
        math.acos(math.sqrt(math.cos(math.radians(low)) * math.cos(math.radians(high))))
    )
    charts = (
        belt("eq", -low, low, 0.0),
        belt("mid_n", low, high, mid_std),
        belt("mid_s", -high, -low, -mid_std),
        cap("pole_n", 1),
        cap("pole_s", -1),
    )
    return RefinementGridSpec(
        radius_km=radius_km,
        coarse_km=coarse_km,
        tile_stride_cells=tile_stride_cells,
        overlap_deg=overlap_deg,
        band_edges_deg=band_edges_deg,
        charts=charts,
    )


def _sample_bilinear(
    grid: np.ndarray, y: np.ndarray, x: np.ndarray, *, wrap_x: bool = True
) -> np.ndarray:
    h, w = grid.shape
    yc = np.clip(y, 0.0, h - 1)
    xc = np.mod(x, w) if wrap_x else np.clip(x, 0.0, w - 1)
    y0 = np.floor(yc).astype(np.int32)
    x0 = np.floor(xc).astype(np.int32)
    y1 = np.minimum(y0 + 1, h - 1)
    x1 = (x0 + 1) % w if wrap_x else np.minimum(x0 + 1, w - 1)
    fy = (yc - y0).astype(np.float32)
    fx = (xc - x0).astype(np.float32)
    res = (grid[y0, x0] * (1.0 - fx) + grid[y0, x1] * fx) * (1.0 - fy) + (
        grid[y1, x0] * (1.0 - fx) + grid[y1, x1] * fx
    ) * fy
    return np.asarray(res, dtype=np.float32)


def _load_truth_elevation(planet_dir: Path) -> tuple[np.ndarray, float, str]:
    truth = read_truth(planet_dir)
    if truth is None:
        raise FileNotFoundError(
            f"Authoritative terrain truth not found in {planet_dir / 'terrain'}"
        )
    meta = truth.meta
    raw = truth.values.astype(np.float32)
    enc = meta["encoding"]
    elev_m = raw * float(enc["scale_m"]) + float(enc["offset_m"])
    return elev_m, float(meta["radius_km"]), str(meta["sha256"])


def _load_climate_cells(
    planet_dir: Path,
) -> tuple[cKDTree | int, np.ndarray, np.ndarray, np.ndarray, np.ndarray, str]:
    mesh_path = find_mesh_file(planet_dir)
    if mesh_path is None:
        raise FileNotFoundError(f"Simulation grid not found in {planet_dir}")
    mesh = load_surface_grid(mesh_path)
    cells = mesh.cells
    native = isinstance(mesh, CubeSurfaceGrid)
    tree = mesh.face_size if isinstance(mesh, CubeSurfaceGrid) else cKDTree(mesh.cell_xyz)
    layout = PlanetLayout.for_planet(planet_dir)
    monthly_npz = layout.read_path("climate_monthly_npz")
    try:
        t_mon, p_mon = load_climate_monthly(planet_dir, grid=mesh if native else None)
    except FileNotFoundError:
        if native:
            raise
        if monthly_npz is None:
            return (
                tree,
                np.array([15.0 if c.temperature_C is None else c.temperature_C for c in cells]),
                np.full(len(cells), 5.0),
                np.array(
                    [800.0 if c.precipitation_mm is None else c.precipitation_mm for c in cells]
                ),
                np.full(len(cells), 40.0),
                "mesh-annual-fallback",
            )
        # An older workspace may have only the scientific companion.
        with np.load(monthly_npz, allow_pickle=False) as data:
            t_mon = data["t_monthly_c"].astype(np.float64)
            p_mon = data["p_monthly_mm"].astype(np.float64)
    if not np.isfinite(t_mon).all() or not np.isfinite(p_mon).all() or (p_mon < 0).any():
        raise ValueError("TD monthly climate must contain finite temperatures and precipitation")
    fields = conditioning_fields(np.zeros(len(cells)), t_mon, p_mon)
    digest = hashlib.sha256()
    digest.update(np.ascontiguousarray(t_mon, dtype="<f8"))
    digest.update(np.ascontiguousarray(p_mon, dtype="<f8"))
    return (
        tree,
        fields["temperature_mean_c"].astype(np.float32),
        fields["temperature_std_c"].astype(np.float32),
        fields["precipitation_total_mm"].astype(np.float32),
        fields["precipitation_cv_pct"].astype(np.float32),
        digest.hexdigest(),
    )


def _array_sha256(arr: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(arr, dtype=np.float32).tobytes()).hexdigest()


def _chart_channels(
    spec: RefinementChartSpec,
    elev_m: np.ndarray,
    th: int,
    tw: int,
    tree: cKDTree | int,
    t_mean: np.ndarray,
    t_std: np.ndarray,
    p_tot: np.ndarray,
    p_cv: np.ndarray,
    r0: int,
    r1: int,
    c0: int,
    c1: int,
) -> dict[str, np.ndarray]:
    """Conditioning channels of one coarse-cell rectangle of a chart."""
    rr, cc = np.mgrid[r0:r1, c0:c1]
    lat, lon = spec.cell_to_latlon(rr, cc)
    lat_r = np.radians(lat)
    lon_r = np.radians(lon)
    q_xyz = np.column_stack(
        (
            (np.cos(lat_r) * np.cos(lon_r)).ravel(),
            np.sin(lat_r).ravel(),
            (np.cos(lat_r) * np.sin(lon_r)).ravel(),
        )
    )
    if elev_m.ndim == 3:
        from .cube_grid import from_engine_xyz, interpolate, inverse

        faces, coordinates = inverse(from_engine_xyz(q_xyz))
        height = interpolate(faces, coordinates, th, lambda ids: elev_m.ravel()[ids])
        chart_elev = height.reshape(lat.shape).astype(np.float32)
    else:
        ty = (90.0 - lat) / 180.0 * th - 0.5
        tx = (np.mod(lon + 180.0, 360.0) / 360.0) * tw - 0.5
        chart_elev = _sample_bilinear(elev_m, ty, tx, wrap_x=True)
    if isinstance(tree, int):
        from .cube_grid import cell_index, from_engine_xyz

        idx = cell_index(from_engine_xyz(q_xyz), tree)
    else:
        _, idx = tree.query(q_xyz, workers=1)
    shape = (r1 - r0, c1 - c0)
    c_tmean = t_mean[idx].reshape(shape)
    c_tstd = t_std[idx].reshape(shape)
    c_ptot = p_tot[idx].reshape(shape)
    c_pcv = p_cv[idx].reshape(shape)
    lapse = td_temperature_lapse_c_per_m(c_ptot)
    c_tsl = (c_tmean - lapse * np.maximum(0.0, chart_elev)).astype(np.float32)
    return {
        "elevation_m": chart_elev,
        "temperature_sea_level_c": c_tsl,
        "temperature_std_c": c_tstd,
        "precipitation_mm": c_ptot,
        "precipitation_cv_pct": c_pcv,
    }


def build_global_conditioning(
    planet_dir: Path,
    *,
    output_dir: Path | None = None,
    coarse_km: float = DEFAULT_COARSE_KM,
    tile_stride_cells: int = DEFAULT_TILE_STRIDE_CELLS,
    overlap_deg: float = DEFAULT_OVERLAP_DEG,
    band_edges_deg: tuple[float, float] = DEFAULT_BAND_EDGES_DEG,
) -> tuple[RefinementGridSpec, dict[str, dict[str, np.ndarray]], dict[str, Any]]:
    """Build (and optionally persist) the versioned five-chart global conditioning field."""
    elev_m, radius_km, truth_sha = _load_truth_elevation(planet_dir)
    tree, t_mean, t_std, p_tot, p_cv, climate_sha = _load_climate_cells(planet_dir)
    grid = make_global_grid(
        radius_km,
        coarse_km=coarse_km,
        tile_stride_cells=tile_stride_cells,
        overlap_deg=overlap_deg,
        band_edges_deg=band_edges_deg,
    )

    th, tw = elev_m.shape
    chart_fields: dict[str, dict[str, np.ndarray]] = {}
    chart_manifests: dict[str, Any] = {}

    for spec in grid.charts:
        channels = _chart_channels(
            spec, elev_m, th, tw, tree, t_mean, t_std, p_tot, p_cv, 0, spec.height, 0, spec.width
        )
        chart_fields[spec.chart_id] = channels
        chart_manifests[spec.chart_id] = {
            **asdict(spec),
            "max_anisotropy": round(spec.max_anisotropy, 4),
            "channel_sha256": {name: _array_sha256(arr) for name, arr in channels.items()},
        }

    manifest: dict[str, Any] = {
        "schema": SCHEMA_VERSION,
        "planet_id": planet_dir.name,
        "radius_km": radius_km,
        "coarse_km": coarse_km,
        "tile_stride_cells": tile_stride_cells,
        "overlap_deg": overlap_deg,
        "band_edges_deg": list(band_edges_deg),
        "truth_sha256": truth_sha,
        "climate_sha256": climate_sha,
        "channels": list(CHANNEL_NAMES),
        "built_at": datetime.now(UTC).isoformat(),
        "charts": chart_manifests,
    }

    if output_dir is not None:
        save_global_conditioning(output_dir, manifest, chart_fields)
    return grid, chart_fields, manifest


def save_global_conditioning(
    output_dir: Path,
    manifest: dict[str, Any],
    chart_fields: dict[str, dict[str, np.ndarray]],
) -> Path:
    """Write versioned conditioning manifest and compressed per-chart ``.npz`` files."""
    output_dir.mkdir(parents=True, exist_ok=True)
    for chart_id, channels in chart_fields.items():
        cast("Any", np.savez_compressed)(output_dir / f"{chart_id}.npz", **channels)
    manifest_path = output_dir / "conditioning.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest_path


def load_global_conditioning(
    conditioning_dir: Path,
) -> tuple[RefinementGridSpec, dict[str, dict[str, np.ndarray]], dict[str, Any]]:
    """Load and checksum-verify a persisted global conditioning field."""
    manifest_path = conditioning_dir / "conditioning.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema") != SCHEMA_VERSION:
        raise ValueError(f"Unsupported conditioning schema: {manifest.get('schema')}")
    edges = tuple(float(v) for v in manifest["band_edges_deg"])
    if len(edges) != 2:
        raise ValueError("band_edges_deg must have two entries")
    grid = make_global_grid(
        float(manifest["radius_km"]),
        coarse_km=float(manifest["coarse_km"]),
        tile_stride_cells=int(manifest["tile_stride_cells"]),
        overlap_deg=float(manifest["overlap_deg"]),
        band_edges_deg=(edges[0], edges[1]),
    )
    chart_fields: dict[str, dict[str, np.ndarray]] = {}
    for spec in grid.charts:
        npz_path = conditioning_dir / f"{spec.chart_id}.npz"
        expected_hashes = manifest["charts"][spec.chart_id]["channel_sha256"]
        with np.load(npz_path) as data:
            channels: dict[str, np.ndarray] = {}
            for name in CHANNEL_NAMES:
                arr = np.asarray(data[name], dtype=np.float32)
                if _array_sha256(arr) != expected_hashes[name]:
                    raise ValueError(f"Checksum mismatch for {spec.chart_id}/{name}")
                channels[name] = arr
        chart_fields[spec.chart_id] = channels
    return grid, chart_fields, manifest


FINGERPRINT_KEYS = (
    "schema",
    "truth_sha256",
    "climate_sha256",
    "radius_km",
    "coarse_km",
    "tile_stride_cells",
    "overlap_deg",
    "band_edges_deg",
)


def conditioning_fingerprint(planet_dir: Path, *, coarse_km: float) -> dict[str, Any]:
    """Identity of the conditioning field this planet's current inputs produce.

    Two fields with the same fingerprint are interchangeable; any difference in
    truth, climate, geometry or grid scheme invalidates prepared blocks and the
    tiles derived from them.
    """
    _, radius_km, truth_sha = _load_truth_elevation(planet_dir)
    _, _, _, _, _, climate_sha = _load_climate_cells(planet_dir)
    return {
        "schema": SCHEMA_VERSION,
        "truth_sha256": truth_sha,
        "climate_sha256": climate_sha,
        "radius_km": radius_km,
        "coarse_km": coarse_km,
        "tile_stride_cells": DEFAULT_TILE_STRIDE_CELLS,
        "overlap_deg": DEFAULT_OVERLAP_DEG,
        "band_edges_deg": list(DEFAULT_BAND_EDGES_DEG),
    }


_CLIMATE_SHA_CACHE: dict[tuple[object, ...], str] = {}


def _climate_sha_fast(planet_dir: Path) -> str:
    """Compute the monthly-climate digest without building the CVT KD-tree.

    The digest is byte-for-byte the same value as ``_load_climate_cells``
    produces, so status checks can verify manifests without the ~10 s spatial
    index and channel-field setup that only refinement runs need.
    """
    layout = PlanetLayout.for_planet(planet_dir)
    monthly_path = layout.read_path("climate_monthly_msgpack")
    scientific = layout.read_path("climate_monthly_npz")
    if monthly_path is None and scientific is None:
        raise FileNotFoundError(f"monthly climate series missing under {planet_dir}")
    signatures: list[object] = [str(planet_dir.resolve())]
    if monthly_path is not None:
        signatures.extend(
            [
                str(monthly_path.resolve()),
                monthly_path.stat().st_mtime_ns,
                monthly_path.stat().st_size,
            ]
        )
    else:
        signatures.extend([None, None, None])
    if scientific is not None:
        signatures.extend(
            [str(scientific.resolve()), scientific.stat().st_mtime_ns, scientific.stat().st_size]
        )
    else:
        signatures.append(None)
    key = tuple(signatures)
    cached = _CLIMATE_SHA_CACHE.get(key)
    if cached is not None:
        return cached
    try:
        t_mon, p_mon = load_climate_monthly(planet_dir)
    except FileNotFoundError:
        if scientific is None:
            result = "mesh-annual-fallback"
            if len(_CLIMATE_SHA_CACHE) > 32:
                _CLIMATE_SHA_CACHE.clear()
            _CLIMATE_SHA_CACHE[key] = result
            return result
        with np.load(scientific, allow_pickle=False) as data:
            t_mon = data["t_monthly_c"].astype(np.float64)
            p_mon = data["p_monthly_mm"].astype(np.float64)
    if not np.isfinite(t_mon).all() or not np.isfinite(p_mon).all() or (p_mon < 0).any():
        raise ValueError("TD monthly climate must contain finite temperatures and precipitation")
    digest = hashlib.sha256()
    digest.update(np.ascontiguousarray(t_mon, dtype="<f8"))
    digest.update(np.ascontiguousarray(p_mon, dtype="<f8"))
    result = digest.hexdigest()
    if len(_CLIMATE_SHA_CACHE) > 32:
        _CLIMATE_SHA_CACHE.clear()
    _CLIMATE_SHA_CACHE[key] = result
    return result


def _truth_identity_fast(planet_dir: Path) -> tuple[float, str]:
    """Read truth identity from its metadata without decoding the raster."""
    terrain_dir = planet_dir / "terrain"
    truth_json = terrain_dir / "truth.json"
    if not truth_json.is_file():
        raise FileNotFoundError(f"Authoritative terrain truth not found in {terrain_dir}")
    meta = json.loads(truth_json.read_text(encoding="utf-8"))
    source = "truth.cube.npy" if "cube" in meta else "truth.tif"
    if not (terrain_dir / source).is_file():
        raise FileNotFoundError(f"Authoritative terrain truth not found in {terrain_dir}")
    return float(meta["radius_km"]), str(meta["sha256"])


def conditioning_fingerprint_fast(planet_dir: Path, *, coarse_km: float) -> dict[str, Any]:
    """Metadata-only conditioning fingerprint for status/staleness checks.

    Produces exactly the same dictionary as :func:`conditioning_fingerprint`
    for normal worlds (metadata truth hash plus the monthly-climate digest),
    without decoding the truth raster or building the CVT KD-tree.
    """
    radius_km, truth_sha = _truth_identity_fast(planet_dir)
    climate_sha = _climate_sha_fast(planet_dir)
    return {
        "schema": SCHEMA_VERSION,
        "truth_sha256": truth_sha,
        "climate_sha256": climate_sha,
        "radius_km": radius_km,
        "coarse_km": coarse_km,
        "tile_stride_cells": DEFAULT_TILE_STRIDE_CELLS,
        "overlap_deg": DEFAULT_OVERLAP_DEG,
        "band_edges_deg": list(DEFAULT_BAND_EDGES_DEG),
    }


TILE_FINGERPRINT_KEY = "conditioning_fingerprint"


def tile_stale_reason(
    provenance: dict[str, Any] | None, current_fingerprint: dict[str, Any] | None
) -> str | None:
    """Classify a persisted tile against the current conditioning inputs.

    Returns ``None`` when the tile is still valid, or one of
    ``"conditioning_stale"`` (inputs/fingerprint changed),
    ``"fingerprint_missing"`` (legacy tile without verifiable provenance), or
    ``"inputs_unavailable"`` (current world lacks truth/climate inputs).
    """
    if not isinstance(provenance, dict):
        return "fingerprint_missing"
    stored = provenance.get(TILE_FINGERPRINT_KEY)
    if isinstance(stored, dict):
        if current_fingerprint is None:
            return "inputs_unavailable"
        matches = all(stored.get(key) == current_fingerprint.get(key) for key in FINGERPRINT_KEYS)
        return None if matches else "conditioning_stale"
    truth_sha = provenance.get("truth_sha256")
    climate_sha = provenance.get("climate_sha256")
    if truth_sha is not None or climate_sha is not None:
        if current_fingerprint is None:
            return "inputs_unavailable"
        if truth_sha is not None and truth_sha != current_fingerprint.get("truth_sha256"):
            return "conditioning_stale"
        if climate_sha is not None and climate_sha != current_fingerprint.get("climate_sha256"):
            return "conditioning_stale"
        return None
    return "fingerprint_missing"


def fingerprint_matches(manifest: dict[str, Any], fingerprint: dict[str, Any]) -> bool:
    """Whether a prepared manifest still describes the current inputs."""
    return all(manifest.get(key) == fingerprint.get(key) for key in FINGERPRINT_KEYS)


def conditioning_dir_for(planet_dir: Path, tier_id: str) -> Path:
    """Canonical directory for writing a tier's conditioning."""
    return planet_dir / "refinement" / "conditioning" / tier_id


def resolve_conditioning_dir(planet_dir: Path, tier_id: str) -> Path:
    """Prefer a matching global field to partial blocks."""
    from .refinement_tiers import get_tier

    tier_dir = conditioning_dir_for(planet_dir, tier_id)
    if (tier_dir / "conditioning.json").is_file() or (tier_dir / "eq.npz").is_file():
        return tier_dir
    if tier_id != "truth":
        truth_dir = conditioning_dir_for(planet_dir, "truth")
        for legacy in (tier_dir.parent, truth_dir) if tier_id == "90m" else (truth_dir,):
            manifest = legacy / "conditioning.json"
            if manifest.is_file():
                meta = json.loads(manifest.read_text(encoding="utf-8"))
                if float(meta.get("coarse_km", -1.0)) == get_tier(tier_id).coarse_km:
                    return legacy
    return tier_dir


def store_dir_for(planet_dir: Path, tier_id: str, coarse_km: float) -> Path:
    """Per-tier tile store; a legacy root store serves only a matching coarse grid."""
    base = planet_dir / "refinement" / "store"
    legacy = base / "store.json"
    if tier_id == "90m" and legacy.is_file():
        data = json.loads(legacy.read_text(encoding="utf-8"))
        if float(data.get("coarse_km", -1)) == coarse_km:
            return base
    return base / tier_id


CONDITIONING_MAX_PRESERVE_KM = 40.0


def conditioning_halo_cells(output_m: float, pixels_per_cell: int) -> int:
    """Coarse-cell margin stored around each conditioning block.

    Sized for the largest preserve wavelength the blend mode accepts, so any
    halo the tile provider asks for fits inside a prepared block.
    """
    sigma_px = (CONDITIONING_MAX_PRESERVE_KM * 1000.0) / (2.0 * output_m)
    return int(math.ceil(3.0 * sigma_px / pixels_per_cell))


def conditioning_block_path(cond_dir: Path, chart_id: str, tile_row: int, tile_col: int) -> Path:
    return cond_dir / chart_id / f"r{tile_row:04d}_c{tile_col:04d}.npz"


def load_blocks_manifest(cond_dir: Path) -> dict[str, Any] | None:
    path = cond_dir / "blocks.json"
    if not path.is_file():
        return None
    return cast("dict[str, Any]", json.loads(path.read_text(encoding="utf-8")))


def prepare_conditioning_blocks(
    planet_dir: Path,
    *,
    blocks: dict[str, list[tuple[int, int]]],
    output_dir: Path,
    coarse_km: float,
    output_m: float,
    pixels_per_cell: int,
    tile_cells: int,
    on_block: Callable[[int, int], None] | None = None,
) -> dict[str, Any]:
    """Materialize conditioning blocks (tile footprint plus halo) for a selection.

    Blocks are anchored in chart cell coordinates and imported into TD as local
    non-periodic rasters, so a selection only pays for the charts it touches.
    ``on_block(done, total)`` reports progress over the blocks actually written.
    """
    elev_m, radius_km, truth_sha = _load_truth_elevation(planet_dir)
    tree, t_mean, t_std, p_tot, p_cv, climate_sha = _load_climate_cells(planet_dir)
    grid = make_global_grid(radius_km, coarse_km=coarse_km)
    halo = conditioning_halo_cells(output_m, pixels_per_cell)
    fingerprint = conditioning_fingerprint(planet_dir, coarse_km=coarse_km)

    manifest = load_blocks_manifest(output_dir)
    if manifest is None or not fingerprint_matches(manifest, fingerprint):
        manifest = {
            "schema": SCHEMA_VERSION,
            **fingerprint,
            "halo_cells": halo,
            "tile_cells": tile_cells,
            "blocks": {},
        }
    prepared: dict[str, list[list[int]]] = {
        chart: [list(pair) for pair in pairs] for chart, pairs in manifest.get("blocks", {}).items()
    }
    th, tw = elev_m.shape
    known_by_chart = {
        chart_id: {
            (row, col)
            for row, col in prepared.get(chart_id, [])
            if conditioning_block_path(output_dir, chart_id, row, col).is_file()
        }
        for chart_id in blocks
    }
    total = sum(
        1
        for chart_id, pairs in blocks.items()
        for pair in pairs
        if tuple(pair) not in known_by_chart[chart_id]
    )
    done = 0
    for chart_id, pairs in blocks.items():
        spec = grid.chart(chart_id)
        known = known_by_chart[chart_id]
        for row, col in pairs:
            if (row, col) in known:
                continue
            r0, c0 = row * tile_cells, col * tile_cells
            channels = _chart_channels(
                spec,
                elev_m,
                th,
                tw,
                tree,
                t_mean,
                t_std,
                p_tot,
                p_cv,
                r0 - halo,
                r0 + tile_cells + halo,
                c0 - halo,
                c0 + tile_cells + halo,
            )
            path = conditioning_block_path(output_dir, chart_id, row, col)
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp.npz")
            cast("Any", np.savez_compressed)(tmp, **channels)
            tmp.replace(path)
            known.add((row, col))
            done += 1
            if on_block is not None:
                on_block(done, total)
        prepared[chart_id] = [list(pair) for pair in sorted(known)]
    manifest["blocks"] = prepared
    manifest["built_at"] = datetime.now(UTC).isoformat()
    output_dir.mkdir(parents=True, exist_ok=True)
    (output_dir / "blocks.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def make_global_grid_for(planet_dir: Path, coarse_km: float) -> RefinementGridSpec:
    """Grid of a planet from its truth radius, for opening a store before any refine."""
    meta = json.loads((planet_dir / "terrain" / "truth.json").read_text(encoding="utf-8"))
    return make_global_grid(float(meta["radius_km"]), coarse_km=coarse_km)
