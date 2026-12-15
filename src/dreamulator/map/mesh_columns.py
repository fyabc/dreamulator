"""Complete columnar representation of a CVT mesh, shared with the map viewer."""

from __future__ import annotations

import math
from itertools import chain
from operator import attrgetter
from typing import TYPE_CHECKING, Any, get_args

import numpy as np

from .models import VoronoiCell

if TYPE_CHECKING:
    from collections.abc import Sequence

    from .models import CVTMesh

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


def _pack_indices(rows: Sequence[Sequence[int]]) -> dict[str, bytes]:
    offsets = np.empty(len(rows) + 1, dtype="<u4")
    offsets[0] = 0
    lengths = np.fromiter(map(len, rows), dtype="<u4", count=len(rows))
    np.cumsum(lengths, out=offsets[1:])
    indices = np.fromiter(chain.from_iterable(rows), dtype="<i4", count=int(offsets[-1]))
    return {"off": offsets.tobytes(), "idx": indices.tobytes()}


def _unpack_indices(data: dict[str, bytes]) -> list[list[int]]:
    offsets = np.frombuffer(data["off"], dtype="<u4")
    indices = np.frombuffer(data["idx"], dtype="<i4")
    return [indices[a:b].tolist() for a, b in zip(offsets[:-1], offsets[1:], strict=True)]


def _pack_floats(values: Any) -> np.ndarray:
    numeric = np.asarray(values, dtype="<f8")
    numeric[~np.isfinite(numeric)] = np.nan
    return numeric


def pack_mesh(mesh: CVTMesh) -> dict[str, Any]:
    """Pack each model field once. Missing numeric values use the NaN sentinel."""
    cells = mesh.cells
    neighbor_rows = [cell.neighbors for cell in cells]
    adjacency = mesh.adjacency
    shared_adjacency = len(adjacency) == len(cells) and all(
        adjacency.get(str(cell.id)) == cell.neighbors for cell in cells
    )
    columns: dict[str, Any] = {}
    for name, field in VoronoiCell.model_fields.items():
        if name == "neighbors":
            continue
        kind = _cell_kind(field.annotation)
        values = list(map(attrgetter(name), cells))
        if kind == "d":
            columns[name] = {"t": kind, "data": _pack_floats(values).tobytes()}
        elif kind == "i":
            columns[name] = {"t": kind, "data": np.asarray(values, dtype="<i4").tobytes()}
        elif kind == "b":
            packed = np.asarray([2 if value is None else value for value in values], dtype="u1")
            columns[name] = {"t": kind, "data": packed.tobytes()}
        else:
            keys = [tuple(value) for value in values] if kind == "S2" else values
            table = dict.fromkeys(keys)
            table.pop(None, None)
            index = {value: i for i, value in enumerate(table)}
            index[None] = _NULL_INDEX
            codes = np.fromiter(map(index.__getitem__, keys), dtype="<u4", count=len(keys))
            columns[name] = {"t": kind, "table": list(table), "idx": codes.tobytes()}
    land_mean_elevation = getattr(mesh, "land_mean_elevation_m", None)
    return {
        "format": MESH_FORMAT,
        **{key: getattr(mesh, key) for key in _METADATA},
        "vertices": _pack_floats(mesh.vertices).reshape(-1, 3).tobytes(),
        "regions": _pack_indices(mesh.regions),
        "neighbors": _pack_indices(neighbor_rows),
        "adjacency": True if shared_adjacency else adjacency,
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


def unpack_columns(payload: dict[str, Any]) -> dict[str, list[Any]]:
    """Read cell attributes without creating per-cell dictionaries."""
    columns: dict[str, list[Any]] = {}
    for name, column in payload["columns"].items():
        kind = column["t"]
        if kind == "d":
            values: list[Any] = _read_floats(column["data"])
        elif kind == "i":
            values = np.frombuffer(column["data"], dtype="<i4").tolist()
        elif kind == "b":
            values = [None if code == 2 else bool(code) for code in column["data"]]
        elif kind in ("s", "S2"):
            table = column["table"]
            codes = np.frombuffer(column["idx"], dtype="<u4").tolist()
            if kind == "S2":
                values = [None if code == _NULL_INDEX else list(table[code]) for code in codes]
            else:
                values = [None if code == _NULL_INDEX else table[code] for code in codes]
        else:
            raise ValueError(f"Unsupported mesh column encoding: {kind!r}")
        columns[name] = values
    return columns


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
            else payload["adjacency"]
        ),
        "land_mean_elevation_m": (
            None if land_mean_elevation is None else _read_floats(land_mean_elevation)
        ),
    }
