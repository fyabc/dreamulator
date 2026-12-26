"""Shared water surfaces on native grids. Pixel corners use integer lattice units."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, NamedTuple

import numpy as np
from scipy import ndimage, sparse

Point = tuple[int, int]
Edge = tuple[int, int, Literal["east", "south"]]
Spans = tuple[tuple[int, int], ...]


class WetRun(NamedTuple):
    start: int
    stop: int
    identity: str | None


@dataclass(frozen=True)
class WaterRegion:
    """Protected locations in one connected body, not local component numbers."""

    identity: str
    level_m: float
    anchors: tuple[Point, ...]

    def __post_init__(self) -> None:
        if not self.identity.strip() or not np.isfinite(self.level_m) or not self.anchors:
            raise ValueError("Expected a water identity, finite reference level and anchors")


def wet_spans(edge: np.ndarray, step: int = 1) -> Spans:
    """Half-open intervals, north to south or west to east, including islands."""
    if edge.ndim != 1 or edge.dtype != np.bool_ or step < 1:
        raise ValueError("Expected a boolean water edge and a positive lattice step")
    changes = np.flatnonzero(np.diff(edge, prepend=False, append=False)) * step
    return tuple((int(start), int(stop)) for start, stop in changes.reshape(-1, 2))


def water_components(
    masks: list[np.ndarray],
    coarse: np.ndarray,
    fine: np.ndarray,
    *,
    diagonal: bool = False,
) -> list[np.ndarray]:
    """Join native components using packed cross-grid contacts. Zero stays dry."""
    regions = []
    size = 1
    for mask in masks:
        raw, count = ndimage.label(mask, np.ones((3, 3)) if diagonal else None)
        raw[raw > 0] += size - 1
        regions.append(raw)
        size += count
    flat = np.concatenate([region.ravel() for region in regions])
    left, right = flat[coarse], flat[fine]
    wet = (left > 0) & (right > 0)
    adjacency = sparse.coo_matrix((np.ones(wet.sum()), (left[wet], right[wet])), shape=(size, size))
    _, groups = sparse.csgraph.connected_components(adjacency, directed=False)
    return [groups[raw] for raw in regions]


def _edge_pixels(
    ground: np.ndarray, offset: int, ticks: np.ndarray, east: bool, far: bool
) -> np.ndarray:
    rows, cols = ground.shape
    stride = cols if east else 1
    count = rows if east else cols
    if far:
        offset += cols - 1 if east else (rows - 1) * cols
    return np.asarray(offset + ticks // (len(ticks) // count) * stride)


def review_surface(
    tiles_m: dict[Point, np.ndarray],
    tile_shape: Point,
    regions: tuple[WaterRegion, ...],
    *,
    pinned: dict[Edge, tuple[WetRun, ...]] | None = None,
) -> dict[Edge, tuple[WetRun, ...]]:
    """Review one reference level on equal-footprint tiles of mixed resolution.

    Tile keys are tile indices. Shape and anchors use the finest native lattice.
    Only shared edges are sampled at that pitch, never the coarse tile interiors.
    """
    if not regions or len({body.level_m for body in regions}) != 1:
        raise ValueError("Review one reference water level at a time")
    if len({body.identity for body in regions}) != len(regions):
        raise ValueError("Duplicate water identity")
    if not tiles_m or min(tile_shape) <= 0:
        raise ValueError("Expected nonempty native tiles")
    masks = []
    offsets = {}
    steps = {}
    size = 0
    for key, ground in tiles_m.items():
        if ground.ndim != 2 or not ground.size or not np.isfinite(ground).all():
            raise ValueError("Expected finite tile elevations")
        step, remainder = divmod(tile_shape[0], len(ground))
        if remainder or step * ground.shape[1] != tile_shape[1]:
            raise ValueError("Non-native water tile shape")
        steps[key] = step
        offsets[key] = size
        masks.append(ground <= regions[0].level_m)
        size += ground.size
    wet = np.concatenate([mask.ravel() for mask in masks])
    crossings: dict[Edge, tuple[Spans, np.ndarray]] = {}
    contacts = [np.empty((2, 0), dtype=np.int64)]
    for (row, col), ground in tiles_m.items():
        key = row, col
        for direction in ("east", "south"):
            east = direction == "east"
            other = row + int(not east), col + int(east)
            if other not in tiles_m:
                continue
            ticks = np.arange(tile_shape[0 if east else 1])
            left = _edge_pixels(ground, offsets[key], ticks, east, True)
            right = _edge_pixels(tiles_m[other], offsets[other], ticks, east, False)
            spans = wet_spans(wet[left] & wet[right])
            crossing = np.array([start for start, _ in spans], dtype=np.int64)
            crossings[row, col, "east" if east else "south"] = spans, left[crossing] - offsets[key]
            contacts.append(np.stack((left[crossing], right[crossing])))
    left, right = np.concatenate(contacts, axis=1)
    labels = water_components(masks, left, right)
    groups = dict(zip(tiles_m, labels, strict=True))
    owners: dict[int, str] = {}
    for body in regions:
        component = None
        for row, col in body.anchors:
            tile_y, local_y = divmod(row, tile_shape[0])
            tile_x, local_x = divmod(col, tile_shape[1])
            key = tile_y, tile_x
            if key not in groups:
                raise ValueError(f"Missing tile for {body.identity}")
            step = steps[key]
            group = int(groups[key][local_y // step, local_x // step])
            if not group or (component is not None and group != component):
                raise ValueError(f"Disconnected or dry anchor in {body.identity}")
            if owners.setdefault(group, body.identity) != body.identity:
                raise ValueError("Distinct water bodies merged")
            component = group
    edges = {
        edge: tuple(
            WetRun(start, stop, owners.get(int(groups[edge[:2]].flat[cell])))
            for (start, stop), cell in zip(spans, cells, strict=True)
        )
        for edge, (spans, cells) in crossings.items()
    }
    if pinned and any(edges.get(edge) != runs for edge, runs in pinned.items()):
        raise ValueError("Registered water edge changed")
    return edges
