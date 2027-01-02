"""Read and save registry parameters for the parameter lab.

The lab edits the parameters of one selected planet. Values are stored in the
single authored location declared by the registry; saves preserve YAML
comments, check a content revision, and can create a new branch at the
earliest consumer layer.

This is the backend counterpart of ``parameter_registry.py``; the frontend
imports the same registry for grouping and labels.
"""

from __future__ import annotations

import hashlib
import shutil
import time
from collections.abc import Callable, Mapping, MutableMapping
from functools import partial
from io import StringIO
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any, NamedTuple

import yaml

from dreamulator.branch_manager import BranchManager
from dreamulator.build_origin import CONTRACT, terrain_pinned
from dreamulator.climate_trial import CLIMATE_FORCING_FILENAME, BranchClimateForcing
from dreamulator.gcm.fields import local_gcm_pin
from dreamulator.models.branch import ClimateSource
from dreamulator.models.layers import Layer, get_layer_index
from dreamulator.parameter_registry import (
    CO2_PARAMETER,
    EpsSurfaceSpec,
    ParameterSpec,
    balanced_mixture,
    carbon_budget,
    load_registry,
    validate_parameter_value,
)
from dreamulator.resolver import LayerResolver
from dreamulator.world_parameters import WorldGridUpdate, read_world_parameters, write_world_grid


class ParameterLabConflictError(ValueError):
    """The storage files changed since the lab opened."""


class ParameterLabReadOnlyError(ValueError):
    """The selected world or parameter cannot be written."""


class ParameterLabUnavailableError(ValueError):
    """The selected planet is not defined in the parameter storage."""


def storage_location(spec: ParameterSpec) -> tuple[Layer, str]:
    """Split a registry storage file into its layer and input-relative path."""
    parts = Path(spec.storage.file).parts
    for index, part in enumerate(parts):
        if part == "layers" and index + 2 < len(parts) and parts[index + 2] == "input":
            layer = Layer(parts[index + 1])
            relative = "/".join(parts[index + 3 :])
            return layer, relative
    raise ValueError(f"Storage file is not an authored layer input: {spec.storage.file}")


def _effective_path(resolver: LayerResolver, spec: ParameterSpec) -> Path | None:
    layer, relative = storage_location(spec)
    return resolver.find_input_file(layer, relative)


def _target_path(world_dir: Path, branch: str | None, spec: ParameterSpec) -> Path:
    scope = world_dir / "branches" / branch if branch else world_dir
    return scope / spec.storage.file


