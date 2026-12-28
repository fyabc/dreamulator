import json
from dataclasses import replace

import numpy as np
import pytest

from dreamulator.map import (
    cube_hydrology,
    cvt_mesh,
    material_grid,
    prog_erosion,
    terrain_pipeline,
    terrain_truth,
)
from dreamulator.map._material_routing import incision_graph
from dreamulator.map.material_landscape import coastal_weight, dissection
from dreamulator.map.models import CubeWorkGrid, CVTMesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_cache import CacheConfig
from dreamulator.map.terrain_source_export import load_terrain_source_fields
from dreamulator.map.terrain_synthesizer import _shelf_profile, _shelf_receiver_elevation
from dreamulator.map.terrain_truth import read_cube_codes, read_truth


def config():
    return TerrainPipelineConfig(
        seed=7,
        radius_km=1100,
        num_nodes=300,
        lloyd_iterations=1,
        num_plates=9,
        plate_algorithm="material",
        tectonic_mode="quick",
        initial_boundary_age_my=20,
        continent_count=2,
        truth_min_nodes=0,
        truth_width=256,
        truth_height=128,
        truth_block_px=128,
        export_width=128,
        export_height=64,
    )


def test_incision_routes_across_flat_faces_without_changing_spill_levels():
    size = 16
    areas, points = cube_hydrology.geometry(size, 6371)
    table = cube_hydrology.halo(size)
    height = np.full((6, size, size), 600.0)
    height[0, 1:-1, 1:-1] = 120
    height[2, 1:-1, 1:-1] = -1
    base = height.ravel()
    ocean = base <= 0
    reference = cube_hydrology.flood(base, ocean, table, points)[0]
    level, order, target = incision_graph(base, ocean, table, points, 42)
    np.testing.assert_array_equal(level, reference)
    np.testing.assert_array_equal(target, incision_graph(base, ocean, table, points, 42)[2])
    assert np.any(target != incision_graph(base, ocean, table, points, 43)[2])
    rank = np.full(len(base), -1)
    rank[order] = np.arange(order.size)
    assert np.all(rank[target[order]] < rank[order])
    assert np.all(level[target[order]] <= level[order])
    assert np.any(order // size**2 != target[order] // size**2)
    weights = np.tile(areas.ravel(), 6) * ~ocean
    flow = prog_erosion.flow_accumulation(order, target, weights)
    assert flow[ocean].sum() == pytest.approx(weights.sum())
    cut, _ = dissection(base, areas, points, 6371, 4e6, 42)
    assert np.all(cut >= 0) and np.any(cut > 0)
    assert not cut[ocean].any() and np.all(cut[~ocean] < base[~ocean])


def test_geological_grid_has_shared_vertices_and_reciprocal_edges():
    settings = config()
    mesh = material_grid.material_grid(settings, 12)
    assert not isinstance(mesh, CVTMesh)
    assert len(mesh.vertices) == mesh.num_cells + 2
    assert sum(cell.area_km2 for cell in mesh.cells) == pytest.approx(
        4 * np.pi * settings.radius_km**2
    )
    for cell in mesh.cells:
        assert len(set(cell.neighbors)) == 4
        for other in cell.neighbors:
            assert cell.id in mesh.cells[other].neighbors
            assert len(set(mesh.regions[other]) & set(mesh.regions[cell.id])) == 2
    changed = material_grid.material_grid(replace(settings, num_nodes=750, jitter_sigma=0.8), 12)
    np.testing.assert_array_equal(mesh.cell_xyz, changed.cell_xyz)


def test_spherical_shore_and_protection_cross_faces():
    settings = config()
    mesh = material_grid.material_grid(settings, 12)
    wet = np.ones(mesh.num_cells, bool)
    wet[0] = False
    distance, source, coast = material_grid.coast_distance(mesh, wet, settings.radius_km)
    np.testing.assert_array_equal(np.sort(mesh.cells[0].neighbors), coast)
    np.testing.assert_array_equal(source[wet], 0)
    expected = settings.radius_km * np.arccos(mesh.cell_xyz[coast] @ mesh.cell_xyz[0]) / 2
    np.testing.assert_allclose(distance[coast], expected)
    weight = coastal_weight(mesh.cell_xyz, wet, 12, 0.2)
    assert np.all(weight[coast - 1] == 0)
    assert weight.max() == 1


def test_archived_shelf_width_reproduces_profile():
    settings = config()
    mesh = material_grid.material_grid(settings, 24)
    dry = mesh.cell_xyz[:, 0] > 0.65
    height = np.where(dry, 500.0, -4500.0)
    for cell in mesh.cells:
        if cell.x > 0.45 and cell.z > 0:
            cell.crust_type = "continental"
    trace = {}
    touched, surface = _shelf_profile(
        mesh,
        height,
        settings,
        10.0,
        np.zeros_like(height),
        np.random.default_rng(42),
        source_fields=trace,
    )
    expected, _ = _shelf_receiver_elevation(
        height[touched],
        distance_km=trace["shelf_distance_m"][touched] / 1000,
        width_km=trace["shelf_coast_width_m"][touched] / 1000,
        footprint_radius_km=np.sqrt(
            np.array([mesh.cells[index].area_km2 for index in touched]) / np.pi
        ),
        noise_fraction=np.zeros_like(surface),
        sea_level_m=0,
        shore_depth_m=10.0,
        break_depth_m=settings.shelf_break_depth_m,
    )
    np.testing.assert_allclose(surface, expected)
    assert np.all(surface < 0) and not dry[touched].any()


def test_standalone_root_and_changed_simulation_grid(tmp_path, monkeypatch):
    settings = config()
    cache = CacheConfig(enabled=True)
    monkeypatch.setattr(material_grid, "WORK_FACE_SIZE", 12)
    monkeypatch.setattr(terrain_truth, "native_face_pixels", lambda width, height: 80)

    def forbidden(*args, **kwargs):
        pytest.fail("Root generation and simulation projection must be independent")

    with monkeypatch.context() as scoped:
        scoped.setattr(terrain_pipeline, "generate_cvt_mesh", forbidden)
        scoped.setattr("dreamulator.map.export.load_cvt_mesh", forbidden)
        standalone = terrain_pipeline.run_terrain_pipeline(
            settings, tmp_path, root_only=True, cache=cache
        )
    assert isinstance(standalone.mesh, CubeWorkGrid)
    assert not (tmp_path / "mesh/cvt_mesh.msgpack.gz").exists()
    assert not (tmp_path / "map.yaml").exists()
    archive_path = tmp_path / "geology/tectonics.json"
    assert json.loads(archive_path.read_text(encoding="utf-8"))["cell_grid"] == "material-eac-v1"
    source_path = tmp_path / "geology/terrain_sources.npz"
    initial_sources, initial_manifest = load_terrain_source_fields(source_path)
    assert initial_manifest["source"]["grid"] == "material-eac-v1"
    original = read_truth(tmp_path)
    assert original.meta["material_landscape"]["work_face_pixels"] == 12
    cubes = read_cube_codes(tmp_path, original.meta).copy()
    with monkeypatch.context() as scoped:
        scoped.setattr(terrain_truth, "materialize_truth", forbidden)
        scoped.setattr(terrain_pipeline, "generate_plate_state", forbidden)
        replay = terrain_pipeline.run_terrain_pipeline(
            replace(settings, num_nodes=400, jitter_sigma=0.15), tmp_path, cache=cache
        )
    assert isinstance(replay.mesh, CVTMesh) and replay.mesh.num_cells == 400
    assert len(replay.terrane_id) == 400
    assert len(replay.continent_framework.craton_code) == 400
    assert sorted(index for plate in replay.plates for index in plate.cell_ids) == list(range(400))
    truth = read_truth(tmp_path)
    np.testing.assert_array_equal(original.values, truth.values)
    np.testing.assert_array_equal(cubes, read_cube_codes(tmp_path, truth.meta))
    np.testing.assert_array_equal(standalone.contacts.arcs_xyz, replay.contacts.arcs_xyz)
    sources, manifest = load_terrain_source_fields(source_path)
    assert manifest["source"]["grid"] == "material-eac-v1"
    assert sources.keys() == initial_sources.keys()
    for name, field in initial_sources.items():
        np.testing.assert_array_equal(sources[name], field, err_msg=name)
    assert json.loads(archive_path.read_text(encoding="utf-8"))["cell_grid"] == "simulation-cvt"
    assert len(sources["xyz"]) == 6 * 12**2
    assert manifest["source"]["truth_sha256"] == original.meta["sha256"]
    with np.load(tmp_path / "geology/tectonics.npz") as archive:
        np.testing.assert_array_equal(archive["cell_source"], replay.initial_tectonics.owner)
    with pytest.raises(ValueError, match="separate directory"):
        terrain_pipeline.run_terrain_pipeline(settings, tmp_path, root_only=True)


def test_standalone_refuses_nonmaterial_world(tmp_path):
    with pytest.raises(ValueError, match="Standalone roots"):
        terrain_pipeline.run_terrain_pipeline(
            replace(config(), plate_algorithm="cortial2019"), tmp_path, root_only=True
        )


def test_uncached_root_ignores_simulation_phase_and_order(tmp_path, monkeypatch):
    monkeypatch.setattr(material_grid, "WORK_FACE_SIZE", 12)
    monkeypatch.setattr(terrain_truth, "native_face_pixels", lambda width, height: 80)
    settings = config()
    first, second = tmp_path / "first", tmp_path / "second"
    original = terrain_pipeline.run_terrain_pipeline(settings, first)
    jitter = cvt_mesh.jitter_points

    def rotated(points, sigma, rng):
        shifted = jitter(points, sigma, rng)[::-1].copy()
        shifted[:, (0, 2)] = shifted[:, (2, 0)] * [-1, 1]
        return shifted

    monkeypatch.setattr(cvt_mesh, "jitter_points", rotated)
    changed = terrain_pipeline.run_terrain_pipeline(settings, second)
    assert not np.allclose(original.mesh.cell_xyz, changed.mesh.cell_xyz)
    for filename in ("truth.cube.npy", "truth.tif"):
        assert (first / "terrain" / filename).read_bytes() == (
            second / "terrain" / filename
        ).read_bytes()
    for filename in ("terrain_sources.npz", "tectonics.npz"):
        with (
            np.load(first / "geology" / filename) as baseline,
            np.load(second / "geology" / filename) as candidate,
        ):
            assert set(baseline.files) == set(candidate.files)
            for key in set(baseline.files) - {"cell_plate", "cell_source", "cell_reworked"}:
                np.testing.assert_array_equal(baseline[key], candidate[key], err_msg=key)
