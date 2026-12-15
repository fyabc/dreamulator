from pathlib import Path

from dreamulator.engine.climate import ClimateEngine
from dreamulator.map.layout import PlanetLayout


def test_cli_rebuilds_ebm_cache_and_repairs_incomplete_fast_cache(tmp_path: Path) -> None:
    engine = ClimateEngine(tmp_path, 1)
    summary = engine.output_path("climate_summary.yaml")
    summary.parent.mkdir(parents=True)
    summary.write_text("climate_source: engine\n", encoding="utf-8")
    export = engine.maps_output_dir / "planet_test"
    layout = PlanetLayout.for_planet(export)
    mesh = layout.path("mesh_combined", for_write=True)
    mesh.parent.mkdir(parents=True, exist_ok=True)
    mesh.touch()
    temperature = layout.path("temperature_png", for_write=True)
    temperature.parent.mkdir(parents=True, exist_ok=True)
    temperature.touch()
    assert not engine.outputs_exist()  # Cached output predates the CLI solver change.

    summary.write_text("climate_solver: orogen\n", encoding="utf-8")
    assert not engine.outputs_exist()  # A partly written build still needs repair.
    for name in (
        "precipitation_png",
        "koppen_json",
        "climate_metadata_json",
        "climate_monthly_msgpack",
        "climate_yearly_msgpack",
    ):
        layout.path(name).touch()

    truth = layout.path("truth_json", for_write=True)
    truth.parent.mkdir(parents=True, exist_ok=True)
    truth.write_text('{"sha256": "new-terrain"}', encoding="utf-8")
    metadata = layout.path("climate_metadata_json")
    metadata.write_text('{"derived_from_truth": "old-terrain"}', encoding="utf-8")
    assert not engine.outputs_exist()

    metadata.write_text('{"derived_from_truth": "new-terrain"}', encoding="utf-8")
    assert engine.outputs_exist()


def test_unsupported_fast_inputs_fail_without_python_fallback(tmp_path, monkeypatch) -> None:
    from dreamulator.climate_input import ClimateInput
    from dreamulator.map import fast_climate
    from dreamulator.map.pipeline_types import TerrainPipelineConfig

    config = TerrainPipelineConfig()
    physical = ClimateInput.from_config(config, None)
    monkeypatch.setattr(fast_climate, "fast_climate_runtime", lambda: None)
    assert ClimateEngine._fast_selection(config, physical) == (None, "fast_runtime")

    for changes, blocker in (
        ({"legacy_greenhouse_override_k": 45.0}, "climate_legacy_radiation"),
        ({"legacy_sub_planet_warming_k": 1.8}, "climate_legacy_sub_planet"),
        ({"co2_mole_fraction": 0.0}, "fast_zero_co2"),
    ):
        assert ClimateEngine._fast_selection(config, physical.model_copy(update=changes)) == (
            None,
            blocker,
        )


def test_land_footprint_height_only_changes_projected_temperature() -> None:
    import numpy as np

    from dreamulator.map.fast_climate import solve_fast_climate
    from dreamulator.map.models import CVTMesh, VoronoiCell
    from dreamulator.map.pipeline_types import TerrainPipelineConfig

    mesh = CVTMesh(
        seed=1,
        num_cells=2,
        cells=[
            VoronoiCell(id=0, lon=0, lat=0, x=1, elevation=700, water_class="land"),
            VoronoiCell(id=1, lon=180, lat=0, x=-1, elevation=-200, water_class="ocean"),
        ],
    )
    candidate = mesh.model_copy(update={"land_mean_elevation_m": [200.0, None]}, deep=True)
    grids = []

    def solve(surface, forcing):
        grids.append(surface.copy())
        packed = np.ones(85 * 360 * 180, dtype=np.float32)
        return packed, {"seconds": 0, "rainMonthSeconds": 30 * 86400, "orogenEquinoxMonth": 0}

    for case in (mesh, candidate):
        solve_fast_climate(case, TerrainPipelineConfig(), None, 1, solve)
    np.testing.assert_array_equal(grids[0], grids[1])
    assert candidate.cells[0].temperature_C == 4.25
    assert candidate.cells[1].temperature_C == mesh.cells[1].temperature_C
    assert [cell.precipitation_mm for cell in candidate.cells] == [
        cell.precipitation_mm for cell in mesh.cells
    ]
