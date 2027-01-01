"""Adopt the products of a completed fast climate trial."""

from __future__ import annotations

import hashlib
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml

from dreamulator.branch_manager import BranchManager
from dreamulator.build_origin import check_write, write_origin
from dreamulator.climate_publication import publish_current_climate, stage_climate_inputs
from dreamulator.climate_trial import (
    CLIMATE_FORCING_FILENAME,
    TrialInputs,
    TrialRequest,
    resolve_trial_source,
    trial_config_json,
)
from dreamulator.engine.base import EngineResult
from dreamulator.gcm.fields import GCM_FIELDS_FILENAME, provenance_path
from dreamulator.io.loader import load_world
from dreamulator.map.export import MESH_FILENAME
from dreamulator.map.layout import PlanetLayout, planet_root_for
from dreamulator.map.models import MapMetadata
from dreamulator.map.plate_io import read_plate_records, write_plates
from dreamulator.models.branch import ClimateSource
from dreamulator.models.layers import Layer, get_layer_index
from dreamulator.parameter_lab import _climate_forcing_path, _write_climate_forcing
from dreamulator.parameter_projection import build_layer_engine
from dreamulator.resolver import LayerResolver

_FAST_MAP_FILES = {
    MESH_FILENAME: "mesh_combined",
    "temperature.png": "temperature_png",
    "precipitation.png": "precipitation_png",
    "koppen.json": "koppen_json",
    "climate_metadata.json": "climate_metadata_json",
    "climate_monthly.npz": "climate_monthly_npz",
    "climate_monthly.msgpack": "climate_monthly_msgpack",
    "climate_yearly.msgpack": "climate_yearly_msgpack",
}


class FastClimateAdoptionError(ValueError):
    """A completed trial cannot be installed under the selected inputs."""


