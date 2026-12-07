"""Integration tests for climate simulation on a small CVT mesh.

Verifies end-to-end pipeline: CVT mesh → temperature → precipitation → Köppen.
Uses a small synthetic mesh (100 cells) for fast execution.
"""

import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest

from dreamulator.engine.climate_physics import _PICKUP_GATE_F_MIN
from dreamulator.map.models import CVTMesh, VoronoiCell
from dreamulator.map.pipeline_types import TerrainPipelineConfig


def _build_test_mesh(
    num_bands: int = 10,
    cells_per_band: int = 10,
) -> CVTMesh:
    """Build a small synthetic CVT mesh with realistic latitude/longitude layout.

    Cells are arranged in latitude bands (like a simplified Fibonacci sphere).
    Elevation is set to produce a simple Earth-like continent pattern:
      - Low latitudes: more land (tropical)
      - Mid latitudes: mixed
      - High latitudes: mostly ocean with a polar continent at ~-80°

    Returns:
        CVTMesh with elevation and adjacency set.
    """
    import math

    n = num_bands * cells_per_band
    cells: list[VoronoiCell] = []
    adjacency: dict[str, list[int]] = {}

    for band in range(num_bands):
        # Latitude: from +80° (north) to -80° (south)
        lat = 80.0 - band * 160.0 / (num_bands - 1) if num_bands > 1 else 0.0
        lat_rad = math.radians(lat)

        for j in range(cells_per_band):
            idx = band * cells_per_band + j
            lon = j * 360.0 / cells_per_band - 180.0
            lon_rad = math.radians(lon)

            # 3D coordinates on unit sphere
            cos_lat = math.cos(lat_rad)
            x = cos_lat * math.cos(lon_rad)
            y = math.sin(lat_rad)
            z = cos_lat * math.sin(lon_rad)

            # Simple continent pattern: land near equator and mid-latitudes
            abs_lat = abs(lat)
            if abs_lat < 20.0 and -80 < lon < 30:
                # Tropical continent (Africa-like)
                base_elev = 400.0
                crust = "continental"
            elif 30.0 < abs_lat < 55.0 and 0 < lon < 120:
                # Mid-latitude continent (Eurasia-like)
                base_elev = 300.0
                crust = "continental"
            elif abs_lat > 70.0 and -60 < lon < 60:
                # Polar continent (Antarctica-like)
                base_elev = 2000.0
                crust = "continental"
            elif abs_lat < 30.0 and -160 < lon < -100:
                # Island chain
                base_elev = 50.0
                crust = "continental"
            else:
                # Ocean
                base_elev = -3000.0
                crust = "oceanic"

            # Add some noise
            base_elev += (hash((band, j)) % 500) - 250

            # Neighbours in adjacent bands and same band
            neighbors: list[int] = []
            # Same band: east and west
            neighbors.append(band * cells_per_band + (j + 1) % cells_per_band)
            neighbors.append(band * cells_per_band + (j - 1) % cells_per_band)
            # North and south bands (if they exist)
            if band > 0:
                neighbors.append((band - 1) * cells_per_band + j)
            if band < num_bands - 1:
                neighbors.append((band + 1) * cells_per_band + j)

            cell = VoronoiCell(
                id=idx,
                lon=lon,
                lat=lat,
                x=x,
                y=y,
                z=z,
                area_km2=510_000_000 / n,  # ~Earth surface area / n
                elevation=base_elev,
                crust_type=crust,
                neighbors=neighbors,
                plate_id=f"plate_{band % 3}",
            )
            cells.append(cell)
            adjacency[str(idx)] = neighbors

    return CVTMesh(
        seed=42,
        num_cells=n,
        cells=cells,
        adjacency=adjacency,
    )


def test_upwind_distance_traces_west_ocean_for_westerly_wind() -> None:
    """A physical westerly wind traces a land cell's upwind ocean to its WEST.

    Regression test for the 4.1-B wind sign convention: since the tech-debt-24
    root unification (2026-09-13) ``hadley_cell_wind`` composes on the
    physical east basis (``east_north_basis``, = direction of increasing
    longitude); ``_upwind_distance_to_coast`` consumes it directly — a
    mirrored feed would trace to the downwind ocean instead.
    """
    from dreamulator.map.climate_simulator import _upwind_distance_to_coast
    from dreamulator.map.ocean_circulation import east_north_basis

    # A single latitude band at the equator, 8 cells spanning 360° lon.
    mesh = _build_test_mesh(num_bands=1, cells_per_band=8)
    n = mesh.num_cells
    nodes_xyz = np.array([[c.x, c.y, c.z] for c in mesh.cells], dtype=np.float64)
    east, _ = east_north_basis(nodes_xyz)

    # Land only at lon ≈ 0°; ocean everywhere else on the band.
    is_land = np.array([abs(c.lon) < 1.0 for c in mesh.cells], dtype=bool)
    # Physical westerly wind: blow toward increasing longitude (east).
    wind = east * 5.0

    dist, src = _upwind_distance_to_coast(mesh.cells, n, is_land, wind, nodes_xyz, radius_km=6371.0)
    land_i = int(np.flatnonzero(is_land)[0])
    assert src[land_i] >= 0 and np.isfinite(dist[land_i])
    # The source is the ocean to the west (lon < 0), not the east.
    assert mesh.cells[src[land_i]].lon < 0.0


