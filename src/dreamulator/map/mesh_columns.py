"""Complete columnar representation of a surface grid, shared with the map viewer."""

from __future__ import annotations

import math
from collections.abc import Iterator, MutableMapping
from operator import attrgetter
from typing import TYPE_CHECKING, Any, get_args

import numpy as np
from pydantic import TypeAdapter

from .grid_columns import CellColumns, GridColumns, IndexRows

if TYPE_CHECKING:
    from collections.abc import Callable, Collection, Sequence

    from .models import CubeSurfaceGrid, CVTMesh, VoronoiCell

CUBE_FORMAT = "mesh-columns-v2"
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


def _default_column(field: Any, count: int) -> dict[str, Any]:
    # Encode an untouched field once, including fields with per-cell list factories.
    default = field.get_default(call_default_factory=True)
    column = _pack_field(_cell_kind(field.annotation), [default])
    column["idx" if "idx" in column else "data"] *= count
    return column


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


def _fixed_rows(rows: np.ndarray, count: int) -> IndexRows:
    if rows.shape != (count, 4):
        raise ValueError("Expected four entries per cube cell")
    return IndexRows(
        (np.arange(count + 1, dtype="<u4") * 4).tobytes(), rows.astype("<i4", copy=False).tobytes()
    )


def cube_grid_spec(mesh: CubeSurfaceGrid) -> dict[str, Any]:
    """Geometry shared by mesh archives and geographically sampled fields."""
    from .cube_grid import FRAMES

    return {
        "id": mesh.grid_id,
        "face_size": mesh.face_size,
        "radius_km": mesh.radius_km,
        "frames": FRAMES.tolist(),
    }


def _pack_cube(mesh: CubeSurfaceGrid) -> dict[str, Any]:
    from .models import VoronoiCell

    cells = mesh.cells
    if (
        not isinstance(cells, CellColumns)
        or len(cells) != mesh.num_cells
        or len(cells) != 6 * mesh.face_size**2
    ):
        raise ValueError("Invalid cube mesh columns")
    if isinstance(cells, MeshColumns):
        columns = cells.packed()
    else:
        columns = {}
        for name, field in VoronoiCell.model_fields.items():
            if name == "neighbors":
                continue
            if isinstance(cells, GridColumns) and not cells.has_column(name):
                columns[name] = _default_column(field, mesh.num_cells)
            else:
                columns[name] = _pack_field(_cell_kind(field.annotation), cells.column(name))
    neighbors = cells.neighbors
    regions = mesh.regions
    return {
        "format": CUBE_FORMAT,
        "seed": mesh.seed,
        "num_cells": mesh.num_cells,
        "grid": cube_grid_spec(mesh),
        "vertices": _pack_floats(mesh.vertices).reshape(-1, 3).tobytes(),
        "neighbors": (
            neighbors.compact()
            if isinstance(neighbors, IndexRows)
            else _fixed_rows(neighbors, mesh.num_cells)
        ).packed(),
        "regions": (
            regions.compact()
            if isinstance(regions, IndexRows)
            else _fixed_rows(np.asarray(regions), mesh.num_cells)
        ).packed(),
        "adjacency": True,
        "columns": columns,
        "land_mean_elevation_m": None
        if mesh.land_mean_elevation_m is None
        else _pack_floats(mesh.land_mean_elevation_m).tobytes(),
    }


def pack_mesh(mesh: CVTMesh | CubeSurfaceGrid) -> dict[str, Any]:
    """Pack each model field once. Missing numeric values use the NaN sentinel."""
    from .models import CubeSurfaceGrid

    if isinstance(mesh, CubeSurfaceGrid):
        return _pack_cube(mesh)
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
    """Keep callers that require Voronoi geometry from misreading a different grid."""
    from .models import CVTMesh

    if payload.get("format") != MESH_FORMAT:
        raise ValueError("Expected a CVT mesh")
    result = column_surface(payload, reset)
    assert isinstance(result, CVTMesh)
    return result


def column_surface(
    payload: dict[str, Any], reset: Collection[str] = ()
) -> CVTMesh | CubeSurfaceGrid:
    """Validate a current archive without creating per-cell dictionaries or models."""
    from .models import CVTMesh, VoronoiCell

    if payload.get("format") not in (CUBE_FORMAT, MESH_FORMAT):
        raise ValueError("Unsupported surface mesh format")
    cube = payload["format"] == CUBE_FORMAT
    neighbors = _index_rows(payload["neighbors"])
    count = len(neighbors)
    if count != payload["num_cells"]:
        raise ValueError("Mesh cell count does not match neighbor rows")
    columns = {}
    for name, field in VoronoiCell.model_fields.items():
        if name == "neighbors":
            continue
        if name in reset:
            columns[name] = _default_column(field, count)
        elif name in payload["columns"]:
            column = payload["columns"][name]
            _validate_column(name, column, count)
            columns[name] = column
        elif cube or field.is_required():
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
    if cube:
        return _cube_surface(payload, cells, vertices, land_mean)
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


def _cube_surface(
    payload: dict[str, Any], cells: MeshColumns, vertices: np.ndarray, land: bytes | None
) -> CubeSurfaceGrid:
    from .cube_grid import FRAMES, cell_index, from_engine_xyz
    from .models import CubeSurfaceGrid

    spec = payload.get("grid")
    n = len(cells)
    if not isinstance(spec, dict) or spec.get("frames") != FRAMES.tolist():
        raise ValueError("Unknown cube orientation")
    size = spec.get("face_size")
    if type(size) is not int or size < 2 or n != 6 * size**2 or len(vertices) != n + 2:
        raise ValueError("Inconsistent cube dimensions")
    if payload["adjacency"] is not True or (land is not None and len(land) != n * 8):
        raise ValueError("Invalid cube geometry")
    regions = _index_rows(payload["regions"])
    for rows, limit in ((cells.neighbors, n), (regions, n + 2)):
        if (
            len(rows) != n
            or not np.all(np.diff(rows.offsets) == 4)
            or np.any((rows.indices < 0) | (rows.indices >= limit))
        ):
            raise ValueError("Invalid cube topology")
    mesh = CubeSurfaceGrid(
        seed=payload["seed"],
        num_cells=n,
        face_size=size,
        radius_km=spec["radius_km"],
        cells=cells,
        vertices=vertices,
        regions=regions,
        adjacency=SharedAdjacency(cells),
        land_mean_elevation_m=None if land is None else _read_floats(land),
    )
    ids = np.arange(n)
    if mesh.grid_id != spec.get("id") or not np.array_equal(cells.column("id"), ids):
        raise ValueError("Invalid cube identity or row order")
    if not np.array_equal(cell_index(from_engine_xyz(mesh.cell_xyz), size), ids):
        raise ValueError("Cube centers do not match row order")
    if not math.isclose(
        float(cells.column("area_km2").sum()), 4 * math.pi * mesh.radius_km**2, rel_tol=1e-9
    ):
        raise ValueError("Inconsistent cube radius")
    return mesh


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
        **(
            {"grid": payload["grid"], "seed": payload["seed"], "num_cells": payload["num_cells"]}
            if payload.get("format") == CUBE_FORMAT
            else {key: payload[key] for key in _METADATA}
        ),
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
