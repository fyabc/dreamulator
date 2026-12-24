"""Independent solid-angle, graph and anchor tests for continuous plate initialization."""

from dataclasses import replace

import numpy as np
import pytest
from scipy.spatial import SphericalVoronoi
from scipy.spatial.transform import Rotation

from dreamulator.map.cvt_mesh import fibonacci_sphere, generate_cvt_mesh
from dreamulator.map.geography import (
    GeographyFeature,
    GeographySpec,
    compute_geography_land_mask,
    plate_geography_at_xyz,
)
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_fan import (
    _fan,
    authored_directions,
    independent_directions,
    solve_plate_fan,
    spread_directions,
)
from dreamulator.map.plate_footprint import plate_contacts
from dreamulator.map.plate_generator import plate_area_targets


def test_regular_tetrahedron_has_equal_areas_and_one_contact_per_pair():
    directions = np.array([[1, 1, 1], [-1, -1, 1], [-1, 1, -1], [1, -1, -1]]) / np.sqrt(3)
    fan = solve_plate_fan(directions)
    np.testing.assert_allclose(fan.area_sr, np.pi, atol=2e-14, rtol=0)
    np.testing.assert_allclose(fan.junctions, -directions[::-1], atol=1e-14)
    cells, owner = fan.triangles()
    arcs = plate_contacts(cells, np.arange(len(cells.vertices)).astype(str), owner.astype(str))
    assert len(arcs.nodes) == 6
    assert np.all(np.unique(arcs.nodes, return_counts=True)[1] == 3)


def test_area_derivative_matches_independent_perturbations_and_solid_angles():
    directions = fibonacci_sphere(17)
    fan = solve_plate_fan(directions)
    reference = SphericalVoronoi(directions).calculate_areas()
    np.testing.assert_allclose(fan.area_sr, reference, atol=1e-13, rtol=0)
    perturb = np.random.default_rng(22).normal(size=len(directions))
    step = 1e-6
    increment = np.exp(step * perturb[:, None])
    empirical = (_fan(directions * increment).area_sr - _fan(directions / increment).area_sr) / (
        2 * step
    )
    derivative = fan.area_jacobian()
    np.testing.assert_allclose(derivative @ perturb, empirical, atol=1e-8, rtol=0)
    np.testing.assert_allclose(derivative.sum(axis=0), 0, atol=1e-13)
    assert np.linalg.eigvalsh(derivative)[1] > 0


@pytest.mark.parametrize("seed", [42, 20261220])
def test_rank_area_solver_preserves_microplates_rotation_and_reordering(seed):
    rng = np.random.default_rng(seed)
    config = TerrainPipelineConfig(plate_area_target_shares=[17.0, 8.0, 3.0, 0.08, 0.001])
    shares = plate_area_targets(config, 31, rng)
    sites = spread_directions(shares, rng)
    fan = solve_plate_fan(sites, shares)
    np.testing.assert_allclose(fan.area_sr, shares * (4 * np.pi), atol=1e-11, rtol=0)
    grid, owner = fan.triangles()
    np.testing.assert_allclose(
        np.bincount(owner, weights=grid.area_sr), fan.area_sr, atol=1e-12, rtol=0
    )
    order = rng.permutation(len(sites))
    rotation = Rotation.from_rotvec([1.7, 0.32, -0.2])
    other = solve_plate_fan(rotation.apply(sites[order]), shares[order])
    np.testing.assert_allclose(
        rotation.inv().apply(other.sites), fan.sites[order], rtol=0, atol=1e-10
    )
    points = fibonacci_sphere(2500)
    scores = points @ fan.sites.T
    np.testing.assert_array_equal(
        scores.argmax(axis=1), order[(rotation.apply(points) @ other.sites.T).argmax(axis=1)]
    )


