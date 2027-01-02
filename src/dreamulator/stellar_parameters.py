"""Read the authored star constraints separately from the generated catalog."""

from __future__ import annotations

import json
import os
from hashlib import sha256
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat

from dreamulator.build_origin import terrain_pinned
from dreamulator.engine.orbit_preview import preview_body, preview_orbit, preview_system_star
from dreamulator.engine.stellar_physics import EARTH_RADIUS_KM
from dreamulator.engine.system_structure import propose_body
from dreamulator.io.loader import load_world
from dreamulator.models.layers import Layer, get_layer_index
from dreamulator.models.planet import Planet, PlanetType
from dreamulator.models.stellar import StellarSystem
from dreamulator.resolver import LayerResolver
from dreamulator.world_parameters import _input_editor, _save_input


class NewBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    name: str
    preset: str
    parent: str


class Addition(BaseModel):
    model_config = ConfigDict(extra="forbid")
    structure: Literal["add"]
    revision: str
    values: NewBody


class Removal(BaseModel):
    model_config = ConfigDict(extra="forbid")
    structure: Literal["remove"]
    revision: str
    target: str
    confirmed: list[str]


def _protected(resolver: LayerResolver, data: dict[str, Any], geology: Any) -> dict[str, str]:
    """Protect authored targets, map products and references inherited by other branches."""
    root = resolver.world_dir
    planets = (geology or {}).get("planets") or []
    ids = {p["id"] for p in planets}
    assets = set(load_world(root).planet_ids)
    branches: set[str] = set()
    for folder in [root, *(root / "branches").glob("*")]:
        for key in ids:
            if (folder / "maps" / key).exists():
                assets.add(key)
        if (
            folder == root
            or folder.name == resolver.branch_name
            or not (folder / "branch.yaml").is_file()
        ):
            continue
        other = LayerResolver(root, folder.name)
        for layer, file, field, keyname in (
            ("astronomy", "stellar.yaml", "orbits", "body_id"),
            ("geological", "planets.yaml", "planets", "id"),
        ):
            doc = other.load_layer_yaml(layer, file) or {}
            if not isinstance(doc, dict):
                branches.update(ids)
                continue
            branches.update(p[keyname] for p in doc.get(field) or [])
    for directory in {
        root / "packs",
        Path(os.environ.get("DREAMULATOR_PACKS_DIR") or root / "packs"),
    }:
        for meta in directory.glob("*/input/meta.json"):
            try:
                contents = meta.read_text(encoding="utf-8")
                assets.update(key for key in ids if json.dumps(key, ensure_ascii=False) in contents)
            except OSError:
                assets.update(ids)
    protected = {key: "branch" for key in ids & branches}
    protected.update({key: "assets" for key in ids & assets})
    if planets:
        protected[planets[0]["id"]] = "primary"
    for entry in data.get("orbits") or []:
        if entry["body_id"] not in ids:
            protected[entry["body_id"]] = "unsupported"
    return protected


