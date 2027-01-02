"""Resolve and update formal build inputs without modifying derived maps."""

from __future__ import annotations

from hashlib import sha256
from io import StringIO
from pathlib import Path
from stat import S_IMODE
from tempfile import NamedTemporaryFile
from typing import TYPE_CHECKING, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field

from dreamulator.build_origin import terrain_pinned
from dreamulator.build_precision import TerrainPrecision, terrain_precision
from dreamulator.engine.geological import GeologicalEngine
from dreamulator.engine.physical_inputs import load_planets
from dreamulator.map.export import find_mesh_file
from dreamulator.models.layers import Layer, get_layer_index
from dreamulator.parameter_registry import (
    CO2_PARAMETER,
    ParameterSpec,
    balanced_mixture,
    carbon_budget,
    load_registry,
    storage_values,
    validate_parameter_value,
)
from dreamulator.world_creation import GRID_PRESETS, MAX_BUILD_CELLS, MIN_BUILD_CELLS, GridCells

if TYPE_CHECKING:
    from ruamel.yaml import YAML

    from dreamulator.resolver import LayerResolver
    from dreamulator.world_creation import WorldCreateRequest

_FLAT_SECTIONS = ("planet", "terrain", "plates", "noise", "climate", "export")
ReadOnlyReason = Literal[
    "terrain_pin", "reference", "inherited", "fixed", "published", "unavailable"
]


class PlanetParameters(BaseModel):
    model_config = ConfigDict(extra="forbid")

    rotation_period_days: float = Field(gt=0, strict=True, allow_inf_nan=False)
    albedo: float = Field(ge=0, le=1, strict=True)


class WorldPlanet(PlanetParameters):
    id: str
    name: str
    source: str
    read_only: ReadOnlyReason | None
    revision: str | None
    needs_rebuild: bool


class WorldGrid(BaseModel):
    """The saved cell count and the count actually present in the last map."""

    num_cells: int | None = Field(default=None, gt=0, strict=True)
    grid_path: list[str | int] | None = None
    built_cells: int | None = Field(default=None, gt=0, strict=True)
    reuses_mesh: bool
    source: str | None = None
    read_only: ReadOnlyReason | None = None
    revision: str | None = None
    min_cells: int = MIN_BUILD_CELLS
    max_cells: int = MAX_BUILD_CELLS
    precision: TerrainPrecision | None = None


class ParameterTarget(BaseModel):
    id: str
    name: str


class WorldParameters(WorldGrid):
    planet: WorldPlanet | None = None
    planets: list[ParameterTarget] = Field(default_factory=list)


class WorldGridUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    num_cells: GridCells
    truth_face_pixels: int | None = Field(default=None, strict=True)
    revision: str = Field(pattern=r"^[a-f0-9]{64}$")


class WorldPlanetUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    planet: PlanetParameters
    revision: str = Field(pattern=r"^[a-f0-9]{64}$")


def grid_engine(resolver: LayerResolver, seed: int) -> GeologicalEngine:
    layers = resolver.resolve_all_layers()
    target = resolver.world_dir
    if resolver.branch_name:
        target = target / "branches" / resolver.branch_name
    return GeologicalEngine(
        resolver.world_dir,
        seed,
        layer_input_dirs={
            key.value: item.input_dir for key, item in layers.items() if item.input_dir
        },
        layer_derived_dirs={
            key.value: item.derived_dir for key, item in layers.items() if item.derived_dir
        },
        maps_output_dir=target / "maps",
    )


def grid_inherited(resolver: LayerResolver) -> bool:
    fork = resolver.get_fork_layer()
    return fork is not None and get_layer_index(fork) > get_layer_index(Layer.GEOLOGICAL)


