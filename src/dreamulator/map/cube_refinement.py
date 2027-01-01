"""Sparse, parent-conserving terrain candidates on the registered cube tree."""

from __future__ import annotations

import sys
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.utils.resources import worker_budget

from .cube_grid import (
    CubeGrid,
    Tile,
    area_block,
    pixel_directions,
    pixel_stencils,
    solid_angle,
    unfolded_pixels,
)
from .models import (
    DEFAULT_CUBE_WATER,
    DEFAULT_TERRAIN_720M,
    DEFAULT_VALLEY_RECIPE,
    Terrain720m,
    ValleyRecipe,
    WaterMode,
)
from .native_adoption import blend_detail, corner_field
from .native_landscape import HALO, SIDE, erode_domain
from .native_spline import NativeSpline
from .world_hydrology import OCEAN

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Mapping

    from .native_e3 import E3Field
    from .native_td import TDField
    from .terrain_pyramid import TerrainPyramid
    from .world_hydrology import WorldWater


def parent_support(grid: CubeGrid, tile: Tile, margin: int) -> np.ndarray:
    """Return direct parent pixel IDs in the child's orientation, including stencil padding."""
    face, left, top, right, bottom = grid.bounds(tile)
    factor = grid.level(tile.depth).ratio
    size = grid.level(tile.depth - 1).size
    if not 0 <= margin <= size:
        raise ValueError("Invalid parent stencil margin")
    faces, cols, rows = unfolded_pixels(
        face,
        size,
        np.arange(left // factor - margin, right // factor + margin),
        np.arange(top // factor - margin, bottom // factor + margin)[:, None],
    )
    return np.asarray((faces * size + rows) * size + cols)


def _imports(water: WorldWater, padded: np.ndarray) -> np.ndarray:
    """Inject each exterior donor once, even if a padded corner repeats a sample."""
    domain = padded[1:-1, 1:-1]
    result = np.zeros(domain.shape)
    ids, positions = np.unique(domain, return_index=True)
    donors = np.setdiff1d(padded, ids)
    targets = water.receiver.ravel()[donors]
    index = np.searchsorted(ids, targets).clip(max=len(ids) - 1)
    keep = (ids[index] == targets) & (water.bodies.ravel()[ids[index]] >= 0)
    np.add.at(result.ravel(), positions[index[keep]], water.discharge_m3s.ravel()[donors[keep]])
    return result


def tile_areas(grid: CubeGrid, tile: Tile, margin: int = 0) -> np.ndarray:
    face, left, top, right, bottom = grid.bounds(tile)
    size = grid.level(tile.depth).size
    if min(left, top, size - right, size - bottom) >= margin:
        areas = area_block(left - margin, top - margin, right + margin, bottom + margin, size)
        return areas * grid.radius_km**2
    _, cols, rows = unfolded_pixels(
        face,
        size,
        np.arange(left - margin, right + margin),
        np.arange(top - margin, bottom + margin)[:, None],
    )
    return solid_angle(cols, rows, size) * grid.radius_km**2


def aggregate(values: np.ndarray, areas: np.ndarray, factor: int) -> np.ndarray:
    """Reduce complete child groups with two-dimensional spherical weights."""
    if factor < 1 or values.shape != areas.shape or any(length % factor for length in values.shape):
        raise ValueError("Expected complete cube child groups")
    groups = (len(values) // factor, factor, -1, factor)
    moment = (values * areas).reshape(groups).sum(axis=(1, 3))
    return np.asarray(moment / areas.reshape(groups).sum(axis=(1, 3)))


def relief_waves(seed: int, size: int, factor: int, pixels: np.ndarray) -> np.ndarray:
    """Sample the same parent-scale perturbation in all overlapping cube domains."""
    count = 32
    stream = np.random.default_rng([seed, count, factor])
    axes = stream.standard_normal((3, count))
    axes /= np.linalg.norm(axes, axis=0)
    wavelength = stream.uniform(factor, 2 * factor, count)
    axes *= 4 * size / wavelength
    phases = stream.uniform(0, 2 * np.pi, count)
    directions = pixel_directions(pixels.ravel(), size)
    field = np.cos(directions @ axes + phases).sum(axis=1) * np.sqrt(2 / count)
    return np.asarray(field.reshape(pixels.shape))


def adoption_tiles(grid: CubeGrid, cores: Iterable[Tile]) -> dict[Tile, list[tuple[int, int]]]:
    """Find every tile sharing a core vertex, in each recipient face's orientation."""
    tiles = sorted(set(cores))
    if not tiles or len({tile.depth for tile in tiles}) != 1:
        raise ValueError("Expected one nonempty core level")
    depth = tiles[0].depth
    count = grid.level(depth).count
    for tile in tiles:
        grid.bounds(tile)
    ids = np.array([(tile.x // count * count + tile.y) * count + tile.x % count for tile in tiles])
    rim = np.unique(pixel_stencils(ids, count))
    rim = rim[rim >= 0]
    nearby = np.isin(pixel_stencils(rim, count), ids)
    result = {}
    for address, stencil in zip(rim.tolist(), nearby, strict=True):
        face, local = divmod(address, count**2)
        row, col = divmod(local, count)
        result[Tile(depth, face * count + col, row)] = [
            (down, across)
            for down in (0, 1)
            for across in (0, 1)
            if stencil[down : down + 2, across : across + 2].any()
        ]
    return result


def td_coordinates(grid: CubeGrid, tile: Tile) -> tuple[np.ndarray, np.ndarray]:
    """Use the same padded samples for TD feasibility checks and generation."""
    rim = min(HALO, grid.level(tile.depth - 1).size - 1) * grid.level(tile.depth).ratio
    face, left, top, right, bottom = grid.bounds(tile)
    size = grid.level(tile.depth).size
    sides, cols, rows = unfolded_pixels(
        face,
        size,
        np.arange(left - rim, right + rim),
        np.arange(top - rim, bottom + rim)[:, None],
    )
    vectors = pixel_directions(((sides * size + rows) * size + cols).ravel(), size)
    lat = np.degrees(np.arcsin(vectors[:, 2])).reshape(sides.shape)
    lon = np.degrees(np.arctan2(vectors[:, 1], vectors[:, 0])).reshape(sides.shape)
    return lat, lon


class CubeTerrain:
    """Resolve just the tiles needed by the request. Support is not published coverage."""

    def __init__(
        self,
        store: TerrainPyramid,
        method: Terrain720m = DEFAULT_TERRAIN_720M,
        *,
        fields: Mapping[int, TDField | E3Field] | None = None,
        valley_recipe: ValleyRecipe | None = DEFAULT_VALLEY_RECIPE,
        water_mode: WaterMode = DEFAULT_CUBE_WATER,
    ) -> None:
        if store.grid is None or store.elevation_m is None:
            raise ValueError("Cube refinement requires a cube root")
        self.store = store
        self.grid = store.grid
        self.root = store.elevation_m
        self.method = Terrain720m(method)
        self.valley_recipe = (
            ValleyRecipe(valley_recipe)
            if self.method == Terrain720m.VALLEYS and valley_recipe is not None
            else None
        )
        self.water_mode = WaterMode(water_mode)
        self.fields = fields or {}
        for depth, field in self.fields.items():
            if field.store is not store or field.tier != {3: "90m", 4: "30m"}.get(depth):
                raise ValueError("Mismatched TD field or cube root")
        self.records: dict[Tile, dict[str, Any]] = {}
        self.cache: dict[Tile, np.ndarray] = {}
        self.pinned: set[Tile] = set()
        self.adoption: dict[Tile, list[tuple[int, int]]] = {}
        self._domain = lru_cache(maxsize=64)(self._solve)

    def spline_context(self) -> CubeTerrain:
        """Share fixed erosion domains, not the fine model or its provisional terrain."""
        spline = CubeTerrain(
            self.store, self.method, valley_recipe=self.valley_recipe, water_mode=self.water_mode
        )
        spline._domain = self._domain
        spline.cache.update((tile, grid) for tile, grid in self.cache.items() if tile.depth == 2)
        spline.adoption.update(
            (tile, mask) for tile, mask in self.adoption.items() if tile.depth == 2
        )
        return spline

    def cover(self, cores: Iterable[Tile]) -> tuple[Tile, ...]:
        """Prepare one routed level, discarding stale transition and finer surfaces."""
        corners = adoption_tiles(self.grid, cores)
        depth = next(iter(corners)).depth
        for tile in list(self.cache):
            if tile.depth >= depth and tile not in self.pinned:
                del self.cache[tile]
                self.records.pop(tile, None)
        self.adoption = {tile: mask for tile, mask in self.adoption.items() if tile.depth < depth}
        self.adoption.update(corners)
        return tuple(sorted(corners))

    def sample(self, depth: int, ids: np.ndarray) -> np.ndarray:
        level = self.grid.level(depth)
        if np.any((ids < 0) | (ids >= 6 * level.size**2)):
            raise ValueError("Pixel outside cube")
        if depth == 1:
            return np.asarray(self.root.ravel()[ids])
        rows, cols = np.divmod(ids, level.size)
        faces, rows = np.divmod(rows, level.size)
        edges = np.asarray(level.edges)
        tile_x = faces * level.count + np.searchsorted(edges, cols, side="right") - 1
        tile_y = np.searchsorted(edges, rows, side="right") - 1
        keys = tile_x * level.count + tile_y
        result = np.empty(ids.shape)
        for key in np.unique(keys):
            tile = Tile(depth, *divmod(int(key), level.count))
            _, left, top, _, _ = self.grid.bounds(tile)
            mask = keys == key
            result[mask] = self.build(tile)[rows[mask] - top, cols[mask] - left]
        return result

    def build(self, tile: Tile) -> np.ndarray:
        face, left, top, right, bottom = self.grid.bounds(tile)
        if tile.depth == 1:
            return self.root[face, top:bottom, left:right]
        if tile.depth > 4:
            raise ValueError("10m terrain is not implemented")
        if tile not in self.cache:
            result = self._refine(tile)
            if not np.isfinite(result).all():
                raise ValueError("Invalid cube elevation")
            result.flags.writeable = False
            self.cache[tile] = result
        return self.cache[tile]

    def _refine(self, tile: Tile) -> np.ndarray:
        factor = self.grid.level(tile.depth).ratio
        if factor == 1:
            if tile.depth in self.fields:
                raise ValueError("TD needs a finer child grid")
            return self.sample(tile.depth - 1, parent_support(self.grid, tile, 0))
        valleys = tile.depth == 2 and self.method == Terrain720m.VALLEYS
        if valleys and not 3 <= factor <= 12:
            raise ValueError("Valleys require a subdivision between 3 and 12; select spline")
        corners = self.adoption.get(tile)
        transition = corners is not None and len(corners) < 4
        margin = (
            min(HALO, self.grid.level(tile.depth - 1).size - 1) if not valleys or transition else 0
        )
        ids = parent_support(self.grid, tile, margin)
        samples = ids.size * factor**2
        if samples > 2**22:
            raise ValueError("Cube tile exceeds local refinement capacity")
        worker_budget((4096 if valleys else 512) * samples + 2**28, cap=1, memory_fraction=0.5)
        parent = self.sample(tile.depth - 1, ids).astype(float)
        weights = np.full((len(parent), factor), 1 / factor)
        rim = margin * factor
        areas = tile_areas(self.grid, tile, rim)

        def conserve(surface: np.ndarray) -> np.ndarray:
            residual = parent - aggregate(surface, areas, factor)
            return np.asarray(surface + residual.repeat(factor, axis=0).repeat(factor, axis=1))

        def crop(surface: np.ndarray) -> np.ndarray:
            return np.ascontiguousarray(surface[rim:-rim, rim:-rim]) if rim else surface

        if valleys and not transition:
            return conserve(self._blend(tile, factor))
        spline = NativeSpline.fit(parent, weights).render(0, 0, *parent.shape).astype(float)
        surface = spline
        from .native_e3 import E3Field

        model = self.fields.get(tile.depth)
        if model is not None and not isinstance(model, E3Field):
            from .native_td import transfer

            lat, lon = td_coordinates(self.grid, tile)
            donor, record = model.sample(lat, lon)
            surface = transfer(parent, surface, donor, weights).astype(float)
            self.records[tile] = record
        if valleys:
            surface = spline.copy()
            surface[rim:-rim, rim:-rim] = self._blend(tile, factor)
        surface = crop(conserve(surface))
        if isinstance(model, E3Field):
            detail, self.records[tile] = model.detail(self, tile)
            correction = aggregate(detail, crop(areas), factor)
            surface = surface + detail - correction.repeat(factor, 0).repeat(factor, 1)
        if corners is not None and transition and (valleys or tile.depth in self.fields):
            field = corner_field(surface.shape[0], surface.shape[1], corners)
            margin_parent = parent[margin:-margin, margin:-margin]
            inner_areas = crop(areas)
            surface = blend_detail(
                margin_parent,
                crop(conserve(spline)),
                surface,
                field,
                factor,
                lambda values: aggregate(values, inner_areas, factor),
            )
        return surface

    def _solve(self, face: int, top: int, left: int) -> np.ndarray:
        """One fixed erosion domain. Its location and seed never depend on requested tiles."""
        size = self.grid.level(1).size
        factor = self.grid.level(2).ratio
        bottom, right = min(size, top + SIDE), min(size, left + SIDE)
        rows = np.arange(top - HALO - 1, bottom + HALO + 1)[:, None]
        cols = np.arange(left - HALO - 1, right + HALO + 1)
        faces, across, down = unfolded_pixels(face, size, cols, rows)
        padded = (faces * size + down) * size + across
        ids = padded[1:-1, 1:-1]
        parent = self.root.ravel()[ids].astype(float)
        weights = np.full((len(parent), factor), 1 / factor)
        bodies = self.store.water.bodies.ravel()[ids]
        if np.all(bodies == OCEAN):
            return NativeSpline.fit(parent, weights).render(0, 0, *parent.shape)
        fine_faces, fine_cols, fine_rows = unfolded_pixels(
            face,
            size * factor,
            np.arange((left - HALO) * factor, (right + HALO) * factor),
            np.arange((top - HALO) * factor, (bottom + HALO) * factor)[:, None],
        )
        areas = solid_angle(fine_cols, fine_rows, size * factor) * self.grid.radius_km**2
        pitch = np.full(2, np.sqrt(areas.mean()) * 1000)
        sea = self.store.meta["sea_level_m"]
        waves = None
        if self.valley_recipe is not None:
            side = size * factor
            pixels = (fine_faces * side + fine_rows) * side + fine_cols
            waves = relief_waves(self.store.terrain_seed, side, factor, pixels)
        return np.asarray(
            erode_domain(
                parent - sea,
                weights,
                (top, left),
                pitch,
                size,
                self.grid.radius_km,
                bodies,
                _imports(self.store.water, padded),
                self.store.terrain_seed * 6 + face,
                cell_areas_km2=areas,
                waves=waves,
                recipe=self.valley_recipe,
                settings=self.store.valleys_720m,
            )
            + sea
        )

    def _domains(self, keys: list[tuple[int, int, int]], factor: int) -> list[np.ndarray]:
        """Solve independent patches in parallel only with a thread-safe Numba backend."""
        workers = worker_budget(4096 * ((SIDE + 2 * HALO) * factor) ** 2, cap=min(len(keys), 6))
        if workers > 1 and sys.platform != "emscripten":
            import numba
            from numba.np.ufunc.parallel import threading_layer

            thread_count: Callable[[], int] = numba.get_num_threads
            backend: Callable[[], str] = threading_layer
            thread_count()
            if backend() in ("omp", "tbb"):
                with ThreadPoolExecutor(
                    max_workers=workers, initializer=numba.set_num_threads, initargs=(1,)
                ) as pool:
                    futures = [pool.submit(self._domain, *key) for key in keys]
                    return [future.result() for future in futures]
        return [self._domain(*key) for key in keys]

    def _blend(self, tile: Tile, factor: int) -> np.ndarray:
        """Overlap complete domains across face joins before restoring the parent means."""
        face, left, top, right, bottom = self.grid.bounds(tile)
        size = self.grid.level(1).size
        overlap = HALO // 2
        ids = parent_support(self.grid, tile, overlap)
        faces, local = np.divmod(ids, size**2)
        rows, cols = np.divmod(local, size)
        blocks = np.stack((faces, rows // SIDE, cols // SIDE), axis=-1)
        output = np.zeros((bottom - top, right - left))
        total = np.zeros_like(output)
        width = overlap * factor

        def window(count: int) -> np.ndarray:
            position = np.arange(count) + 0.5
            distance = np.minimum(position, count - position)
            return np.asarray(np.sin(np.minimum(distance / (2 * width), 1) * np.pi / 2) ** 2)

        requests = []
        for side, block_row, block_col in np.unique(blocks.reshape(-1, 3), axis=0):
            north, west = int(block_row) * SIDE, int(block_col) * SIDE
            south, east = min(size, north + SIDE), min(size, west + SIDE)
            horizontal = np.arange(west * factor - width, east * factor + width)
            vertical = np.arange(north * factor - width, south * factor + width)[:, None]
            targets, across, down = unfolded_pixels(int(side), size * factor, horizontal, vertical)
            valid = ((horizontal >= 0) & (horizontal < size * factor)) | (
                (vertical >= 0) & (vertical < size * factor)
            )
            keep = (
                valid
                & (targets == face)
                & (across >= left)
                & (across < right)
                & (down >= top)
                & (down < bottom)
            )
            if not keep.any():
                continue
            weight = (window(len(vertical))[:, None] * window(len(horizontal)))[keep]
            destination = (down[keep] - top, across[keep] - left)
            requests.append(((int(side), north, west), np.nonzero(keep), weight, destination))

        crop = (HALO - overlap) * factor
        patches = self._domains([request[0] for request in requests], factor)
        for domain, (_, source, weight, destination) in zip(patches, requests, strict=True):
            patch = domain[crop:-crop, crop:-crop]
            output[destination] += weight * patch[source]
            total[destination] += weight
        if np.any(total <= 0):
            raise ValueError("Missing erosion domain")
        return output / total
