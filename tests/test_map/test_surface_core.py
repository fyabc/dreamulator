"""Surface core: channel collection and the bounded C1 evaluation.

These guard the shared machinery the elevation truth bake and the satellite
surface composer both sample (``display_raster.collect_channels`` /
``bounded_c1``). The per-pixel colour formula itself is pinned against the
TypeScript composer by ``test_surface_composer_parity.py``.
"""

from __future__ import annotations

import math

import numpy as np
import pytest

from dreamulator.map.display_raster import CHANNEL_ORDER, bounded_c1, collect_channels
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from tests.legacy_cvt import generate_cvt_mesh


@pytest.fixture(scope="module")
def mesh():
    config = TerrainPipelineConfig(num_nodes=400, seed=7)
    generated = generate_cvt_mesh(config)
    for cell in generated.cells:
        lat = math.asin(max(-1.0, min(1.0, cell.z)))
        cell.elevation = 1500.0 * math.sin(3.0 * lat) + 300.0 * math.cos(
            4.0 * math.radians(cell.lon)
        )
        if cell.elevation > 0:
            cell.relief_std_m = 250.0
            cell.crust_type = "continental"
    return generated


def test_land_fraction_uses_water_class_not_the_datum() -> None:
    """A below-sea land-class lake stays land; an ocean-like basin stays ocean."""
    generated = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=400, seed=11))
    for cell in generated.cells:
        cell.water_class = "ocean"
        cell.elevation = -100.0
    land_lake, ocean_lake = generated.cells[0], generated.cells[1]
    land_lake.elevation = -50.0
    land_lake.water_class = "land"
    land_lake.is_lake = True
    ocean_lake.elevation = -50.0
    ocean_lake.is_lake = True

    _xyz, values, _has_climate = collect_channels(generated)
    index = CHANNEL_ORDER.index("land_fraction")
    assert values[land_lake.id, index] == 1.0
    assert values[ocean_lake.id, index] == 0.0


def test_bounded_c1_stays_inside_face_ranges(mesh) -> None:
    rng = np.random.default_rng(3)
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    values = rng.normal(size=(len(xyz), 3))
    from dreamulator.map.spherical_terrain import SphericalC1Field

    field = SphericalC1Field(xyz, values)
    face_min = values[field.linear.faces].min(axis=1)
    face_max = values[field.linear.faces].max(axis=1)
    query = xyz[:200]
    clipped = bounded_c1(field, query, face_min, face_max)
    ids, _ = field.linear.locate(query)
    assert np.all(clipped <= face_max[ids] + 1e-12)
    assert np.all(clipped >= face_min[ids] - 1e-12)


def test_bounded_c1_clips_a_shared_edge_independently_of_face_order(monkeypatch):
    from dreamulator.map.spherical_terrain import SphericalC1Field

    points = np.concatenate([np.eye(3), -np.eye(3)])
    values = np.array([[1, 4], [2, 3], [90, -90], [0, 0], [0, 0], [0, 0]])
    field = SphericalC1Field(points, values)
    faces = field.linear.faces
    bounds = (values[faces].min(axis=1), values[faces].max(axis=1))
    query = (points[:1] + points[1:2]) / np.sqrt(2)
    # Force the same cubic overshoot from either valid locator choice.
    monkeypatch.setattr(field, "evaluate_located", lambda *_: np.array([[10.0, -10.0]]))
    adjacent = np.flatnonzero((faces < 2).sum(axis=1) == 2)
    assert len(adjacent) == 2
    for face in adjacent:
        weights = np.where(faces[face] < 2, 0.5, np.finfo(float).eps)
        monkeypatch.setattr(
            field.linear, "locate", lambda _, f=face, w=weights: (np.array([f]), w[None])
        )
        np.testing.assert_array_equal(bounded_c1(field, query, *bounds), [[2, 3]])
