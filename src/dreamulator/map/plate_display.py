"""Attach the original Material triangle cover to a matching display catalog only."""

import base64
import hashlib
import json
from pathlib import Path
from typing import Any
from zipfile import BadZipFile

import numpy as np

from .tectonic_archive import ARCHIVE_VERSION


def display_plates(rows: list[dict[str, Any]], catalog: Path | None) -> list[dict[str, Any]]:
    """Never borrow a parent's geometry for a branch-local plate catalog."""
    if not rows or catalog is None or catalog.parent.name != "geology":
        return rows
    archive = catalog.with_name("tectonics.npz")
    metadata = archive.with_suffix(".json")
    if not archive.is_file() or not metadata.is_file():
        return rows
    try:
        meta = json.loads(metadata.read_bytes())
        if meta["version"] != ARCHIVE_VERSION or meta["planet_id"] != catalog.parent.parent.name:
            return rows
        with archive.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != meta["sha256"]:
                return rows
            stream.seek(0)
            with np.load(stream, allow_pickle=False) as data:
                return _attach(rows, data, meta["cell_grid"])
    except (BadZipFile, KeyError, ValueError, OSError, IndexError, TypeError, OverflowError):
        # The optional display archive must not prevent reading plate rotations.
        return rows


def _attach(
    rows: list[dict[str, Any]], data: np.lib.npyio.NpzFile, grid: str
) -> list[dict[str, Any]]:
    ids = data["plate_id"].tolist()
    cells = data["cell_plate"]
    vertices, triangles, owners = (
        data["plate_vertices_xyz"],
        data["plate_triangles"],
        data["plate_owner"],
    )
    if (
        len(rows) != len(ids)
        or {row["id"] for row in rows} != set(ids)
        or not len(cells)
        or vertices.shape != (len(vertices), 3)
        or not np.isfinite(vertices).all()
        or not np.allclose(np.linalg.norm(vertices, axis=1), 1)
        or triangles.shape != (len(owners), 3)
        or triangles.min() < 0
        or triangles.max() >= len(vertices)
        or owners.min() < 0
        or owners.max() >= len(ids)
    ):
        return rows
    expected = np.full(len(cells), -1, dtype=np.int32)
    for row in rows:
        indices = np.asarray(row["cell_ids"], dtype=np.int64)
        if np.any(indices < 0):
            return rows
        expected[indices] = ids.index(row["id"])
    if np.any(expected < 0) or not np.array_equal(expected, cells):
        return rows

    # Keep the array contract. Each plate has its own compact, local vertex indices.
    result = []
    for row in rows:
        faces = triangles[owners == ids.index(row["id"])]
        unique, inverse = np.unique(faces.ravel(), return_inverse=True)
        if not len(unique) or len(unique) > 65536:
            return rows
        surface = {
            "grid": grid,
            "xyz_f32le": base64.b64encode(vertices[unique].astype("<f4").tobytes()).decode(),
            "triangles_u16le": base64.b64encode(inverse.astype("<u2").tobytes()).decode(),
        }
        result.append({**row, "surface": surface})
    return result