def _sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def adopt_fast_climate(
    world: Path,
    planet: str,
    output: Path,
    new_branch: str | None,
    *,
    save_parameters: bool,
    copy_surface: bool = False,
) -> None:
    """Publish the checked trial products and the inputs needed to rebuild them."""
    request = TrialRequest.model_validate_json((output / "request.json").read_bytes())
    inputs = TrialInputs.model_validate_json((output / "inputs.json").read_bytes())
    parent = request.branch
    check_write(world, parent, "lab", fork=new_branch is not None)
    source = resolve_trial_source(world, planet, parent)
    if not source.primary:
        raise FastClimateAdoptionError("trial_primary_required")
    resolver = LayerResolver(world, parent)
    fork = resolver.get_fork_layer()
    if (
        new_branch is None
        and fork is not None
        and get_layer_index(fork) > get_layer_index(Layer.CLIMATE)
    ):
        raise FastClimateAdoptionError("trial_read_only")
    spin = {
        "axial_tilt_deg": inputs.forcing.axial_tilt_deg,
        "rotation_period_days": inputs.forcing.rotation_period_days,
    }
    if not save_parameters and any(
        getattr(source.config, key) != value for key, value in spin.items()
    ):
        raise FastClimateAdoptionError("trial_parameters_changed")
    # Atmospheric edits must already be present in the target world. A spin
    # override can be stored in a climate branch, but cannot replace its gases.
    if inputs.climate_input is not None:
        atmosphere = source.physical_input()
        if (
            atmosphere.sea_level_pressure_pa != inputs.climate_input.sea_level_pressure_pa
            or atmosphere.co2_mole_fraction != inputs.climate_input.co2_mole_fraction
        ):
            raise FastClimateAdoptionError("trial_source_changed")
    request.forcing.apply(source.config)
    config_hash = hashlib.sha256(
        trial_config_json(source.config, co2_mole_fraction=source.co2_mole_fraction).encode("utf-8")
    ).hexdigest()
    mesh_version = source.mesh_path.stat()
    mesh_hash = _sha256(source.mesh_path)
    if (
        config_hash != inputs.config_sha256
        or (inputs.climate_input is not None and source.physical_input() != inputs.climate_input)
        or (mesh_hash != inputs.mesh_sha256 and mesh_hash != _sha256(output / MESH_FILENAME))
    ):
        raise FastClimateAdoptionError("trial_source_changed")

    branches = BranchManager(world).branches_dir
    active_branch = new_branch if new_branch is not None else parent
    target = branches / active_branch if active_branch else world
    if branches.is_symlink() or target.is_symlink():
        raise FastClimateAdoptionError("trial_branch_failed")
    if new_branch is not None and target.exists():
        raise FastClimateAdoptionError("trial_branch_exists")
    if copy_surface and not (output / "surface.json").is_file():
        raise FastClimateAdoptionError("trial_surface_missing")

    with TemporaryDirectory(prefix=".fast-adopt-", dir=world) as temporary:
        staging = Path(temporary) / world.name
        stage_climate_inputs(world, staging, parent)
        staged = staging / target.relative_to(world)
        if new_branch is not None:
            BranchManager(staging).create_branch(new_branch, Layer.CLIMATE, parent=parent)

        branch_yaml = staged / "branch.yaml"
        extras: list[Path] = []
        if new_branch is None and parent is not None:
            metadata = BranchManager(staging).get_branch(parent)
            if metadata.climate_source is ClimateSource.GCM:
                meta = yaml.safe_load(branch_yaml.read_text(encoding="utf-8"))
                meta["climate_source"] = ClimateSource.ENGINE.value
                branch_yaml.write_text(yaml.safe_dump(meta, sort_keys=False), encoding="utf-8")
                extras.append(branch_yaml)

        _write_climate_forcing(
            staging,
            active_branch,
            {**spin, "solver": "orogen"},
            _climate_forcing_path(staging, parent),
        )
        climate = staged / "layers" / "climate"
        for name in (CLIMATE_FORCING_FILENAME, "terrain_config.yaml"):
            if (path := climate / "input" / name).is_file():
                extras.append(path)
        pin = climate / "input" / GCM_FIELDS_FILENAME
        for path in (pin, provenance_path(pin)):
            path.unlink(missing_ok=True)

        layout = PlanetLayout.for_planet(staged / "maps" / planet, planet)
        for filename, artifact in _FAST_MAP_FILES.items():
            shutil.copyfile(output / filename, layout.path(artifact, for_write=True))
        if copy_surface:
            surface = MapMetadata.model_validate_json((output / "surface.json").read_bytes())
            layout.path("map_yaml").write_text(
                yaml.safe_dump(surface.model_dump(mode="json")), encoding="utf-8"
            )
            shutil.copyfile(output / "elevation.png", layout.path("exchange_png", for_write=True))
            plates = PlanetLayout.for_planet(planet_root_for(source.mesh_path)).read_path(
                "plates_json"
            )
            if plates is not None:
                write_plates(layout.path("plates_json", for_write=True), read_plate_records(plates))

        derived = climate / "derived"
        derived.mkdir(parents=True, exist_ok=True)
        from dreamulator.climate_publication import stage_water_surface

        summary = derived / "climate_summary.yaml"
        shutil.copyfile(output / "climate_summary.yaml", summary)
        outputs = ["climate_summary.yaml"]
        if stage_water_surface(world, parent, planet, layout.root):
            from dreamulator.map.published_terrain import pyramid_root
            from dreamulator.map.terrain_pyramid import build_world_hydrology

            revision = build_world_hydrology(layout.root)
            data = yaml.safe_load(summary.read_bytes())
            data["hydrology_revision"] = revision
            summary.write_text(yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")
            outputs.append((pyramid_root(layout.root) / "current").relative_to(staged).as_posix())
        engine = build_layer_engine(
            staging, Layer.CLIMATE, active_branch, load_world(world).seed.seed
        )
        assert engine is not None
        write_origin(
            engine,
            EngineResult(engine_name="climate", success=True, output_files=outputs),
        )

        current_mesh = source.mesh_path.stat()
        if (current_mesh.st_ino, current_mesh.st_mtime_ns, current_mesh.st_size) != (
            mesh_version.st_ino,
            mesh_version.st_mtime_ns,
            mesh_version.st_size,
        ):
            raise FastClimateAdoptionError("trial_source_changed")

        check_write(world, parent, "lab", fork=new_branch is not None)
        if new_branch is None:
            old_pin = target / "layers" / "climate" / "input" / GCM_FIELDS_FILENAME
            publish_current_climate(
                staged,
                target,
                Path(temporary) / "previous",
                planet,
                tuple(extras),
                (old_pin, provenance_path(old_pin)),
            )
        elif target.exists() or target.is_symlink():
            raise FastClimateAdoptionError("trial_branch_exists")
        else:
            target.parent.mkdir(exist_ok=True)
            staged.rename(target)
