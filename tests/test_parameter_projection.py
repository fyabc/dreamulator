"""Tests for per-layer input projections and projection-based freshness."""

from __future__ import annotations

from typing import TYPE_CHECKING

import yaml

from dreamulator.models.layers import Layer
from dreamulator.parameter_projection import (
    build_layer_engine,
    compute_input_projection,
    load_input_projection,
    write_input_projection,
)
from dreamulator.world_layer_status import compute_layer_status

if TYPE_CHECKING:
    from pathlib import Path

_PLANET = {
    "id": "planet_x",
    "name": "X",
    "mass": 1.0,
    "radius": 1.0,
    "rotation_period_days": 5.56,
    "axial_tilt_deg": 23.4,
    "albedo": 0.3,
    "atmosphere": {"greenhouse_factor": 33.0},
    "hydrosphere": {"water_coverage": 0.7},
}
_STELLAR = {
    "name": "Test",
    "stars": [{"id": "star_a", "name": "A", "spectral_class": "G", "mass": 1.0}],
    "orbits": [],
    "bodies": [],
}


def _write_world(tmp_path: Path) -> Path:
    world = tmp_path / "w"
    stellar = world / "layers/astronomy/input/stellar.yaml"
    planets = world / "layers/geological/input/planets.yaml"
    stellar.parent.mkdir(parents=True)
    planets.parent.mkdir(parents=True)
    stellar.write_text(yaml.safe_dump(_STELLAR, sort_keys=False), encoding="utf-8")
    planets.write_text(yaml.safe_dump({"planets": [_PLANET]}, sort_keys=False), encoding="utf-8")
    return world


def _projection(world: Path, layer: Layer):
    engine = build_layer_engine(world, layer, None, 42)
    assert engine is not None
    return compute_input_projection(engine)


def _edit_planet(world: Path, **changes: object) -> None:
    path = world / "layers/geological/input/planets.yaml"
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    data["planets"][0].update(changes)
    path.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")


def test_albedo_change_only_affects_its_consumers(tmp_path: Path) -> None:
    world = _write_world(tmp_path)
    geology = _projection(world, Layer.GEOLOGICAL)
    climate = _projection(world, Layer.CLIMATE)
    astronomy = _projection(world, Layer.ASTRONOMY)

    _edit_planet(world, albedo=0.5)

    assert _projection(world, Layer.GEOLOGICAL) == geology
    assert _projection(world, Layer.CLIMATE) == climate
    assert _projection(world, Layer.ASTRONOMY) != astronomy


def test_tilt_change_affects_all_three_consumers(tmp_path: Path) -> None:
    world = _write_world(tmp_path)
    before = {
        layer: _projection(world, layer)
        for layer in (Layer.GEOLOGICAL, Layer.CLIMATE, Layer.ASTRONOMY)
    }
    _edit_planet(world, axial_tilt_deg=30.0)
    for layer, projection in before.items():
        assert _projection(world, layer) != projection


def test_unregistered_field_change_is_conservative(tmp_path: Path) -> None:
    world = _write_world(tmp_path)
    before = {
        layer: _projection(world, layer)
        for layer in (Layer.GEOLOGICAL, Layer.CLIMATE, Layer.ASTRONOMY)
    }
    path = world / "layers/geological/input/planets.yaml"
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    data["planets"][0]["hydrosphere"]["water_coverage"] = 0.5
    path.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")
    for layer, projection in before.items():
        assert _projection(world, layer) != projection


def test_comment_edit_does_not_change_projection(tmp_path: Path) -> None:
    world = _write_world(tmp_path)
    before = _projection(world, Layer.CLIMATE)
    path = world / "layers/geological/input/planets.yaml"
    path.write_text(f"# narrative comment\n{path.read_text(encoding='utf-8')}", encoding="utf-8")
    assert _projection(world, Layer.CLIMATE) == before


