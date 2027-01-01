"""Identity, column exchange and boundary ownership for native simulation grids."""

import base64
import gzip
import json
from pathlib import Path

import numpy as np
import pytest

from dreamulator.map import cube_grid as cube
from dreamulator.map.cube_display import encode_cube, padded_face
from dreamulator.map.export import (
    decode_mesh_bytes,
    export_cell_index_grid,
    load_cvt_mesh_model,
    load_surface_grid,
    save_surface_grid,
)
from dreamulator.map.material_grid import material_grid
from dreamulator.map.mesh_columns import column_surface, pack_mesh
from dreamulator.map.models import CubeSurfaceGrid, MapMetadata, TerrainProduct
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.truth_sampling import truth_mesh_sha256


def grid(size=8, radius=6300.0):
    return material_grid(TerrainPipelineConfig(radius_km=radius, seed=42), size)


def test_climate_fraction_preserves_real_slivers_and_resolves_shared_boundaries():
    from dreamulator.map.cube_grid import area_fraction

    cuts = np.array([0.25, 0.5, 0.75])
    for sign in [-1, 1]:
        near = cuts + sign * np.finfo(float).eps
        np.testing.assert_array_equal(area_fraction(near, np.ones(3)), cuts)
        distinct = cuts + sign * 1e-12
        np.testing.assert_array_equal(area_fraction(distinct, np.ones(3)), distinct)
    slivers = np.array([1e-16, 1 - 1e-16])
    np.testing.assert_array_equal(area_fraction(slivers, np.ones(2)), slivers)


def test_nearest_shore_ties_use_lowest_land_id_across_all_candidates():
    from dreamulator.map.material_grid import _nearest_shore

    shore = np.array([[1.0, 0, 0], [0, 1.0, 0], [-1.0, 0, 0], [0, -1.0, 0]])
    land = np.array([18, 30, 7, 42])
    points = np.array([[1e-16, 0, 1], [1e-9, 0, 1]])
    for order in (np.arange(4), np.array([2, 3, 1, 0])):
        distances, source = _nearest_shore(shore[order], land[order], points)
        np.testing.assert_array_equal(source, [7, 18])
        np.testing.assert_allclose(distances, np.linalg.norm(points - shore[[2, 0]], axis=1))
    _, source = _nearest_shore(shore[:1], land[:1], points)
    np.testing.assert_array_equal(source, [18, 18])


def test_shared_browser_exchange():
    sample = json.loads(Path(__file__).with_name("cube_exchange.json").read_bytes())
    assert sample["geometry_sha256"] == cube.GEOMETRY_DIGEST
    simulation = sample["grid"]
    with pytest.raises(ValueError, match="provenance"):
        MapMetadata(planet_id="p", pipeline_version="3.0-eac", simulation_grid=simulation)
    for product in sample["products"]:
        metadata = MapMetadata.model_validate(
            {"planet_id": "p", "simulation_grid": simulation, "terrain_product": product}
        )
        assert metadata.model_dump()["terrain_product"] == product
        assert metadata.voronoi_num_cells == simulation["num_cells"]
    for product in sample["invalid_products"]:
        with pytest.raises(ValueError):
            TerrainProduct.model_validate(product)
    for lon, lat, address in sample["lon_lat_cell"]:
        theta, phi = np.radians([lon, lat])
        point = np.array([np.cos(theta) * np.cos(phi), np.sin(theta) * np.cos(phi), np.sin(phi)])
        assert cube.cell_index(point, simulation["face_size"]) == address
    packet = sample["packet"]
    size = packet["size"]
    codes = np.arange(6 * size**2, dtype="<u2").reshape(6, size, size) * packet["step"]
    assert padded_face(codes, 0).ravel().tolist() == packet["first_padded_face"]
    expected = gzip.decompress(base64.b64decode(packet["gzip"]))
    assert gzip.decompress(encode_cube(codes, size)) == expected


