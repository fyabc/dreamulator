"""Fixed-grid tile store and on-demand window query for global terrain refinement.

Each planet's refinement repository stores fixed-size tiles addressed by
``(tier_id, profile_id, chart_id, tile_row, tile_col)`` on the five-chart
``RefinementGridSpec``.  Belt tile columns wrap modulo ``width // tile_cells``
(exact because ``tile_cells`` divides the 48-cell TD tile stride).

Arbitrary user windows are answered lazily: tiles already on disk are reused
with SHA-256 verification, missing tiles are generated via a caller-supplied
``TileProvider`` and persisted atomically, and windows spanning a chart
boundary latitude are blended with the grid's 1D variance-preserving weights.
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Protocol, cast

import numpy as np

from .refinement_grid import (
    RefinementChartSpec,
    RefinementGridSpec,
    _sample_bilinear,
    make_global_grid,
    tile_stale_reason,
)
from .td_core import recipe_constants

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

STORE_SCHEMA_VERSION = "refinement-store-v1"
DEFAULT_TILE_CELLS = int(recipe_constants()["tileCells"])
DEFAULT_PIXELS_PER_CELL = int(recipe_constants()["pixelsPerCell"])


class TileProvider(Protocol):
    """Generates one tile's elevation array ``(tile_px, tile_px)`` in meters."""

    def __call__(
        self,
        chart: RefinementChartSpec,
        tile_row: int,
        tile_col: int,
        r0_cell: int,
        c0_cell: int,
        r1_cell: int,
        c1_cell: int,
    ) -> tuple[np.ndarray, dict[str, Any]]: ...


@dataclass(frozen=True)
class TileRecord:
    """Provenance and integrity metadata for one persisted tile."""

    tier_id: str
    profile_id: str
    chart_id: str
    tile_row: int
    tile_col: int
    shape: tuple[int, int]
    sha256: str
    created_at: str
    provenance: dict[str, Any]


@dataclass(frozen=True)
class WindowQueryResult:
    """Result of querying a local tangent-plane window from the tile store."""

    elevation_m: np.ndarray
    lat_deg: np.ndarray
    lon_deg: np.ndarray
    charts_used: tuple[str, ...]
    tiles_hit: int
    tiles_computed: int


def _array_sha256(arr: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(arr, dtype=np.float32).tobytes()).hexdigest()