class TestClimateSimulatorEndToEnd:
    """End-to-end climate simulation on a synthetic 100-cell mesh."""

    @pytest.fixture(scope="class")
    def config(self) -> TerrainPipelineConfig:
        """Earth-like climate configuration."""
        return TerrainPipelineConfig(
            seed=42,
            radius_km=6371.0,
            rotation_period_days=1.0,
            stellar_luminosity_sol=1.0,
            orbital_distance_au=1.0,
            axial_tilt_deg=23.44,
            greenhouse_warming_K=33.0,
            lat_gradient_c=45.0,
            lapse_rate_c_km=6.5,
            evaporation_base_mm=1000.0,
            wind_blocking_height_m=3000.0,
            itcz_lag_days=30,
            num_nodes=100,
        )

    @pytest.fixture
    def mesh(self) -> CVTMesh:
        """Fresh (unsimulated) synthetic 100-cell CVT mesh."""
        return _build_test_mesh(num_bands=10, cells_per_band=10)

    @pytest.fixture(scope="class")
    def sim_mesh(self, config: TerrainPipelineConfig) -> CVTMesh:
        """Simulated once for the whole class — simulate_climate is deterministic
        (test_deterministic_output guards this), so the assertion tests below
        share one run instead of each paying the ~7 s engine fixed cost."""
        from dreamulator.map.climate_simulator import simulate_climate

        mesh = _build_test_mesh(num_bands=10, cells_per_band=10)
        simulate_climate(mesh, config)
        return mesh

    def test_simulate_populates_cells(self, sim_mesh: CVTMesh) -> None:
        """Climate simulation should populate temperature, precipitation, Köppen."""
        n_populated = 0
        for c in sim_mesh.cells:
            if c.temperature_C is not None:
                n_populated += 1
                assert isinstance(c.temperature_C, float)
                assert isinstance(c.precipitation_mm, float)
                assert isinstance(c.koppen_class, str)
                assert len(c.koppen_class) >= 2  # at least 2-char code
                # Annual pressure anomaly (M2-A0③): every built world carries
                # it — the frontend's annual pressure layer reads this field.
                assert c.pressure_anomaly_annual_hpa is not None
                assert -60.0 < c.pressure_anomaly_annual_hpa < 60.0

        assert n_populated == sim_mesh.num_cells, (
            f"Expected all {sim_mesh.num_cells} cells populated, got {n_populated}"
        )

    def test_slp_thermal_anomaly_preserves_latitude_band_mean(
        self, mesh: CVTMesh, config: TerrainPipelineConfig, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from dreamulator.map import climate_simulator

        monkeypatch.setattr(
            climate_simulator,
            "zonal_pressure_profile",
            lambda lat, **kwargs: np.full_like(lat, kwargs["surface_pressure_hpa"]),
        )
        climate_simulator.simulate_climate(mesh, config)

        latitudes = np.array([c.lat for c in mesh.cells])
        slp = np.array([c.slp_annual_hpa for c in mesh.cells], dtype=np.float64)
        assert np.ptp(slp) > 0.01
        for latitude in np.unique(latitudes):
            np.testing.assert_allclose(
                slp[latitudes == latitude].mean(), config.surface_pressure_hpa, rtol=0, atol=1e-9
            )

    def test_hadley_derive_path_does_not_crash(self, mesh: CVTMesh) -> None:
        """``hadley_extent_deg=0`` (derive) with subsidence warming must not crash.

        Regression for the ZeroDivisionError where the subsidence-warming block
        read the raw ``config.hadley_extent_deg`` (0.0) instead of the resolved
        (derived) extent, producing an empty cell mask and an empty ``np.average``.
        """
        from dreamulator.map.climate_simulator import simulate_climate

        config = TerrainPipelineConfig(
            seed=42,
            radius_km=6371.0,
            rotation_period_days=1.0,
            stellar_luminosity_sol=1.0,
            orbital_distance_au=1.0,
            axial_tilt_deg=23.44,
            greenhouse_warming_K=33.0,
            ebm_1d=True,  # the subsidence-warming block lives on the EBM branch
            hadley_extent_deg=0.0,  # derive via Held-Hou instead of a pin
            subsidence_warming_c=1.0,
            num_nodes=100,
        )
        simulate_climate(mesh, config)
        assert all(c.temperature_C is not None for c in mesh.cells)

    def test_temperature_physically_plausible(self, sim_mesh: CVTMesh) -> None:
        """Temperature range should be physically plausible for Earth-like planet."""
        temps = [c.temperature_C for c in sim_mesh.cells if c.temperature_C is not None]
        assert len(temps) == sim_mesh.num_cells

        # Earth range: roughly -50 to +40 °C
        t_min, t_max = min(temps), max(temps)
        assert t_min > -80.0, f"Temperatures implausibly cold: min {t_min:.1f} °C"
        assert t_max < 55.0, f"Temperatures implausibly hot: max {t_max:.1f} °C"

    def test_equator_warmer_than_poles(self, sim_mesh: CVTMesh) -> None:
        """Equatorial cells should be warmer than polar cells."""
        equatorial = [c for c in sim_mesh.cells if abs(c.lat) < 15.0]
        polar = [c for c in sim_mesh.cells if abs(c.lat) > 60.0]

        eq_mean = np.mean([c.temperature_C for c in equatorial if c.temperature_C is not None])  # type: ignore[arg-type]
        pol_mean = np.mean([c.temperature_C for c in polar if c.temperature_C is not None])  # type: ignore[arg-type]

        assert eq_mean > pol_mean, (
            f"Expected equator ({eq_mean:.1f} °C) warmer than poles ({pol_mean:.1f} °C)"
        )

    def test_high_altitude_colder(self, sim_mesh: CVTMesh) -> None:
        """High-elevation LAND cells should be colder than nearby low-elevation ones."""
        # Compare each LAND cell with its LAND neighbors: over pairs with a
        # real elevation contrast (> 100 m, within ±5° latitude to control
        # for the lat gradient) the regression of ΔT on Δelevation must have
        # a negative slope — higher is colder on average.  Ocean cells are
        # excluded on purpose: their temperature follows SST advection and
        # the freezing clamp, not elevation-lapse physics, so land–ocean
        # pairs confound the regression with the polar SST state (exposed by
        # the B4 airmass fix 2026-09-25: weakening the spurious polar ΔP
        # high let the synthetic single-basin polar ocean warm from an
        # advectively overcooled −27 °C toward the clamp, flipping the
        # land–ocean-pair slope while every land–land pair stayed at
        # −9.3 K/km under both physics arms).  Measured: −9.34 K/km on
        # 24 pairs — the threshold keeps a wide margin.
        elev_diffs: list[float] = []
        temp_diffs: list[float] = []
        for c in sim_mesh.cells:
            if c.temperature_C is None or c.elevation < 0:
                continue
            for n_id in c.neighbors:
                if n_id < 0 or n_id >= sim_mesh.num_cells:
                    continue
                n_cell = sim_mesh.cells[n_id]
                if n_cell.temperature_C is None or n_cell.elevation < 0:
                    continue
                if abs(c.lat - n_cell.lat) < 5.0 and abs(c.elevation - n_cell.elevation) > 100.0:
                    elev_diffs.append(n_cell.elevation - c.elevation)
                    temp_diffs.append(n_cell.temperature_C - c.temperature_C)  # type: ignore[operator]
        assert len(elev_diffs) >= 20
        slope = np.polyfit(np.array(elev_diffs), np.array(temp_diffs), 1)[0]
        assert slope < -3.0e-4, f"Altitude gradient inconsistent: slope {slope * 1000:.2f} K/km"

    def test_precipitation_non_negative(self, sim_mesh: CVTMesh) -> None:
        """Precipitation should be non-negative everywhere."""
        for c in sim_mesh.cells:
            assert c.precipitation_mm is not None
            assert c.precipitation_mm >= 0.0, (
                f"Negative precipitation at cell {c.id}: {c.precipitation_mm}"
            )

    def test_koppen_classes_include_ocean(self, sim_mesh: CVTMesh) -> None:
        """Ocean cells should be classified as 'Ocean'."""
        for c in sim_mesh.cells:
            if c.elevation < 0.0:
                assert c.koppen_class == "Ocean", (
                    f"Ocean cell {c.id} got Köppen class '{c.koppen_class}'"
                )

    def test_koppen_classes_on_land(self, sim_mesh: CVTMesh) -> None:
        """All land cells should have a valid Köppen code."""
        valid_prefixes = {"A", "B", "C", "D", "E"}
        land_with_class = 0
        for c in sim_mesh.cells:
            if c.elevation >= 0.0 and c.koppen_class:
                land_with_class += 1
                assert c.koppen_class[0] in valid_prefixes, (
                    f"Invalid Köppen code '{c.koppen_class}' at cell {c.id}"
                )

        # At least some land cells should have classifications
        assert land_with_class > 0, "No land cells received Köppen classification"

    def test_climate_ignores_seafloor_depth(
        self, sim_mesh: CVTMesh, config: TerrainPipelineConfig
    ) -> None:
        """The atmosphere sits on the sea surface: deepening the ocean floor
        (bathymetry only, same land mask) must not change the climate."""
        from dreamulator.map.climate_simulator import simulate_climate

        deep = _build_test_mesh(num_bands=10, cells_per_band=10)
        for c in deep.cells:
            if c.elevation <= 0.0:
                c.elevation -= 2000.0
        simulate_climate(deep, config)
        for a, b in zip(sim_mesh.cells, deep.cells, strict=True):
            assert a.temperature_C == pytest.approx(b.temperature_C, abs=1e-9)
            assert a.precipitation_mm == pytest.approx(b.precipitation_mm, abs=1e-9)

    def test_deterministic_output(self, sim_mesh: CVTMesh, config: TerrainPipelineConfig) -> None:
        """Same input → same output (no RNG dependence)."""
        from dreamulator.map.climate_simulator import simulate_climate

        # The class fixture run and this fresh run are two independent
        # simulate_climate calls on identical inputs.
        mesh2 = _build_test_mesh(num_bands=10, cells_per_band=10)
        simulate_climate(mesh2, config)

        for i in range(sim_mesh.num_cells):
            assert sim_mesh.cells[i].temperature_C == pytest.approx(
                mesh2.cells[i].temperature_C, abs=1e-6
            ), (  # type: ignore[arg-type]
                f"Non-deterministic temperature at cell {i}"
            )
            assert sim_mesh.cells[i].precipitation_mm == pytest.approx(
                mesh2.cells[i].precipitation_mm, abs=1e-6
            ), (  # type: ignore[arg-type]
                f"Non-deterministic precipitation at cell {i}"
            )

    def test_export_equirectangular_climate_fields(
        self,
        sim_mesh: CVTMesh,
        config: TerrainPipelineConfig,
        tmp_path_factory: pytest.TempPathFactory,
    ) -> None:
        """Climate raster export should produce valid PNG files."""
        from dreamulator.map.export import (
            _climate_data_available,
            export_climate_layers,
            export_equirectangular,
        )

        assert _climate_data_available(sim_mesh)

        output_dir = tmp_path_factory.mktemp("climate_output")

        # Set export resolution (replace, not mutate — config is class-scoped)
        export_config = replace(config, export_width=180, export_height=90)
        export_climate_layers(sim_mesh, output_dir, export_config)

        # Check files exist
        assert (output_dir / "temperature.png").exists()
        assert (output_dir / "precipitation.png").exists()
        assert (output_dir / "koppen.json").exists()
        assert (output_dir / "climate_metadata.json").exists()

        # Check temperature PNG is valid
        from PIL import Image

        temp_img = Image.open(output_dir / "temperature.png")
        assert temp_img.size == (180, 90)
        assert temp_img.mode == "I;16"

        # Verify the grids have plausible data
        temp_grid = export_equirectangular(sim_mesh, 180, 90, field="temperature_C")
        assert temp_grid.shape == (90, 180)
        assert np.all(np.isfinite(temp_grid))

        # No NaN in output
        assert not np.any(np.isnan(temp_grid))

    def test_export_without_diagnostic_pngs(
        self,
        sim_mesh: CVTMesh,
        config: TerrainPipelineConfig,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        import json

        from dreamulator.map import export

        full = tmp_path / "full"
        lean = tmp_path / "lean"
        full.mkdir()
        lean.mkdir()
        export_config = replace(config, export_width=180, export_height=90)
        export.export_climate_layers(sim_mesh, full, export_config)

        def reject_raster_export(*_args: object, **_kwargs: object) -> None:
            pytest.fail("The lean export must not build or render diagnostic rasters")

        monkeypatch.setattr(export, "build_export_tree", reject_raster_export)
        monkeypatch.setattr(export, "export_equirectangular", reject_raster_export)
        export.export_climate_layers(sim_mesh, lean, export_config, diagnostic_pngs=False)

        assert {path.name for path in lean.iterdir()} == {path.name for path in full.iterdir()} - {
            "temperature.png",
            "precipitation.png",
        }
        for name in ("koppen.json", "climate_yearly.msgpack", "climate_monthly.msgpack"):
            assert (full / name).read_bytes() == (lean / name).read_bytes()
        for original, retained in zip(
            export.load_climate_monthly(full), export.load_climate_monthly(lean), strict=True
        ):
            np.testing.assert_array_equal(original, retained)

        full_meta, lean_meta = (
            json.loads((directory / "climate_metadata.json").read_text(encoding="utf-8"))
            for directory in (full, lean)
        )
        assert full_meta["export_resolution"] == [180, 90]
        for key in ("temperature_range_c", "precipitation_range_mm", "export_resolution"):
            del full_meta[key]
        assert full_meta == lean_meta


class TestColdTrap:
    """The cold-trap saturation cap W ≤ W_sat with upwind routing (CLIM-02 slice 2)."""

    @staticmethod
    def _no_edges(n: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Degenerate edge set (no inflow) for pure-cap behaviour."""
        return (
            np.zeros(0, dtype=bool),
            np.zeros(0, dtype=np.int64),
            np.zeros(0, dtype=np.int64),
            np.zeros(0, dtype=np.float64),
        )

    def test_caps_column_water(self) -> None:
        """Column water above W_sat is capped; warm columns are untouched."""
        from dreamulator.map.climate_simulator import _apply_cold_trap

        w = np.array([25.0, 3.0, 0.2])
        w_sat = np.array([1e9, 1.0, 0.5])
        k_rain_field = np.array([40.6, 40.6, 40.6])
        neg, src, dst, c_in = self._no_edges(3)
        area_m2 = np.array([1.0, 2.0, 3.0]) * 1e6
        w_capped, p = _apply_cold_trap(w, w_sat, k_rain_field, neg, src, dst, c_in, area_m2)

        assert np.all(w_capped <= w_sat + 1e-9)
        assert w_capped[0] == pytest.approx(25.0)  # warm → untouched
        assert w_capped[1] == pytest.approx(1.0)  # cold → capped
        assert w_capped[2] == pytest.approx(0.2)  # already below → untouched
        # No inflow edges: the capped cell keeps its own excess rain.
        assert p[1] == pytest.approx(3.0 * 40.6)

    def test_no_op_when_unsaturated(self) -> None:
        """No cells near saturation → identical to the input."""
        from dreamulator.map.climate_simulator import _apply_cold_trap

        w = np.array([20.0, 15.0, 10.0, 5.0])
        w_sat = np.full(4, 1e9)
        k_rain_field = np.full(4, 40.6)
        neg, src, dst, c_in = self._no_edges(4)
        w_capped, p = _apply_cold_trap(w, w_sat, k_rain_field, neg, src, dst, c_in, np.ones(4))

        assert np.allclose(w_capped, w)
        assert np.allclose(p, w * k_rain_field)

    def test_excess_rains_upwind(self) -> None:
        """The capped rainout rains at the (warm) inflow source, not the cold cell.

        Two cells: warm source 0 → cold overshooting cell 1 (one inflow edge,
        directed 1→0 with c<0).  Cell 1's column is capped at W_sat and its
        excess rainout k·(W−W_sat) appears as cell 0's precipitation —
        ΣP is exactly the unconstrained Σ k·W (conservation survives the cap).
        """
        from dreamulator.map.climate_simulator import _apply_cold_trap

        k = 40.6
        w = np.array([10.0, 6.0])
        w_sat = np.array([1e9, 2.0])
        k_rain_field = np.full(2, k)
        # One directed edge (src=1 → dst=0) with c<0: air flows 0 → 1.
        neg = np.array([True])
        src = np.array([1])
        dst = np.array([0])
        c_in = np.array([-5.0])

        w_capped, p = _apply_cold_trap(w, w_sat, k_rain_field, neg, src, dst, c_in, np.ones(2))

        assert w_capped[1] == pytest.approx(2.0)  # capped
        assert p[1] == pytest.approx(2.0 * k)  # cold cell rains only its capped column
        excess = (6.0 - 2.0) * k
        assert p[0] == pytest.approx(10.0 * k + excess)  # excess rained upwind
        # Global conservation: ΣP == Σ k·W_unconstrained.
        assert p.sum() == pytest.approx(k * w.sum(), rel=1e-12)

    def test_excess_volume_split_by_inflow_share(self) -> None:
        """Upwind cells of different sizes receive their share of the same water volume."""
        from dreamulator.map.climate_simulator import _apply_cold_trap

        k = 40.6
        w = np.array([10.0, 8.0, 6.0])
        w_sat = np.array([1e9, 1e9, 2.0])  # only cell 2 overshoots
        k_rain_field = np.full(3, k)
        # Two inflow edges into cell 2 (directed 2→0 and 2→1, c<0).
        neg = np.array([True, True])
        src = np.array([2, 2])
        dst = np.array([0, 1])
        c_in = np.array([-3.0, -1.0])
        area_m2 = np.array([1.0, 2.0, 3.0]) * 1e6

        _, p = _apply_cold_trap(w, w_sat, k_rain_field, neg, src, dst, c_in, area_m2)

        excess_volume = (6.0 - 2.0) * k * area_m2[2]
        f0, f1 = 3.0 * 10.0, 1.0 * 8.0  # arriving fluxes |c|·W_source
        assert p[0] == pytest.approx(10.0 * k + excess_volume * f0 / (f0 + f1) / area_m2[0])
        assert p[1] == pytest.approx(8.0 * k + excess_volume * f1 / (f0 + f1) / area_m2[1])
        assert p[2] == pytest.approx(2.0 * k)
        assert p @ area_m2 == pytest.approx(k * (w @ area_m2), rel=1e-12)


# ---------------------------------------------------------------------------
# Wind convention: mirror → physical flip in the precipitation stage
# (2026-09-12 mirror-bug fix; tech debt 24)
# ---------------------------------------------------------------------------


def _build_lat_band_mesh(lat_deg: float, n_cells: int = 24) -> CVTMesh:
    """Single latitude band of cells around the globe (1-D ring adjacency)."""
    import math

    cells: list[VoronoiCell] = []
    adjacency: dict[str, list[int]] = {}
    lat_rad = math.radians(lat_deg)
    for j in range(n_cells):
        lon = j * 360.0 / n_cells - 180.0
        lon_rad = math.radians(lon)
        neighbors = [(j + 1) % n_cells, (j - 1) % n_cells]
        cells.append(
            VoronoiCell(
                id=j,
                lon=lon,
                lat=lat_deg,
                x=math.cos(lat_rad) * math.cos(lon_rad),
                y=math.sin(lat_rad),
                z=math.cos(lat_rad) * math.sin(lon_rad),
                area_km2=510_000_000 / n_cells,
                elevation=-3000.0,
                crust_type="oceanic",
                neighbors=neighbors,
                plate_id="plate_0",
            )
        )
        adjacency[str(j)] = neighbors
    return CVTMesh(seed=42, num_cells=n_cells, cells=cells, adjacency=adjacency)


def test_annual_wind_is_vector_mean_of_monthly() -> None:
    """B0a data contract: the stored annual wind is the vector mean of the
    monthly fields (observational definition — NCEP annual climatology).

    The identity must hold *by construction*, also with a non-zero monsoon
    anomaly: the annual field is derived from the monthly one, not stored
    from an independent composition path.
    """
    from dreamulator.map.climate_simulator import simulate_climate

    mesh = _build_lat_band_mesh(30.0, 24)
    # Every 3rd cell becomes low land → land-sea heating contrast drives a
    # non-zero monsoon anomaly in the monthly fields.
    for j, c in enumerate(mesh.cells):
        if j % 3 == 0:
            c.elevation = 50.0
            c.crust_type = "continental"
            c.water_class = "land"
        else:
            c.water_class = "ocean"
    simulate_climate(mesh, TerrainPipelineConfig())

    we_ann = np.array([c.wind_east_m_s for c in mesh.cells])
    wn_ann = np.array([c.wind_north_m_s for c in mesh.cells])
    we_m = np.asarray(mesh._wind_east_monthly, dtype=np.float64)  # (N, 12) float32
    wn_m = np.asarray(mesh._wind_north_monthly, dtype=np.float64)
    # A non-trivial anomaly actually exercised the identity:
    assert np.abs(we_m - we_m.mean(axis=1, keepdims=True)).max() > 1e-6
    np.testing.assert_allclose(we_ann, we_m.mean(axis=1), atol=2e-4)
    np.testing.assert_allclose(wn_ann, wn_m.mean(axis=1), atol=2e-4)


def test_annual_temperature_is_mean_of_monthly() -> None:
    """Single-authority contract (slice 6): temperature_C is *derived* as
    ⟨t_monthly⟩, and t_hot/t_cold are the monthly extremes.

    The seasonal EBM alone has no elevation dimension — before the B0c
    handoff, highland cells' monthly series sat ~19 °C above the
    lapse-corrected annual field (Andes 4 km), poisoning Köppen via t_hot.
    """
    from dreamulator.map.climate_simulator import simulate_climate

    mesh = _build_lat_band_mesh(45.0, 24)
    highland = np.zeros(len(mesh.cells), dtype=bool)
    for j, c in enumerate(mesh.cells):
        if j % 3 == 0:
            c.elevation = 2500.0  # highland: exercises the lapse vs EBM gap
            c.crust_type = "continental"
            c.water_class = "land"
            highland[j] = True
        else:
            c.water_class = "ocean"
    simulate_climate(mesh, TerrainPipelineConfig())

    t_m = np.asarray(mesh._t_monthly_c, dtype=np.float64)  # (N, 12) float32
    t_ann = np.array([c.temperature_C for c in mesh.cells])
    t_hot = np.array([c.temperature_hottest_month_C for c in mesh.cells])
    t_cold = np.array([c.temperature_coldest_month_C for c in mesh.cells])
    np.testing.assert_allclose(t_ann, t_m.mean(axis=1), atol=1e-3)
    np.testing.assert_allclose(t_hot, t_m.max(axis=1), atol=1e-3)
    np.testing.assert_allclose(t_cold, t_m.min(axis=1), atol=1e-3)
    # Highland cells actually carry the lapse-corrected (much colder) level.
    assert t_ann[highland].mean() < t_ann[~highland].mean() - 8.0


class TestWindConventionPrecipitation:
    """Sign anchors for the physical wind convention in the precipitation stage.

    Since the tech-debt-24 root unification (2026-09-13) ``hadley_cell_wind``
    and the monsoon module compose on the *physical* east basis
    (``east_north_basis`` = direction of increasing longitude, NCEP-verified)
    and the precipitation stage consumes it directly — the 2026-09-12 entry
    flip is retired (``_to_physical_wind`` survives only to feed the
    mirror-calibrated ocean chain).  These tests fail if the convention
    regresses — the mirror bug advected moisture E-W reversed (Earth's top-3
    per-cell P biases + demo east-coast deserts).
    """

    def test_to_physical_wind_flips_east_keeps_north(self) -> None:
        from dreamulator.map.climate_simulator import _to_physical_wind
        from dreamulator.map.ocean_circulation import east_north_basis

        mesh = _build_lat_band_mesh(45.0, 8)
        nodes = np.array([[c.x, c.y, c.z] for c in mesh.cells])
        east, north = east_north_basis(nodes)
        # Internal mirror encoding of a physical (5 m/s east, 2 m/s north) wind.
        internal = 5.0 * (-east) + 2.0 * north
        phys = _to_physical_wind(internal, east)
        np.testing.assert_allclose(np.einsum("ij,ij->i", phys, east), 5.0, atol=1e-12)
        np.testing.assert_allclose(np.einsum("ij,ij->i", phys, north), 2.0, atol=1e-12)
        # (M, N, 3) monthly stacking must broadcast.
        phys_m = _to_physical_wind(np.stack([internal] * 3), east)
        np.testing.assert_allclose(phys_m, np.stack([phys] * 3), atol=1e-12)

    def test_solver_advects_moisture_downwind(self) -> None:
        """Solver contract: a physical eastward wind carries W eastward."""
        from dreamulator.map.climate_simulator import _solve_moisture_budget
        from dreamulator.map.ocean_circulation import east_north_basis

        mesh = _build_lat_band_mesh(0.0, 24)
        n = mesh.num_cells
        nodes = np.array([[c.x, c.y, c.z] for c in mesh.cells])
        east, _ = east_north_basis(nodes)
        # Ocean (the only moisture source) at lon ∈ [-75, -15]; land elsewhere
        # with zero ET → any W there is advected or diffused.
        is_ocean = np.array([-75.0 <= c.lon <= -15.0 for c in mesh.cells])
        wind = east * 5.0  # physical eastward (westerly)
        w, _p = _solve_moisture_budget(
            mesh,
            wind,
            is_ocean,
            np.full(n, 20.0),
            nodes,
            TerrainPipelineConfig(),
            land_evapotranspiration=np.zeros(n),
        )
        lons = np.array([c.lon for c in mesh.cells])
        east_plume = w[(lons >= 0.0) & (lons <= 45.0)].mean()  # downwind of source
        west_side = w[(lons >= -165.0) & (lons <= -90.0)].mean()  # upwind, no source
        assert east_plume > 2.0 * max(west_side, 1e-9), (east_plume, west_side)

    def test_west_coast_wetter_than_east_coast_under_westerlies(self) -> None:
        """Stage-level Patagonia anchor, fed exactly what the pipeline feeds.

        A mid-latitude continent (lon 0–75°) under the Ferrel-cell westerlies:
        the west coast is windward (long ocean fetch) and must be wetter than
        the east coast (downwind of the whole continent).  Pre-fix, the mirrored
        advection + inverted coast-asymmetry step made the EAST coast wetter.
        """
        from dreamulator.map.climate_simulator import (
            _compute_precipitation_monthly_budget,
            _seasonal_mean_cell_wind,
        )

        mesh = _build_lat_band_mesh(45.0, 24)
        n = mesh.num_cells
        nodes = np.array([[c.x, c.y, c.z] for c in mesh.cells])
        lat_rad = np.radians(np.array([c.lat for c in mesh.cells]))
        is_land = np.array([0.0 <= c.lon <= 75.0 for c in mesh.cells])
        is_ocean = ~is_land
        config = TerrainPipelineConfig()
        # Exactly what simulate_climate passes: the physical-convention
        # annual background (Ferrel westerlies at 45°N), no monsoon anomaly.
        wind = _seasonal_mean_cell_wind(
            lat_rad,
            nodes,
            config,
            None,
            hadley_extent_deg=30.0,
            polar_cell_start_deg=60.0,
        )
        wind_monthly = np.stack([wind] * 12)
        t = np.full(n, 15.0)
        p_ann, _p_m = _compute_precipitation_monthly_budget(
            mesh,
            wind,
            wind_monthly,
            is_land,
            is_ocean,
            t,
            np.stack([t] * 12, axis=1),
            nodes,
            config,
        )
        lons = np.array([c.lon for c in mesh.cells])
        west_coast = p_ann[(lons >= -1.0) & (lons <= 16.0)].mean()
        east_coast = p_ann[(lons >= 59.0) & (lons <= 76.0)].mean()
        assert west_coast > 1.2 * east_coast, (
            f"west coast {west_coast:.0f} mm vs east coast {east_coast:.0f} mm — "
            "moisture advection likely mirrored"
        )


class TestConvectivePickupGateWiring:
    """§5-β wiring: iterate-once pickup gate in the monthly moisture budget.

    The gate multiplies k_rain by f(W/W_sat) — a mass-conserving
    redistribution (sums are untouched up to the Budyko feedback), so the
    flag-on run must move precipitation from dry columns to moist ones
    instead of removing it.

    The budget is an iterated solve with convergence caps and truncations,
    which amplifies ulp-level float differences between numpy CPU-dispatch
    branches into a different equilibrium: on GitHub's Intel runners the
    AVX-512 kernels put the three bitten cells on a branch where they gain
    precipitation and the sign assertion below flips (CI 2026-10-17, same
    failure class as terrain tech-debt 31).  The comparison arms therefore
    run in subprocesses with the dispatch pinned to the baseline, so every
    machine evaluates the assertion on the same branch.
    """

    _SCRIPT = """
import sys
from pathlib import Path

import numpy as np

tests_dir, src_dir, out_path, gate = sys.argv[1:5]
sys.path.insert(0, tests_dir)
sys.path.insert(0, src_dir)

from test_climate_simulator import _build_test_mesh
from dreamulator.map.climate_simulator import simulate_climate
from dreamulator.map.pipeline_types import TerrainPipelineConfig

on = gate == "1"
mesh = _build_test_mesh(num_bands=10, cells_per_band=10)
cfg = TerrainPipelineConfig(
    seed=42,
    radius_km=6371.0,
    rotation_period_days=1.0,
    stellar_luminosity_sol=1.0,
    orbital_distance_au=1.0,
    axial_tilt_deg=23.44,
    greenhouse_warming_K=33.0,
    lat_gradient_c=45.0,
    evaporation_base_mm=1000.0,
    num_nodes=100,
    convective_pickup_gate_enabled=on,
    # The gate's knots are calibrated on the post-supply-fix W regime,
    # so the product configuration enables both (simulate_climate
    # raises on gate-without-trough — tested separately below).
    wet_trough_enabled=on,
)
debug: dict[str, np.ndarray] = {}
simulate_climate(mesh, cfg, debug=debug)
np.savez(out_path, **{k: v for k, v in debug.items() if isinstance(v, np.ndarray)})
"""

    #: Same recipe as tests/test_map/test_terrain_simd_determinism.py: disable
    #: every AVX-512 dispatch family numpy may pick on Intel CPUs, and pin the
    #: bundled OpenBLAS to its AVX2 kernel so dense paths cannot re-introduce a
    #: CPU-dependent branch either.
    _DISABLE = "AVX512_SPR AVX512_ICL X86_V4 AVX512F AVX512CD AVX512_SKX AVX512_CLX AVX512_CNL"

    @staticmethod
    def _run_pinned(out: Path, gate: bool) -> dict[str, np.ndarray]:
        """One budget solve in a subprocess on the pinned baseline float branch."""
        env = dict(os.environ)
        env["NPY_DISABLE_CPU_FEATURES"] = TestConvectivePickupGateWiring._DISABLE
        env["OPENBLAS_CORETYPE"] = "Haswell"
        this_file = Path(__file__).resolve()
        subprocess.run(
            [
                sys.executable,
                "-c",
                TestConvectivePickupGateWiring._SCRIPT,
                str(this_file.parent),
                str(this_file.parents[1] / "src"),
                str(out),
                str(int(gate)),
            ],
            check=True,
            env=env,
        )
        with np.load(out) as data:
            return {k: data[k] for k in data.files}

    @pytest.fixture(scope="class")
    def arms(self, tmp_path_factory: pytest.TempPathFactory) -> dict[str, dict[str, np.ndarray]]:
        """The three comparison arms, each solved once in a subprocess and shared."""
        base = tmp_path_factory.mktemp("pickup_gate")
        return {
            "off": self._run_pinned(base / "off.npz", False),
            "off_repeat": self._run_pinned(base / "off_repeat.npz", False),
            "on": self._run_pinned(base / "on.npz", True),
        }

    @pytest.fixture
    def mesh(self) -> CVTMesh:
        """Synthetic 100-cell CVT mesh (same geometry as the end-to-end class)."""
        return _build_test_mesh(num_bands=10, cells_per_band=10)

    def test_gate_requires_wet_trough(self, mesh: CVTMesh) -> None:
        """Interlock: gate without the supply-route closure is a config error
        (knot calibration domain — the 2026-09-17 monsoon-stranglement failure
        mode on an unfixed W field).  Raises during config validation, before
        any float-sensitive solve, so it stays in-process."""
        from dreamulator.map.climate_simulator import simulate_climate

        cfg = TerrainPipelineConfig(
            seed=42,
            radius_km=6371.0,
            rotation_period_days=1.0,
            stellar_luminosity_sol=1.0,
            orbital_distance_au=1.0,
            axial_tilt_deg=23.44,
            greenhouse_warming_K=33.0,
            lat_gradient_c=45.0,
            evaporation_base_mm=1000.0,
            num_nodes=100,
            convective_pickup_gate_enabled=True,
            wet_trough_enabled=False,
        )
        with pytest.raises(ValueError, match="requires wet_trough_enabled"):
            simulate_climate(mesh, cfg)

    def test_flag_off_deterministic_and_ungated(
        self, arms: dict[str, dict[str, np.ndarray]]
    ) -> None:
        """Two flag-off runs are bit-identical and store the calibration field."""
        d1 = arms["off"]
        d2 = arms["off_repeat"]
        assert np.array_equal(d1["moisture_budget"], d2["moisture_budget"])
        assert "w_column_annual" in d1
        assert "pickup_gate_annual" not in d1

    def test_gate_redistributes_rather_than_removes(
        self, arms: dict[str, dict[str, np.ndarray]]
    ) -> None:
        """Flag-on: bounded gate field, dry cells lose, global mean survives."""
        d_off = arms["off"]
        d_on = arms["on"]
        p_off = d_off["moisture_budget"]
        p_on = d_on["moisture_budget"]
        gate = d_on["pickup_gate_annual"]
        assert gate.min() >= _PICKUP_GATE_F_MIN - 1e-12
        assert gate.max() <= 1.0 + 1e-12
        assert "pickup_gate_monthly_mean" in d_on
        # Mass-conserving redistribution: the global mean survives (the Budyko
        # feedback shifts it only second-order).
        assert abs(p_on.mean() - p_off.mean()) < 0.15 * p_off.mean()
        # Wherever the gate bites hard, the local precipitation falls.  The
        # threshold is on the gate's own strength rather than a hand-picked set
        # of cells: at gate ≈ 0.95 the suppression is within the budget solve's
        # own iteration slack, so a handful of near-threshold cells can come out
        # either way (technical debt 38).  Cells the gate actually closes must
        # still dry out.
        bitten = gate < _PICKUP_GATE_F_MIN + 0.25 * (1.0 - _PICKUP_GATE_F_MIN)
        if bitten.any():
            assert p_on[bitten].mean() < p_off[bitten].mean()

    def test_gate_uses_monthly_columns(self, arms: dict[str, dict[str, np.ndarray]]) -> None:
        """The monthly gate is not the annual gate pasted twelve times.

        The annual factor multiplies the twelve monthly factors element-wise;
        equality everywhere would mean the monthly solve ignored its own
        column water (the lagged/degenerate failure mode)."""
        d_on = arms["on"]
        g_ann = d_on["pickup_gate_annual"]
        g_mon = d_on["pickup_gate_monthly_mean"]
        if (g_ann < 0.99).any():
            assert not np.allclose(g_ann, g_mon)


class TestMonthlyAnnualConsistency:
    """CLIM-01 (2026-09-18) + slice 6: the monthly series is the single
    temperature authority — every Stage-2.5 ocean correction keeps
    ⟨t_monthly⟩ ≡ t_mean_C, and the exported annual field is the terminal
    aggregation of the monthly one (no re-centring)."""

    def test_monthly_mean_matches_annual(self) -> None:
        import numpy as np

        from dreamulator.map.climate_simulator import simulate_climate

        mesh = _build_test_mesh(num_bands=10, cells_per_band=10)
        config = TerrainPipelineConfig(
            seed=42,
            radius_km=6371.0,
            rotation_period_days=1.0,
            stellar_luminosity_sol=1.0,
            orbital_distance_au=1.0,
            axial_tilt_deg=23.44,
            greenhouse_warming_K=33.0,
            lat_gradient_c=45.0,
            lapse_rate_c_km=6.5,
            evaporation_base_mm=1000.0,
            wind_blocking_height_m=3000.0,
            itcz_lag_days=30,
            num_nodes=100,
            ocean_currents_enabled=True,
            ocean_upwelling_enabled=True,
        )
        simulate_climate(mesh, config)

        t_monthly = getattr(mesh, "_t_monthly_c", None)
        assert t_monthly is not None, "monthly temperature array not attached"
        t_annual = np.array([c.temperature_C for c in mesh.cells], dtype=np.float64)
        mean_monthly = np.asarray(t_monthly, dtype=np.float64).mean(axis=1)
        assert np.allclose(mean_monthly, t_annual, atol=0.05), (
            f"monthly mean drifted from annual by up to "
            f"{np.abs(mean_monthly - t_annual).max():.3f} °C"
        )

    def test_seasonal_lake_freeze_clamp_keeps_identity(self) -> None:
        """Slice 6: the lake 0 °C freeze clamp is applied *before* the
        terminal aggregation, so lake cells satisfy ⟨t_monthly⟩ ≡
        temperature_C exactly — the old re-centre-then-clamp order broke the
        identity on every lake cell whose winter engaged the clamp."""
        from dreamulator.map.climate_simulator import simulate_climate

        mesh = _build_lat_band_mesh(55.0, 24)
        lakes = np.zeros(len(mesh.cells), dtype=bool)
        for j, c in enumerate(mesh.cells):
            if j % 3 == 0:
                c.elevation = -50.0
                c.crust_type = "oceanic"
                c.water_class = "ocean"
                c.is_lake = True
                lakes[j] = True
            else:
                c.elevation = 200.0
                c.crust_type = "continental"
                c.water_class = "land"
        simulate_climate(mesh, TerrainPipelineConfig())

        t_m = np.asarray(mesh._t_monthly_c, dtype=np.float64)  # (N, 12) float32
        t_ann = np.array([c.temperature_C for c in mesh.cells])
        t_cold = np.array([c.temperature_coldest_month_C for c in mesh.cells])
        # The clamp actually engaged somewhere — otherwise the clamp-before-
        # aggregate ordering is not exercised.
        assert (t_m[lakes].min(axis=1) == 0.0).any(), "freeze clamp never engaged"
        # Identity holds on *all* cells, lakes included.
        np.testing.assert_allclose(t_ann, t_m.mean(axis=1), atol=1e-3)
        assert (t_cold[lakes] >= 0.0).all()


class TestConvergenceSentinel:
    """CLIM-02 slice 5: α·k_rain·W_sat(T) per-cell sentinel replaces the
    fixed 11000 mm/yr Earth-station clip."""

    def test_sentinel_values_and_monotonicity(self):
        from dreamulator.map.climate_simulator import _convergence_sentinel

        k = np.full(4, 40.58)  # base rainout rate, 1/yr (τ = 9 d)
        t = np.array([-20.0, 0.0, 15.0, 28.0])  # polar / freezing / mid / tropical
        s = _convergence_sentinel(t, k)
        # Warm tropics: W_sat(28 °C) ~ 66 mm → sentinel ~ 8×40.6×66 ≈ 21,000
        # mm/yr — real orographic extremes (Cherrapunji 11,871) pass.
        assert 12_000.0 < s[3] < 30_000.0
        # Freezing floor: below 0 °C the sentinel is flat (advective-supply
        # proxy — Antarctic coasts get 200-800 mm/yr at tiny local W_sat).
        assert s[0] == pytest.approx(s[1])
        assert 2_000.0 < s[0] < 4_000.0  # W_sat(0 °C) ≈ 9.5 mm → ~3.1 m/yr
        # Monotone above the floor (a warmer column holds more water).
        assert s[1] < s[2] < s[3]
        # Linear in the rainout rate.
        s2 = _convergence_sentinel(t, 2.0 * k)
        assert np.allclose(s2, 2.0 * s)

    def test_sentinel_does_not_bite_gentle_terrain(self):
        """On the gentle 100-cell fixture the budget stays far below the
        sentinel — pre_cap == final (no clipping in the physical regime)."""
        from dreamulator.map.climate_simulator import simulate_climate

        mesh = _build_test_mesh(num_bands=10, cells_per_band=10)
        config = TerrainPipelineConfig(
            seed=42,
            radius_km=6371.0,
            rotation_period_days=1.0,
            stellar_luminosity_sol=1.0,
            orbital_distance_au=1.0,
            axial_tilt_deg=23.44,
            greenhouse_warming_K=33.0,
            lat_gradient_c=45.0,
            lapse_rate_c_km=6.5,
            evaporation_base_mm=1000.0,
            wind_blocking_height_m=3000.0,
            itcz_lag_days=30,
            num_nodes=100,
        )
        debug = {}
        simulate_climate(mesh, config, debug=debug)
        assert "pre_cap" in debug and "final" in debug
        assert np.allclose(debug["pre_cap"], debug["final"]), (
            "convergence sentinel bit on gentle terrain — threshold too tight"
        )


# ── D1: low-Froude flow splitting
# (设计见 docs/design/proposals/climate/climate-layer-improvement.md) ──


def test_froude_climb_share_supercritical_unchanged() -> None:
    # Fr ≥ 1（强风/低屏障，如中纬风暴过丘陵区）：share = 1 —— 与 D1 之前
    # 逐边行为完全一致（回归保护）。
    from dreamulator.map.climate_simulator import _froude_climb_share

    share = _froude_climb_share(
        temperature_c_dst=np.array([27.0]),
        u_normal=np.array([-20.0]),  # 入流边 u_out < 0，取绝对值
        lift_m=np.array([500.0]),
        gamma_env_k_m=np.array([4.7e-3]),
    )
    assert float(share[0]) == 1.0


def test_froude_climb_share_subcritical_analytic() -> None:
    # 信风撞 3 km 墙（安第斯型）：share = Fr = u/(N·Δz)，N 由引擎直减率导出，
    # 期望值独立复算（N² = (g/T_K)(Γ_d − Γ_env)，g=9.81、Γ_d=9.81/1005）。
    import math

    from dreamulator.map.climate_simulator import _froude_climb_share

    t_c, u, dz, g_env = 27.0, -6.0, 3000.0, 4.7e-3
    n_expect = math.sqrt(9.81 / (t_c + 273.15) * (9.81 / 1005.0 - g_env))
    share = _froude_climb_share(np.array([t_c]), np.array([u]), np.array([dz]), np.array([g_env]))
    assert float(share[0]) == pytest.approx(abs(u) / (n_expect * dz), rel=1e-9)
    assert float(share[0]) < 0.25  # 安第斯墙：~5× 削减（设计文档 §2）


def test_froude_climb_share_bounds_and_monsoon_margin() -> None:
    # 混合向量：全部落 (0, 1]；季风坡（u=9, Δz=1000）应几乎不受影响
    # （设计文档 §2 差分行为表：西高止 Fr≈0.7+）。
    from dreamulator.map.climate_simulator import _froude_climb_share

    shares = _froude_climb_share(
        np.array([27.0, -13.0, 5.0, 27.0]),
        np.array([-6.0, -8.0, -2.0, -9.0]),
        np.array([3000.0, 1500.0, 800.0, 1000.0]),
        np.array([4.7e-3, 6.5e-3, 6.0e-3, 4.7e-3]),
    )
    assert np.all(shares > 0.0) and np.all(shares <= 1.0)
    assert float(shares[3]) > 0.6  # 西高止季风坡：Fr = 9/(N·1000) ≈ 0.7


def test_wet_trough_pickup_weight_runs_without_debug() -> None:
    # 回归（2026-09-27 消融臂跑挂）：wet_trough_heating_weight="pickup" 经
    # debug 暂存读 pass-1 W₀，而 CLI 构建（dreamulator build）不传 debug——
    # simulate_climate 须自分配私有 debug dict，消融臂不得依赖调用方约定。
    from dreamulator.map.climate_simulator import simulate_climate

    mesh = _build_test_mesh(num_bands=6, cells_per_band=8)
    config = TerrainPipelineConfig()
    config.wet_trough_enabled = True
    config.wet_trough_heating_weight = "pickup"
    config.wet_trough_iterations = 2
    config.ocean_currents_enabled = False
    simulate_climate(mesh, config)  # 不传 debug = CLI 等价路径
    p = [c.precipitation_mm or 0.0 for c in mesh.cells]
    assert all(np.isfinite(x) for x in p)
    assert max(p) > 0.0


@pytest.mark.skipif(
    sys.platform == "win32",
    reason="the worker-pool override path needs os.fork (POSIX); Windows always serial",
)
def test_monthly_solve_workers_respects_host_and_env(monkeypatch) -> None:
    """单线程宿主（Pyodide）与显式 1 都必须退回串行路径。"""
    from dreamulator.map import climate_simulator as cs

    monkeypatch.delenv("DREAMULATOR_CLIMATE_WORKERS", raising=False)
    monkeypatch.setattr(cs.sys, "platform", "emscripten")
    assert cs._can_fork() is False
    assert cs._monthly_solve_workers() == 1  # 浏览器里没有进程池

    monkeypatch.setattr(cs.sys, "platform", "linux")
    assert cs._monthly_solve_workers() >= 1
    monkeypatch.setenv("DREAMULATOR_CLIMATE_WORKERS", "1")
    assert cs._monthly_solve_workers() == 1
    monkeypatch.setenv("DREAMULATOR_CLIMATE_WORKERS", "3")
    assert cs._monthly_solve_workers() == 3
    with ThreadPoolExecutor(max_workers=1) as executor:
        assert executor.submit(cs._monthly_solve_workers).result() == 1
    assert cs._monthly_solve_workers() == 3
    monkeypatch.setenv("DREAMULATOR_CLIMATE_WORKERS", "nonsense")
    assert cs._monthly_solve_workers() >= 1  # 无效值忽略，不抛错


def test_sentinel_excess_is_spread_not_deleted() -> None:
    """哨兵把超额降水交给有余量的邻居，面积加权总量守恒。"""
    from dreamulator.map.climate_simulator import _spread_over_sentinel

    # 一条五格链：中间一格超上限，两侧邻居的余量足够接住。
    src = np.array([0, 1, 1, 2, 2, 3, 3, 4])
    dst = np.array([1, 0, 2, 1, 3, 2, 4, 3])
    area = np.array([2.0, 1.0, 3.0, 1.0, 2.0])
    sentinel = np.full(5, 2000.0)
    p = np.array([100.0, 200.0, 3000.0, 150.0, 120.0])

    out = _spread_over_sentinel(p, sentinel, src, dst, area)

    assert float((out * area).sum()) == pytest.approx(float((p * area).sum()), rel=1e-12)
    assert out.max() <= 2000.0 + 1e-9  # 没有格子仍在上限之上
    assert out[1] > p[1] and out[3] > p[3]  # 邻居接到了水
    assert np.all(out >= 0.0)


def test_sentinel_keeps_water_when_neighbours_are_full() -> None:
    """邻居没有余量时，超额的水留在原地而不是被删掉（账本不许有外部汇）。"""
    from dreamulator.map.climate_simulator import _spread_over_sentinel

    src = np.array([0, 1])
    dst = np.array([1, 0])
    area = np.array([1.0, 1.0])
    sentinel = np.full(2, 100.0)
    p = np.array([5000.0, 100.0])  # 两格合计远超两格上限之和

    out = _spread_over_sentinel(p, sentinel, src, dst, area)

    assert float((out * area).sum()) == pytest.approx(float((p * area).sum()), rel=1e-12)
    assert out.max() > 100.0  # 装不下的部分仍在原地，由日志与账本报出