def test_status_compares_recorded_projection(tmp_path: Path) -> None:
    world = _write_world(tmp_path)
    for layer in (Layer.GEOLOGICAL, Layer.CLIMATE):
        engine = build_layer_engine(world, layer, None, 42)
        assert engine is not None
        write_input_projection(engine)
    assert load_input_projection(world / "layers/geological/derived") is not None

    geological = compute_layer_status(world, "geological", seed=42)
    assert geological["derived_fresh"] == "fresh"
    assert geological["freshness_basis"] == "projection"
    assert compute_layer_status(world, "climate", seed=42)["derived_fresh"] == "fresh"

    assert (
        compute_layer_status(world, "geological", seed=42, snapshot=True)["derived_fresh"]
        == "fresh"
    )
    _edit_planet(world, albedo=0.5)
    assert compute_layer_status(world, "geological", seed=42)["derived_fresh"] == "fresh"
    climate = compute_layer_status(world, "climate", seed=42)
    assert climate["derived_fresh"] == "fresh"
    assert climate["freshness_basis"] == "projection"

    _edit_planet(world, axial_tilt_deg=30.0)
    assert compute_layer_status(world, "geological", seed=42)["derived_fresh"] == "stale"
    assert (
        compute_layer_status(world, "geological", seed=42, snapshot=True)["derived_fresh"]
        == "stale"
    )


def test_pressure_registration_preserves_earlier_records(tmp_path: Path) -> None:
    world = _write_world(tmp_path)
    _edit_planet(world, atmosphere={"greenhouse_factor": 33.0, "surface_pressure_atm": 1.0})
    for layer in (Layer.ASTRONOMY, Layer.GEOLOGICAL, Layer.CLIMATE):
        engine = build_layer_engine(world, layer, None, 42)
        assert engine is not None
        path = write_input_projection(engine)
        legacy = compute_input_projection(engine, registry_schema=1)
        path.write_text(legacy.model_dump_json(by_alias=True), encoding="utf-8")
        assert compute_layer_status(world, layer.value, seed=42)["derived_fresh"] == "fresh"

    _edit_planet(world, atmosphere={"surface_pressure_atm": 1.0})
    assert compute_layer_status(world, "climate", seed=42)["derived_fresh"] == "fresh"
    _edit_planet(world, atmosphere={"greenhouse_factor": 33.0, "surface_pressure_atm": 1.2})
    assert compute_layer_status(world, "climate", seed=42)["derived_fresh"] == "stale"
    for layer in (Layer.ASTRONOMY, Layer.GEOLOGICAL, Layer.CLIMATE):
        engine = build_layer_engine(world, layer, None, 42)
        assert engine is not None
        write_input_projection(engine)
    _edit_planet(world, atmosphere={"greenhouse_factor": 33.0, "surface_pressure_atm": 1.3})
    assert compute_layer_status(world, "climate", seed=42)["derived_fresh"] == "stale"
    assert compute_layer_status(world, "astronomy", seed=42)["derived_fresh"] == "fresh"
    assert compute_layer_status(world, "geological", seed=42)["derived_fresh"] == "fresh"


def test_schedule_checks_portable_inputs_dependencies_and_seed(tmp_path: Path) -> None:
    from dreamulator.build_origin import write_origin
    from dreamulator.engine.base import EngineResult
    from dreamulator.engine.pipeline import _is_dirty
    from dreamulator.parameter_projection import PROJECTION_FILENAME

    world = _write_world(tmp_path)
    _edit_planet(world, atmosphere={"surface_pressure_atm": 1.0})
    ordered = [Layer.ASTRONOMY, Layer.GEOLOGICAL, Layer.CLIMATE, Layer.ECOLOGY, Layer.CIVILIZATION]

    def engine(layer: Layer, seed: int = 42):
        result = build_layer_engine(world, layer, None, seed)
        assert result is not None
        return result

    def record(layer: Layer, seed: int = 42) -> None:
        instance = engine(layer, seed)
        write_origin(instance, EngineResult(engine_name=instance.name, success=True))
        (instance.layer_output_dir / PROJECTION_FILENAME).unlink()

    for layer in ordered:
        record(layer)
    # A portable world can have derived products without a local input directory.
    for layer in ordered:
        assert not _is_dirty(engine(layer))
        assert (
            compute_layer_status(world, layer, seed=42, snapshot=True)["derived_fresh"] == "fresh"
        )
        assert _is_dirty(engine(layer, 0))
        assert compute_layer_status(world, layer, seed=0)["derived_fresh"] == "stale"
    _edit_planet(world, atmosphere={"surface_pressure_atm": 1.2})
    assert not _is_dirty(engine(Layer.ASTRONOMY))
    assert not _is_dirty(engine(Layer.GEOLOGICAL))
    assert _is_dirty(engine(Layer.CLIMATE))
    record(Layer.CLIMATE)
    assert _is_dirty(engine(Layer.ECOLOGY))
    assert _is_dirty(engine(Layer.CIVILIZATION))
    _edit_planet(world, axial_tilt_deg=43)
    assert _is_dirty(engine(Layer.ASTRONOMY))
    assert _is_dirty(engine(Layer.GEOLOGICAL))