def tangent_plane_latlon(
    lat0_deg: float,
    lon0_deg: float,
    radius_km: float,
    span_km: float,
    n_px: int,
    *,
    span_km_y: float | None = None,
    n_px_y: int | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Local tangent-plane grid ``(n_px_y, n_px)`` in ``(lat_deg, lon_deg)``.

    Row 0 is north, col 0 is west. The pixel pitch is isotropic: when a rectangular
    window is given (``span_km_y``/``n_px_y``), ``span_km/n_px`` must equal
    ``span_km_y/n_px_y`` so square TD tiles tile the rectangle seamlessly. Defaults
    reproduce the square ``(n_px, n_px)`` grid. This is the numpy adapter mirroring
    the shared core's scalar ``tangentGridPoint`` (pinned by test_td_core_parity).
    """
    span_y = span_km if span_km_y is None else span_km_y
    n_y = n_px if n_px_y is None else n_px_y
    px_km = span_km / n_px
    if abs(span_y - n_y * px_km) > px_km / 2 + 1e-6:
        raise ValueError(
            "Rectangular window must keep isotropic pixel pitch (span_y snaps to n_y whole pixels)"
        )
    coords_x = (np.arange(n_px, dtype=np.float64) - (n_px - 1) / 2.0) * px_km
    coords_y = (np.arange(n_y, dtype=np.float64) - (n_y - 1) / 2.0) * px_km
    ex, ny = np.meshgrid(coords_x, -coords_y)
    rho = np.hypot(ex, ny)
    c_ang = rho / radius_km
    lat0 = math.radians(lat0_deg)
    lon0 = math.radians(lon0_deg)
    sin_c = np.sin(c_ang)
    cos_c = np.cos(c_ang)
    safe_rho = np.where(rho > 1e-12, rho, 1.0)
    lat = np.arcsin(
        np.clip(cos_c * math.sin(lat0) + (ny * sin_c * math.cos(lat0)) / safe_rho, -1.0, 1.0)
    )
    lon = lon0 + np.arctan2(
        ex * sin_c, safe_rho * math.cos(lat0) * cos_c - ny * math.sin(lat0) * sin_c
    )
    lat = np.where(rho > 1e-12, lat, lat0)
    lon = np.where(rho > 1e-12, lon, lon0)
    return np.degrees(lat), np.degrees(lon)


class RefinementStore:
    """Persistent, checksum-verified tile repository on a ``RefinementGridSpec``."""

    def __init__(
        self,
        root: Path,
        grid: RefinementGridSpec,
        *,
        planet_id: str,
        conditioning_sha256: str = "",
        tile_cells: int = DEFAULT_TILE_CELLS,
        pixels_per_cell: int = DEFAULT_PIXELS_PER_CELL,
        current_fingerprint: dict[str, Any] | None = None,
    ) -> None:
        if grid.tile_stride_cells % tile_cells != 0:
            raise ValueError(
                f"tile_cells ({tile_cells}) must divide grid.tile_stride_cells "
                f"({grid.tile_stride_cells})"
            )
        self.root = root
        self.grid = grid
        self.planet_id = planet_id
        self.conditioning_sha256 = conditioning_sha256
        self.tile_cells = tile_cells
        self.pixels_per_cell = pixels_per_cell
        self.tile_px = tile_cells * pixels_per_cell
        # When set, tile reads ignore tiles whose provenance no longer matches
        # the world's current conditioning inputs (they count as cache misses).
        self.current_fingerprint = current_fingerprint
        self._ensure_manifest()

    @classmethod
    def open(
        cls,
        root: Path,
        *,
        current_fingerprint: dict[str, Any] | None = None,
    ) -> RefinementStore:
        """Open an existing refinement store from disk."""
        manifest_path = root / "store.json"
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        if data.get("schema") != STORE_SCHEMA_VERSION:
            raise ValueError(f"Unsupported store schema: {data.get('schema')}")
        edges = tuple(float(v) for v in data["band_edges_deg"])
        grid = make_global_grid(
            float(data["radius_km"]),
            coarse_km=float(data["coarse_km"]),
            tile_stride_cells=int(data["tile_stride_cells"]),
            overlap_deg=float(data["overlap_deg"]),
            band_edges_deg=(edges[0], edges[1]),
        )
        return cls(
            root,
            grid,
            planet_id=str(data["planet_id"]),
            conditioning_sha256=str(data.get("conditioning_sha256", "")),
            tile_cells=int(data["tile_cells"]),
            pixels_per_cell=int(data["pixels_per_cell"]),
            current_fingerprint=current_fingerprint,
        )

    def _ensure_manifest(self) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        manifest_path = self.root / "store.json"
        if manifest_path.is_file():
            return
        manifest = {
            "schema": STORE_SCHEMA_VERSION,
            "planet_id": self.planet_id,
            "conditioning_sha256": self.conditioning_sha256,
            "radius_km": self.grid.radius_km,
            "coarse_km": self.grid.coarse_km,
            "tile_stride_cells": self.grid.tile_stride_cells,
            "overlap_deg": self.grid.overlap_deg,
            "band_edges_deg": list(self.grid.band_edges_deg),
            "tile_cells": self.tile_cells,
            "pixels_per_cell": self.pixels_per_cell,
        }
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    def normalize_tile_col(self, chart: RefinementChartSpec, tile_col: int) -> int:
        if not chart.periodic_x:
            return tile_col
        n_tiles = chart.width // self.tile_cells
        return tile_col % n_tiles

    def _tile_paths(
        self, tier_id: str, profile_id: str, chart_id: str, tile_row: int, tile_col: int
    ) -> tuple[Path, Path]:
        base = self.root / "tiles" / tier_id / profile_id / chart_id
        stem = f"r{tile_row:04d}_c{tile_col:04d}"
        return base / f"{stem}.npz", base / f"{stem}.json"

    def tile_bounds_cells(self, tile_row: int, tile_col: int) -> tuple[int, int, int, int]:
        r0 = tile_row * self.tile_cells
        c0 = tile_col * self.tile_cells
        return r0, c0, r0 + self.tile_cells, c0 + self.tile_cells

    def has_tile(
        self, tier_id: str, profile_id: str, chart_id: str, tile_row: int, tile_col: int
    ) -> bool:
        chart = self.grid.chart(chart_id)
        col = self.normalize_tile_col(chart, tile_col)
        npz_path, meta_path = self._tile_paths(tier_id, profile_id, chart_id, tile_row, col)
        if not (npz_path.is_file() and meta_path.is_file()):
            return False
        if self.current_fingerprint is not None:
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return False
            provenance = meta.get("provenance") if isinstance(meta, dict) else None
            if tile_stale_reason(provenance, self.current_fingerprint) is not None:
                return False
        return True

    def delete_tile(
        self, tier_id: str, profile_id: str, chart_id: str, tile_row: int, tile_col: int
    ) -> bool:
        """Remove one persisted tile and its provenance; true when files existed."""
        chart = self.grid.chart(chart_id)
        col = self.normalize_tile_col(chart, tile_col)
        npz_path, meta_path = self._tile_paths(tier_id, profile_id, chart_id, tile_row, col)
        removed = False
        for path in (npz_path, meta_path):
            if path.is_file():
                path.unlink()
                removed = True
        return removed

    def put_tile(
        self,
        tier_id: str,
        profile_id: str,
        chart_id: str,
        tile_row: int,
        tile_col: int,
        elevation_m: np.ndarray,
        *,
        provenance: dict[str, Any] | None = None,
    ) -> TileRecord:
        chart = self.grid.chart(chart_id)
        col = self.normalize_tile_col(chart, tile_col)
        arr = np.ascontiguousarray(elevation_m, dtype=np.float32)
        if arr.shape != (self.tile_px, self.tile_px):
            raise ValueError(f"Expected tile shape {(self.tile_px, self.tile_px)}, got {arr.shape}")
        npz_path, meta_path = self._tile_paths(tier_id, profile_id, chart_id, tile_row, col)
        npz_path.parent.mkdir(parents=True, exist_ok=True)
        record = TileRecord(
            tier_id=tier_id,
            profile_id=profile_id,
            chart_id=chart_id,
            tile_row=tile_row,
            tile_col=col,
            shape=(int(arr.shape[0]), int(arr.shape[1])),
            sha256=_array_sha256(arr),
            created_at=datetime.now(UTC).isoformat(),
            provenance=dict(provenance or {}),
        )
        tmp_npz = npz_path.with_suffix(".tmp.npz")
        cast("Any", np.savez_compressed)(tmp_npz, elevation_m=arr)
        tmp_npz.replace(npz_path)
        meta_path.write_text(json.dumps(asdict(record), indent=2), encoding="utf-8")
        return record

    def get_tile(
        self, tier_id: str, profile_id: str, chart_id: str, tile_row: int, tile_col: int
    ) -> tuple[np.ndarray, TileRecord]:
        chart = self.grid.chart(chart_id)
        col = self.normalize_tile_col(chart, tile_col)
        npz_path, meta_path = self._tile_paths(tier_id, profile_id, chart_id, tile_row, col)
        if not npz_path.is_file() or not meta_path.is_file():
            raise FileNotFoundError(
                f"Tile not found: {tier_id}/{profile_id}/{chart_id} ({tile_row}, {col})"
            )
        raw_meta = json.loads(meta_path.read_text(encoding="utf-8"))
        record = TileRecord(
            tier_id=str(raw_meta["tier_id"]),
            profile_id=str(raw_meta["profile_id"]),
            chart_id=str(raw_meta["chart_id"]),
            tile_row=int(raw_meta["tile_row"]),
            tile_col=int(raw_meta["tile_col"]),
            shape=(int(raw_meta["shape"][0]), int(raw_meta["shape"][1])),
            sha256=str(raw_meta["sha256"]),
            created_at=str(raw_meta["created_at"]),
            provenance=dict(raw_meta.get("provenance", {})),
        )
        with np.load(npz_path) as data:
            arr = np.asarray(data["elevation_m"], dtype=np.float32)
        if _array_sha256(arr) != record.sha256:
            raise ValueError(f"Tile checksum mismatch: {npz_path}")
        return arr, record

    def coverage_summary(self, tier_id: str, profile_id: str) -> dict[str, list[tuple[int, int]]]:
        """List all persisted ``(tile_row, tile_col)`` coordinates per chart."""
        base = self.root / "tiles" / tier_id / profile_id
        summary: dict[str, list[tuple[int, int]]] = {}
        if not base.is_dir():
            return summary
        for chart_dir in sorted(p for p in base.iterdir() if p.is_dir()):
            coords: list[tuple[int, int]] = []
            for meta_path in sorted(chart_dir.glob("r*_c*.json")):
                stem = meta_path.stem
                r_part, c_part = stem.split("_")
                coords.append((int(r_part[1:]), int(c_part[1:])))
            if coords:
                summary[chart_dir.name] = coords
        return summary

    def window_tiles(
        self,
        lat_deg: float,
        lon_deg: float,
        span_km: float,
        *,
        output_px: int | None = None,
        output_px_y: int | None = None,
        span_km_y: float | None = None,
        band_km: float = 20.0,
    ) -> dict[str, list[tuple[int, int]]]:
        """Tile coordinates a window touches, per chart, without reading tiles."""
        px_km = self.grid.coarse_km / self.pixels_per_cell
        n_px = output_px if output_px is not None else max(32, int(round(span_km / px_km)))
        span_y = span_km if span_km_y is None else span_km_y
        pitch = span_km / n_px
        n_px_y = output_px_y if output_px_y is not None else max(32, int(round(span_y / pitch)))
        t_lat, t_lon = tangent_plane_latlon(
            lat_deg, lon_deg, self.grid.radius_km, span_km, n_px, span_km_y=span_y, n_px_y=n_px_y
        )
        weights = self.grid.boundary_weights(t_lat, band_km=band_km)
        active = [cid for cid, w in weights.items() if float(w.max()) > 0.0]
        if not active:
            active = [self.grid.select_chart(lat_deg)]
        out: dict[str, list[tuple[int, int]]] = {}
        for chart_id in active:
            chart = self.grid.chart(chart_id)
            cell_r, cell_c = chart.latlon_to_cell(t_lat, t_lon)
            if chart.periodic_x and (cell_c.max() - cell_c.min()) > 0.5 * chart.width:
                cell_c = np.where(cell_c < 0.5 * chart.width, cell_c + chart.width, cell_c)
            px_r = (cell_r + 0.5) * self.pixels_per_cell
            px_c = (cell_c + 0.5) * self.pixels_per_cell
            tr_lo = int(math.floor(px_r.min() / self.tile_px))
            tr_hi = int(math.floor(px_r.max() / self.tile_px))
            tc_lo = int(math.floor(px_c.min() / self.tile_px))
            tc_hi = int(math.floor(px_c.max() / self.tile_px))
            pairs = {
                (tr, self.normalize_tile_col(chart, tc))
                for tr in range(tr_lo, tr_hi + 1)
                for tc in range(tc_lo, tc_hi + 1)
            }
            out[chart_id] = sorted(pairs)
        return out

    def ensure_conditioning_blocks(
        self,
        planet_dir: Path,
        lat_deg: float,
        lon_deg: float,
        span_km: float,
        *,
        tier_id: str,
        output_m: float,
        cond_dir: Path,
        span_km_y: float | None = None,
        on_block: Callable[[int, int], None] | None = None,
    ) -> int:
        """Prepare the conditioning blocks a window needs; returns blocks written."""
        from .refinement_grid import (
            conditioning_block_path,
            conditioning_fingerprint,
            fingerprint_matches,
            load_blocks_manifest,
            prepare_conditioning_blocks,
        )

        needed = self.window_tiles(lat_deg, lon_deg, span_km, span_km_y=span_km_y)
        manifest = load_blocks_manifest(cond_dir)
        fingerprint = conditioning_fingerprint(planet_dir, coarse_km=self.grid.coarse_km)
        if manifest is not None and fingerprint_matches(manifest, fingerprint):
            prepared = {
                chart: {tuple(pair) for pair in pairs}
                for chart, pairs in manifest.get("blocks", {}).items()
            }
            missing = {
                chart: [
                    (row, col)
                    for row, col in pairs
                    if (row, col) not in prepared.get(chart, set())
                    or not conditioning_block_path(cond_dir, chart, row, col).is_file()
                ]
                for chart, pairs in needed.items()
            }
            missing = {chart: pairs for chart, pairs in missing.items() if pairs}
        else:
            missing = needed
        if not missing:
            return 0
        prepare_conditioning_blocks(
            planet_dir,
            blocks=missing,
            output_dir=cond_dir,
            coarse_km=self.grid.coarse_km,
            output_m=output_m,
            pixels_per_cell=self.pixels_per_cell,
            tile_cells=self.tile_cells,
            on_block=on_block,
        )
        return sum(len(pairs) for pairs in missing.values())

    def _sample_chart_window(
        self,
        chart: RefinementChartSpec,
        lat_deg: np.ndarray,
        lon_deg: np.ndarray,
        *,
        tier_id: str,
        profile_id: str,
        provider: TileProvider,
        cache_tiles: bool = True,
        persist_new_tiles: bool = True,
        clip_to_available: bool = False,
    ) -> tuple[np.ndarray, int, int]:
        cell_r, cell_c = chart.latlon_to_cell(lat_deg, lon_deg)
        # Unwrap longitude cells for belts crossing the antimeridian
        if chart.periodic_x and (cell_c.max() - cell_c.min()) > 0.5 * chart.width:
            cell_c = np.where(cell_c < 0.5 * chart.width, cell_c + chart.width, cell_c)

        px_r = (cell_r + 0.5) * self.pixels_per_cell
        px_c = (cell_c + 0.5) * self.pixels_per_cell
        tr_min = int(math.floor(px_r.min() / self.tile_px))
        tr_max = int(math.floor(px_r.max() / self.tile_px))
        tc_min = int(math.floor(px_c.min() / self.tile_px))
        tc_max = int(math.floor(px_c.max() / self.tile_px))

        n_rows = tr_max - tr_min + 1
        n_cols = tc_max - tc_min + 1
        mosaic = np.empty((n_rows * self.tile_px, n_cols * self.tile_px), dtype=np.float32)
        hits = 0
        computed = 0

        # In persisted-only mode, a window matching a persisted tile box can
        # spill a sub-pixel fringe into neighbouring tiles (tangent-plane
        # curvature and coordinate rounding). Those missing edge tiles are
        # clipped to the available tile bounds instead of generating expensive
        # truth fallback tiles; genuinely interior missing tiles still fall
        # back through the provider.
        availability: dict[tuple[int, int], bool] | None = None
        avail_bounds: tuple[int, int, int, int] | None = None
        if clip_to_available and cache_tiles:
            availability = {}
            for tr in range(tr_min, tr_max + 1):
                for tc in range(tc_min, tc_max + 1):
                    norm_tc = self.normalize_tile_col(chart, tc)
                    availability[(tr, tc)] = self.has_tile(
                        tier_id, profile_id, chart.chart_id, tr, norm_tc
                    )
            loaded = [(tr, tc) for (tr, tc), present in availability.items() if present]
            if loaded:
                avail_bounds = (
                    min(tr for tr, _ in loaded),
                    max(tr for tr, _ in loaded),
                    min(tc for _, tc in loaded),
                    max(tc for _, tc in loaded),
                )
            else:
                availability = None

        for tr in range(tr_min, tr_max + 1):
            for tc in range(tc_min, tc_max + 1):
                norm_tc = self.normalize_tile_col(chart, tc)
                if cache_tiles and self.has_tile(tier_id, profile_id, chart.chart_id, tr, norm_tc):
                    tile_arr, _ = self.get_tile(tier_id, profile_id, chart.chart_id, tr, norm_tc)
                    hits += 1
                elif (
                    availability is not None
                    and not availability[(tr, tc)]
                    and avail_bounds is not None
                    and not (
                        avail_bounds[0] <= tr <= avail_bounds[1]
                        and avail_bounds[2] <= tc <= avail_bounds[3]
                    )
                ):
                    continue
                else:
                    r0, c0, r1, c1 = self.tile_bounds_cells(tr, norm_tc)
                    tile_arr, prov = provider(chart, tr, norm_tc, r0, c0, r1, c1)
                    if cache_tiles and persist_new_tiles:
                        self.put_tile(
                            tier_id,
                            profile_id,
                            chart.chart_id,
                            tr,
                            norm_tc,
                            tile_arr,
                            provenance=prov,
                        )
                    computed += 1
                ry = (tr - tr_min) * self.tile_px
                rx = (tc - tc_min) * self.tile_px
                mosaic[ry : ry + self.tile_px, rx : rx + self.tile_px] = tile_arr

        local_y = px_r - tr_min * self.tile_px - 0.5
        local_x = px_c - tc_min * self.tile_px - 0.5
        if clip_to_available and avail_bounds is not None and hits > 0:
            row_lo = (avail_bounds[0] - tr_min) * self.tile_px
            row_hi = (avail_bounds[1] - tr_min + 1) * self.tile_px - 1
            col_lo = (avail_bounds[2] - tc_min) * self.tile_px
            col_hi = (avail_bounds[3] - tc_min + 1) * self.tile_px - 1
            local_y = np.clip(local_y, row_lo, row_hi)
            local_x = np.clip(local_x, col_lo, col_hi)
        sampled = _sample_bilinear(mosaic, local_y, local_x, wrap_x=False)
        return sampled, hits, computed

    def query_window(
        self,
        lat_deg: float,
        lon_deg: float,
        span_km: float,
        *,
        tier_id: str,
        profile_id: str,
        provider: TileProvider,
        output_px: int | None = None,
        output_px_y: int | None = None,
        span_km_y: float | None = None,
        blend_boundaries: bool = True,
        band_km: float = 20.0,
        cache_tiles: bool = True,
        persist_new_tiles: bool = True,
        clip_to_available: bool = False,
    ) -> WindowQueryResult:
        """Query an arbitrary tangent-plane window, reusing cached tiles on disk.

        A rectangular window is given by ``span_km_y`` (and optionally ``output_px_y``);
        the pixel pitch stays isotropic (span_km/n_px), the y extent snapping to whole
        pixels. ``cache_tiles=False`` bypasses the tile store entirely (always calls the
        provider, never writes): the store caches refined *elevation* products,
        so conditioning-channel queries must not read or pollute it.
        """
        px_km = self.grid.coarse_km / self.pixels_per_cell
        n_px = output_px if output_px is not None else max(32, int(round(span_km / px_km)))
        span_y = span_km if span_km_y is None else span_km_y
        pitch = span_km / n_px
        n_px_y = output_px_y if output_px_y is not None else max(32, int(round(span_y / pitch)))
        t_lat, t_lon = tangent_plane_latlon(
            lat_deg, lon_deg, self.grid.radius_km, span_km, n_px, span_km_y=span_y, n_px_y=n_px_y
        )

        primary = self.grid.select_chart(lat_deg)
        primary_spec = self.grid.chart(primary)
        fits_primary = bool(
            t_lat.min() >= primary_spec.padded_lat_min_deg
            and t_lat.max() <= primary_spec.padded_lat_max_deg
        )

        if not blend_boundaries and fits_primary:
            elev, hits, comp = self._sample_chart_window(
                primary_spec,
                t_lat,
                t_lon,
                tier_id=tier_id,
                profile_id=profile_id,
                provider=provider,
                cache_tiles=cache_tiles,
                persist_new_tiles=persist_new_tiles,
                clip_to_available=clip_to_available,
            )
            return WindowQueryResult(elev, t_lat, t_lon, (primary,), hits, comp)

        weights = self.grid.boundary_weights(t_lat, band_km=band_km)
        active = [cid for cid, w in weights.items() if float(w.max()) > 0.0]
        if len(active) == 1:
            spec = self.grid.chart(active[0])
            elev, hits, comp = self._sample_chart_window(
                spec,
                t_lat,
                t_lon,
                tier_id=tier_id,
                profile_id=profile_id,
                provider=provider,
                cache_tiles=cache_tiles,
                persist_new_tiles=persist_new_tiles,
                clip_to_available=clip_to_available,
            )
            return WindowQueryResult(elev, t_lat, t_lon, (active[0],), hits, comp)

        # Blend across boundary latitude(s) using linear weight normalization for full elevation
        # (variance-preserving weights apply to zero-mean detail; for raw elevation normalize L1)
        w_sum = np.zeros_like(t_lat, dtype=np.float32)
        accum = np.zeros_like(t_lat, dtype=np.float32)
        total_hits = 0
        total_comp = 0
        for cid in active:
            spec = self.grid.chart(cid)
            part, hits, comp = self._sample_chart_window(
                spec,
                t_lat,
                t_lon,
                tier_id=tier_id,
                profile_id=profile_id,
                provider=provider,
                cache_tiles=cache_tiles,
                persist_new_tiles=persist_new_tiles,
                clip_to_available=clip_to_available,
            )
            w = weights[cid]
            accum += w * part
            w_sum += w
            total_hits += hits
            total_comp += comp
        elev = accum / np.where(w_sum > 1e-6, w_sum, 1.0)
        return WindowQueryResult(elev, t_lat, t_lon, tuple(active), total_hits, total_comp)
