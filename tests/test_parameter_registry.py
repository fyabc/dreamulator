"""Tests for the shared parameter registry."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml

from dreamulator.engine import get_all_engines
from dreamulator.models.layers import Layer
from dreamulator.parameter_registry import (
    consumers_of,
    load_registry,
    parameters_for_group,
    registry_by_id,
    storage_values,
)

_TEMPLATES = Path("data/templates")


def test_registry_loads_the_first_slice() -> None:
    registry = load_registry()
    by_id = registry_by_id(registry)
    assert set(by_id) == {
        "planet.axial_tilt_deg",
        "planet.rotation_period_days",
        "planet.substellar_longitude_at_epoch_deg",
        "planet.albedo",
        "planet.surface_pressure_atm",
        "planet.co2_mole_fraction",
        "planet.o2_mole_fraction",
        "planet.ar_mole_fraction",
        "planet.ch4_mole_fraction",
        "planet.h2_mole_fraction",
        "planet.he_mole_fraction",
        "planet.ne_mole_fraction",
        "planet.kr_mole_fraction",
        "planet.so2_mole_fraction",
        "planet.nh3_mole_fraction",
    }
    assert by_id["planet.axial_tilt_deg"].group is Layer.ASTRONOMY
    assert by_id["planet.albedo"].group is Layer.ASTRONOMY
    assert consumers_of("planet.albedo", registry) == frozenset({Layer.ASTRONOMY})


def test_parameters_for_group_keeps_registry_order() -> None:
    astronomy = parameters_for_group(Layer.ASTRONOMY)
    climate = parameters_for_group(Layer.CLIMATE)
    assert [parameter.id for parameter in astronomy] == [
        "planet.axial_tilt_deg",
        "planet.substellar_longitude_at_epoch_deg",
        "planet.rotation_period_days",
        "planet.albedo",
    ]
    assert [parameter.id for parameter in climate] == [
        "planet.surface_pressure_atm",
        "planet.co2_mole_fraction",
        "planet.o2_mole_fraction",
        "planet.ar_mole_fraction",
        "planet.ch4_mole_fraction",
        "planet.h2_mole_fraction",
        "planet.he_mole_fraction",
        "planet.ne_mole_fraction",
        "planet.kr_mole_fraction",
        "planet.so2_mole_fraction",
        "planet.nh3_mole_fraction",
    ]


def test_engine_declarations_match_registry() -> None:
    declared: dict[str, set[Layer]] = {}
    for engine in get_all_engines():
        for parameter_id in engine.consumed_parameters:
            declared.setdefault(parameter_id, set()).add(engine.layer)
    registry = load_registry()
    by_id = registry_by_id(registry)
    for parameter in registry.parameters:
        assert set(parameter.consumers) == declared.get(parameter.id, set()), parameter.id
    assert set(declared) <= set(by_id)


def test_storage_paths_resolve_in_templates() -> None:
    registry = load_registry()
    for template in ("minimal", "earthlike"):
        world = _TEMPLATES / template
        for parameter in registry.parameters + registry.creation_only:
            data = yaml.safe_load((world / parameter.storage.file).read_text(encoding="utf-8"))
            values = storage_values(data, parameter.storage.path)
            if template == "minimal" and parameter.id == "planet.co2_mole_fraction":
                assert not values  # Missing CO2 has distinct semantics from explicit zero.
                continue
            if parameter.projection_since == 4 and not values:
                continue  # Optional dry gases may be absent from a template.
            assert values, f"{template} is missing {parameter.id}"
            bounds = parameter.range
            for value in values:
                assert isinstance(value, int | float), f"{parameter.id} is not numeric"
                if bounds is None:
                    continue
                if bounds.minimum is not None:
                    assert value >= bounds.minimum
                if bounds.maximum is not None:
                    assert value <= bounds.maximum
                if bounds.exclusive_minimum is not None:
                    assert value > bounds.exclusive_minimum


def test_unknown_parameter_raises() -> None:
    with pytest.raises(KeyError):
        consumers_of("planet.not_a_parameter")


def _lookup(document: object, key: str) -> object:
    node = document
    for part in key.split("."):
        assert isinstance(node, dict), key
        node = node[part]
    return node


def test_registry_parameters_have_bilingual_labels_and_help() -> None:
    locales = Path("frontend/src/i18n/locales")
    registry = load_registry()
    for locale in ("zh-CN", "en"):
        document = json.loads((locales / locale / "map.json").read_text(encoding="utf-8"))
        for parameter in registry.parameters + registry.creation_only:
            for field in ("label", "help"):
                value = _lookup(document, f"parameterLab.params.{parameter.id}.{field}")
                assert isinstance(value, str), f"{locale} {parameter.id}.{field}"
                assert value.strip(), f"{locale} {parameter.id}.{field} is empty"
                assert "parameterLab" not in value, f"{locale} {parameter.id}.{field}"
