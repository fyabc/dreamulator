from pathlib import Path

from dreamulator.engine.climate import ClimateEngine
from dreamulator.map.layout import PlanetLayout


def test_cli_rebuilds_ebm_cache_and_repairs_incomplete_fast_cache(tmp_path: Path) -> None:
    engine = ClimateEngine(tmp_path, 1)
    engine.prefer_fast_solver = True
    engine.__dict__["_fast_runtime"] = ("node", None, False)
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


def test_cli_keeps_legacy_saved_greenhouse_override(tmp_path: Path) -> None:
    from dreamulator.climate_trial import CLIMATE_FORCING_FILENAME

    input_directory = tmp_path / "layers" / "climate" / "input"
    input_directory.mkdir(parents=True)
    (input_directory / CLIMATE_FORCING_FILENAME).write_text(
        "greenhouse_warming_k: 45\n", encoding="utf-8"
    )
    engine = ClimateEngine(tmp_path, 1, layer_input_dirs={"climate": input_directory})
    engine.prefer_fast_solver = True
    node, reason, required = engine._fast_runtime
    assert node is None
    assert not required
    assert reason and "saved albedo or greenhouse override" in reason


def test_cli_uses_legacy_parent_warming_unless_fast_is_pinned(tmp_path: Path) -> None:
    geological = tmp_path / "layers/geological/input"
    geological.mkdir(parents=True)
    (geological / "terrain_config.yaml").write_text(
        "climate:\n  sub_planet_warming_c: 1.8\n", encoding="utf-8"
    )
    climate = tmp_path / "layers/climate/input"
    climate.mkdir(parents=True)
    directories = {"geological": geological, "climate": climate}
    engine = ClimateEngine(tmp_path, 1, layer_input_dirs=directories)
    engine.prefer_fast_solver = True
    node, reason, required = engine._fast_runtime
    assert node is None and not required
    assert reason and "Using legacy EBM" in reason and "parent-planet warming" in reason

    (climate / "climate_forcing.yaml").write_text("solver: orogen\n", encoding="utf-8")
    pinned = ClimateEngine(tmp_path, 1, layer_input_dirs=directories)
    node, reason, required = pinned._fast_runtime
    assert node is None and required
    assert reason and "required fast core" in reason
