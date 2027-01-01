"""Equiangular cube geometry shared by pixel grids and nested product tiles."""

from __future__ import annotations

import hashlib
import json
import math
import sys
from bisect import bisect_right
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from enum import IntEnum
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, NamedTuple

import numpy as np

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator


_GEOMETRY = json.loads(Path(__file__).with_name("cube_geometry.json").read_text(encoding="utf-8"))
SIMULATION_GRID = _GEOMETRY["simulation"]
GEOMETRY_DIGEST = hashlib.sha256(
    json.dumps(_GEOMETRY, sort_keys=True, separators=(",", ":")).encode("utf-8")
).hexdigest()
FRAMES = np.array(_GEOMETRY["frames"], dtype=np.int64)
FRAMES.flags.writeable = False
DEFAULT_FACE_PIXELS = 2560
TARGETS_KM = ((0.720, 80), (0.090, 20), (0.030, 5), (0.010, 5 / 3))


def from_engine_xyz(positions: np.ndarray) -> np.ndarray:
    """Convert engine unit vectors (Y north) to cube coordinates (Z north)."""
    if positions.shape[-1:] != (3,):
        raise ValueError("Expected XYZ coordinates")
    return np.asarray(positions[..., [0, 2, 1]])


def to_engine_xyz(positions: np.ndarray) -> np.ndarray:
    """The two coordinate frames differ by a self-inverse axis swap."""
    return from_engine_xyz(positions)


def _face_tangent(position: np.ndarray) -> np.ndarray:
    """Evaluate Lambert's tangent fraction in fixed order on the EAC face (±π/4)."""
    angle = position * (np.pi / 2)
    square = angle * angle
    tail = square / 17
    for odd in range(15, 1, -2):
        tail = square / (odd - tail)
    result = angle / (1 - tail)
    return np.where(np.abs(position) == 0.5, 2 * position, result)


def direction(face: int, col: float | np.ndarray, row: float | np.ndarray) -> np.ndarray:
    """Return unit vectors at normalized face positions, with rows increasing down."""
    if not 0 <= face < 6:
        raise ValueError("Invalid cube face")
    normal, right, down = FRAMES[face]
    dtype = np.result_type(np.asarray(col), np.asarray(row))
    horizontal = _face_tangent(np.asarray(col, dtype=dtype) - 0.5)
    vertical = _face_tangent(np.asarray(row, dtype=dtype) - 0.5)
    vector = normal + horizontal[..., None] * right + vertical[..., None] * down
    return np.asarray(vector / np.linalg.norm(vector, axis=-1, keepdims=True))


def inverse(vector: np.ndarray, *, snap_faces: bool = False) -> tuple[np.ndarray, np.ndarray]:
    """Return face IDs and normalized column/row pairs; lowest face wins exact ties."""
    vector = np.asarray(vector, dtype=np.float64)
    if vector.shape[-1:] != (3,) or not np.isfinite(vector).all() or not vector.any(axis=-1).all():
        raise ValueError("Expected finite, nonzero directions of length three")
    scores = vector @ FRAMES[:, 0].T
    if snap_faces:
        # Longitude/latitude round trips can separate mathematically equal face scores.
        maximum = scores.max(axis=-1, keepdims=True)
        scores = maximum - scores <= maximum * _ANGULAR_ROUNDOFF
    face = np.asarray(np.argmax(scores, axis=-1))
    local = np.einsum("...ij,...j->...i", FRAMES[face], vector)
    coord = 0.5 + np.arctan(local[..., 1:] / local[..., :1]) * (2 / np.pi)
    return face, np.clip(coord, 0, 1)


# Roundoff budget for a unit-vector trigonometric round trip, in float64 ulps at 1.
_ANGULAR_ROUNDOFF = _GEOMETRY["roundoff_ulps"] * np.finfo(np.float64).eps


