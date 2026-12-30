"""Tests for the CVT terrain generation pipeline."""

from __future__ import annotations

import math

import numpy as np
import pytest

from dreamulator.map import noise_kernels, plate_generator
from dreamulator.map.cvt_mesh import (
    fibonacci_sphere,
    generate_cvt_mesh,
    jitter_points,
    lloyd_relaxation,
)
from dreamulator.map.noise_kernels import fbm_on_points
from dreamulator.map.pipeline_types import (
    TerrainPipelineConfig,
    lonlat_to_xyz,
    smooth_step,
    xyz_to_lonlat,
)
from dreamulator.map.plate_generator import (
    generate_plates,
    select_plate_seeds,
)


def test_terrain_yaml_loads_browser_scientific_notation(tmp_path):
    path = tmp_path / "terrain_config.yaml"
    path.write_text("plates:\n  plate_min_area: 2e-5\n", encoding="utf-8")

    assert TerrainPipelineConfig.from_yaml(path).plate_min_area == 2e-5


def test_seeded_perlin_noise_keeps_the_lattice_and_gradients():
    xyz = np.array(
        [
            [-4.0, 0.0, 3.0],
            [-2.75, -0.625, -5.5],
            [0.125, 2.75, 0.6],
            [255.75, -0.6, 511.3],
            [-511.1, 256.3, -255.3],
        ]
    )
    expected = [
        float.fromhex(value)
        for value in (
            "-0x1.74333affb91bcp-6",
            "0x1.166799a715ed1p-6",
            "0x1.57009c41d87c6p-3",
            "-0x1.ef4c9979a36cdp-6",
            "0x1.652e15ca23990p-3",
        )
    ]
    actual = fbm_on_points(
        *xyz.T, 271, octaves=3, lacunarity=2.1, persistence=0.55, base_freq=1.125
    )
    np.testing.assert_array_equal(actual, expected)


def test_compiled_perlin_matches_batched_numpy_on_strided_points(monkeypatch):
    points = np.random.default_rng(38).normal(size=(32769, 3))
    points[:2] = [[-(2**32) - 0.25, 256, 3], [0, -1, 2**33 + 0.125]]
    args = (*points[::-1].T, 2**32 + 17, 4, 2.1, 0.55, 1.125)
    compiled = fbm_on_points(*args)
    for name in ("_fbm", "_perlin3", "_grad", "_fade", "_lerp"):
        monkeypatch.setattr(noise_kernels, name, getattr(noise_kernels, name).py_func)
    monkeypatch.setattr(noise_kernels, "_BATCH_SIZE", 32768)
    np.testing.assert_array_equal(fbm_on_points(*args), compiled)


def test_perlin_requires_matching_coordinates():
    with pytest.raises(ValueError, match="matching vectors"):
        fbm_on_points(np.zeros(2), np.zeros(1), np.zeros(2), 12, 3)


# ---------------------------------------------------------------------------
# Coordinate utilities
# ---------------------------------------------------------------------------


class TestCoordinateConversion:
    def test_lonlat_to_xyz_origin(self):
        """(0°, 0°) should map to (1, 0, 0)."""
        x, y, z = lonlat_to_xyz(0.0, 0.0)
        assert abs(x - 1.0) < 1e-10
        assert abs(y) < 1e-10
        assert abs(z) < 1e-10

    def test_lonlat_to_xyz_north_pole(self):
        """(any, 90°) should map to (0, 1, 0)."""
        x, y, z = lonlat_to_xyz(42.0, 90.0)
        assert abs(x) < 1e-10
        assert abs(y - 1.0) < 1e-10
        assert abs(z) < 1e-10

    def test_xyz_roundtrip(self):
        """lonlat → xyz → lonlat should be identity."""
        for lon in [-180, -90, 0, 45, 90, 135, 180]:
            for lat in [-90, -45, 0, 30, 60, 90]:
                x, y, z = lonlat_to_xyz(float(lon), float(lat))
                lon2, lat2 = xyz_to_lonlat(x, y, z)
                assert abs(lon2 - lon) < 0.01, f"lon mismatch at ({lon}, {lat})"
                assert abs(lat2 - lat) < 0.01, f"lat mismatch at ({lon}, {lat})"

    def test_smooth_step(self):
        """smooth_step should be 0 at edge0 and 1 at edge1."""
        assert abs(smooth_step(np.array([0.0]))[0]) < 1e-10
        assert abs(smooth_step(np.array([1.0]))[0] - 1.0) < 1e-10
        assert abs(smooth_step(np.array([0.5]))[0] - 0.5) < 1e-10