def _built_grid(engine: GeologicalEngine) -> int | None:
    map_dir = engine.maps_output_dir / engine._detect_planet_id()
    metadata = map_dir / "map.yaml"
    if find_mesh_file(map_dir) is None or not metadata.is_file():
        return None
    data = yaml.safe_load(metadata.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        return None
    grid = data.get("simulation_grid")
    value = grid.get("num_cells") if isinstance(grid, dict) else data.get("voronoi_num_cells")
    return value if type(value) is int and value > 0 else None


def _authored_source(engine: GeologicalEngine) -> Path | None:
    path = engine.find_input("terrain_config.yaml") or engine.find_input("planets.yaml")
    if (
        path is None
        or not path.is_file()
        or not path.resolve().is_relative_to(engine.world_dir.resolve())
    ):
        return None
    relative = path.relative_to(engine.world_dir)
    if relative.parent.parts[-3:] != ("layers", "geological", "input"):
        return None
    if path.name == "planets.yaml":
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        planets = data.get("planets") if isinstance(data, dict) else None
        if not isinstance(planets, list) or not planets or not isinstance(planets[0], dict):
            return None
    return path


def grid_precision(engine: GeologicalEngine, *, browser: bool = False) -> TerrainPrecision:
    from dreamulator.build_precision import simulation_face_size
    from dreamulator.map.elevation_input import (
        SOURCE_MANIFEST,
        imported_face_pixels,
        load_elevation_sources,
    )

    config, _ = engine._load_terrain_config()
    sources = load_elevation_sources(engine.find_input(SOURCE_MANIFEST))
    source = sources.get(engine._detect_planet_id())
    precision = terrain_precision(config, imported=source is not None, browser=browser)
    if source:
        width, height = source.provenance.output_resolution
        precision.terrain_face_pixels = config.truth_face_pixels or imported_face_pixels(
            width, height, simulation_face_size(config.num_nodes)
        )
    return precision


def validate_build_grid(
    resolver: LayerResolver, seed: int, *, browser: bool = False, allow_truth: bool = True
) -> None:
    if grid_inherited(resolver):
        return
    engine = grid_engine(resolver, seed)
    cells, fixed = engine.preview_mesh_cells(allow_truth=allow_truth)
    if not fixed and cells is not None:
        grid_precision(engine, browser=browser).validate_grid(cells, allow_truth=allow_truth)


def _starter_specs() -> dict[str, ParameterSpec]:
    registry = load_registry()
    return {
        spec.id: spec
        for spec in registry.parameters + registry.creation_only
        if spec.type == "number"
        and spec.storage.file == "layers/geological/input/planets.yaml"
        and spec.storage.path[:2] == ["planets", "*"]
    }


def starter_defaults(
    engine: GeologicalEngine, *, land_override: bool
) -> tuple[dict[str, float], float | None]:
    """Only offer authored scalars of the first planet, as used by the terrain engine."""
    source = engine.find_input("planets.yaml")
    if source is None:
        return {}, None
    data = yaml.safe_load(source.read_text(encoding="utf-8"))
    planets = data.get("planets") if isinstance(data, dict) else None
    if not isinstance(planets, list) or not planets:
        return {}, None
    result: dict[str, float] = {}
    for key, spec in _starter_specs().items():
        if key == "planet.water_coverage" and land_override:
            continue
        matches = storage_values(planets[0], spec.storage.path[2:])
        if matches and type(matches[0]) in (int, float):
            validate_parameter_value(spec, matches[0])
            result[key] = matches[0]
    budget = carbon_budget((planets[0].get("atmosphere") or {}).get("composition"))
    if budget is not None:
        for spec in _starter_specs().values():
            if spec.storage.path[-2] == "composition" and spec.id != CO2_PARAMETER:
                result.setdefault(spec.id, 0.0)
    if budget is None:
        result.pop(CO2_PARAMETER, None)
    return result, budget


def validate_starter_values(defaults: dict[str, float], values: dict[str, float]) -> None:
    specs = _starter_specs()
    for key, value in values.items():
        optional_carbon = key == CO2_PARAMETER and "planet.o2_mole_fraction" in defaults
        if key not in specs or (key not in defaults and not optional_carbon):
            raise ValueError(f"Parameter unavailable for this template: {key}")
        validate_parameter_value(specs[key], value)


def write_starter_values(
    resolver: LayerResolver, defaults: dict[str, float], values: dict[str, float]
) -> None:
    validate_starter_values(defaults, values)
    changes = {key: value for key, value in values.items() if value != defaults.get(key)}
    if not changes:
        return
    specs = _starter_specs()
    source, path, editor = _input_editor(resolver, specs[next(iter(changes))].storage.file)
    data = editor.load(source.read_text(encoding="utf-8"))
    gases = (data["planets"][0].get("atmosphere") or {}).get("composition")
    mixture = balanced_mixture(gases, changes)
    if gases is not None and "N2" in mixture:
        gases["N2"] = mixture["N2"]
    for key, value in changes.items():
        node = data["planets"][0]
        *parents, leaf = specs[key].storage.path[2:]
        for parent in parents:
            node = node[parent]
        if node.get(leaf, None if key == CO2_PARAMETER else 0.0) != defaults.get(key):
            raise ValueError(f"Template input changed for {key}")
        node[leaf] = value
    _save_input(source, path, editor, data)


def configure_creation_grid(
    resolver: LayerResolver, seed: int, request: WorldCreateRequest, default_cells: int
) -> None:
    """Use the same source selection and YAML editor as later parameter edits."""
    from dreamulator.world_creation import HEIGHTMAP_CELLS

    engine = grid_engine(resolver, seed)
    settings = _read_world_grid(engine, inherited=False, reference=False, published=False)
    precision = settings.precision
    if precision is None or settings.num_cells is None:
        raise ValueError("A new world needs a reproducible grid")
    cells = request.resolve_cells(
        HEIGHTMAP_CELLS if precision.mode == "imported" else default_cells,
        material=bool(precision.material_face_pixels),
    )
    if type(cells) is not int or not settings.min_cells <= cells <= settings.max_cells:
        raise ValueError("Template grid is outside the supported range")
    precision.validate_grid(cells)
    if (
        request.truth_face_pixels is not None
        or cells != settings.num_cells
        or (request.num_cells is not None and cells != engine._load_terrain_config()[0].num_nodes)
    ):
        write_world_grid(resolver, settings, cells, request.truth_face_pixels)
        if engine.preview_mesh_cells()[0] != cells:
            raise ValueError("Grid override did not reach the active terrain configuration")


def check_requested_build(
    resolver: LayerResolver,
    seed: int,
    *,
    only: str | None,
    start: Layer | None,
    allow_truth: bool = True,
) -> None:
    if start and get_layer_index(start) > get_layer_index(Layer.GEOLOGICAL):
        return
    if only is not None:
        from dreamulator.engine import get_all_engines

        target = next((engine for engine in get_all_engines() if engine.name == only), None)
        if target is None or get_layer_index(target.layer) < get_layer_index(Layer.GEOLOGICAL):
            return
    validate_build_grid(resolver, seed, allow_truth=allow_truth)


def _grid_path(source: Path, data: object) -> list[str | int]:
    if source.name == "planets.yaml":
        return ["planets", 0, "terrain", "num_nodes"]
    if isinstance(data, dict):
        for key in ("voronoi_num_cells", "num_cells", "num_nodes"):
            if key in data:
                return [key]
            for name in reversed(_FLAT_SECTIONS):
                section = data.get(name)
                if isinstance(section, dict) and key in section:
                    return [name, key]
    return ["num_nodes"]


def _read_world_grid(
    engine: GeologicalEngine, *, inherited: bool, reference: bool, published: bool
) -> WorldGrid:
    cells, reuses_mesh = engine.preview_mesh_cells(inherited=inherited)
    # An inherited grid is read from the selected mesh, never a target preset.
    built = cells if inherited else _built_grid(engine)
    path = None if reuses_mesh else _authored_source(engine)
    reason = (
        "published"
        if published
        else "reference"
        if reference
        else "inherited"
        if inherited
        else "fixed"
        if reuses_mesh
        else "unavailable"
        if path is None
        else None
    )
    source = path.relative_to(engine.world_dir).as_posix() if path else None
    revision = None
    if reason is None and path is not None and source is not None:
        revision = sha256(f"{source}\0{cells}\0".encode() + path.read_bytes()).hexdigest()
    precision = None if reuses_mesh or reference else grid_precision(engine)
    native = precision is not None and precision.material_face_pixels is not None
    return WorldGrid(
        min_cells=min(GRID_PRESETS.values()) if native else MIN_BUILD_CELLS,
        max_cells=max(GRID_PRESETS.values()) if native else MAX_BUILD_CELLS,
        num_cells=cells if not reference else built,
        built_cells=built,
        reuses_mesh=reuses_mesh,
        source=source,
        grid_path=_grid_path(path, yaml.safe_load(path.read_text(encoding="utf-8")))
        if path
        else None,
        read_only=reason,
        revision=revision,
        precision=precision,
    )


def _planet_needs_rebuild(
    resolver: LayerResolver, seed: int, path: Path, summary: Path, *, allow_mtime: bool
) -> bool:
    """Compare only the planet file consumed by this climate run."""
    from dreamulator.parameter_projection import current_input_projection, load_input_projection

    if not summary.is_file():
        return False
    record = load_input_projection(summary.parent)
    if record is None:
        # Only editable legacy projects without receipts need this fallback.
        return allow_mtime and path.stat().st_mtime_ns > summary.stat().st_mtime_ns
    current = current_input_projection(
        resolver.world_dir, Layer.CLIMATE, resolver.branch_name, seed, record=record
    )
    source = path.relative_to(resolver.world_dir).as_posix()
    return current is not None and current.files.get(source) != record.files.get(source)


def _read_world_planet(
    engine: GeologicalEngine,
    resolver: LayerResolver,
    seed: int,
    *,
    inherited: bool,
    reference: bool,
    published: bool,
    allow_mtime: bool,
) -> tuple[WorldPlanet | None, list[ParameterTarget]]:
    path = engine.find_input("planets.yaml")
    root = engine.world_dir
    if path is None or not path.is_file() or not path.resolve().is_relative_to(root.resolve()):
        return None, []
    planets, _ = load_planets(path)
    if not planets or planets[0].id != engine._detect_planet_id():
        return None, []
    planet = planets[0]
    target = engine.maps_output_dir.parent
    active_geology = engine.layer_input_dirs.get(Layer.GEOLOGICAL.value)
    authored = path.parent == active_geology or path.parent == root / "layers/geological/input"
    can_override = active_geology in (
        root / "layers/geological/input",
        target / "layers/geological/input",
    )
    reason: ReadOnlyReason | None = (
        "published"
        if published
        else "reference"
        if reference
        else "inherited"
        if inherited
        else "unavailable"
        if not (authored and can_override)
        else None
    )
    source = path.relative_to(root).as_posix()
    climate = target / "layers/climate/derived/climate_summary.yaml"
    primary = WorldPlanet(
        id=planet.id,
        name=planet.name,
        rotation_period_days=planet.rotation_period_days,
        albedo=planet.albedo,
        source=source,
        read_only=reason,
        revision=sha256(source.encode() + b"\0" + path.read_bytes()).hexdigest()
        if reason is None
        else None,
        needs_rebuild=reason is None
        and _planet_needs_rebuild(resolver, seed, path, climate, allow_mtime=allow_mtime),
    )
    return primary, [ParameterTarget(id=p.id, name=p.name) for p in planets]


def read_world_parameters(
    resolver: LayerResolver,
    seed: int,
    *,
    reference: bool = False,
    published: bool = False,
    allow_mtime: bool = True,
) -> WorldParameters:
    engine = grid_engine(resolver, seed)
    scope = {"inherited": grid_inherited(resolver), "reference": reference, "published": published}
    grid = _read_world_grid(engine, **scope)
    planet, planets = _read_world_planet(engine, resolver, seed, allow_mtime=allow_mtime, **scope)
    if not published and not reference and terrain_pinned(resolver):
        grid.read_only = "terrain_pin"
        if planet is not None:
            planet.read_only = "terrain_pin"
    return WorldParameters(**grid.model_dump(), planet=planet, planets=planets)


def _input_editor(
    resolver: LayerResolver, relative: str, *, layer: str = "geological"
) -> tuple[Path, Path, YAML]:
    from ruamel.yaml import YAML

    root = resolver.world_dir
    source = root / relative
    target = root / "branches" / resolver.branch_name if resolver.branch_name else root
    path = target / "layers" / layer / "input" / source.name
    if not target.resolve().is_relative_to(root.resolve()) or not path.resolve().is_relative_to(
        target.resolve()
    ):
        raise ValueError("The input must be inside the selected branch")

    editor = YAML()
    editor.preserve_quotes = True
    return source, path, editor


def write_world_grid(
    resolver: LayerResolver, settings: WorldGrid, cells: int, truth_face_pixels: int | None = None
) -> None:
    if type(cells) is not int or not settings.min_cells <= cells <= settings.max_cells:
        raise ValueError("Invalid grid size")
    if settings.precision:
        settings.precision.validate_grid(cells)
    if truth_face_pixels is not None:
        from dreamulator.world_creation import TERRAIN_FACES

        if not settings.precision or not settings.precision.terrain_face_pixels:
            raise ValueError("Face size requires generated cube terrain or a retained heightmap")
        if truth_face_pixels not in TERRAIN_FACES:
            raise ValueError(f"Expected a native terrain face size in {TERRAIN_FACES}")
    from dreamulator.build_precision import simulation_face_size

    cells = 6 * simulation_face_size(cells) ** 2
    if settings.source is None or settings.read_only is not None or terrain_pinned(resolver):
        raise ValueError("The grid is read-only")
    source, path, editor = _input_editor(resolver, settings.source)
    data = editor.load(source.read_text(encoding="utf-8"))
    if source.name == "terrain_config.yaml":
        if data is None:
            data = {}
        keys = _grid_path(source, data)
        target = data if len(keys) == 1 else data[keys[0]]
        target[keys[-1]] = cells
        if truth_face_pixels is not None:
            data["truth_face_pixels"] = truth_face_pixels
    else:
        planet = data["planets"][0]
        if not isinstance(planet.get("terrain"), dict):
            planet["terrain"] = {}
        planet["terrain"]["num_nodes"] = cells
        if truth_face_pixels is not None:
            planet["terrain"]["truth_face_pixels"] = truth_face_pixels

    _save_input(source, path, editor, data)


def write_world_planet(
    resolver: LayerResolver, settings: WorldPlanet, update: PlanetParameters
) -> None:
    if settings.read_only is not None or terrain_pinned(resolver):
        raise ValueError("The planet is read-only")
    source, path, editor = _input_editor(resolver, settings.source)
    data = editor.load(source.read_text(encoding="utf-8"))
    planet = data["planets"][0]
    if planet["id"] != settings.id:
        raise ValueError("The primary planet has changed")
    changes = {
        key: value for key, value in update.model_dump().items() if getattr(settings, key) != value
    }
    if changes:
        planet.update(changes)
        _save_input(source, path, editor, data)


def _save_input(source: Path, path: Path, editor: YAML, data: object) -> None:
    contents = StringIO()
    editor.dump(data, contents)
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as temp:
        temp_path = Path(temp.name)
        try:
            temp.write(contents.getvalue())
            temp.close()
            temp_path.chmod(S_IMODE(source.stat().st_mode))
            temp_path.replace(path)
        finally:
            temp_path.unlink(missing_ok=True)
