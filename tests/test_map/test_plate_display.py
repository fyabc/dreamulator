import base64
import hashlib
import json
from pathlib import Path

import numpy as np

from dreamulator.map.plate_display import display_plates
from dreamulator.map.tectonic_archive import ARCHIVE_VERSION


def test_native_plate_display_uses_matching_local_archive(tmp_path: Path) -> None:
    folder = tmp_path / "planet" / "geology"
    folder.mkdir(parents=True)
    catalog = folder / "plates.json"
    rows = [{"id": "b", "cell_ids": [0]}, {"id": "a", "cell_ids": [1]}]
    assert display_plates(rows, catalog) == rows
    archive = folder / "tectonics.npz"
    np.savez(
        archive,
        plate_id=["a", "b"],
        cell_plate=[1, 0],
        plate_vertices_xyz=[*np.eye(3), [-1, 0, 0]],
        plate_triangles=[[0, 1, 2], [3, 2, 1]],
        plate_owner=[0, 1],
    )
    meta = {
        "version": ARCHIVE_VERSION,
        "planet_id": "planet",
        "cell_grid": "grid",
        "sha256": hashlib.sha256(archive.read_bytes()).hexdigest(),
    }
    archive.with_suffix(".json").write_text(json.dumps(meta), encoding="utf-8")
    result = display_plates(rows, catalog)
    surface = result[0]["surface"]
    assert surface["grid"] == "grid"
    assert "surface" not in rows[0]
    xyz = np.frombuffer(base64.b64decode(surface["xyz_f32le"]), "<f4").reshape(-1, 3)
    tri = np.frombuffer(base64.b64decode(surface["triangles_u16le"]), "<u2")
    np.testing.assert_array_equal(xyz[tri], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]])
    swapped = [{"id": "a", "cell_ids": [0]}, {"id": "b", "cell_ids": [1]}]
    assert display_plates(swapped, catalog) == swapped
    archive.write_bytes(archive.read_bytes() + b"changed")
    assert display_plates(rows, catalog) == rows