# ---------------------------------------------------------------------------
# CVT mesh generation
# ---------------------------------------------------------------------------


class TestFibonacciSphere:
    def test_correct_count(self):
        """Should generate exactly N points."""
        for n in [10, 100, 1000]:
            pts = fibonacci_sphere(n)
            assert pts.shape == (n, 3)

    def test_unit_sphere(self):
        """All points should be on the unit sphere."""
        pts = fibonacci_sphere(500)
        norms = np.linalg.norm(pts, axis=1)
        np.testing.assert_allclose(norms, 1.0, atol=1e-10)

    def test_uniformity(self):
        """Points should be approximately uniformly distributed."""
        pts = fibonacci_sphere(1000)
        # Check that y-coordinates span [-1, 1] evenly
        y_sorted = np.sort(pts[:, 1])
        expected = np.linspace(-1, 1, 1000)
        # Max deviation should be small
        max_dev = np.max(np.abs(y_sorted - expected))
        assert max_dev < 0.05, f"y-distribution max deviation: {max_dev}"


class TestJitter:
    def test_no_jitter(self):
        """sigma=0 should return unchanged points."""
        pts = fibonacci_sphere(100)
        rng = np.random.default_rng(42)
        jittered = jitter_points(pts, 0.0, rng)
        np.testing.assert_array_equal(pts, jittered)

    def test_stays_on_sphere(self):
        """Jittered points should remain on unit sphere."""
        pts = fibonacci_sphere(100)
        rng = np.random.default_rng(42)
        jittered = jitter_points(pts, 0.5, rng)
        norms = np.linalg.norm(jittered, axis=1)
        np.testing.assert_allclose(norms, 1.0, atol=1e-10)


class TestLloydRelaxation:
    def test_stays_on_sphere(self):
        """Relaxed points should remain on unit sphere."""
        pts = fibonacci_sphere(100)
        relaxed = lloyd_relaxation(pts, 2)
        norms = np.linalg.norm(relaxed, axis=1)
        np.testing.assert_allclose(norms, 1.0, atol=1e-10)

    def test_converges(self):
        """Multiple iterations should converge (points change less)."""
        pts = fibonacci_sphere(100)
        rng = np.random.default_rng(42)
        pts = jitter_points(pts, 0.5, rng)

        relaxed_1 = lloyd_relaxation(pts, 1)
        relaxed_5 = lloyd_relaxation(pts, 5)

        # After 5 iterations, points should be more uniform
        # (measured by variance of nearest-neighbor distances)
        from scipy.spatial import SphericalVoronoi

        sv_1 = SphericalVoronoi(relaxed_1, radius=1.0, center=np.zeros(3))
        sv_5 = SphericalVoronoi(relaxed_5, radius=1.0, center=np.zeros(3))

        # Area variance should decrease with more relaxation
        def area_variance(sv):
            areas = []
            for region in sv.regions:
                if region and -1 not in region:
                    verts = sv.vertices[region]
                    # Solid angle approximation
                    centroid = verts.mean(axis=0)
                    centroid /= np.linalg.norm(centroid)
                    dists = [np.linalg.norm(v - centroid) for v in verts]
                    areas.append(np.mean(dists))
            return np.var(areas)

        var_1 = area_variance(sv_1)
        var_5 = area_variance(sv_5)
        assert var_5 <= var_1, f"Relaxation didn't improve uniformity: {var_5} > {var_1}"