def area_fraction(part: np.ndarray, area: np.ndarray) -> np.ndarray:
    """Resolve roundoff at the interior quarter thresholds used by grid consumers."""
    fraction = np.asarray(np.clip(part / area, 0, 1))
    # Overlap weights, two sparse sums and a division round independently.
    # Preserve slivers near 0 and 1, which can carry real coastal heights.
    quarter = np.rint(4 * fraction) / 4
    tie = (quarter > 0) & (quarter < 1) & (abs(quarter - fraction) <= 8 * np.finfo(float).eps)
    return np.asarray(np.where(tie, quarter, fraction))


def snap_pixel_edges(scaled: np.ndarray, size: int) -> np.ndarray:
    """Treat round-off at a shared edge as an exact integer before truncation."""
    nearest = np.rint(scaled)
    return np.where(abs(scaled - nearest) <= size * _ANGULAR_ROUNDOFF, nearest, scaled)


def cell_index(vector: np.ndarray, size: int) -> np.ndarray:
    """Return face-major, row-major cell IDs for cube-frame vectors, including edges."""
    if type(size) is not int or size < 2:
        raise ValueError("Invalid simulation face size")
    face, uv = inverse(vector, snap_faces=True)
    scaled = snap_pixel_edges(uv * size, size)
    xy = np.minimum(scaled.astype(np.int64), size - 1)
    return np.asarray((face * size + xy[..., 1]) * size + xy[..., 0])


def _dot(first: np.ndarray, second: np.ndarray) -> np.ndarray:
    return np.asarray(
        first[..., 0] * second[..., 0]
        + first[..., 1] * second[..., 1]
        + first[..., 2] * second[..., 2]
    )


def _triangle(first: np.ndarray, second: np.ndarray, third: np.ndarray) -> np.ndarray:
    numerator = np.abs(_dot(first, np.cross(second - first, third - first)))
    denominator = 1 + _dot(first, second) + _dot(second, third) + _dot(third, first)
    return np.asarray(2 * np.arctan2(numerator, denominator))


def _quadrilateral(
    top_left: np.ndarray, top_right: np.ndarray, bottom_left: np.ndarray, bottom_right: np.ndarray
) -> np.ndarray:
    return np.asarray(
        _triangle(top_left, top_right, bottom_right)
        + _triangle(top_left, bottom_right, bottom_left)
    )


def area_block(left: int, top: int, right: int, bottom: int, size: int) -> np.ndarray:
    """Evaluate the shared corners of a face-aligned rectangle only once."""
    nodes = direction(
        0, np.arange(left, right + 1) / size, np.arange(top, bottom + 1)[:, None] / size
    )
    return _quadrilateral(nodes[:-1, :-1], nodes[:-1, 1:], nodes[1:, :-1], nodes[1:, 1:])


def solid_angle(col: int | np.ndarray, row: int | np.ndarray, size: int) -> np.ndarray:
    """Cell areas in steradians, identical on each face. Multiply by radius squared."""
    if (
        size < 1
        or np.any(np.asarray(col) < 0)
        or np.any(np.asarray(row) < 0)
        or np.any(np.asarray(col) >= size)
        or np.any(np.asarray(row) >= size)
    ):
        raise ValueError("Invalid face pixel")
    top_left = direction(0, col / size, row / size)
    top_right = direction(0, (col + 1) / size, row / size)
    bottom_left = direction(0, col / size, (row + 1) / size)
    bottom_right = direction(0, (col + 1) / size, (row + 1) / size)
    return _quadrilateral(top_left, top_right, bottom_left, bottom_right)


_area_tables: ContextVar[dict[tuple[int, float], np.ndarray] | None] = ContextVar(
    "cube_area_tables", default=None
)


@contextmanager
def shared_face_areas() -> Iterator[None]:
    """Share read-only area tables within a single terrain build."""
    token = _area_tables.set({})
    try:
        yield
    finally:
        _area_tables.reset(token)


