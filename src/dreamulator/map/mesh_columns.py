"""Complete columnar representation of a CVT mesh, shared with the map viewer."""

from __future__ import annotations

import math
from collections.abc import Iterator, MutableMapping
from operator import attrgetter
from typing import TYPE_CHECKING, Any, get_args

import numpy as np
from pydantic import TypeAdapter

from .grid_columns import CellColumns, IndexRows

if TYPE_CHECKING:
    from collections.abc import Callable, Collection, Sequence

    from .models import CVTMesh, VoronoiCell

MESH_FORMAT = "mesh-columns-v1"
_NULL_INDEX = 0xFFFFFFFF
_METADATA = ("seed", "num_cells", "jitter_sigma", "lloyd_iterations")


def _cell_kind(annotation: Any) -> str:
    options = get_args(annotation)
    if type(None) in options and len(options) == 2:
        annotation = next(option for option in options if option is not type(None))
    if annotation == list[str]:
        return "S2"
    for field_type, kind in ((float, "d"), (int, "i"), (bool, "b"), (str, "s")):
        if annotation is field_type:
            return kind
    raise TypeError(f"Unsupported mesh column type: {annotation!r}")


def _index_rows(data: dict[str, bytes]) -> IndexRows:
    return IndexRows(data["off"], data["idx"])


def _unpack_indices(data: dict[str, bytes]) -> list[list[int]]:
    rows = _index_rows(data)
    return [rows.read(index) for index in range(len(rows))]


def _pack_floats(values: Any) -> np.ndarray:
    numeric = np.asarray(values, dtype="<f8")
    if not np.isfinite(numeric).all():
        numeric = np.where(np.isfinite(numeric), numeric, np.nan).astype("<f8", copy=False)
    return numeric


def _pack_field(kind: str, values: list[Any] | np.ndarray) -> dict[str, Any]:
    if kind == "d":
        return {"t": kind, "data": _pack_floats(values).tobytes()}
    if kind == "i":
        return {"t": kind, "data": np.asarray(values, dtype="<i4").tobytes()}
    if kind == "b":
        packed = np.asarray([2 if value is None else value for value in values], dtype="u1")
        return {"t": kind, "data": packed.tobytes()}
    keys = [tuple(value) for value in values] if kind == "S2" else values
    table = dict.fromkeys(keys)
    table.pop(None, None)
    index = {value: position for position, value in enumerate(table)}
    index[None] = _NULL_INDEX
    codes = np.fromiter(map(index.__getitem__, keys), dtype="<u4", count=len(keys))
    return {"t": kind, "table": list(table), "idx": codes.tobytes()}


def _pack_cells(
    cells: Sequence[VoronoiCell], normalize: Callable[[str, list[Any]], list[Any]] | None = None
) -> dict[str, Any]:
    from .models import VoronoiCell

    columns = {}
    for name, field in VoronoiCell.model_fields.items():
        if name == "neighbors":
            continue
        values = list(map(attrgetter(name), cells))
        if normalize is not None:
            values = normalize(name, values)
        columns[name] = _pack_field(_cell_kind(field.annotation), values)
    return columns


class MeshColumns(CellColumns):
    """Validated build cells. Borrow immutable bytes until a field is edited."""

    def __init__(self, packed: dict[str, Any], neighbors: IndexRows) -> None:
        self._packed = packed
        self._views: dict[str, np.ndarray] = {}
        self.neighbors: IndexRows = neighbors

    @classmethod
    def from_cells(
        cls, cells: Sequence[VoronoiCell], normalize: Callable[[str, list[Any]], list[Any]]
    ) -> MeshColumns:
        rows = normalize("neighbors", [cell.neighbors for cell in cells])
        return cls(_pack_cells(cells, normalize), IndexRows.from_rows(rows))

    def __len__(self) -> int:
        return len(self.neighbors)

    def id_at(self, index: int) -> int:
        return int(self.column("id")[index])

    def neighbors_at(self, index: int) -> list[int]:
        return self.neighbors[index]

    def column(self, name: str) -> np.ndarray:
        if name in self._views:
            return self._views[name]
        if name not in self._packed:
            raise AttributeError(name)
        column = self._packed[name]
        kind = column["t"]
        if kind in ("d", "i"):
            values = np.frombuffer(column["data"], dtype="<f8" if kind == "d" else "<i4")
        else:
            values = np.empty(len(self), dtype=object)
            values[:] = _unpack_field(column)
            if kind == "S2":
                del self._packed[name]
            else:
                values.setflags(write=False)
        self._views[name] = values
        return values

    def writable(self, name: str) -> np.ndarray:
        values = self.column(name)
        if name in self._packed:
            self._views[name] = values = values.copy()
            del self._packed[name]
        return values

    def packed(self) -> dict[str, Any]:
        from .models import VoronoiCell

        columns = {}
        for name, field in VoronoiCell.model_fields.items():
            if name == "neighbors":
                continue
            if name in self._packed:
                columns[name] = self._packed[name]
            else:
                columns[name] = _pack_field(_cell_kind(field.annotation), self._views[name])
        return columns

    def records(self) -> list[VoronoiCell]:
        from .models import VoronoiCell

        columns = unpack_columns({"columns": self.packed()})
        columns["neighbors"] = [self.neighbors.read(index) for index in range(len(self))]
        return [
            VoronoiCell(**dict(zip(columns, row, strict=True)))
            for row in zip(*columns.values(), strict=True)
        ]