class TestGenerateCvtMesh:
    def test_basic_generation(self):
        """Full mesh generation should work."""
        cfg = TerrainPipelineConfig(num_nodes=200, seed=42, lloyd_iterations=2)
        mesh = generate_cvt_mesh(cfg)

        assert mesh.num_cells == 200
        assert len(mesh.cells) == 200
        assert len(mesh.vertices) > 0
        assert len(mesh.regions) == 200
        assert len(mesh.adjacency) == 200

    def test_euler_formula(self):
        """V - E + F = 2 for a sphere (Euler characteristic)."""
        cfg = TerrainPipelineConfig(num_nodes=500, seed=42, lloyd_iterations=2)
        mesh = generate_cvt_mesh(cfg)

        V = len(mesh.vertices)
        F = mesh.num_cells  # faces = cells
        E = sum(len(v) for v in mesh.adjacency.values()) // 2  # edges from adjacency

        euler = V - E + F
        assert euler == 2, f"Euler characteristic: V={V} - E={E} + F={F} = {euler} (expected 2)"

    def test_area_conservation(self):
        """Total cell area should equal sphere surface area."""
        cfg = TerrainPipelineConfig(num_nodes=500, seed=42, lloyd_iterations=2)
        mesh = generate_cvt_mesh(cfg)

        total_area = sum(c.area_km2 for c in mesh.cells)
        expected = 4 * math.pi * cfg.radius_km**2
        error_pct = abs(total_area - expected) / expected * 100
        assert error_pct < 1.0, f"Area error: {error_pct:.2f}%"

    def test_deterministic(self):
        """Same seed should produce same output."""
        cfg = TerrainPipelineConfig(num_nodes=100, seed=42, lloyd_iterations=2)
        mesh1 = generate_cvt_mesh(cfg)
        mesh2 = generate_cvt_mesh(cfg)

        for c1, c2 in zip(mesh1.cells, mesh2.cells, strict=True):
            assert c1.lon == c2.lon
            assert c1.lat == c2.lat
            assert c1.x == c2.x


# ---------------------------------------------------------------------------
# Plate generation
# ---------------------------------------------------------------------------


