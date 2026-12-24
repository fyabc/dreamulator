"""Area, not sample counts, for unresolved overprinting in spherical pixels."""

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.material_raster import material_raster
from dreamulator.map.plate_transport import transport_plates
from dreamulator.map.terrane import MaterialMesh


def globe():
    vertices = np.array(
        [[1, 0, 0], [0, 0, 1], [-1, 0, 0], [0, 0, -1], [0, 1, 0], [0, -1, 0]], float
    )
    faces = np.array([[pole, index, (index + 1) % 4] for pole in (4, 5) for index in range(4)])
    mesh = MaterialMesh(vertices, faces, np.tile(np.arange(4), 2))
    return mesh.cut(vertices[:, 1], 0)


def sweep(body, matrices, shape):
    moved = transport_plates(
        body.geometry.centres,
        body.mesh.vertices,
        body.mesh.triangles.tolist(),
        body.mesh.plate,
        matrices,
        radius_km=1,
    )
    result = material_raster(
        body, matrices, moved.overlaps, shape=shape, radius_km=1, batch_cells=2
    )
    assert result.gap_km2.sum() == pytest.approx(moved.gap_km2, abs=1e-12)
    assert result.multiple_km2.sum() == pytest.approx(
        sum(layer.area_km2.sum() for layer in moved.overlaps), abs=1e-12
    )
    return result


@pytest.mark.parametrize("count", [2, 3, 4])
def test_complete_superposition_counts_a_region_once_even_without_pair_only_area(count):
    body = globe()
    angles = np.where(np.arange(4) < count, np.arange(4) * 90, 0)
    matrices = np.rint(Rotation.from_euler("y", angles[:, None], degrees=True).as_matrix())
    result = sweep(body, matrices, (2, 4))
    assert result.multiple_km2.sum() == pytest.approx(np.pi)
    assert result.gap_km2.sum() == pytest.approx((count - 1) * np.pi)
    assert result.continental_km2[0].sum() == pytest.approx((5 - count) * np.pi / 2)
    np.testing.assert_allclose(result.continental_km2[1], 0, atol=1e-12)
    single = sweep(body, matrices, (1, 1))
    assert single.multiple_km2.item() == pytest.approx(np.pi)
    assert single.gap_km2.item() == pytest.approx((count - 1) * np.pi)


def test_fractional_gaps_and_overlaps_match_finer_grid_despite_rotation():
    body = globe()
    matrices = Rotation.from_rotvec(np.random.default_rng(65).normal(size=(4, 3)) * 0.4).as_matrix()
    coarse = sweep(body, matrices, (17, 34))
    fine = sweep(body, matrices, (34, 68))
    for field in ("gap_km2", "multiple_km2", "continental_km2"):
        values = getattr(fine, field).reshape(17, 2, 34, 2).sum(axis=(1, 3))
        np.testing.assert_allclose(values, getattr(coarse, field), atol=1e-13, rtol=0)
        assert np.all(values >= -1e-13) and np.all(values <= coarse.pixel_km2 + 1e-13)
