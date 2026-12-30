"""Parity between browser-built TD conditioning and the Python TD packet writer."""

from __future__ import annotations

import base64
import subprocess
from pathlib import Path

import msgpack
import numpy as np
import pytest

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.export import MESH_FILENAME, _climate_grid_identity, save_surface_grid
from dreamulator.map.material_grid import material_grid
from dreamulator.map.node_runtime import node_ts_runtime
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.td_world_source import terrain_packet

pytestmark = pytest.mark.skipif(node_ts_runtime() is None, reason="Node >= 22.18 required")


def _quantize(values: np.ndarray) -> tuple[np.ndarray, float, float]:
    low, high = float(values.min()), float(values.max())
    scale = (high - low) / 65534 if high > low else 1.0
    offset = low + 32767 * scale
    return np.round((values - offset) / scale).astype("<i2"), scale, offset


@pytest.mark.parametrize("cube", [False, True])
def test_browser_build_packet_matches_python_td_fields(tmp_path: Path, cube: bool) -> None:
    root = tmp_path / "maps" / "planet_test"
    (root / "mesh").mkdir(parents=True)
    (root / "climate").mkdir(parents=True)
    config = TerrainPipelineConfig(num_nodes=64, lloyd_iterations=1, seed=7)
    mesh = material_grid(config, 4) if cube else generate_cvt_mesh(config)
    mesh_path = root / "mesh" / MESH_FILENAME
    save_surface_grid(mesh_path, mesh)

    count = len(mesh.cells)
    months = 12
    phase = np.arange(count * months, dtype=np.float64)
    t_monthly = (-10 + 40 * phase / (count * months)).reshape(count, months)
    p_monthly = (np.abs(np.sin(phase.reshape(count, months) * 0.07)) * 100).astype(np.float32)
    t_q, t_scale, t_offset = _quantize(t_monthly)
    p_q, p_scale, p_offset = _quantize(p_monthly)
    (root / "climate" / "climate_monthly.msgpack").write_bytes(
        msgpack.packb(
            {
                **_climate_grid_identity(mesh),
                "dtype": "int16",
                "num_cells": count,
                "months": months,
                "t_monthly": t_q.tobytes(),
                "t_scale": t_scale,
                "t_offset": t_offset,
                "p_monthly": p_q.tobytes(),
                "p_scale": p_scale,
                "p_offset": p_offset,
                "temperature_range_c": [float(t_monthly.min()), float(t_monthly.max())],
                "precipitation_range_mm": [float(p_monthly.min()), float(p_monthly.max())],
            }
        )
    )

    source = (
        Path(__file__).resolve().parents[2]
        / "frontend/src/viewers/packs/browserBuildTerrainSource.ts"
    )
    script = tmp_path / "probe.mjs"
    script.write_text(
        "import { readFileSync } from 'node:fs'\n"
        "import { join } from 'node:path'\n"
        "import { pathToFileURL } from 'node:url'\n"
        "const [, , sourcePath, root, planet] = process.argv\n"
        "const mod = await import(pathToFileURL(sourcePath).href)\n"
        "const files = new Map([\n"
        "  ['maps/' + planet + '/mesh/cvt_mesh.msgpack.gz',\n"
        "    new Blob([readFileSync(join(root, 'mesh', 'cvt_mesh.msgpack.gz'))])],\n"
        "  ['maps/' + planet + '/climate/climate_monthly.msgpack',\n"
        "    new Blob([readFileSync(join(root, 'climate', 'climate_monthly.msgpack'))])],\n"
        "])\n"
        "const input = await mod.terrainSourceFromBuildFiles(files, planet)\n"
        "if (!input) throw new Error('no browser TD source')\n"
        "process.stdout.write(Buffer.from(input.bytes).toString('base64'))\n",
        encoding="utf-8",
    )
    completed = subprocess.run(
        [node_ts_runtime(), str(script), str(source), str(root), "planet_test"],
        check=True,
        capture_output=True,
        text=True,
    )
    browser = msgpack.unpackb(base64.b64decode(completed.stdout), raw=False)
    python = msgpack.unpackb(terrain_packet(root, mesh_path, None), raw=False)

    assert browser.keys() == python.keys()
    assert {k: browser[k] for k in ("version", "cells", "native")} == {
        k: python[k] for k in ("version", "cells", "native")
    }
    if cube:
        assert browser["grid"] == python["grid"]
        assert "positions" not in browser
    else:
        got_positions = np.frombuffer(browser["positions"], dtype="<f8").reshape(-1, 3)
        expected_positions = np.frombuffer(python["positions"], dtype="<f8").reshape(-1, 3)
        np.testing.assert_allclose(got_positions, expected_positions, rtol=1e-6, atol=1e-6)
    for name in (
        "elevation_m",
        "temperature_mean_c",
        "temperature_std_c",
        "precipitation_total_mm",
        "precipitation_cv_pct",
    ):
        got = np.frombuffer(browser["fields"][name], dtype="<f8")
        expected = np.frombuffer(python["fields"][name], dtype="<f8")
        np.testing.assert_allclose(got, expected, rtol=1e-4, atol=1e-4)