class TestPlateGeneration:
    @pytest.fixture
    def small_mesh(self):
        cfg = TerrainPipelineConfig(num_nodes=200, seed=42, lloyd_iterations=2)
        return generate_cvt_mesh(cfg)

    def test_seed_selection(self, small_mesh):
        """Should select the requested number of seeds."""
        rng = np.random.default_rng(42)
        seeds = select_plate_seeds(small_mesh, 8, rng)
        assert len(seeds) == 8
        assert len(set(seeds)) == 8  # all unique

    def test_boundary_seats_preserve_scores_and_ties(self, small_mesh, monkeypatch):
        small_mesh.cell_xyz[[0, 2, 4, 6]] = [(1, 0, 0), (0, 1, 0), (0, -1, 0), (-1, 0, 0)]
        path = [6, 7, 4, 5, 2, 3, 0, 1]
        owners = {i: "major" if i % 2 == 0 else "minor" for i in path}
        major = {"major"}
        monkeypatch.setattr(
            plate_generator, "_pair_boundary_segments", lambda *_: [(("major", "minor"), path)]
        )
        monkeypatch.setattr(plate_generator, "_segment_path", lambda _, cells: cells)

        seats = plate_generator._major_boundary_seats(small_mesh, owners, major, 4, 1, 6371)

        # The third pick ties only when its score still includes the first seat.
        assert [seat[3] for seat in seats] == [0, 2, 4, 6]

    @pytest.mark.parametrize(("seed", "accepted"), [(0, True), (12, False)])
    def test_band_carve_preserves_donor_connectivity_and_counts(self, small_mesh, seed, accepted):
        donor_size = 24
        target_cells = 6
        owners = {i: "donor" if i < donor_size else "other" for i in range(small_mesh.num_cells)}
        for i in range(donor_size):
            small_mesh.cells[i].neighbors = [j for j in (i - 1, i + 1) if 0 <= j < donor_size]
        carving = plate_generator._PlateCarving(small_mesh, owners)
        before = owners.copy()

        carved = plate_generator._carve_band_at(
            small_mesh,
            carving,
            "new",
            target_cells,
            ("donor", "other"),
            [seed],
            [seed],
            seed,
            donor_hint="donor",
        )

        assert carved is accepted
        for label in ("donor", "other", "new"):
            assert carving.size(label) == sum(owner == label for owner in owners.values())
        if accepted:
            assert [i for i in range(donor_size) if owners[i] == "new"] == list(range(target_cells))
        else:
            assert owners == before

    def test_donor_connectivity_requires_reachability_from_lowest_id(self, small_mesh):
        owners = {0: "donor", 1: "donor", 2: "donor"}
        small_mesh.cells[0].neighbors = [2]
        small_mesh.cells[1].neighbors = [0]
        small_mesh.cells[2].neighbors = [1]
        carving = plate_generator._PlateCarving(small_mesh, owners)

        assert carving.keeps_donor_connected("donor", set())
        assert not carving.keeps_donor_connected("donor", {2})

    def test_generate_plates(self, small_mesh):
        """Full plate generation should work."""
        cfg = TerrainPipelineConfig(num_nodes=200, seed=42, num_plates=8)
        plates, cell_plate_map = generate_plates(small_mesh, cfg)

        assert len(plates) == 8
        assert len(cell_plate_map) == 200

        # Every cell should be assigned, to one of the 8 generated plates
        # (completeness of the Voronoi partition that replaced flood fill)
        assert set(cell_plate_map) == set(range(200))
        assert len(set(cell_plate_map.values())) == 8

        # All cells should have a plate_id
        for cell in small_mesh.cells:
            assert cell.plate_id is not None

        # All plates should have Euler poles
        for plate in plates:
            assert plate.euler_pole is not None
            norm = math.sqrt(plate.euler_pole.x**2 + plate.euler_pole.y**2 + plate.euler_pole.z**2)
            assert abs(norm - 1.0) < 0.01, f"Euler pole not unit vector: norm={norm}"

    @pytest.mark.parametrize("coherent", [True, False])
    def test_mean_plate_speed_matches_input(self, small_mesh, coherent):
        """Rotation rates are normalised to the authored mean surface speed."""
        from dreamulator.map.plate_generator import mean_surface_speed_cm_yr

        cfg = TerrainPipelineConfig(
            num_nodes=200,
            seed=42,
            num_plates=8,
            plate_speed_mean_cm_yr=12.5,
            coherent_motion=coherent,
        )
        plates, _ = generate_plates(small_mesh, cfg)
        assert mean_surface_speed_cm_yr(small_mesh, plates, cfg.radius_km) == pytest.approx(12.5)

    def test_refresh_reapplies_continental_slowdown(self, small_mesh):
        """A plate that becomes continental slows by the continental factor."""
        from dreamulator.map.plate_generator import continental_slowdown, mean_surface_speed_cm_yr
        from dreamulator.map.tectonic_simulator import _refresh_plate_speeds

        cfg = TerrainPipelineConfig(num_nodes=200, seed=42, num_plates=8)
        plates, _ = generate_plates(small_mesh, cfg)
        for cell in small_mesh.cells:
            cell.crust_type = "oceanic"
        applied = {p.id: continental_slowdown(small_mesh, p.cell_ids, cfg) for p in plates}
        ratio_before = plates[0].euler_pole.omega_rad_yr / plates[1].euler_pole.omega_rad_yr
        for cid in plates[0].cell_ids:
            small_mesh.cells[cid].crust_type = "continental"
        _refresh_plate_speeds(small_mesh, plates, cfg, applied)
        ratio_after = plates[0].euler_pole.omega_rad_yr / plates[1].euler_pole.omega_rad_yr
        assert ratio_after == pytest.approx(ratio_before * cfg.continental_plate_speed_factor)
        assert applied[plates[0].id] == pytest.approx(cfg.continental_plate_speed_factor)
        assert mean_surface_speed_cm_yr(small_mesh, plates, cfg.radius_km) == pytest.approx(
            cfg.plate_speed_mean_cm_yr
        )


# ---------------------------------------------------------------------------
# Full pipeline integration
# ---------------------------------------------------------------------------


