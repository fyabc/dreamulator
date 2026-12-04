"""Feature extraction and variant selection."""

from __future__ import annotations

import numpy as np

from dreamulator.map.plate_inference.features import (
    FEATURE_NAMES,
    extract_cell_features,
)
from dreamulator.map.plate_inference.mesh import build_raster_grid, generate_plate_mesh
from dreamulator.map.plate_inference.models import choose_variant


def test_feature_matrix_shape_and_domains() -> None:
    mesh = generate_plate_mesh(64, lloyd_iterations=1)
    grid_index = build_raster_grid(mesh, 64, 32)
    elev = np.linspace(-3000.0, 3000.0, 64 * 32).reshape(32, 64)
    land = elev > 0.0
    features = extract_cell_features(elev, land, mesh, grid_index=grid_index)
    assert features.matrix_land.shape == (mesh.num_cells, len(FEATURE_NAMES))
    assert features.matrix_ocean.shape == (mesh.num_cells, len(FEATURE_NAMES))
    assert np.isfinite(features.matrix_land).all()
    assert np.isfinite(features.matrix_ocean).all()
    assert np.array_equal(features.land, features.coastal | features.inland)
    assert not np.any(features.coastal & features.inland)
    assert np.array_equal(features.ocean, ~features.land)


def test_backfill_flag_is_recorded() -> None:
    mesh = generate_plate_mesh(32, lloyd_iterations=1)
    grid_index = build_raster_grid(mesh, 32, 16)
    elev = np.zeros((16, 32), dtype=float)
    land = np.zeros((16, 32), dtype=bool)
    land[4:12, 8:24] = True
    features = extract_cell_features(elev, land, mesh, grid_index=grid_index, backfill=True)
    assert features.backfilled


def test_choose_variant_rules() -> None:
    assert (
        choose_variant("auto", seafloor_assumed=True, land_fraction=0.5, ocean_depth_std_m=1000)
        == "backfill"
    )
    assert (
        choose_variant("auto", seafloor_assumed=False, land_fraction=0.5, ocean_depth_std_m=1000)
        == "full"
    )
    assert (
        choose_variant("auto", seafloor_assumed=False, land_fraction=0.5, ocean_depth_std_m=0)
        == "backfill"
    )
    assert (
        choose_variant("auto", seafloor_assumed=False, land_fraction=1.0, ocean_depth_std_m=1000)
        == "backfill"
    )
    assert (
        choose_variant("full", seafloor_assumed=True, land_fraction=0.9, ocean_depth_std_m=0)
        == "full"
    )
