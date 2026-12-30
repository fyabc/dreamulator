"""The TD source packet must carry truth elevation at each cell's own coordinates."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

import msgpack
import numpy as np
from PIL import Image

from dreamulator.map.export import MESH_FILENAME, save_cvt_mesh, write_climate_monthly_scientific
from dreamulator.map.pipeline_types import xyz_to_lonlat
from dreamulator.map.td_world_source import terrain_packet
from tests.legacy_cvt import LegacyGridConfig as TerrainPipelineConfig
from tests.legacy_cvt import generate_cvt_mesh

if TYPE_CHECKING:
    from pathlib import Path


def _bilinear(raw: np.ndarray, lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    height, width = raw.shape
    gx = (lon + 180.0) / 360.0 * width - 0.5
    gy = (90.0 - lat) / 180.0 * height - 0.5
    x0 = np.floor(gx).astype(np.int64)
    y0 = np.floor(gy).astype(np.int64)
    fx, fy = gx - x0, gy - y0
    xa, xb = x0 % width, (x0 + 1) % width
    ya = np.clip(y0, 0, height - 1)
    yb = np.clip(y0 + 1, 0, height - 1)
    return (
        raw[ya, xa] * (1 - fx) * (1 - fy)
        + raw[ya, xb] * fx * (1 - fy)
        + raw[yb, xa] * (1 - fx) * fy
        + raw[yb, xb] * fx * fy
    )


def test_packet_elevation_follows_truth_at_cell_lonlat(tmp_path: Path) -> None:
    planet_dir = tmp_path / "planet_test"
    (planet_dir / "terrain").mkdir(parents=True)
    (planet_dir / "climate").mkdir(parents=True)
    (planet_dir / "mesh").mkdir(parents=True)

    # A pattern that is deliberately different along longitude and latitude, so
    # sampling at swapped coordinates cannot pass unnoticed.
    width, height = 128, 64
    lon_grid = (np.arange(width) + 0.5) / width * 360.0 - 180.0
    lat_grid = 90.0 - (np.arange(height) + 0.5) / height * 180.0
    metres = 1000.0 * np.sin(np.radians(lon_grid))[None, :] + 40.0 * lat_grid[:, None]
    offset, scale = -2000.0, 0.1
    raw = np.round((metres - offset) / scale).astype(np.uint16)
    Image.fromarray(raw, mode="I;16").save(planet_dir / "terrain/truth.tif")
    (planet_dir / "terrain/truth.json").write_text(
        json.dumps(
            {
                "version": 1,
                "radius_km": 6371.0,
                "width": width,
                "height": height,
                "encoding": {"dtype": "uint16", "offset_m": offset, "scale_m": scale},
                "sha256": hashlib.sha256(raw.tobytes()).hexdigest(),
            }
        ),
        encoding="utf-8",
    )

    mesh = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=200, lloyd_iterations=1, seed=7))
    mesh_path = planet_dir / "mesh" / MESH_FILENAME
    save_cvt_mesh(mesh_path, mesh)
    climate_dir = planet_dir / "climate"
    (climate_dir / "climate_monthly.msgpack").write_bytes(b"display-version")
    write_climate_monthly_scientific(
        climate_dir,
        np.full((200, 12), 15.0, dtype=np.float32),
        np.full((200, 12), 80.0, dtype=np.float32),
    )

    packet = msgpack.unpackb(terrain_packet(planet_dir, mesh_path, None), raw=False)
    assert packet["truth"] == {
        "width": width,
        "height": height,
        "offset_m": offset,
        "scale_m": scale,
        "sha256": hashlib.sha256(raw.tobytes()).hexdigest(),
    }
    positions = np.frombuffer(packet["positions"], dtype="<f8").reshape(-1, 3)
    served = np.frombuffer(packet["fields"]["elevation_m"], dtype="<f8")
    lon, lat = xyz_to_lonlat(positions[:, 0], positions[:, 1], positions[:, 2])
    lon = np.asarray(lon)
    lat = np.asarray(lat)
    expected = offset + _bilinear(raw, lon, lat) * scale
    np.testing.assert_allclose(served, expected, atol=1e-6)
    swapped = offset + _bilinear(raw, lat, lon) * scale
    assert np.max(np.abs(swapped - expected)) > 500.0


def test_cube_packet_carries_geometry_without_a_nearest_point_table(tmp_path: Path) -> None:
    import pytest

    from dreamulator.map.export import export_climate_layers, save_surface_grid
    from dreamulator.map.grid_columns import set_cell_column
    from dreamulator.map.material_grid import material_grid

    config = TerrainPipelineConfig(seed=7, radius_km=6371.0)
    mesh = material_grid(config, 4)
    n = mesh.num_cells
    set_cell_column(mesh.cells, "elevation", np.arange(n, dtype=float))
    object.__setattr__(mesh, "_t_monthly_c", np.full((n, 12), 15.0, np.float32))
    object.__setattr__(mesh, "_p_monthly_mm", np.full((n, 12), 50.0, np.float32))
    (tmp_path / "climate").mkdir()
    export_climate_layers(mesh, tmp_path / "climate", config, diagnostic_pngs=False)
    path = tmp_path / MESH_FILENAME
    save_surface_grid(path, mesh)
    packet = msgpack.unpackb(terrain_packet(tmp_path, path), raw=False)
    assert packet["version"] == 2 and "positions" not in packet
    assert packet["grid"]["id"] == mesh.grid_id
    assert packet["grid"]["face_size"] == mesh.face_size
    np.testing.assert_array_equal(
        np.frombuffer(packet["fields"]["elevation_m"], "<f8"), np.arange(n)
    )
    set_cell_column(mesh.cells, "elevation", np.full(n, 5.0))
    save_surface_grid(path, mesh)
    with pytest.raises(ValueError, match="Monthly climate"):
        terrain_packet(tmp_path, path)