def face_areas_km2(size: int, radius: float) -> np.ndarray:
    tables = _area_tables.get()
    key = (size, radius)
    if tables is not None and key in tables:
        return tables[key]
    areas = np.empty((size, size))
    for start in range(0, size, 64):
        stop = min(size, start + 64)
        areas[start:stop] = area_block(0, start, size, stop, size) * radius**2
    if not abs(areas.sum() * 6 / (4 * np.pi * radius**2) - 1) < 1e-12:
        raise ValueError("Invalid cube surface area")
    if tables is not None:
        areas.setflags(write=False)
        tables[key] = areas
    return areas


class Edge(IntEnum):
    WEST = 0
    EAST = 1
    NORTH = 2
    SOUTH = 3


class Join(NamedTuple):
    face: int
    edge: Edge
    reverse: bool


def _join(face: int, edge: Edge) -> Join:
    normal, right, down = FRAMES[face]
    outward = (-right, right, -down, down)[edge]
    target = int(np.argmax(FRAMES[:, 0] @ outward))
    _, across, along = FRAMES[target]
    opposite = Edge(int(np.argmax(np.stack((-across, across, -along, along)) @ normal)))
    source_axis = down if edge < 2 else right
    target_axis = along if opposite < 2 else across
    return Join(target, opposite, bool(source_axis @ target_axis < 0))


JOINS = tuple(tuple(_join(face, edge) for edge in Edge) for face in range(6))


def edge_indices(size: int) -> np.ndarray:
    """Flat IDs immediately across each edge, indexed by face, edge, then row or column."""
    if size < 1 or 6 * size**2 > np.iinfo(np.int64).max:
        raise ValueError("Invalid cube axis length")
    order = np.arange(size, dtype=np.int64)
    starts = (order * size, order * size + size - 1, order, order + (size - 1) * size)
    return np.array(
        [
            [
                target * size**2 + starts[edge][:: -1 if reverse else 1]
                for target, edge, reverse in joins
            ]
            for joins in JOINS
        ]
    )


class Tile(NamedTuple):
    depth: int
    x: int
    y: int