class SharedAdjacency(MutableMapping[str, list[int]]):
    """Keep the original adjacency independent of subsequent cell edits."""

    def __init__(self, cells: MeshColumns) -> None:
        self.ids = cells.column("id")
        self.rows = IndexRows(*cells.neighbors.buffers)
        self._mapping: dict[str, list[int]] | None = None

    def materialize(self) -> dict[str, list[int]]:
        if self._mapping is None:
            self._mapping = {
                str(cell_id): self.rows.read(index)
                for index, cell_id in enumerate(self.ids.tolist())
            }
        return self._mapping

    def matches(self, cells: MeshColumns, rows: IndexRows) -> bool:
        return (
            self._mapping is None
            and self.ids is cells.column("id")
            and self.rows.buffers == rows.buffers
        )

    def __getitem__(self, key: str) -> list[int]:
        return self.materialize()[key]

    def __setitem__(self, key: str, value: list[int]) -> None:
        self.materialize()[key] = value

    def __delitem__(self, key: str) -> None:
        del self.materialize()[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self.materialize())

    def __len__(self) -> int:
        return len(self.ids) if self._mapping is None else len(self._mapping)


def _pack_adjacency(mesh: CVTMesh, rows: IndexRows) -> bool | dict[str, list[int]]:
    adjacency = mesh.adjacency
    cells = mesh.cells
    if isinstance(adjacency, SharedAdjacency):
        if isinstance(cells, MeshColumns) and adjacency.matches(cells, rows):
            return True
        adjacency = adjacency.materialize()
    if len(adjacency) == len(cells):
        ids = (
            cells.column("id").tolist()
            if isinstance(cells, MeshColumns)
            else [cell.id for cell in cells]
        )
        if all(
            adjacency.get(str(cell_id)) == rows.read(index) for index, cell_id in enumerate(ids)
        ):
            return True
    return adjacency


def pack_mesh(mesh: CVTMesh) -> dict[str, Any]:
    """Pack each model field once. Missing numeric values use the NaN sentinel."""
    cells = mesh.cells
    neighbor_rows = (
        cells.neighbors.compact()
        if isinstance(cells, MeshColumns)
        else IndexRows.from_rows([cell.neighbors for cell in cells])
    )
    regions = (
        mesh.regions if isinstance(mesh.regions, IndexRows) else IndexRows.from_rows(mesh.regions)
    )
    columns = cells.packed() if isinstance(cells, MeshColumns) else _pack_cells(cells)
    land_mean_elevation = getattr(mesh, "land_mean_elevation_m", None)
    return {
        "format": MESH_FORMAT,
        **{key: getattr(mesh, key) for key in _METADATA},
        "vertices": _pack_floats(mesh.vertices).reshape(-1, 3).tobytes(),
        "regions": regions.packed(),
        "neighbors": neighbor_rows.packed(),
        "adjacency": _pack_adjacency(mesh, neighbor_rows),
        "land_mean_elevation_m": (
            None if land_mean_elevation is None else _pack_floats(land_mean_elevation).tobytes()
        ),
        "columns": columns,
    }


def _read_floats(values: bytes) -> list[float | None]:
    return [
        value if math.isfinite(value) else None
        for value in np.frombuffer(values, dtype="<f8").tolist()
    ]


