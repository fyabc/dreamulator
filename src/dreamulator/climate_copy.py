"""Local, transactional upgrade from a verified astronomical and geological baseline."""

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Any

import yaml

from dreamulator.build_origin import ORIGIN, PIN, read_origin
from dreamulator.engine import get_all_engines
from dreamulator.engine.pipeline import run_pipeline
from dreamulator.io.loader import load_world
from dreamulator.map.export import MESH_FILENAME, save_surface_grid
from dreamulator.models.layers import LAYER_DEPENDENCIES, Layer
from dreamulator.resolver import LayerResolver
from dreamulator.terrain_reuse import _file, _grid, _outputs, inspect_terrain_reuse
from dreamulator.world_copy import _digest, plan_copy
from dreamulator.world_creation import BROWSER_MAX_TERRAIN_FACE, validate_creation_id
from dreamulator.world_snapshot import publish_staged_world, snapshot_world_id

_STAGING = ".climate-copy-"
_REQUIRED = {
    "climate": "climate_summary.yaml",
    "ecology": "ecology_summary.yaml",
    "civilization": "settlements.json",
}
_DOWNSTREAM = list(_REQUIRED)


def _baseline(resolver: LayerResolver) -> dict[str, Any]:
    report = inspect_terrain_reuse(resolver.world_dir, resolver.branch_name)
    if report["status"] != "ready":
        raise ValueError(f"Terrain reuse {report['status']} at {report['step']}")
    return _checked_baseline(resolver, report)


def _checked_baseline(resolver: LayerResolver, report: dict[str, Any]) -> dict[str, Any]:
    revisions = {}
    auxiliary = {}
    for layer in ("astronomy", "geological"):
        directory = resolver.find_derived_dir(layer)
        if not directory:
            raise ValueError("Missing saved baseline")
        revisions[layer] = read_origin(directory / ORIGIN, layer)["revision"]
        # Sky background and map metadata are needed by the viewer but are not
        # immutable producer outputs in older records. Preserve their bytes here.
        if layer == "astronomy" and (directory / "sky_background.yaml").is_file():
            auxiliary["sky"] = _digest(_file(directory, "sky_background.yaml"))
        if layer == "geological":
            auxiliary["map"] = _digest(
                _file(directory.parents[2], f"maps/{report['planet']}/map.yaml")
            )
    baseline = {"format": 1, "revisions": revisions, "surface": report, "auxiliary": auxiliary}
    marker = resolver.world_dir / PIN
    if marker.exists() and json.loads(_file(resolver.world_dir, PIN).read_bytes()) != baseline:
        raise ValueError("Pinned baseline does not match the source")
    return baseline


def _pin_revision(pinned: bool, payload: str) -> str:
    return hashlib.sha256(f"{pinned}:{payload}".encode()).hexdigest()


def review_terrain_pin(
    world: Path, branch: str | None = None, *, browser: bool = False
) -> dict[str, Any]:
    """Bind confirmation to the verified upstream revision and the observed pin state."""
    report = inspect_terrain_reuse(world, branch)
    if branch is not None or report["status"] != "ready":
        return report
    try:
        pin = _checked_baseline(LayerResolver(world), report)
        payload = json.dumps(pin, sort_keys=True)
        pinned = (world / PIN).exists()
        revision = _pin_revision(pinned, payload)
        return {
            **report,
            "pinned": pinned,
            "pin_revision": revision,
            **({"pin_json": payload} if browser else {}),
        }
    except (ValueError, OSError, KeyError, RecursionError):
        return {"status": "invalid", "step": "origin"}


def set_terrain_pin(world: Path, *, pinned: bool, revision: str) -> None:
    """Change only the base-world marker. Never rewrite a receipt or rebuild a layer."""
    pin = _baseline(LayerResolver(world))
    marker = world / PIN
    current = marker.exists()
    payload = json.dumps(pin, sort_keys=True)
    if current == pinned or _pin_revision(current, payload) != revision:
        raise ValueError("stale")
    if not pinned:
        marker.unlink()
        return
    with NamedTemporaryFile(dir=marker.parent, delete=False) as temp:
        temp.write(payload.encode())
    path = Path(temp.name)
    try:
        path.replace(marker)
    finally:
        path.unlink(missing_ok=True)


def _transfer(resolver: LayerResolver, staged: Path, pin: dict[str, Any]) -> None:
    planet = pin["surface"]["planet"]
    for layer, revision in pin["revisions"].items():
        source = resolver.find_derived_dir(layer)
        if source is None:
            raise ValueError("Missing saved baseline")
        directory = staged / "layers" / layer / "derived"
        directory.mkdir(parents=True)
        record = read_origin(source / ORIGIN, layer)
        if record["revision"] != revision:
            raise ValueError("Baseline changed during copy")
        for name in (ORIGIN, ".input-projection.json", "sky_background.yaml"):
            if name == ORIGIN or (source / name).is_file():
                shutil.copyfile(_file(source, name), directory / name)
        for key in record["outputs"]:
            if layer == "astronomy" and key in {
                "stellar_derived.yaml",
                "habitable_zones.yaml",
                "system_catalog.yaml",
            }:
                shutil.copyfile(_file(source, key), directory / key)
            elif layer == "geological" and key.startswith(
                (f"maps/{planet}/terrain/", f"maps/{planet}/geology/")
            ):
                artifact = _file(source.parents[2], key)
                target = staged / key
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(artifact, target)
            else:
                raise ValueError(f"Unexpected baseline artifact: {key}")
        if layer == "geological":
            old = source.parents[2] / "maps" / planet
            new = staged / "maps" / planet
            shutil.copyfile(_file(old, "map.yaml"), new / "map.yaml")
            # The diagnostic reader strips every dynamic column before unpacking.
            mesh, digest = _grid(old)
            if digest != record["surface"]["sha256"]:
                raise ValueError("Simulation grid changed during copy")
            save_surface_grid(new / "mesh" / MESH_FILENAME, mesh)
    (staged / PIN).write_text(json.dumps(pin, sort_keys=True), encoding="utf-8")