def unfolded_pixels(
    face: int, size: int, col: np.ndarray, row: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Rotate a local stencil over face edges. Corner padding is not a D8 neighbour."""
    if not 0 <= face < 6 or size < 1:
        raise ValueError("Invalid face or size")
    cols, rows = np.broadcast_arrays(col, row)
    if any(values.dtype.kind not in "iu" for values in (cols, rows)):
        raise ValueError("Pixel coordinates must be integral")
    cols, rows = cols.astype(np.int64), rows.astype(np.int64)
    if any(np.any((values < -size) | (values >= 2 * size)) for values in (cols, rows)):
        raise ValueError("Support extends beyond neighbouring faces")
    faces = np.full(cols.shape, face, dtype=np.int64)
    for axis in (0, 1):
        along, across = (rows, cols) if axis == 0 else (cols, rows)
        for side in (0, 1):
            mask = (faces == face) & ((across < 0) if side == 0 else (across >= size))
            if not mask.any():
                continue
            target, edge, reverse = JOINS[face][axis * 2 + side]
            depth = -across[mask] - 1 if side == 0 else across[mask] - size
            offset = np.clip(along[mask], 0, size - 1)
            if reverse:
                offset = size - 1 - offset
            if edge in (Edge.EAST, Edge.SOUTH):
                depth = size - 1 - depth
            faces[mask] = target
            cols[mask], rows[mask] = (depth, offset) if edge < 2 else (offset, depth)
    return faces, cols, rows


def interpolate(
    faces: np.ndarray,
    coordinates: np.ndarray,
    size: int,
    sample: Callable[[np.ndarray], np.ndarray],
    *,
    channels: int | None = None,
) -> np.ndarray:
    """Bilinear samples in the local face frame with stencils rotated over seams."""
    if size < 1 or np.any((faces < 0) | (faces >= 6)):
        raise ValueError("Invalid face or size")
    shape = faces.shape
    faces = faces.ravel().astype(np.int64, copy=False)
    col, row = (coordinates.reshape(-1, 2) * size).T
    trailing = () if channels is None else (channels,)
    left = np.floor(col - 0.5).astype(np.int64)
    top = np.floor(row - 0.5).astype(np.int64)
    offset = col - 0.5 - left
    down = row - 0.5 - top
    border = np.flatnonzero((left < 0) | (top < 0) | (left + 1 >= size) | (top + 1 >= size))
    strips = [(int(side), border[faces[border] == side]) for side in np.unique(faces[border])]
    base = (faces * size + top) * size + left
    result = np.zeros((len(left), *trailing))
    for horizontal, vertical in ((0, 0), (0, 1), (1, 0), (1, 1)):
        address = base + vertical * size + horizontal
        for side, ids in strips:
            target, across, along = unfolded_pixels(
                side, size, left[ids] + horizontal, top[ids] + vertical
            )
            address[ids] = (target * size + along) * size + across
        weight = (offset if horizontal else 1 - offset) * (down if vertical else 1 - down)
        result += (weight[:, None] if channels is not None else weight) * sample(address)
    return result.reshape((*shape, *trailing))


def cap_candidates(center: np.ndarray, angle: float, size: int) -> Iterator[np.ndarray]:
    """Cover a spherical cap by oriented, face-local rectangles of pixel IDs."""
    step = math.pi / (2 * size)
    extent = 2 * math.sin(angle / 2)
    for face, axes in enumerate(FRAMES):
        normal, across, down = axes @ center
        if normal + extent < 1 / math.sqrt(3):
            continue
        ranges = []
        for axis in (across, down):
            length = math.hypot(normal, axis)
            if angle >= math.pi / 2 or length <= math.sin(angle) or normal <= 0:
                ranges.append(np.arange(size, dtype=np.int64))
                continue
            middle = size / 2 + math.atan2(axis, normal) / step
            margin = math.asin(math.sin(angle) / length) / step
            ranges.append(
                np.arange(
                    max(0, math.floor(middle - margin)),
                    min(size, math.ceil(middle + margin)),
                    dtype=np.int64,
                )
            )
        cols, rows = ranges
        cells = ((face * size + rows[:, None]) * size + cols).ravel()
        if len(cells):
            yield cells


@lru_cache(maxsize=8)
def _pixel_tangents(size: int) -> np.ndarray:
    return _face_tangent((np.arange(size) + 0.5) / size - 0.5)


def _directions(ids: np.ndarray, tangent: np.ndarray) -> np.ndarray:
    size = len(tangent)
    vectors = np.empty((len(ids), 3))
    for index, pixel in enumerate(ids):
        face = pixel // (size * size)
        horizontal = tangent[pixel % size]
        vertical = tangent[pixel // size % size]
        squared = 0.0
        for axis in range(3):
            component = (
                FRAMES[face, 0, axis]
                + horizontal * FRAMES[face, 1, axis]
                + vertical * FRAMES[face, 2, axis]
            )
            vectors[index, axis] = component
            squared += component * component
        norm = math.sqrt(squared)
        for axis in range(3):
            vectors[index, axis] /= norm
    return vectors


if sys.platform != "emscripten":
    from numba import njit

    _directions = njit(cache=True, nogil=True)(_directions)


def pixel_directions(ids: np.ndarray, size: int) -> np.ndarray:
    """Return cube-frame directions for a batch of flat pixel IDs."""
    if (
        size < 1
        or ids.ndim != 1
        or ids.dtype.kind not in "iu"
        or np.any((ids < 0) | (ids >= 6 * size**2))
    ):
        raise ValueError("Invalid cube pixel addresses")
    if size > 2**20 or sys.platform == "emscripten":
        faces, local = np.divmod(ids, size**2)
        rows, cols = np.divmod(local, size)
        vectors = np.empty((len(ids), 3))
        for face in np.unique(faces):
            mask = faces == face
            vectors[mask] = direction(
                int(face), (cols[mask] + 0.5) / size, (rows[mask] + 0.5) / size
            )
        return vectors
    return np.asarray(_directions(ids.astype(np.int64, copy=False), _pixel_tangents(size)))


def padded_face(values: np.ndarray, face: int, pad: int) -> np.ndarray:
    """Copy the regular interior directly and unfold only the halo onto adjacent faces."""
    size = values.shape[1]
    target = np.empty((size + 2 * pad,) * 2, dtype=values.dtype)
    target[pad:-pad, pad:-pad] = values[face]
    rows, cols = np.broadcast_arrays(*np.ogrid[-pad : size + pad, -pad : size + pad])
    for part in (np.s_[:pad, :], np.s_[-pad:, :], np.s_[pad:-pad, :pad], np.s_[pad:-pad, -pad:]):
        side, across, down = unfolded_pixels(face, size, cols[part], rows[part])
        target[part] = values[side, down, across]
    return target


def pixel_stencils(ids: np.ndarray, size: int) -> np.ndarray:
    """Return oriented 3×3 global IDs, using -1 for the missing fourth face at corners."""
    if size < 1 or ids.ndim != 1 or np.any((ids < 0) | (ids >= 6 * size**2)):
        raise ValueError("Invalid cube pixel addresses")
    faces, offsets = np.divmod(ids, size**2)
    rows, cols = np.divmod(offsets, size)
    delta = np.arange(-1, 2)
    result = np.empty((len(ids), 3, 3), dtype=np.int64)
    for face in np.unique(faces):
        mask = faces == face
        horizontal = cols[mask, None, None] + delta
        vertical = rows[mask, None, None] + delta[:, None]
        target, across, down = unfolded_pixels(int(face), size, horizontal, vertical)
        missing = ((horizontal < 0) | (horizontal >= size)) & ((vertical < 0) | (vertical >= size))
        result[mask] = np.where(missing, -1, (target * size + down) * size + across)
    return result


ROOT = Tile(0, 0, 0)


@dataclass(frozen=True)
class CubeLevel:
    size: int
    ratio: int
    split: int
    edges: tuple[int, ...]

    @property
    def count(self) -> int:
        return len(self.edges) - 1


def _mirrored(half: np.ndarray, size: int) -> np.ndarray:
    return np.concatenate((half, size - half[-2::-1]))


def _nearest(value: float) -> int:
    return max(1, math.floor(value + 0.5))


def _levels(radius_km: float, size: int) -> Iterator[CubeLevel]:
    half_tiles = math.ceil(size / 512)
    edges = _mirrored(np.arange(half_tiles + 1, dtype=np.int64) * size // (2 * half_tiles), size)
    yield CubeLevel(size, 1, 1, tuple(edges.tolist()))
    for pitch, target in TARGETS_KM:
        ratio = _nearest(math.sqrt(2 * math.pi / 3) * radius_km / (size * pitch))
        widths = np.diff(edges)
        split = min(int(widths.min()), _nearest(math.pi * radius_km / (2 * len(widths) * target)))
        half = len(widths) // 2
        cuts = edges[:half, None] + widths[:half, None] * np.arange(split) // split
        edges = _mirrored(np.append(cuts.ravel(), size // 2), size) * ratio
        size *= ratio
        yield CubeLevel(size, ratio, split, tuple(edges.tolist()))


@dataclass(frozen=True)
class CubeGrid:
    radius_km: float
    levels: tuple[CubeLevel, ...]

    @classmethod
    def plan(cls, radius_km: float, size: int = DEFAULT_FACE_PIXELS) -> CubeGrid:
        if not math.isfinite(radius_km) or radius_km <= 0:
            raise ValueError("Expected a positive finite radius in km")
        if type(size) is not int or size < 2 or size % 2:
            raise ValueError("Expected an even face size")
        return cls(float(radius_km), tuple(_levels(radius_km, size)))

    @property
    def grid_id(self) -> str:
        fields = [(level.size, level.ratio, level.split, level.edges) for level in self.levels]
        spec = ["eac-v1", self.radius_km.hex(), FRAMES.tolist(), fields]
        return hashlib.sha256(json.dumps(spec, separators=(",", ":")).encode("utf-8")).hexdigest()

    def level(self, depth: int) -> CubeLevel:
        if not 1 <= depth <= len(self.levels):
            raise ValueError("Expected a nonvirtual cube level")
        return self.levels[depth - 1]

    def _validate(self, tile: Tile) -> CubeLevel:
        level = self.level(tile.depth)
        if not (0 <= tile.x < 6 * level.count and 0 <= tile.y < level.count):
            raise ValueError("Tile outside cube grid")
        return level

    def locate(self, depth: int, vector: np.ndarray) -> Tile:
        face, position = inverse(vector)
        if position.shape != (2,):
            raise ValueError("Expected one direction")
        if depth == 0:
            return ROOT
        finest = self.levels[-1].size
        pixel = np.minimum((position * finest).astype(np.int64), finest - 1)
        col, row = pixel // (finest // self.level(depth).size)
        return self.tile_at_pixel(depth, int(face), int(col), int(row))

    def tile_at_pixel(self, depth: int, face: int, col: int, row: int) -> Tile:
        """Address a cell without a geographic round trip at a shared boundary."""
        level = self.level(depth)
        if not (0 <= face < 6 and 0 <= col < level.size and 0 <= row < level.size):
            raise ValueError("Pixel outside cube grid")
        return Tile(
            depth,
            face * level.count + bisect_right(level.edges, col) - 1,
            bisect_right(level.edges, row) - 1,
        )

    def bounds(self, tile: Tile) -> tuple[int, int, int, int, int]:
        """Return face and half-open pixel rectangle (left, top, right, bottom)."""
        level = self._validate(tile)
        face, col = divmod(tile.x, level.count)
        edges = level.edges
        return face, edges[col], edges[tile.y], edges[col + 1], edges[tile.y + 1]

    def parent(self, tile: Tile) -> Tile | None:
        if tile == ROOT:
            return None
        level = self._validate(tile)
        if tile.depth == 1:
            return ROOT
        return Tile(tile.depth - 1, tile.x // level.split, tile.y // level.split)

    def children(self, tile: Tile) -> Iterator[Tile]:
        if tile == ROOT:
            count = self.level(1).count
            for row in range(count):
                for col in range(6 * count):
                    yield Tile(1, col, row)
            return
        self._validate(tile)
        if tile.depth == len(self.levels):
            return
        depth = tile.depth + 1
        split = self.level(depth).split
        for row in range(tile.y * split, (tile.y + 1) * split):
            for col in range(tile.x * split, (tile.x + 1) * split):
                yield Tile(depth, col, row)

    def neighbour(self, tile: Tile, edge: Edge) -> tuple[Tile, Edge]:
        count = self._validate(tile).count
        face, col = divmod(tile.x, count)
        row = tile.y
        delta_col, delta_row = ((-1, 0), (1, 0), (0, -1), (0, 1))[edge]
        if 0 <= col + delta_col < count and 0 <= row + delta_row < count:
            return Tile(tile.depth, tile.x + delta_col, row + delta_row), Edge(edge ^ 1)
        target, opposite, reverse = JOINS[face][edge]
        along = row if edge < 2 else col
        if reverse:
            along = count - 1 - along
        col, row = ((0, along), (count - 1, along), (along, 0), (along, count - 1))[opposite]
        return Tile(tile.depth, target * count + col, row), opposite