def _validate_column(name: str, column: dict[str, Any], count: int) -> None:
    from .models import VoronoiCell

    field = VoronoiCell.model_fields[name]
    kind = _cell_kind(field.annotation)
    if column["t"] != kind:
        raise ValueError(f"Invalid encoding for mesh column {name}")
    nullable = type(None) in get_args(field.annotation)
    if kind in ("s", "S2"):
        values = np.frombuffer(column["idx"], dtype="<u4")
        table = column["table"]
        if kind == "S2":
            TypeAdapter(list[list[str] | tuple[str, ...]]).validate_python(table, strict=True)
        else:
            TypeAdapter(list[str]).validate_python(table, strict=True)
        invalid = values >= len(table)
        if nullable:
            invalid &= values != _NULL_INDEX
        if invalid.any():
            raise ValueError(f"Invalid dictionary index in mesh column {name}")
    else:
        values = np.frombuffer(column["data"], dtype={"d": "<f8", "i": "<i4", "b": "u1"}[kind])
        if kind == "b" and np.any(values > (2 if nullable else 1)):
            raise ValueError(f"Invalid boolean in mesh column {name}")
        if kind == "d" and (np.isinf(values).any() if nullable else not np.isfinite(values).all()):
            raise ValueError(f"Invalid float in mesh column {name}")
        if field.metadata and values.size:
            bounds: TypeAdapter[Any] = TypeAdapter(field.rebuild_annotation())
            bounds.validate_python(values.min().item())
            bounds.validate_python(values.max().item())
    if len(values) != count:
        raise ValueError(f"Invalid length for mesh column {name}")


def column_mesh(payload: dict[str, Any], reset: Collection[str] = ()) -> CVTMesh:
    """Validate a current archive without creating per-cell dictionaries or models."""
    from .models import CVTMesh, VoronoiCell

    neighbors = _index_rows(payload["neighbors"])
    count = len(neighbors)
    if count != payload["num_cells"]:
        raise ValueError("Mesh cell count does not match neighbor rows")
    columns = {}
    for name, field in VoronoiCell.model_fields.items():
        if name == "neighbors":
            continue
        if name in reset:
            default = field.get_default(call_default_factory=True)
            column = _pack_field(_cell_kind(field.annotation), [default])
            column["idx" if "idx" in column else "data"] *= count
            columns[name] = column
        elif name in payload["columns"]:
            column = payload["columns"][name]
            _validate_column(name, column, count)
            columns[name] = column
        elif field.is_required():
            raise ValueError(f"Missing mesh column {name}")
        else:
            legacy = unpack_mesh(payload)
            for cell in legacy["cells"]:
                for key in reset:
                    cell.pop(key, None)
            return CVTMesh.model_validate(legacy)
    cells = MeshColumns(columns, neighbors)
    vertices = np.frombuffer(payload["vertices"], dtype="<f8").reshape(-1, 3)
    if not np.isfinite(vertices).all():
        raise ValueError("Non-finite mesh vertex")
    adjacency = payload["adjacency"]
    land_mean = payload["land_mean_elevation_m"]
    return CVTMesh.model_validate(
        {
            **{key: payload[key] for key in _METADATA},
            "cells": cells,
            "vertices": vertices,
            "regions": _index_rows(payload["regions"]),
            "adjacency": SharedAdjacency(cells) if adjacency is True else adjacency,
            "land_mean_elevation_m": None if land_mean is None else _read_floats(land_mean),
        }
    )


def _unpack_field(column: dict[str, Any]) -> list[Any]:
    kind = column["t"]
    if kind == "d":
        return _read_floats(column["data"])
    if kind == "i":
        integers: list[int] = np.frombuffer(column["data"], dtype="<i4").tolist()
        return integers
    if kind == "b":
        return [None if code == 2 else bool(code) for code in column["data"]]
    if kind in ("s", "S2"):
        table = column["table"]
        codes = np.frombuffer(column["idx"], dtype="<u4").tolist()
        if kind == "S2":
            return [None if code == _NULL_INDEX else list(table[code]) for code in codes]
        return [None if code == _NULL_INDEX else table[code] for code in codes]
    raise ValueError(f"Unsupported mesh column encoding: {kind!r}")


def unpack_columns(payload: dict[str, Any]) -> dict[str, list[Any]]:
    """Read cell attributes without creating per-cell dictionaries."""
    return {name: _unpack_field(column) for name, column in payload["columns"].items()}


def unpack_mesh(payload: dict[str, Any]) -> dict[str, Any]:
    """Restore the Python engine's complete mesh representation."""
    columns = unpack_columns(payload)
    columns["neighbors"] = _unpack_indices(payload["neighbors"])
    cells = [dict(zip(columns, row, strict=True)) for row in zip(*columns.values(), strict=True)]
    raw_vertices = _read_floats(payload["vertices"])
    vertices = [list(row) for row in zip(*[iter(raw_vertices)] * 3, strict=True)]
    land_mean_elevation = payload["land_mean_elevation_m"]
    return {
        **{key: payload[key] for key in _METADATA},
        "cells": cells,
        "vertices": vertices,
        "regions": _unpack_indices(payload["regions"]),
        "adjacency": (
            {str(cell["id"]): cell["neighbors"] for cell in cells}
            if payload["adjacency"] is True
            else {key: list(row) for key, row in payload["adjacency"].items()}
        ),
        "land_mean_elevation_m": (
            None if land_mean_elevation is None else _read_floats(land_mean_elevation)
        ),
    }
