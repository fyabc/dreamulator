"""Browser terrain transport must preserve the exact API inputs."""

from __future__ import annotations

import gzip
import io
import json
from typing import TYPE_CHECKING, Any

import msgpack
import numpy as np
import pytest
from PIL import Image

from dreamulator.browser_terrain import prepare_terrain
from dreamulator.map.cube_display import cube_packet, display_source
from dreamulator.map.elevation_input import save_elevation_source, world_elevation_source
from dreamulator.map.export import MESH_FILENAME, _climate_grid_identity, save_surface_grid
from dreamulator.map.material_grid import material_grid
from dreamulator.map.models import ElevationImportProvenance, ElevationMapping
from dreamulator.map.td_world_source import native_terrain_key, terrain_packet, write_native_terrain
from dreamulator.map.terrain_truth import project_codes, truth_pixel_sha256
from dreamulator.result_contract import result_metadata
from tests.legacy_cvt import LegacyGridConfig

if TYPE_CHECKING:
    from pathlib import Path


def terrain_fixture(world: Path, *, imported: bool, size: int = 16) -> dict[str, Any]:
    directory = world / "maps/terra"
    for name in ("terrain", "mesh", "climate"):
        (directory / name).mkdir(parents=True, exist_ok=True)
    mesh = material_grid(LegacyGridConfig(num_nodes=64, lloyd_iterations=1, seed=7), 4)
    save_surface_grid(directory / "mesh" / MESH_FILENAME, mesh)
    count = len(mesh.cells)
    values = np.arange(count * 12, dtype="<i2").tobytes()
    monthly = {
        **_climate_grid_identity(mesh),
        "num_cells": count,
        "months": 12,
        "dtype": "int16",
        "t_monthly": values,
        "t_scale": 0.01,
        "t_offset": 1,
        "p_monthly": values,
        "p_scale": 0.1,
        "p_offset": 0,
        "temperature_range_c": [0, 14],
        "precipitation_range_mm": [0, 120],
    }
    (directory / "climate/climate_monthly.msgpack").write_bytes(msgpack.packb(monthly))
    truth: dict[str, Any]
    if imported:
        output = io.BytesIO()
        Image.fromarray((np.arange(512).reshape(16, 32) * 127).astype("<u2")).save(
            output, format="PNG"
        )
        mapping = ElevationMapping(mode="range", min_m=-1000, max_m=7000)
        provenance = ElevationImportProvenance(
            source_format="png-16bit",
            source_filename="test.png",
            source_resolution=[32, 16],
            output_resolution=[8, 4],
            was_resampled=True,
            mapping=mapping,
        )
        save_elevation_source(world, None, "terra", output.getvalue(), provenance)
        retained = world_elevation_source(world, None, "terra")
        assert retained
        truth = {
            "sha256": retained[0].sha256,
            "encoding": {"kind": "retained_source"},
            "source": "imported",
            "mapping": mapping.model_dump(mode="json"),
            "width": 8,
            "height": 4,
        }
        product = {"source": "heightmap", "authority": "retained"}
    else:
        codes = ((np.arange(6 * size * size) % 2000) * 31).astype("<u2").reshape(6, size, size)
        np.save(directory / "terrain/truth.cube.npy", codes)
        digest = truth_pixel_sha256(codes)
        projected = project_codes(codes, 32)
        truth = {
            "source": "generated",
            "width": 64,
            "height": 32,
            "sha256": truth_pixel_sha256(projected),
            "encoding": {"dtype": "uint16", "scale_m": 20000 / 65535, "offset_m": -11000},
            "cube": {"projection": "eac-v1", "face_pixels": size, "sha256": digest},
        }
        product = {
            "source": "material",
            "authority": "cube",
            "cube_sha256": digest,
            "face_pixels": size,
        }
    (directory / "terrain/truth.json").write_text(json.dumps(truth), encoding="utf-8")
    return {
        "planet_id": "terra",
        "truth": {
            "hash": truth["sha256"],
            "width": truth["width"],
            "height": truth["height"],
            **({} if imported else {"encoding": truth["encoding"]}),
        },
        "elevation_import": provenance.model_dump(mode="json") if imported else None,
        "terrain_product": product,
        "simulation_grid": mesh.metadata().model_dump(mode="json"),
        **result_metadata(),
        "radius_km": 6371,
    }


def test_browser_cube_and_conditioning(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    meta = terrain_fixture(tmp_path, imported=False)
    root = tmp_path / "maps/terra"
    display = display_source([root], meta)
    assert display
    payload = json.dumps(meta)
    spec = json.loads(prepare_terrain(tmp_path, "terra", payload, "cube"))
    assert spec == display.source
    assert (tmp_path / "16.bin").read_bytes() == cube_packet(display, spec["revision"], 16)
    monkeypatch.setattr("sys.platform", "emscripten")
    prepare_terrain(tmp_path, "terra", payload, "truth")
    assert not (root / "terrain/truth.tif").exists()
    prepare_terrain(tmp_path, "terra", payload, "conditioning")
    assert (tmp_path / "td.msgpack").read_bytes() == terrain_packet(
        root, root / "mesh" / MESH_FILENAME
    )
    png = root / "terrain/truth.png"
    Image.fromarray(np.zeros((32, 64), dtype="<u2")).save(png)
    with pytest.raises(ValueError, match="checksum"):
        prepare_terrain(tmp_path, "terra", payload, "conditioning")
    meta["truth"]["hash"] = "a" * 64
    with pytest.raises(ValueError, match="revision"):
        prepare_terrain(tmp_path, "terra", json.dumps(meta), "cube")


def test_browser_retained_original(tmp_path: Path) -> None:
    meta = terrain_fixture(tmp_path, imported=True)
    retained = world_elevation_source(tmp_path, None, "terra")
    assert retained
    prepare_terrain(tmp_path, "terra", json.dumps(meta), "conditioning")
    reference = io.BytesIO()
    write_native_terrain(reference, retained)
    native = gzip.decompress((tmp_path / "native.bin.gz").read_bytes())
    assert native == gzip.decompress(reference.getvalue())
    assert len(native) == 8 + 32 * 16 * 8
    root = tmp_path / "maps/terra"
    assert (tmp_path / "td.msgpack").read_bytes() == terrain_packet(
        root, root / "mesh" / MESH_FILENAME, native_terrain_key(retained[0])
    )
    retained[1].write_bytes(b"broken")
    with pytest.raises(ValueError, match="checksum"):
        prepare_terrain(tmp_path, "terra", json.dumps(meta), "conditioning")