class StellarValues(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    mass: FiniteFloat | None = None
    luminosity: FiniteFloat | None = None
    temperature: FiniteFloat | None = None
    age_gyr: FiniteFloat
    metallicity: FiniteFloat


class PhysicalValues(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mass: FiniteFloat = Field(gt=0, strict=True)
    radius: FiniteFloat = Field(gt=0, strict=True)
    planet_type: PlanetType


class PhysicalUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: str
    physical_id: str
    values: PhysicalValues


class OrbitValues(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    basis: Literal["axis", "period", "flux", "apsides"]
    axis: FiniteFloat | None = None
    period: FiniteFloat | None = None
    flux: FiniteFloat | None = None
    near: FiniteFloat | None = None
    far: FiniteFloat | None = None
    eccentricity: FiniteFloat | None = None
    inclination_deg: FiniteFloat
    longitude_ascending_node_deg: FiniteFloat
    argument_of_periapsis_deg: FiniteFloat
    mean_anomaly_epoch_deg: FiniteFloat


class OrbitUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: str
    body_id: str
    values: OrbitValues


def orbit_bodies(data: dict[str, Any], geology: Any) -> list[dict[str, Any]]:
    bodies = {
        b["id"]: {k: b[k] for k in ("id", "name", "mass_earth", "radius_km") if k in b}
        for b in data.get("bodies") or []
    }
    for planet in (geology or {}).get("planets") or []:
        body = bodies.setdefault(planet["id"], {"id": planet["id"]})
        body["planet_type"] = planet.get("planet_type", "terrestrial")
        if planet.get("name"):
            body["name"] = planet["name"]
        if planet.get("mass") is not None:
            body["mass_earth"] = planet["mass"]
        if planet.get("radius") is not None:
            body["radius_earth"] = planet["radius"]
            body["radius_km"] = planet["radius"] * EARTH_RADIUS_KM
    return list(bodies.values())


def _revision(raw: bytes, bodies: list[dict[str, Any]]) -> str:
    return sha256(raw + json.dumps(bodies, sort_keys=True).encode()).hexdigest()


class StellarUpdate(BaseModel):
    revision: str
    star_id: str
    values: StellarValues


def stellar_settings(resolver: LayerResolver, *, reference: bool) -> dict[str, Any]:
    source = resolver.find_input_file("astronomy", "stellar.yaml")
    if source is None or not source.resolve().is_relative_to(resolver.world_dir.resolve()):
        raise ValueError("Missing stellar input")
    relative = source.relative_to(resolver.world_dir).as_posix()
    _, _, editor = _input_editor(resolver, relative, layer="astronomy")
    raw = source.read_bytes()
    data = editor.load(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Invalid stellar input")
    inherited = bool(data.get("_inherit"))
    if inherited:
        data = resolver.load_layer_yaml("astronomy", "stellar.yaml")
    system = StellarSystem.model_validate(data)
    geology = resolver.load_layer_yaml("geological", "planets.yaml")
    bodies = orbit_bodies(data, geology)
    fork = resolver.get_fork_layer()
    locked = fork is not None and get_layer_index(fork) > get_layer_index(Layer.ASTRONOMY)
    return {
        "stars": [star.model_dump(mode="json", exclude_none=True) for star in system.stars],
        "orbits": data.get("orbits") or [],
        "epoch": (data.get("reference_epoch") or {}).get("label"),
        "bodies": bodies,
        "protected": {} if reference else _protected(resolver, data, geology),
        "revision": _revision(raw, bodies),
        "read_only": reference or inherited or locked or terrain_pinned(resolver),
        "source": relative,
    }


class StellarEditConflictError(PermissionError):
    """The draft is based on a superseded version of the stellar or planet files."""


def write_stellar_settings(
    resolver: LayerResolver,
    settings: dict[str, Any],
    update: StellarUpdate | OrbitUpdate | PhysicalUpdate | Addition | Removal,
) -> None:
    source, path, editor = _input_editor(resolver, settings["source"], layer="astronomy")
    raw = source.read_bytes()
    if terrain_pinned(resolver) or settings["read_only"]:
        raise PermissionError("Read-only stellar input")
    if update.revision != _revision(raw, settings["bodies"]):
        raise StellarEditConflictError("Stellar settings changed since they were opened")
    data = editor.load(raw.decode("utf-8"))
    if isinstance(update, (PhysicalUpdate, Addition, Removal)):
        geo = resolver.find_input_file("geological", "planets.yaml")
        if geo is None or not geo.resolve().is_relative_to(resolver.world_dir.resolve()):
            raise ValueError("Missing planet input")
        _, target, yaml = _input_editor(resolver, geo.relative_to(resolver.world_dir).as_posix())
        geology = yaml.load(geo.read_text(encoding="utf-8"))
        if geology.get("_inherit"):
            raise PermissionError("Inherited planet input")
        if orbit_bodies(data, geology) != settings["bodies"]:
            raise StellarEditConflictError("Planet settings changed since they were opened")
        if isinstance(update, (Addition, Removal)):
            _change_structure(data, geology, settings, update)
            changed = True
        else:
            changed = _change_physical(data, geology, settings, update)
        if changed:
            StellarSystem.model_validate(data)
            owned = path.exists()
            _save_input(source, path, editor, data)
        try:
            _save_input(geo, target, yaml, geology)
        except Exception:
            if changed:
                if owned:
                    path.write_bytes(raw)
                else:
                    path.unlink()
            raise
        return
    if isinstance(update, OrbitUpdate):
        result = preview_orbit(settings, update.body_id, update.values.model_dump())
        _apply_orbit(data, result)
        StellarSystem.model_validate(data)
        _save_input(source, path, editor, data)
        return
    selected = [star for star in data["stars"] if star["id"] == update.star_id]
    if len(selected) != 1 or selected[0].get("luminosity_class", "V") != "V":
        raise ValueError("Expected a unique main sequence star")
    values = update.values.model_dump(exclude_none=True)
    preview = preview_system_star(settings, update.star_id, values)
    for orbit in preview["orbits"]:
        if orbit["collision"]:
            raise ValueError("Orbit intersects the star")
        if orbit["elements"].get("orbit_constraint"):
            _apply_orbit(data, orbit)
    star = selected[0]
    for key in ("radius", "mass", "luminosity", "temperature"):
        if key not in values:
            star.pop(key, None)
    star.update(values)
    StellarSystem.model_validate(data)
    _save_input(source, path, editor, data)


def _apply_orbit(data: dict[str, Any], result: dict[str, Any]) -> None:
    if result["collision"]:
        raise ValueError("Orbit intersects primary")
    target = next(o for o in data["orbits"] if o["body_id"] == result["id"])
    target.pop("orbit_constraint", None)
    target.update(result["elements"])


def _change_physical(
    data: dict[str, Any], geology: dict[str, Any], settings: dict[str, Any], update: PhysicalUpdate
) -> bool:
    planets = [p for p in geology["planets"] if p["id"] == update.physical_id]
    if len(planets) != 1:
        raise ValueError("Expected one planet input")
    values = update.values.model_dump(mode="json")
    result = preview_body(settings, update.physical_id, values)
    planets[0].update(values)
    Planet.model_validate(planets[0])
    changed = False
    for orbit in result["orbits"]:
        if orbit["collision"]:
            raise ValueError("Orbit intersects primary")
        if (orbit["elements"].get("orbit_constraint") or {}).get("basis") == "period":
            entry = next(o for o in data["orbits"] if o["body_id"] == orbit["id"])
            if entry["semi_major_axis_au"] != orbit["axis"]:
                entry["semi_major_axis_au"] = orbit["axis"]
                changed = True
    return changed


def _change_structure(
    data: dict[str, Any],
    geology: dict[str, Any],
    settings: dict[str, Any],
    update: Addition | Removal,
) -> None:
    if isinstance(update, Addition):
        plan = propose_body(settings, update.values.model_dump())
        Planet.model_validate(plan["planet"])
        geology["planets"].append(plan["planet"])
        data.setdefault("bodies", []).append(plan["body"])
        data.setdefault("orbits", []).append(plan["orbit"])
        return
    target = update.target
    orbits = data["orbits"]
    ids = {target, *(o["body_id"] for o in orbits if o["parent_id"] == target)}
    if sorted(ids) != sorted(update.confirmed) or ids.intersection(settings["protected"]):
        raise PermissionError("Protected body or unconfirmed satellites")
    if any(o["parent_id"] in ids and o["body_id"] not in ids for o in orbits):
        raise ValueError("Unsupported descendants")
    for rows, field in (
        (orbits, "body_id"),
        (geology["planets"], "id"),
        (data.get("bodies", []), "id"),
    ):
        if any(sum(row[field] == key for row in rows) != 1 for key in ids):
            raise ValueError("Incomplete or ambiguous body")
        rows[:] = [row for row in rows if row[field] not in ids]
    if any(p["orbits"] in ids for p in geology["planets"]):
        raise ValueError("Remaining references")
