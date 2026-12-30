"""Column storage for solver grids, with indexed access for cell-oriented algorithms."""

from __future__ import annotations

import math
import operator
from abc import abstractmethod
from collections.abc import Callable, Iterator, Sequence
from itertools import chain
from typing import TYPE_CHECKING, Any, SupportsIndex, cast, overload

import numpy as np

if TYPE_CHECKING:
    from .models import VoronoiCell


class IndexRows(Sequence[list[int]]):
    """Variable-length index rows backed by the archive's two contiguous buffers."""

    def __init__(self, offsets: bytes, indices: bytes) -> None:
        self.buffers = (offsets, indices)
        self.offsets = np.frombuffer(offsets, dtype="<u4")
        self.indices = np.frombuffer(indices, dtype="<i4")
        if (
            not len(self.offsets)
            or self.offsets[0] != 0
            or self.offsets[-1] != len(self.indices)
            or np.any(self.offsets[1:] < self.offsets[:-1])
        ):
            raise ValueError("Invalid mesh index offsets")
        self._opened: dict[int, list[int]] = {}

    @classmethod
    def from_rows(cls, rows: Sequence[Sequence[int]]) -> IndexRows:
        offsets = np.empty(len(rows) + 1, dtype="<u4")
        offsets[0] = 0
        np.cumsum(np.fromiter(map(len, rows), dtype="<u4", count=len(rows)), out=offsets[1:])
        indices = np.fromiter(chain.from_iterable(rows), dtype="<i4", count=int(offsets[-1]))
        return cls(offsets.tobytes(), indices.tobytes())

    def __len__(self) -> int:
        return len(self.offsets) - 1

    def read(self, index: int) -> list[int]:
        if index in self._opened:
            return self._opened[index]
        row: list[int] = self.indices[self.offsets[index] : self.offsets[index + 1]].tolist()
        return row

    @overload
    def __getitem__(self, index: int) -> list[int]: ...

    @overload
    def __getitem__(self, index: slice) -> list[list[int]]: ...

    def __getitem__(self, index: int | slice) -> list[int] | list[list[int]]:
        if isinstance(index, slice):
            return [self[position] for position in range(*index.indices(len(self)))]
        if index < 0:
            index += len(self)
        if not 0 <= index < len(self):
            raise IndexError(index)
        if index not in self._opened:
            self._opened[index] = self.read(index)
        return self._opened[index]

    def compact(self) -> IndexRows:
        """Include any in-place edits to rows handed to cell-oriented callers."""
        edited = [
            index
            for index, row in self._opened.items()
            if row != self.indices[self.offsets[index] : self.offsets[index + 1]].tolist()
        ]
        if not edited:
            return self
        lengths = np.diff(self.offsets)
        parts = []
        start = 0
        for index in sorted(edited):
            row = self._opened[index]
            lengths[index] = len(row)
            parts.append(self.indices[start : self.offsets[index]])
            parts.append(np.asarray(row, dtype="<i4"))
            start = int(self.offsets[index + 1])
        parts.append(self.indices[start:])
        offsets = np.zeros_like(self.offsets)
        np.cumsum(lengths, out=offsets[1:])
        return IndexRows(offsets.tobytes(), np.concatenate(parts, dtype="<i4").tobytes())

    def packed(self) -> dict[str, bytes]:
        offsets, indices = self.compact().buffers
        return {"off": offsets, "idx": indices}


class CellColumns(Sequence["VoronoiCell"]):
    """Common column and transient row access for both solver and simulation grids."""

    neighbors: IndexRows | np.ndarray

    @abstractmethod
    def column(self, name: str) -> np.ndarray: ...

    def writable(self, name: str) -> np.ndarray:
        return self.column(name)

    @abstractmethod
    def neighbors_at(self, index: int) -> list[int]: ...

    def id_at(self, index: int) -> int:
        return index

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


class GridColumns(CellColumns):
    """Keep immutable geometry and allocate physical fields only when first used."""

    neighbors: np.ndarray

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

    def neighbors_at(self, index: int) -> list[int]:
        return cast("list[int]", self.neighbors[index].tolist())

    def has_column(self, name: str) -> bool:
        """Whether reading a field can avoid allocating its default values."""
        return name in self._columns or name in ("x", "y", "z", "id", "neighbors")

    def column(self, name: str) -> np.ndarray:
        """Return the live column. Missing optional floats use NaN, not infinity."""
        if name in self._columns:
            return self._columns[name]
        if name == "id":
            indices = np.arange(len(self), dtype=np.int32)
            indices.setflags(write=False)
            return indices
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
    _grid: CellColumns
    _index: int

    def __init__(self, grid: CellColumns, index: int) -> None:
        object.__setattr__(self, "_grid", grid)
        object.__setattr__(self, "_index", index)

    @property
    def id(self) -> int:
        return self._grid.id_at(self._index)

    @property
    def neighbors(self) -> list[int]:
        return self._grid.neighbors_at(self._index)

    def __getattr__(self, name: str) -> Any:
        value = self._grid.column(name).item(self._index)
        return None if isinstance(value, float) and math.isnan(value) else value

    def __setattr__(self, name: str, value: Any) -> None:
        self._grid.writable(name)[self._index] = value


def cell_column(cells: Sequence[VoronoiCell], name: str, dtype: type = float) -> np.ndarray:
    """Read a field without unpacking solver grids into individual cells."""
    if isinstance(cells, CellColumns):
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
    if isinstance(cells, CellColumns):
        cells.writable(name)[:] = values
        return
    for cell, value in zip(cells, values.tolist(), strict=True):
        setattr(cell, name, None if isinstance(value, float) and math.isnan(value) else value)


def cell_edges(cells: Sequence[VoronoiCell]) -> tuple[np.ndarray, np.ndarray]:
    """Return directed edges in the solver's original neighbour order."""
    if isinstance(cells, GridColumns):
        return np.repeat(np.arange(len(cells)), cells.neighbors.shape[1]), cells.neighbors.ravel()
    neighbors = cell_neighbors(cells)
    if isinstance(neighbors, IndexRows):
        compact = neighbors.compact()
        counts = np.diff(compact.offsets).astype(np.intp)
        return np.repeat(np.arange(len(cells)), counts), compact.indices
    counts = np.fromiter(map(len, neighbors), dtype=np.intp, count=len(cells))
    rows = np.repeat(np.arange(len(cells), dtype=np.int64), counts)
    return rows, np.fromiter(chain.from_iterable(neighbors), dtype=np.int64, count=len(rows))


def cell_neighbors(cells: Sequence[VoronoiCell]) -> list[list[int]] | IndexRows | np.ndarray:
    """Keep the fixed-degree solver table intact when traversing the whole graph."""
    if isinstance(cells, CellColumns):
        return cells.neighbors
    return [cell.neighbors for cell in cells]


def neighbor_reader(cells: Sequence[VoronoiCell]) -> Callable[[int], list[int]]:
    """Traverse the graph without retaining a mutable Python list for every row."""
    if isinstance(cells, CellColumns):
        if isinstance(cells.neighbors, IndexRows):
            return cells.neighbors.read
        return cells.neighbors_at
    return lambda index: cells[index].neighbors
