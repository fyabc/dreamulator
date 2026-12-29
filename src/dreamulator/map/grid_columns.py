"""Column storage for solver grids, with indexed access for cell-oriented algorithms."""

from __future__ import annotations

import math
import operator
from collections.abc import Iterator, Sequence
from typing import TYPE_CHECKING, Any, SupportsIndex, cast, overload

import numpy as np

if TYPE_CHECKING:
    from .models import VoronoiCell


class GridColumns(Sequence["VoronoiCell"]):
    """Keep immutable geometry and allocate physical fields only when first used."""

    def __init__(
        self,
        xyz: np.ndarray,
        lon: np.ndarray,
        lat: np.ndarray,
        area_km2: np.ndarray,
        neighbors: np.ndarray,
    ) -> None:
        count = len(xyz)
        if (
            xyz.shape != (count, 3)
            or neighbors.ndim != 2
            or len(neighbors) != count
            or any(values.shape != (count,) for values in (lon, lat, area_km2))
            or not np.isfinite(xyz).all()
            or not (np.abs(lon) <= 180).all()
            or not (np.abs(lat) <= 90).all()
            or not (area_km2 > 0).all()
            or not np.isfinite(area_km2).all()
            or not np.issubdtype(neighbors.dtype, np.integer)
            or (neighbors < 0).any()
            or (neighbors >= count).any()
        ):
            raise ValueError("Invalid solver grid geometry")
        self.xyz = np.ascontiguousarray(xyz, dtype=np.float64)
        self.neighbors = np.ascontiguousarray(neighbors, dtype=np.int32)
        self._columns = {
            "lon": np.ascontiguousarray(lon, dtype=np.float64),
            "lat": np.ascontiguousarray(lat, dtype=np.float64),
            "area_km2": np.ascontiguousarray(area_km2, dtype=np.float64),
        }
        self._freeze_geometry()

    def _freeze_geometry(self) -> None:
        self.xyz.setflags(write=False)
        self.neighbors.setflags(write=False)
        for key in ("lon", "lat", "area_km2"):
            self._columns[key].setflags(write=False)

    def __setstate__(self, state: dict[str, Any]) -> None:
        self.__dict__.update(state)
        self._freeze_geometry()

    def __len__(self) -> int:
        return len(self.xyz)

    @overload
    def __getitem__(self, index: SupportsIndex) -> VoronoiCell: ...

    @overload
    def __getitem__(self, index: slice) -> list[VoronoiCell]: ...

    def __getitem__(self, index: SupportsIndex | slice) -> VoronoiCell | list[VoronoiCell]:
        if isinstance(index, slice):
            return [self[position] for position in range(*index.indices(len(self)))]
        position = operator.index(index)
        if position < 0:
            position += len(self)
        if not 0 <= position < len(self):
            raise IndexError(index)
        return cast("VoronoiCell", _CellView(self, position))

    def __iter__(self) -> Iterator[VoronoiCell]:
        return (cast("VoronoiCell", _CellView(self, index)) for index in range(len(self)))

    def column(self, name: str) -> np.ndarray:
        """Return the live column. Missing optional floats use NaN, not infinity."""
        if name in self._columns:
            return self._columns[name]
        if name in ("x", "y", "z"):
            return self.xyz[:, "xyz".index(name)]
        if name == "neighbors":
            return self.neighbors
        from .models import VoronoiCell

        field = VoronoiCell.model_fields.get(name)
        if field is None or field.is_required():
            raise AttributeError(name)
        kind = field.annotation
        if field.default_factory is not None:
            values = np.empty(len(self), dtype=object)
            for index in range(len(self)):
                values[index] = field.get_default(call_default_factory=True)
        else:
            dtype = (
                float if kind == (float | None) else kind if kind in (float, int, bool) else object
            )
            values = np.full(len(self), field.default, dtype=dtype)
        self._columns[name] = values
        return values


class _CellView:
    """A transient row references the same arrays as the batched kernels."""

    __slots__ = ("_grid", "_index")
    _grid: GridColumns
    _index: int

    def __init__(self, grid: GridColumns, index: int) -> None:
        object.__setattr__(self, "_grid", grid)
        object.__setattr__(self, "_index", index)

    @property
    def id(self) -> int:
        return self._index

    @property
    def neighbors(self) -> list[int]:
        return cast("list[int]", self._grid.neighbors[self._index].tolist())

    def __getattr__(self, name: str) -> Any:
        value = self._grid.column(name).item(self._index)
        return None if isinstance(value, float) and math.isnan(value) else value

    def __setattr__(self, name: str, value: Any) -> None:
        self._grid.column(name)[self._index] = value


def cell_column(cells: Sequence[VoronoiCell], name: str, dtype: type = float) -> np.ndarray:
    """Read a field without unpacking solver grids into individual cells."""
    if isinstance(cells, GridColumns):
        return np.asarray(cells.column(name), dtype=dtype)
    return np.asarray([getattr(cell, name) for cell in cells], dtype=dtype)


def cell_labels(cells: Sequence[VoronoiCell], name: str) -> np.ndarray:
    """Use the empty label for unassigned cells without mutating the stored column."""
    values = cell_column(cells, name, object)
    missing = np.equal(values, np.asarray(None, dtype=object))
    return np.where(missing, "", values) if missing.any() else values


def set_cell_column(cells: Sequence[VoronoiCell], name: str, values: np.ndarray) -> None:
    if values.shape != (len(cells),):
        raise ValueError(f"Invalid column shape for {name}")
    if isinstance(cells, GridColumns):
        cells.column(name)[:] = values
        return
    for cell, value in zip(cells, values.tolist(), strict=True):
        setattr(cell, name, None if isinstance(value, float) and math.isnan(value) else value)


def cell_edges(cells: Sequence[VoronoiCell]) -> tuple[np.ndarray, np.ndarray]:
    """Return directed edges in the solver's original neighbour order."""
    if isinstance(cells, GridColumns):
        return np.repeat(np.arange(len(cells)), cells.neighbors.shape[1]), cells.neighbors.ravel()
    rows = np.repeat(np.arange(len(cells)), [len(cell.neighbors) for cell in cells])
    return rows, np.array([other for cell in cells for other in cell.neighbors], dtype=np.int64)


def cell_neighbors(cells: Sequence[VoronoiCell]) -> list[list[int]] | np.ndarray:
    """Keep the fixed-degree solver table intact when traversing the whole graph."""
    if isinstance(cells, GridColumns):
        return cells.neighbors
    return [cell.neighbors for cell in cells]