class TestTerrainPipeline:
    def test_full_pipeline(self):
        """End-to-end pipeline should produce valid output."""
        from dreamulator.map.terrain_pipeline import run_terrain_pipeline

        cfg = TerrainPipelineConfig(
            num_nodes=300,
            seed=42,
            lloyd_iterations=2,
            num_plates=6,
            export_width=128,
            export_height=64,
        )

        result = run_terrain_pipeline(cfg)

        # Mesh
        assert result.mesh is not None
        assert result.mesh.num_cells == 300

        # Plates
        assert len(result.plates) == 6

        # Boundaries
        assert len(result.boundary_cell_ids) > 0

        # Elevation grid
        assert result.elevation_grid is not None
        assert result.elevation_grid.shape == (64, 128)

        # Elevation range should be reasonable
        assert result.elevation_grid.min() < 0  # has ocean
        assert result.elevation_grid.max() > 0  # has land

        # Stages
        assert "mesh" in result.stages_completed
        assert "plates" in result.stages_completed
        assert "tectonics" in result.stages_completed
        assert "terrain" in result.stages_completed
        assert "climate" not in result.stages_completed
        assert all(cell.temperature_C is None for cell in result.mesh.cells)
        assert "export" in result.stages_completed
        assert "rivers" not in result.stages_completed  # drainage lives on the canvas chain

    def test_partial_stages(self):
        """Should be able to run only specific stages."""
        from dreamulator.map.terrain_pipeline import run_terrain_pipeline

        cfg = TerrainPipelineConfig(num_nodes=100, seed=42, lloyd_iterations=1)

        # Only mesh
        result = run_terrain_pipeline(cfg, stages=["mesh"])
        assert result.mesh is not None
        assert result.stages_completed == ["mesh"]
        assert result.plates == []

    def test_retired_terrain_climate_stage_directs_to_climate_build(self):
        from dreamulator.map.terrain_pipeline import run_terrain_pipeline

        config = TerrainPipelineConfig(num_nodes=100, seed=42, lloyd_iterations=1)
        with pytest.raises(ValueError, match="dreamulator build WORLD --only climate"):
            run_terrain_pipeline(config, stages=["mesh", "climate"])

    def test_stage_contract_uses_single_ordered_stage_list(self):
        from dreamulator.map.terrain_pipeline import (
            TERRAIN_STAGES,
            VALID_STAGES,
            resolve_terrain_stages,
        )

        assert TERRAIN_STAGES == (
            "mesh",
            "plates",
            "tectonics",
            "boundaries",
            "terrain",
            "ice",
            "export",
        )
        assert frozenset(TERRAIN_STAGES) == VALID_STAGES
        assert resolve_terrain_stages(None) == list(TERRAIN_STAGES)
        assert resolve_terrain_stages(["export", "mesh", "terrain"]) == [
            "mesh",
            "terrain",
            "export",
        ]
        assert resolve_terrain_stages([]) == []
        with pytest.raises(ValueError, match="Valid stages"):
            resolve_terrain_stages(["mesh", "unknown"])

    def test_determinism(self):
        """Same config should produce identical results."""
        from dreamulator.map.terrain_pipeline import run_terrain_pipeline

        cfg = TerrainPipelineConfig(
            num_nodes=100,
            seed=99,
            lloyd_iterations=1,
            num_plates=4,
            export_width=64,
            export_height=32,
        )

        r1 = run_terrain_pipeline(cfg)
        r2 = run_terrain_pipeline(cfg)

        np.testing.assert_array_equal(r1.elevation_grid, r2.elevation_grid)


def test_final_land_fraction_meets_target() -> None:
    """Post-processing after the sea-level solve (forearc wedge, shelf) must not leave the
    land fraction off target: the final trim re-solves on the final surface (debt 47)."""
    import numpy as np

    from dreamulator.map.pipeline_types import TerrainPipelineConfig
    from dreamulator.map.terrain_pipeline import run_terrain_pipeline

    cfg = TerrainPipelineConfig(
        num_nodes=3000, lloyd_iterations=1, num_plates=8, seed=11, target_land_fraction=0.3
    )
    res = run_terrain_pipeline(
        cfg, stages=["mesh", "plates", "tectonics", "boundaries", "terrain"], cache=None
    )
    z = np.array([c.elevation for c in res.mesh.cells])
    area = np.array([c.area_km2 for c in res.mesh.cells])
    land = float(area[z > cfg.sea_level_offset_m].sum() / area.sum())
    assert abs(land - 0.3) < 0.01
