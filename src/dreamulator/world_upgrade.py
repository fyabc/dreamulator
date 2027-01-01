"""Compare authored inputs with a chosen template. Only new copies accept changes."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any, Literal, Self

import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator

from dreamulator.engine.geological import _CONFIG_FLAT_SECTIONS, GeologicalEngine
from dreamulator.engine.physical_inputs import resolve_tidal_lock
from dreamulator.map.geography import load_geography_spec
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import uses_material_plates
from dreamulator.parameter_registry import load_registry, storage_values
from dreamulator.resolver import LayerResolver
from dreamulator.world_creation import PlateAlgorithm, validate_creation_id
from dreamulator.world_snapshot import publish_staged_world, snapshot_world_id

if TYPE_CHECKING:
    from dreamulator.world_copy import CopyPlan

ANGLES = ("spin_axis_ecliptic_longitude_deg", "prime_meridian_phase_at_epoch_deg")
Option = Literal["orientation", "plates"]


class UpgradeCopy(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str
    template: str
    revision: str
    options: list[Option] = Field(max_length=2)
    inputs_only: bool = False

    @model_validator(mode="after")
    def validate_mode(self) -> Self:
        if self.inputs_only == bool(self.options):
            raise ValueError("Choose inputs_only or one or more upgrade options")
        return self


def _read(path: Path | None) -> dict[str, Any]:
    if path is None:
        return {}
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Invalid world input")
    return data


def _locations(data: dict[str, Any]) -> list[str]:
    keys = [
        s
        for s in _CONFIG_FLAT_SECTIONS
        if isinstance(data.get(s), dict) and "plate_algorithm" in data[s]
    ]
    if "plate_algorithm" in data:
        keys.append("")
    return keys


def material_section(config: TerrainPipelineConfig, path: Path) -> str | None:
    """Locate templates that can switch between Material and Cortial in quick mode."""
    from dataclasses import replace

    if config.plate_algorithm not in ("cortial2019", "material") or not path.is_file():
        return None
    if not uses_material_plates(replace(config, plate_algorithm="material")):
        return None
    locations = _locations(_read(path))
    return locations[-1] if locations else None


def write_plate_algorithm(staged: Path, section: str, algorithm: PlateAlgorithm) -> None:
    from ruamel.yaml import YAML

    editor = YAML()
    editor.preserve_quotes = True
    path = staged / "layers/geological/input/terrain_config.yaml"
    data = editor.load(path.read_text(encoding="utf-8"))
    (data[section] if section else data)["plate_algorithm"] = algorithm
    with path.open("w", encoding="utf-8") as stream:
        editor.dump(data, stream)


def _profile(resolver: LayerResolver) -> dict[str, Any]:
    # Resolve each file separately so that a partial override inherits the other inputs.
    world = resolver.world_dir
    stellar = resolver.find_input_file("astronomy", "stellar.yaml")
    planets = resolver.find_input_file("geological", "planets.yaml")
    terrain = resolver.find_input_file("geological", "terrain_config.yaml")
    geo = resolver.find_input_file("geological", "geography.yaml")
    sources = resolver.find_input_file("geological", "elevation_imports.yaml")
    engine = GeologicalEngine(
        world,
        0,
        layer_input_dirs={
            key: path.parent
            for key, path in (("astronomy", stellar), ("geological", planets))
            if path is not None
        },
    )

    planet: dict[str, Any] = next(iter(_read(planets).get("planets", [])), {})
    body_id = planet.get("id")
    sky = _read(stellar)
    body = next((b for b in sky.get("bodies", []) if b.get("id") == body_id), None)
    cfg = (
        TerrainPipelineConfig.from_yaml(terrain, world_seed=0)
        if terrain
        else (
            TerrainPipelineConfig.from_planet_config(planet) if planet else TerrainPipelineConfig()
        )
    )
    cfg.geography = load_geography_spec(geo)
    if body_id and stellar:
        resolve_tidal_lock(engine, cfg, body_id)
    imported = cfg.elevation_source != "generated" or body_id in _read(sources)
    algo = cfg.plate_algorithm
    # Test the proposed algorithm against the source world’s own constraints.
    cfg.plate_algorithm = "material"
    material = uses_material_plates(cfg)
    raw = _read(terrain)
    locations = _locations(raw)
    registry = load_registry()
    values: dict[str, Any] = {}
    for spec in registry.parameters + registry.creation_only:
        if spec.storage.path[:2] != ["planets", "*"] or spec.type != "number":
            continue
        matches = storage_values(planet, spec.storage.path[2:])
        if matches and type(matches[0]) in (int, float):
            values[spec.id] = matches[0]
    if cfg.tidally_locked:
        observer = "locked"
    elif not body:
        observer = "noBody"
    else:
        observer = "satellite" if body.get("body_type") == "natural_satellite" else "planet"
    return {
        "planet": body_id,
        "algorithm": algo,
        "cells": cfg.num_nodes,
        "section": locations[-1] if locations else "",
        "explicit": bool(locations),
        "terrain": bool(terrain),
        "material": material,
        "imported": imported,
        "orientation": {key: (body or {}).get(key) for key in ANGLES},
        "observer": observer,
        "values": values,
    }


def inspect_inputs(world: Path, reference: Path, branch: str | None = None) -> dict[str, Any]:
    """Same input-only comparison in CLI, HTTP, static exports and browser workers."""
    resolver = LayerResolver(world, branch)
    current = _profile(resolver)
    target = _profile(LayerResolver(reference))
    protected = world.name == "earth" or bool(_read(world / "world.yaml").get("reference_anchor"))
    options: list[str] = []
    missing = {
        key: value
        for key, value in target["orientation"].items()
        if current["orientation"][key] is None and value is not None
    }
    if current["observer"] != "planet" or target["observer"] != "planet":
        missing = {}
    if missing and not protected:
        options.append("orientation")
    offers_material = target["explicit"] and target["material"] and not target["imported"]
    if current["imported"]:
        plate_state = "imported"
    elif current["algorithm"] == "material" and not current["material"]:
        plate_state = "inactive"
    elif current["algorithm"] != "cortial2019" or not offers_material:
        plate_state = "same" if current["algorithm"] == target["algorithm"] else "custom"
    elif not current["planet"] or not current["terrain"] or not current["material"]:
        plate_state = "unsupported"
    else:
        plate_state = "optional"
        if not protected:
            options.append("plates")
    report = {
        "current": current,
        "target": target,
        "missing": missing,
        "options": options,
        "plates": plate_state,
        "protected": protected,
    }
    digest = sha256(json.dumps(report, sort_keys=True, allow_nan=False).encode())
    digest.update(sha256((world / "world.yaml").read_bytes()).digest())
    for layer, filename in (
        ("astronomy", "stellar.yaml"),
        ("geological", "planets.yaml"),
        ("geological", "terrain_config.yaml"),
    ):
        path = resolver.find_input_file(layer, filename)
        if path:
            digest.update(sha256(path.read_bytes()).digest())
    impact = {}
    if plate_state == "optional":
        impact["plates"] = (
            "Rebuild from geology. Land, climate, ecosystems, cities and camera targets may change."
        )
    if missing:
        impact["orientation"] = (
            "Rebuild from astronomy. Sky orientation and downstream results may change."
        )
    return {**report, "impact": impact, "revision": digest.hexdigest()}


def check_upgrade(world: Path, template: str, branch: str | None = None) -> dict[str, Any]:
    return _review(world, template, branch)[0]


def _review(world: Path, template: str, branch: str | None) -> tuple[dict[str, Any], CopyPlan]:
    from dreamulator.world_copy import plan_copy
    from dreamulator.world_manager import WorldManager, _templates_dir

    if branch is not None:
        snapshot_world_id(branch)
        if (world / "branches" / branch).is_symlink():
            raise ValueError("Invalid branch")
    if world.is_symlink():
        raise ValueError("Invalid world")
    info = WorldManager.get_template(template)
    reference = _templates_dir() / info.id
    plan = plan_copy(LayerResolver(world, branch))
    if plan.summary["merged"]:
        # Template comparison reads complete YAML files. Supply only the effective
        # configuration here, never the potentially large source heightmaps.
        with TemporaryDirectory() as temporary:
            view = Path(temporary)
            for key, source in plan.files.items():
                if key == "world.yaml" or key.endswith(".yaml"):
                    (view / key).parent.mkdir(parents=True, exist_ok=True)
                    (view / key).write_bytes(
                        source if isinstance(source, bytes) else source.read_bytes()
                    )
            report = inspect_inputs(view, reference)
            if world.name == "earth":
                report.update(protected=True, options=[])
    else:
        report = inspect_inputs(world, reference, branch)
    report["migration"] = plan.summary
    report["revision"] = sha256((report["revision"] + plan.revision).encode()).hexdigest()
    return report, plan


def _apply(staged: Path, request: UpgradeCopy, report: dict[str, Any]) -> None:
    from ruamel.yaml import YAML

    from dreamulator.io.loader import load_yaml_model
    from dreamulator.models.stellar import StellarSystem

    editor = YAML()
    editor.preserve_quotes = True
    if "orientation" in request.options:
        path = staged / "layers/astronomy/input/stellar.yaml"
        data = editor.load(path.read_text(encoding="utf-8"))
        body = next(b for b in data["bodies"] if b["id"] == report["current"]["planet"])
        body.update(report["missing"])
        with path.open("w", encoding="utf-8") as stream:
            editor.dump(data, stream)
        load_yaml_model(path, StellarSystem)
    if "plates" in request.options:
        write_plate_algorithm(staged, report["current"]["section"], "material")


def create_upgrade_copy(world: Path, request: UpgradeCopy, branch: str | None = None) -> Path:
    """Publish only after the staged inputs match the reviewed revision."""
    if world.is_symlink() or world.resolve().parent != world.parent.resolve():
        raise ValueError("Invalid source world")
    destination = world.parent / validate_creation_id(request.name)
    if destination.exists():
        raise FileExistsError(request.name)
    report, plan = _review(world, request.template, branch)
    if report["revision"] != request.revision:
        raise ValueError("stale")
    if report["protected"] or not set(request.options).issubset(report["options"]):
        raise ValueError("unavailable")
    if plan.summary["bytes"] > plan.summary["available"]:
        raise ValueError("capacity")
    with TemporaryDirectory(prefix=".trial-", dir=world.parent) as temporary:
        staged = Path(temporary)
        plan.stage(staged)
        data = _read(staged / "world.yaml")
        now = datetime.now(UTC).isoformat()
        data["metadata"].update(
            name=request.name, description=request.name, created=now, modified=now
        )
        (staged / "world.yaml").write_text(
            yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8"
        )
        if not request.inputs_only:
            _apply(staged, request, report)
            updated = check_upgrade(staged, request.template)
            if set(updated["options"]).intersection(request.options):
                raise ValueError("invalid")
        if check_upgrade(world, request.template, branch)["revision"] != request.revision:
            raise ValueError("stale")
        return publish_staged_world(staged, destination)