def _revision(paths: list[Path], world_dir: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(set(paths)):
        try:
            relative = path.resolve().relative_to(world_dir.resolve())
        except ValueError:
            relative = Path(path.name)
        digest.update(relative.as_posix().encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def _load_yaml(path: Path) -> Any:
    return yaml.safe_load(path.read_text(encoding="utf-8")) or {}


def _planet_entries(document: Any) -> list[MutableMapping[str, Any]]:
    if not isinstance(document, Mapping):
        return []
    planets = document.get("planets")
    if not isinstance(planets, list):
        return []
    return [
        item for item in planets if isinstance(item, MutableMapping) and item.get("id") is not None
    ]


def _planet_entry(document: Any, planet_id: str) -> MutableMapping[str, Any] | None:
    return next((item for item in _planet_entries(document) if str(item["id"]) == planet_id), None)


def _planet_path_tail(spec: ParameterSpec) -> list[str | int] | None:
    path = spec.storage.path
    if len(path) >= 2 and path[0] == "planets" and path[1] == "*":
        return path[2:]
    return None


def _read_value(entry: MutableMapping[str, Any], tail: list[str | int]) -> Any:
    node: Any = entry
    for segment in tail:
        if isinstance(segment, str):
            if not isinstance(node, MutableMapping) or segment not in node:
                return None
            node = node[segment]
        elif isinstance(segment, int):
            if not isinstance(node, list) or not (-len(node) <= segment < len(node)):
                return None
            node = node[segment]
        else:
            return None
    return node


def _write_value(entry: MutableMapping[str, Any], tail: list[str | int], value: float) -> None:
    if not tail:
        raise ValueError("Parameter storage path must point to a scalar")
    node: Any = entry
    for segment in tail[:-1]:
        if not isinstance(segment, str):
            raise ValueError("Nested parameter paths must be mappings")
        child = node.get(segment)
        if not isinstance(child, MutableMapping):
            child = {}
            node[segment] = child
        node = child
    leaf = tail[-1]
    if not isinstance(leaf, str):
        raise ValueError("Parameter storage path must end in a mapping key")
    node[leaf] = value


def _first_planet_id(resolver: LayerResolver) -> str | None:
    for spec in load_registry().parameters:
        path = _effective_path(resolver, spec)
        if path is None or not path.is_file():
            continue
        entry = _planet_entries(_load_yaml(path))
        if entry:
            return str(entry[0]["id"])
    return None


def _param_editable(
    spec: ParameterSpec,
    *,
    read_only: bool,
    value: Any,
    fork_layer: Layer | None,
) -> tuple[bool, str | None]:
    if value is None:
        return False, "missing"
    if read_only:
        return False, "read_only"
    if fork_layer is not None:
        earliest = min(get_layer_index(layer) for layer in spec.consumers)
        if earliest < get_layer_index(fork_layer):
            return False, "fork"
    return True, None


def _is_inherited_path(world_dir: Path, branch: str | None, path: Path | None) -> bool:
    """True when a branch reads a value from an upstream scope rather than its own dir."""
    if branch is None or path is None:
        return False
    branch_scope = (world_dir / "branches" / branch).resolve()
    try:
        path.resolve().relative_to(branch_scope)
    except ValueError:
        return True
    return False


def _param_status(editable: bool, reason: str | None, *, inherited: bool) -> str:
    if reason in {"missing", "read_only", "fork"}:
        return reason
    if not editable:
        return reason or "missing"
    return "inherited" if inherited else "editable"


def validate_eps_surface(values: dict[str, float]) -> dict[str, float]:
    """Check complete EPS settings including the temperature-dependent albedo bounds."""
    specs = load_registry().eps_surface
    if not isinstance(values, dict) or set(values) != {spec.id[4:] for spec in specs}:
        raise ValueError("Incomplete EPS surface settings")
    for spec in specs:
        validate_parameter_value(spec, values[spec.id[4:]])
    if (
        values["cold_snow_albedo"] < values["melting_snow_albedo"]
        or values["maximum_ice_albedo"] < values["melting_ice_albedo"]
    ):
        raise ValueError("Cold snow and ice cannot be darker than their melting limits")
    return values


def eps_surface_values(world: Path, branch: str | None, planet: str) -> dict[str, float]:
    """Read the same per-planet settings used by the editor, including legacy defaults."""
    path = LayerResolver(world, branch).find_input_file(Layer.CLIMATE, "eps.yaml")
    entry = _planet_entry(_load_yaml(path), planet) if path else None
    return validate_eps_surface(
        {
            spec.id[4:]: (entry or {}).get(spec.id[4:], spec.default)
            for spec in load_registry().eps_surface
        }
    )


def _lab_specs() -> list[ParameterSpec]:
    registry = load_registry()
    return [*registry.parameters, *registry.eps_surface]


def read_lab(
    world_dir: Path,
    branch: str | None,
    planet_id: str | None,
    *,
    read_only: bool,
    read_only_reason: str | None = None,
) -> dict[str, Any]:
    """Read the effective values for one planet and the current revision."""
    resolver = LayerResolver(world_dir, branch)
    fork_layer = resolver.get_fork_layer()
    pinned = terrain_pinned(resolver)
    specs = _lab_specs()
    selected = planet_id or _first_planet_id(resolver)
    if selected is None:
        raise ParameterLabUnavailableError("planet")

    documents: dict[Path, Any] = {}
    effective_paths: list[Path] = []
    composition: dict[str, float] = {}
    parameters: list[dict[str, Any]] = []
    has_planet = False
    for spec in specs:
        path = _effective_path(resolver, spec)
        if path is not None:
            effective_paths.append(path)
        entry = None
        tail = _planet_path_tail(spec)
        if path is not None and tail is not None and path.is_file():
            if path not in documents:
                documents[path] = _load_yaml(path)
            document = documents[path]
            entry = _planet_entry(document, selected)
        value = _read_value(entry, tail) if entry is not None and tail is not None else None
        if not isinstance(spec, EpsSurfaceSpec):
            has_planet |= entry is not None
        elif has_planet and value is None:
            value = spec.default
        gas = spec.storage.path[-2] == "composition"
        if gas and not composition and entry is not None:
            composition = dict(_read_value(entry, ["atmosphere", "composition"]) or {})
        carbon = spec.id == CO2_PARAMETER
        budget = carbon_budget(composition) if carbon else None
        editable, reason = _param_editable(
            spec,
            read_only=read_only,
            value=(1 if composition else None) if gas else value,
            fork_layer=fork_layer,
        )
        if pinned and any(layer.value in CONTRACT["terrain_reuse"] for layer in spec.consumers):
            editable, reason = False, "terrain_pin"
        inherited = value is not None and _is_inherited_path(world_dir, branch, path)
        parameters.append(
            {
                "id": spec.id,
                "group": spec.group.value,
                "value": float(value) if isinstance(value, int | float) else None,
                "unit": spec.unit,
                "range": {"minimum": 0, "maximum": budget}
                if budget is not None
                else spec.range.model_dump(by_alias=True, exclude_none=True)
                if spec.range is not None
                else None,
                "consumers": [layer.value for layer in spec.consumers],
                "source": path.relative_to(world_dir).as_posix() if path is not None else None,
                "editable": editable,
                "reason": reason,
                "status": _param_status(editable, reason, inherited=inherited),
                "inherited": inherited,
            }
        )
    return {
        "composition": composition,
        "planet": selected,
        "branch": branch,
        "fork_layer": fork_layer.value if fork_layer is not None else None,
        "read_only": read_only,
        "read_only_reason": read_only_reason if read_only else None,
        "revision": _revision(effective_paths, world_dir),
        "parameters": parameters,
    }


def _affected_layers(values: dict[str, float]) -> list[Layer]:
    specs = {spec.id: spec for spec in _lab_specs()}
    layers: set[Layer] = set()
    for parameter_id in values:
        spec = specs.get(parameter_id)
        if spec is None:
            raise ValueError(f"Unknown parameter id: {parameter_id}")
        layers.update(spec.consumers)
    return sorted(layers, key=get_layer_index)


class _YamlEdit(NamedTuple):
    path: Path
    original: bytes | None
    updated: bytes


def _prepare_yaml(
    path: Path, mutate: Callable[[Any], None], source: Path | None = None
) -> _YamlEdit:
    source = source or path
    original = path.read_bytes() if path.is_file() else None
    if source == path:
        text = original.decode("utf-8") if original is not None else "{}\n"
    else:
        text = source.read_text(encoding="utf-8") if source.is_file() else "{}\n"
    newline = "\r\n" if "\r\n" in text else "\n"
    from ruamel.yaml import YAML

    editor = YAML()
    editor.preserve_quotes = True
    data = editor.load(text) or {}
    mutate(data)
    buffer = StringIO()
    editor.dump(data, buffer)
    return _YamlEdit(path, original, buffer.getvalue().replace("\n", newline).encode("utf-8"))


def _replace_input(path: Path, original: bytes | None, updated: bytes | None) -> None:
    if updated is None:
        if not path.is_file() or path.read_bytes() != original:
            raise ParameterLabConflictError("revision")
        path.unlink()
        return
    with NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temp_path = Path(temp.name)
        try:
            temp.write(updated)
            temp.close()
            # Windows can deny a rename while another request reads the target.
            for attempt in range(5):
                if (path.read_bytes() if path.is_file() else None) != original:
                    raise ParameterLabConflictError("revision")
                try:
                    temp_path.replace(path)
                    break
                except PermissionError as error:
                    if getattr(error, "winerror", None) not in (5, 32, 33):
                        raise
                    if attempt == 4:
                        raise ParameterLabConflictError("busy") from error
                    time.sleep(0.025 * 2**attempt)
        finally:
            temp_path.unlink(missing_ok=True)


def _commit_inputs(edits: list[_YamlEdit]) -> None:
    written: list[_YamlEdit] = []
    try:
        for edit in edits:
            _replace_input(*edit)
            written.append(edit)
    except Exception:
        for edit in reversed(written):
            _replace_input(edit.path, edit.updated, edit.original)
        raise


def _climate_copies(world: Path, target: Path, relative: str) -> list[Path]:
    """Locate climate forks that materialized this planet file for atmospheric edits."""
    result = []
    for path in (world / "branches").glob(f"*/{relative}"):
        if path == target or not path.resolve().is_relative_to(world.resolve()):
            continue
        resolver = LayerResolver(world, path.relative_to(world).parts[1])
        if resolver.get_fork_layer() != Layer.CLIMATE:
            continue
        for scope in resolver.iter_scope_dirs()[1:]:
            if scope / relative == target:
                result.append(path)
                break
            if scope == world:
                break
            if (scope / relative).is_file() and LayerResolver(
                world, scope.name
            ).get_fork_layer() != Layer.CLIMATE:
                break
    return result


def save_lab(
    world_dir: Path,
    branch: str | None,
    planet_id: str | None,
    values: dict[str, float],
    revision: str | None,
    *,
    read_only: bool,
) -> dict[str, Any]:
    """Save parameter values for one planet, preserving YAML formatting."""
    if not values:
        raise ValueError("No parameter values were provided")
    state = read_lab(world_dir, branch, planet_id, read_only=read_only)
    if read_only:
        raise ParameterLabReadOnlyError("read_only")
    if revision is not None and revision != state["revision"]:
        raise ParameterLabConflictError("revision")

    specs = {spec.id: spec for spec in _lab_specs()}
    by_file: dict[str, dict[str, float]] = {}
    for parameter_id, value in values.items():
        spec = specs.get(parameter_id)
        if spec is None:
            raise ValueError(f"Unknown parameter id: {parameter_id}")
        validate_parameter_value(spec, float(value))
        editable = next(
            (parameter for parameter in state["parameters"] if parameter["id"] == parameter_id),
            None,
        )
        if editable is None or not editable["editable"]:
            reason = editable["reason"] if editable is not None else "missing"
            raise ParameterLabReadOnlyError(reason)
        by_file.setdefault(spec.storage.file, {})[parameter_id] = float(value)

    if any(key.startswith("eps.") for key in values):
        validate_eps_surface(
            {
                item["id"][4:]: values.get(item["id"], item["value"])
                for item in state["parameters"]
                if item["id"].startswith("eps.")
            }
        )
    gas_values = balanced_mixture(state["composition"], values)
    resolver = LayerResolver(world_dir, branch)
    edits = []
    for file_values in by_file.values():
        spec = next(specs[parameter_id] for parameter_id in file_values)
        source = _effective_path(resolver, spec)
        eps = isinstance(spec, EpsSurfaceSpec)
        if not eps and (source is None or not source.is_file()):
            raise ParameterLabUnavailableError(spec.storage.file)
        target = _target_path(world_dir, branch, spec)
        if target != source:
            target.parent.mkdir(parents=True, exist_ok=True)

        def mutate(
            document: Any,
            *,
            file_values: dict[str, float] = file_values,
            eps: bool = eps,
            inherited: bool = False,
        ) -> None:
            entry = _planet_entry(document, str(state["planet"]))
            if entry is None and eps:
                entry = {"id": state["planet"]}
                document.setdefault("planets", []).append(entry)
            if entry is None:
                raise ParameterLabUnavailableError(str(state["planet"]))
            if not inherited and not eps and "N2" in gas_values:
                _write_value(entry, ["atmosphere", "composition", "N2"], gas_values["N2"])
            for parameter_id, value in file_values.items():
                if inherited and all(
                    get_layer_index(layer) >= get_layer_index(Layer.CLIMATE)
                    for layer in specs[parameter_id].consumers
                ):
                    continue
                tail = _planet_path_tail(specs[parameter_id])
                if tail is None:
                    raise ValueError(f"Unsupported storage path for {parameter_id}")
                _write_value(entry, tail, value)

        edits.append(_prepare_yaml(target, mutate, source))
        if not eps and get_layer_index(_affected_layers(file_values)[0]) < get_layer_index(
            Layer.CLIMATE
        ):
            for child in _climate_copies(world_dir, target, spec.storage.file):
                edits.append(_prepare_yaml(child, partial(mutate, inherited=True)))

    _commit_inputs(edits)
    updated = read_lab(world_dir, branch, state["planet"], read_only=read_only)
    affected = _affected_layers(values)
    updated["affected"] = [layer.value for layer in affected]
    updated["start_layer"] = affected[0].value if affected else None
    return updated


def save_as_branch(
    world_dir: Path,
    base_branch: str | None,
    name: str,
    planet_id: str | None,
    values: dict[str, float],
    *,
    revision: str | None = None,
    climate_revision: str | None = None,
    climate_values: dict[str, float] | None = None,
    grid_update: WorldGridUpdate | None = None,
) -> dict[str, Any]:
    """Create a branch at the earliest consumer layer and save the values."""
    if not (values or climate_values or grid_update):
        raise ValueError("No parameter values were provided")
    if revision is not None:
        world_inputs = read_lab(world_dir, base_branch, planet_id, read_only=False)
        if world_inputs["revision"] != revision:
            raise ParameterLabConflictError("revision")
    if climate_revision is not None or climate_values is not None:
        base = read_climate_lab(world_dir, base_branch, planet_id, read_only=False)
        if base["revision"] != climate_revision:
            raise ParameterLabConflictError("revision")
        _climate_values(values if climate_values is None else climate_values)
    affected = set(_affected_layers(values))
    if climate_values:
        affected.add(Layer.CLIMATE)
    if grid_update:
        from dreamulator.io.loader import load_world

        seed = load_world(world_dir).seed.seed
        grid = read_world_parameters(LayerResolver(world_dir, base_branch), seed)
        if grid.revision != grid_update.revision:
            raise ParameterLabConflictError("revision")
        if not grid.min_cells <= grid_update.num_cells <= grid.max_cells:
            raise ValueError("Grid size is outside the supported range")
        affected.add(Layer.GEOLOGICAL)
    layers = sorted(affected, key=get_layer_index)
    fork_layer = layers[0]
    manager = BranchManager(world_dir)
    manager.create_branch(name, fork_layer, parent=base_branch)
    try:
        state = (
            save_lab(
                world_dir,
                name,
                planet_id,
                values,
                revision=None,
                read_only=False,
            )
            if values
            else read_lab(world_dir, name, planet_id, read_only=False)
        )
        if climate_revision is not None and climate_values is None:
            # A world-level edit must take effect even if its parent had a climate override.
            source = _climate_forcing_path(world_dir, name)
            if source is not None:
                forcing = BranchClimateForcing.model_validate(_load_yaml(source))
                removed = {
                    field: None
                    for field in _climate_values(values)
                    if getattr(forcing, field) is not None
                }
                if removed:
                    _write_climate_forcing(world_dir, name, removed, source)
        if climate_values:
            defaults = read_climate_lab(world_dir, name, planet_id, read_only=False)
            save_climate_lab(
                world_dir, name, planet_id, climate_values, defaults["revision"], read_only=False
            )
        if grid_update:
            resolver = LayerResolver(world_dir, name)
            write_world_grid(
                resolver,
                read_world_parameters(resolver, seed),
                grid_update.num_cells,
                grid_update.truth_face_pixels,
            )
    except Exception:
        manager.delete_branch(name)
        raise
    state["branch"] = name
    state["fork_layer"] = fork_layer.value
    state["affected"] = [layer.value for layer in layers]
    state["start_layer"] = fork_layer.value
    return state


CLIMATE_PARAMETER_FIELDS = {
    "planet.axial_tilt_deg": "axial_tilt_deg",
    "planet.rotation_period_days": "rotation_period_days",
}


def _climate_values(values: dict[str, float]) -> dict[str, float]:
    if not values or not values.keys() <= CLIMATE_PARAMETER_FIELDS.keys():
        raise ValueError("The climate editor accepts tilt and rotation")
    updated = {CLIMATE_PARAMETER_FIELDS[key]: value for key, value in values.items()}
    BranchClimateForcing.model_validate(updated)
    return updated


def _climate_forcing_path(world_dir: Path, branch: str | None) -> Path | None:
    resolver = LayerResolver(world_dir, branch)
    scope = world_dir / "branches" / branch if branch else world_dir
    if local_gcm_pin(scope):
        return resolver.find_input_file(Layer.CLIMATE, CLIMATE_FORCING_FILENAME)
    directory = resolver.get_input_dir(Layer.CLIMATE)
    root = world_dir / "layers" / "climate" / "input"
    for location in (directory, root):
        if location is not None and (location / CLIMATE_FORCING_FILENAME).is_file():
            return location / CLIMATE_FORCING_FILENAME
    return None


def read_climate_lab(
    world_dir: Path,
    branch: str | None,
    planet_id: str | None,
    *,
    read_only: bool,
    read_only_reason: str | None = None,
) -> dict[str, Any]:
    """Read climate overrides and their revision alongside inherited world inputs."""
    from dreamulator.engine.physical_inputs import load_planets

    state = read_lab(
        world_dir, branch, planet_id, read_only=read_only, read_only_reason=read_only_reason
    )
    planets_path = LayerResolver(world_dir, branch).find_input_file(
        Layer.GEOLOGICAL, "planets.yaml"
    )
    planets = load_planets(planets_path)[0] if planets_path is not None else []
    if not planets or planets[0].id != state["planet"]:
        raise ParameterLabUnavailableError("Only the primary planet has formal climate inputs")
    forcing_path = _climate_forcing_path(world_dir, branch)
    forcing = (
        BranchClimateForcing.model_validate(_load_yaml(forcing_path))
        if forcing_path
        else BranchClimateForcing()
    )
    scope = world_dir / "branches" / branch if branch else world_dir
    pinned = local_gcm_pin(scope) is not None or (
        branch is not None
        and BranchManager(world_dir).get_branch(branch).climate_source is ClimateSource.GCM
    )
    fork_layer = state["fork_layer"]
    can_write = (
        not read_only
        and not pinned
        and (
            fork_layer is None
            or get_layer_index(Layer(fork_layer)) <= get_layer_index(Layer.CLIMATE)
        )
    )
    parameters = [item for item in state["parameters"] if item["id"] in CLIMATE_PARAMETER_FIELDS]
    for parameter in parameters:
        field = CLIMATE_PARAMETER_FIELDS[parameter["id"]]
        value = getattr(forcing, field)
        source_path: Path | None = None
        if value is not None:
            parameter["value"] = value
            assert forcing_path is not None
            parameter["source"] = forcing_path.relative_to(world_dir).as_posix()
            source_path = forcing_path
        parameter["editable"] = can_write
        parameter["reason"] = (
            None if can_write else "pinned" if pinned else "read_only" if read_only else "fork"
        )
        parameter["consumers"] = [Layer.CLIMATE.value]
        inherited = parameter["value"] is not None and (
            _is_inherited_path(world_dir, branch, source_path)
            if source_path is not None
            else bool(parameter.get("inherited"))
        )
        parameter["inherited"] = inherited
        reason = parameter["reason"]
        if parameter["value"] is None:
            status = "missing"
        elif reason == "read_only" or read_only:
            status = "read_only"
        elif reason in {"pinned", "fork"}:
            status = reason
        else:
            status = "inherited" if inherited else "editable"
        parameter["status"] = status
    paths = [forcing_path] if forcing_path is not None else []
    if branch is not None:
        paths.append(world_dir / "branches" / branch / "branch.yaml")
    revision = hashlib.sha256(
        f"{state['revision']}:{_revision(paths, world_dir)}".encode()
    ).hexdigest()
    return {**state, "revision": revision, "parameters": parameters}


def _write_climate_forcing(
    world_dir: Path,
    branch: str | None,
    changes: Mapping[str, float | str | None],
    source: Path | None,
) -> None:
    base = world_dir / "branches" / branch if branch else world_dir
    path = base / "layers" / "climate" / "input" / CLIMATE_FORCING_FILENAME
    # Layer inputs resolve as a directory; keep the effective terrain recipe when
    # the forcing file first makes this branch the owner of climate inputs.
    inherited = LayerResolver(world_dir, branch).get_input_dir(Layer.CLIMATE)
    path.parent.mkdir(parents=True, exist_ok=True)
    inherited_recipe = inherited / "terrain_config.yaml" if inherited is not None else None
    if (
        inherited_recipe is not None
        and inherited_recipe.is_file()
        and inherited_recipe.parent != path.parent
        and inherited_recipe.parent != world_dir / "layers" / "climate" / "input"
    ):
        shutil.copyfile(inherited_recipe, path.parent / inherited_recipe.name)

    def mutate(document: Any) -> None:
        for retired in ("albedo", "greenhouse_warming_k"):
            document.pop(retired, None)
        for key, value in changes.items():
            if value is None:
                document.pop(key, None)
            else:
                document[key] = value

    _replace_input(*_prepare_yaml(path, mutate, source))


def save_climate_lab(
    world_dir: Path,
    branch: str | None,
    planet_id: str | None,
    values: dict[str, float],
    revision: str | None,
    *,
    read_only: bool,
) -> dict[str, Any]:
    """Save the declared inputs consumed by formal climate, at the current revision."""
    state = read_climate_lab(world_dir, branch, planet_id, read_only=read_only)
    if revision != state["revision"]:
        raise ParameterLabConflictError("revision")
    if not all(parameter["editable"] for parameter in state["parameters"]):
        raise ParameterLabReadOnlyError("climate")
    changes: dict[str, float | None] = dict(_climate_values(values))
    _write_climate_forcing(world_dir, branch, changes, _climate_forcing_path(world_dir, branch))
    return {
        **read_climate_lab(world_dir, branch, planet_id, read_only=read_only),
        "affected": [Layer.CLIMATE.value],
        "start_layer": Layer.CLIMATE.value,
    }