def stage_browser_terrain(source: Path, staged: Path, cells: int) -> dict[str, Any]:
    """Prepare the verified simulation grid in a disposable worker filesystem."""
    if not staged.parent.name.startswith(_STAGING) or source == staged:
        raise ValueError("Invalid browser staging area")
    resolver = LayerResolver(source)
    pin = _baseline(resolver)
    surface = pin["surface"]
    if (
        surface.get("face_pixels", 0) > BROWSER_MAX_TERRAIN_FACE
        or 6 * surface["face_size"] ** 2 != cells
    ):
        raise ValueError("Unsupported browser terrain resolution")
    _transfer(resolver, staged, pin)
    neighborhood = "layers/astronomy/derived/galaxy_neighborhood.json"
    if (source / neighborhood).is_file():
        shutil.copyfile(_file(source, neighborhood), staged / neighborhood)
    return pin


def validate_stage(staged: Path, seed: int, engines: list[str]) -> None:
    """Only a pristine, unpublished copy may consume compatible older producers."""
    # Browser adoption publishes climate first. Only its disposable worker may
    # stage either half separately. Ordinary climate upgrades require all three.
    browser = staged.parent.name == ".climate-copy-browser"
    continuing = browser and engines == _DOWNSTREAM[1:]
    if (
        not staged.parent.name.startswith(_STAGING)
        or not (engines == _DOWNSTREAM or continuing or (browser and engines == ["climate"]))
        or seed != load_world(staged).seed.seed
        or any(
            (staged / "layers" / name / "derived").exists()
            for name in (engines if continuing else _DOWNSTREAM)
        )
    ):
        raise ValueError("Invalid climate upgrade staging area")
    if continuing:
        verify_climate_copy(staged, json.loads(_file(staged, PIN).read_bytes()), climate_only=True)
        return
    pin = _baseline(LayerResolver(staged))
    planet = staged / "maps" / pin["surface"]["planet"]
    if json.loads(_file(staged, PIN).read_bytes()) != pin or any(
        (planet / name).exists() for name in ("refinement", "climate")
    ):
        raise ValueError("Invalid staged terrain pin")


def verify_climate_copy(staged: Path, pin: dict[str, Any], *, climate_only: bool = False) -> None:
    if _baseline(LayerResolver(staged)) != pin or json.loads((staged / PIN).read_bytes()) != pin:
        raise ValueError("Fixed baseline changed during rebuild")
    revisions = dict(pin["revisions"])
    for name in _DOWNSTREAM[:1] if climate_only else _DOWNSTREAM:
        directory = staged / "layers" / name / "derived"
        record = read_origin(directory / ORIGIN, name)
        upstream = {key.value: revisions[key.value] for key in LAYER_DEPENDENCIES[Layer(name)]}
        if record["upstream"] != upstream or not _outputs(directory, record, {_REQUIRED[name]}):
            raise ValueError(f"Inconsistent {name} generation record")
        revisions[name] = record["revision"]
    planet = staged / "maps" / pin["surface"]["planet"]
    _file(planet, "climate/climate_monthly.npz")
    if "face_pixels" in pin["surface"]:
        from dreamulator.map.terrain_pyramid import TerrainPyramid

        path = staged / "layers/climate/derived/climate_summary.yaml"
        if TerrainPyramid(planet).revision != yaml.safe_load(path.read_bytes()).get(
            "hydrology_revision"
        ):
            raise ValueError("Missing or inconsistent global water")


def create_climate_copy(world: Path, name: str, branch: str | None = None) -> Path:
    """Keep the source untouched and publish a complete independent world or nothing."""
    destination = world.parent / validate_creation_id(name)
    if destination.exists() or destination.is_symlink():
        raise FileExistsError(f"World already exists: {name}")
    resolver = LayerResolver(world, snapshot_world_id(branch) if branch is not None else None)
    pin = _baseline(resolver)
    plan = plan_copy(resolver)
    if plan.summary["bytes"] > plan.summary["available"]:
        raise ValueError("Insufficient free space for inputs")
    with TemporaryDirectory(prefix=_STAGING, dir=world.parent) as temporary:
        staged = Path(temporary) / name
        plan.stage_as(staged, name)
        _transfer(resolver, staged, pin)
        results = run_pipeline(
            get_all_engines(),
            staged,
            load_world(staged).seed.seed,
            start_layer="climate",
            force=True,
            staged_climate_copy=True,
        )
        for result in results:
            if not result.success:
                raise ValueError(f"{result.engine_name} failed: {' '.join(result.warnings)}")
        if [result.engine_name for result in results] != _DOWNSTREAM:
            raise ValueError("Incomplete climate upgrade")
        verify_climate_copy(staged, pin)
        if plan_copy(resolver).revision != plan.revision or _baseline(resolver) != pin:
            raise ValueError("Source changed during upgrade")
        return publish_staged_world(staged, destination)