@pytest.mark.parametrize("size", [8, 160, 192])
def test_shared_edges_and_corners(size):
    for face in range(6):
        values = np.arange(size + 1) / size
        for edge in (0, 1):
            for x, y in ((edge, values), (values, edge)):
                v = cube.direction(face, x, y)
                lowest = np.argmax(v @ cube.FRAMES[:, 0].T, axis=-1)
                assert np.array_equal(cube.cell_index(v, size) // size**2, lowest)
    v = cube.direction(0, np.arange(1, size) / size, 0.5)
    assert np.array_equal(cube.cell_index(v, size) % size, np.arange(1, size))
    v = cube.direction(0, 0.5 + np.array([-1e-9, 0, 1e-9]), 0.5)
    assert (cube.cell_index(v, size) % size).tolist() == [size // 2 - 1, size // 2, size // 2]


def test_surface_archive_roundtrip(tmp_path):
    mesh = grid()
    mesh.cells.column("elevation")[:] = np.arange(mesh.num_cells)
    mesh.cells.column("domesticable_tags")[3] = ["grain"]
    mesh.cells.column("temperature_C")[1] = 13.5
    path = tmp_path / "cube.msgpack.gz"
    save_surface_grid(path, mesh)
    raw = decode_mesh_bytes(path.read_bytes())
    assert raw["grid"]["id"] == mesh.grid_id
    assert "lloyd_iterations" not in raw
    result = load_surface_grid(path)
    assert isinstance(result, CubeSurfaceGrid)
    assert result.grid_id == mesh.grid_id
    assert result.cells[3].domesticable_tags == ["grain"]
    assert result.cells[1].temperature_C == 13.5
    assert load_surface_grid(path, reset_dynamic=True).cells[1].temperature_C is None
    assert result.adjacency["3"] == mesh.cells[3].neighbors
    assert np.array_equal(mesh.cell_xyz, result.cell_xyz)
    assert pack_mesh(result) == pack_mesh(mesh)
    assert truth_mesh_sha256(result, source="a") == truth_mesh_sha256(mesh, source="a")
    assert truth_mesh_sha256(result, source="b") != truth_mesh_sha256(mesh, source="a")
    assert truth_mesh_sha256(grid()) != truth_mesh_sha256(grid(radius=5000))
    with pytest.raises(ValueError, match="load_surface_grid"):
        load_cvt_mesh_model(path)


def test_reject_inconsistent_header_and_row_order():
    mesh = grid()
    payload = pack_mesh(mesh)
    assert not mesh.cells.has_column("domesticable_tags")
    assert column_surface(payload).cells[0].domesticable_tags == []
    for field, value in (("face_size", 9), ("id", "unknown"), ("radius_km", 5000), ("frames", [])):
        with pytest.raises(ValueError):
            column_surface({**payload, "grid": {**payload["grid"], field: value}})
    payload["columns"]["id"]["data"] = np.zeros(payload["num_cells"], dtype="<i4").tobytes()
    with pytest.raises(ValueError, match="row order"):
        column_surface(payload)


def test_export_uses_containing_face_at_seams():
    ids = export_cell_index_grid(grid(), 8, 3)
    assert (ids // 64).tolist() == [[4] * 8, [2, 2, 3, 0, 0, 0, 1, 1], [5] * 8]
    assert ids[1, 4] == 36


@pytest.mark.parametrize("size", [2, 3, 8])
def test_native_aggregation_conserves_spherical_moments(size):
    from dreamulator.map.truth_sampling import cube_area_mean, sample_cube_to_grid

    n = 8
    codes = np.arange(6 * n * n, dtype=np.uint16).reshape(6, n, n)
    z = codes.astype(float) * 2 - 199
    meta = {"encoding": {"offset_m": -199, "scale_m": 2}, "sea_level_m": 1}
    stats = sample_cube_to_grid(codes, meta, size)
    w = cube.solid_angle(*np.indices((n, n)), n)
    target = cube.solid_angle(*np.indices((size, size)), size)
    np.testing.assert_allclose(stats.weight, np.tile(target.ravel(), 6), atol=1e-13)
    np.testing.assert_allclose(stats.elevation, cube_area_mean(z, size).ravel())
    for before, after in (
        (z, stats.elevation),
        (z * z, stats.elevation**2 + stats.relief_std**2),
        (z <= 1, stats.water_fraction),
    ):
        expected = (before * w).sum(axis=(1, 2))
        actual = (after * stats.weight).reshape(6, -1).sum(axis=1)
        np.testing.assert_allclose(actual, expected, atol=1e-10)
    assert stats.peak.max() == z.max()
    if size == 3:
        # The last overlapping pixel of the first cell also contributes to the next cell.
        assert stats.peak[0] == z[0, 2, 2]


@pytest.mark.parametrize("height,split", [(9, 4), (14, 2)])
@pytest.mark.parametrize("shift", [False, True])
def test_non_aligned_heightmap_preserves_pixel_support(height, split, shift):
    from dreamulator.map.cube_remap import transfer
    from dreamulator.map.terrain_truth import TruthRaster

    def source(z):
        return TruthRaster(
            z,
            {"width": z.shape[1], "height": z.shape[0], "encoding": {"scale_m": 1, "offset_m": 0}},
        )

    values = np.random.default_rng(17).normal(size=(height, 2 * height))
    expanded = np.repeat(np.repeat(values, split, axis=0), split, axis=1)
    if shift:
        expanded = np.roll(expanded, -(split // 2), axis=1)
    actual = transfer(source(values), 12, half_shift=shift)
    expected = transfer(source(expanded), 12)
    for a, b in zip(actual[:5], expected[:5], strict=True):
        np.testing.assert_allclose(a, b, atol=1e-10)


@pytest.mark.parametrize("size", [160, 192])
def test_climate_overlap_area_and_geographic_orientation(size):
    from dreamulator.map.cube_remap import geographic_overlaps

    operator = geographic_overlaps(size, 180)
    omega = np.repeat(-np.diff(np.sin(np.linspace(np.pi / 2, -np.pi / 2, 181))), 360) * np.pi / 180
    target = np.tile(cube.solid_angle(*np.indices((size, size)), size).ravel(), 6)
    np.testing.assert_allclose(operator.sum(axis=1).A1, target, rtol=1e-9, atol=0)
    np.testing.assert_allclose(operator.sum(axis=0).A1, omega, rtol=1e-9, atol=0)
    # Cell-centre unit vectors form a continuous tracer through all seams, poles and dateline.
    lat, lon = np.radians(np.indices((180, 360)).reshape(2, -1) + 0.5)
    xyz = np.column_stack((-np.sin(lat) * np.cos(lon), -np.sin(lat) * np.sin(lon), np.cos(lat)))
    projected = (operator @ xyz) / target[:, None]
    cols = (np.arange(size) + 0.5) / size
    expected = np.stack([cube.direction(face, cols, cols[:, None]) for face in range(6)]).reshape(
        -1, 3
    )
    assert np.max(np.linalg.norm(projected - expected, axis=1)) < np.radians(1)
    assert np.all(operator.data > 0)


def test_native_fast_climate_months_and_export(tmp_path, monkeypatch):
    from dreamulator.map import fast_climate
    from dreamulator.map.export import export_climate_layers, load_climate_monthly
    from dreamulator.map.grid_columns import set_cell_column

    def forbidden(*args, **kwargs):
        pytest.fail("Native grids may not read geographic PNGs or sample nearest sites")

    monkeypatch.setattr(fast_climate, "build_export_tree", forbidden)
    monkeypatch.setattr("dreamulator.map.elevation_input.sample_legacy_land_elevation", forbidden)
    mesh = grid()
    config = TerrainPipelineConfig(radius_km=mesh.radius_km, seed=42)
    set_cell_column(mesh.cells, "elevation", np.where(mesh.cell_lat > 0, 100.0, -100.0))
    set_cell_column(mesh.cells, "water_class", np.where(mesh.cell_lat > 0, "land", "ocean"))

    def solver(surface, forcing):
        n = 360 * 180
        np.testing.assert_allclose(surface[0, : n // 2], 1.0, atol=1e-10)
        np.testing.assert_allclose(surface[0, n // 2 :], 0.0, atol=1e-10)
        fields = np.zeros((7, 12, n), dtype=np.float32)
        fields[0] = 15
        fields[1] = np.arange(1, 13)[:, None]
        fields[2] = 1013.0
        return np.r_[fields.flatten(), np.zeros(n, dtype=np.float32)], {
            "seconds": 1,
            "orogenEquinoxMonth": 1.5,
            "rainMonthSeconds": 365.25 * 86400 / 12,
        }

    fast_climate.solve_fast_climate(mesh, config, None, 42, solver, mesh_path=tmp_path / "unused")
    out = tmp_path / "climate"
    out.mkdir()
    export_climate_layers(mesh, out, config, diagnostic_pngs=False)
    t, p = load_climate_monthly(tmp_path, grid=mesh)
    np.testing.assert_allclose(t, 15.0, atol=1e-5)
    np.testing.assert_allclose(
        p, np.broadcast_to([2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5, 9.5, 10.5, 11.5, 6.5, 1.5], p.shape)
    )
    mesh.cells.column("elevation")[0] += 1
    with pytest.raises(ValueError, match="simulation grid"):
        load_climate_monthly(tmp_path, grid=mesh)