def test_independent_sites_require_global_support_but_do_not_repel_close_pairs():
    with pytest.raises(ValueError, match="four directions"):
        independent_directions(3, np.random.default_rng(42))
    for count in (4, 20, 80):
        sites = independent_directions(count, np.random.default_rng(43))
        np.testing.assert_array_equal(
            sites, independent_directions(count, np.random.default_rng(43))
        )
        solved = solve_plate_fan(sites)
        assert len(solved.area_sr) == count
    draws = np.random.default_rng(43).standard_normal((80, 3))
    np.testing.assert_allclose(sites, draws / np.linalg.norm(draws, axis=1, keepdims=True))


def test_exterior_site_recovery_is_intrinsic_and_leaves_interior_directions_alone():
    original = independent_directions(20, np.random.default_rng(43))
    shares = 1 / np.arange(1, 21) ** 1.5
    shares /= shares.sum()
    fan = solve_plate_fan(original, shares)
    owners = np.arange(len(shares))
    interior = (original @ fan.sites.T).argmax(axis=1) == owners
    assert interior.any() and not interior.all()
    directions = fan.interior_directions()
    np.testing.assert_allclose(directions[interior], original[interior], atol=1e-14, rtol=0)
    np.testing.assert_array_equal((directions @ fan.sites.T).argmax(axis=1), owners)
    refined = fan.material_mesh().refine(0.045)
    partition = refined.partition()
    moments = np.zeros_like(original)
    np.add.at(moments, refined.plate, partition.centres * partition.area_sr[:, None])
    centres = moments / np.linalg.norm(moments, axis=1, keepdims=True)
    np.testing.assert_allclose(directions[~interior], centres[~interior], rtol=0, atol=1e-4)
    rotation = Rotation.from_rotvec([0.24, -1.2, 0.5])
    rotated = solve_plate_fan(rotation.apply(original), shares)
    np.testing.assert_allclose(
        rotated.interior_directions(), rotation.apply(directions), atol=1e-11, rtol=0
    )
    recovered = solve_plate_fan(directions, shares)
    np.testing.assert_allclose(recovered.area_sr, fan.area_sr, rtol=0, atol=2e-12)


def test_authored_geography_is_not_a_solver_grid_or_terrain_overlay():
    land = GeographyFeature(name="island", lon=30, lat=12, radius_deg=50, noise_amplitude=0.2)
    overlay = GeographyFeature(name="unrelated", lon=-120, lat=45, radius_deg=60, strength=-1)
    spec = GeographySpec(features=[land], hemisphere_land_bias=0.1)
    cfg = TerrainPipelineConfig(
        num_plates=12, num_nodes=600, lloyd_iterations=1, seed=289, geography=spec
    )
    grid = generate_cvt_mesh(cfg)
    expected = compute_geography_land_mask(grid, cfg)
    actual = plate_geography_at_xyz(grid.cell_xyz, cfg)
    for value, reference in zip(actual, expected[:2], strict=True):
        np.testing.assert_allclose(value, reference, rtol=0, atol=1e-13)
    probes = fibonacci_sphere(2500)
    directions = authored_directions(cfg, probes)
    overlay_only = replace(
        cfg, num_nodes=5400, geography=spec.model_copy(update={"overlays": [overlay]})
    )
    np.testing.assert_array_equal(directions, authored_directions(overlay_only, probes))
    moved = replace(cfg, geography=GeographySpec(features=[land.model_copy(update={"lon": -20.0})]))
    assert not np.array_equal(directions, authored_directions(moved, probes))
    assert len(solve_plate_fan(directions).sites) == cfg.num_plates


def test_invalid_or_collapsed_plates_must_not_disappear_silently():
    directions = fibonacci_sphere(6)
    with pytest.raises(ValueError, match="hemisphere"):
        solve_plate_fan(directions, np.array([0.5] + [0.1] * 5))
    with pytest.raises(ValueError, match="retain every plate"):
        solve_plate_fan(np.vstack((directions, directions[0])))
    with pytest.raises(ValueError, match="surround the origin"):
        solve_plate_fan(abs(directions))
