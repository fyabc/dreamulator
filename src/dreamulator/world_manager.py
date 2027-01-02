"""World directory management — CRUD operations on world instances."""

from __future__ import annotations

import shutil
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import yaml
from pydantic import BaseModel, ConfigDict, Field

from dreamulator import __version__
from dreamulator.build_precision import TerrainPrecision, terrain_precision
from dreamulator.io.loader import load_world
from dreamulator.world_creation import (
    DEFAULT_TEMPLATE,
    STARTER_TAG,
    PlateAlgorithm,
    WorldCreateRequest,
)
from dreamulator.world_snapshot import publish_staged_world

if TYPE_CHECKING:
    from collections.abc import Iterator

    from dreamulator.map.models import ElevationMapping
    from dreamulator.models.world import WorldConfig


class TemplateText(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, str_min_length=1)
    zh: str
    en: str


class TemplatePreset(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    title: TemplateText
    values: dict[str, float] = Field(min_length=1)


class TemplateSpec(BaseModel):
    """Author-facing metadata. The directory name is the stable template ID."""

    model_config = ConfigDict(extra="forbid", strict=True)
    title: TemplateText
    description: TemplateText
    order: int = 100
    starter: bool = True
    presets: dict[str, TemplatePreset] = Field(default_factory=dict)


class TemplateInfo(TemplateSpec):
    id: str = Field(pattern=r"^[a-z][a-z0-9_-]{0,47}$")
    plate_algorithm: str
    material_section: str | None = None
    num_nodes: int
    precision: TerrainPrecision
    parameter_defaults: dict[str, float]
    co2_budget: float | None = None


def _data_dir() -> Path:
    """Return the worlds data directory.

    Resolution order:
    1. ``DREAMULATOR_DATA_DIR`` environment variable (absolute or relative path)
    2. ``<project_root>/data/worlds/`` (default for bundled template worlds)
    """
    import os

    env_dir = os.environ.get("DREAMULATOR_DATA_DIR")
    if env_dir:
        return Path(env_dir).resolve()

    # Walk up from this file to find the project root (has pyproject.toml)
    current = Path(__file__).resolve().parent
    while current != current.parent:
        if (current / "pyproject.toml").exists():
            return current / "data" / "worlds"
        current = current.parent
    raise RuntimeError("Could not find project root (no pyproject.toml found)")


def _templates_dir() -> Path:
    """Return the project-level data/templates directory."""
    current = Path(__file__).resolve().parent
    while current != current.parent:
        if (current / "pyproject.toml").exists():
            return current / "data" / "templates"
        current = current.parent
    raise RuntimeError("Could not find project root (no pyproject.toml found)")


class WorldManager:
    """Manages world directories — create, list, info, delete, validate."""

    def __init__(self, worlds_dir: Path | None = None) -> None:
        self.worlds_dir = worlds_dir or _data_dir()
        self.worlds_dir.mkdir(parents=True, exist_ok=True)

    @staticmethod
    def list_templates(*, starters_only: bool = False) -> list[TemplateInfo]:
        """Read declarations and terrain defaults from the same inputs used at creation."""
        from dreamulator.resolver import LayerResolver
        from dreamulator.world_parameters import (
            grid_engine,
            starter_defaults,
            validate_starter_values,
        )
        from dreamulator.world_upgrade import material_section

        root = _templates_dir().resolve()
        templates = []
        for manifest in root.glob("*/template.yaml"):
            folder = manifest.parent
            if folder.resolve() != folder or manifest.is_symlink():
                raise ValueError(f"Invalid template directory: {folder.name}")
            spec = TemplateSpec.model_validate(yaml.safe_load(manifest.read_text(encoding="utf-8")))
            if starters_only and not spec.starter:
                continue
            engine = grid_engine(LayerResolver(folder), 0)
            config, land_override = engine._load_terrain_config()
            defaults, co2_budget = starter_defaults(engine, land_override=land_override)
            for preset in spec.presets.values():
                validate_starter_values(defaults, preset.values)
            from dreamulator.build_precision import simulation_face_size

            templates.append(
                TemplateInfo(
                    **spec.model_dump(),
                    id=folder.name,
                    plate_algorithm=config.plate_algorithm,
                    material_section=material_section(
                        config, folder / "layers/geological/input/terrain_config.yaml"
                    ),
                    num_nodes=6 * simulation_face_size(config.num_nodes) ** 2,
                    precision=terrain_precision(config),
                    parameter_defaults=defaults,
                    co2_budget=co2_budget,
                )
            )
        return sorted(templates, key=lambda item: (item.order, item.id))

    @classmethod
    def get_template(cls, name: str) -> TemplateInfo:
        for item in cls.list_templates():
            if item.id == name:
                return item
        raise FileNotFoundError(f"Template '{name}' is not registered")

    def create_world(
        self,
        name: str,
        *,
        seed: int | None = None,
        template: str = DEFAULT_TEMPLATE,
        title: str | None = None,
        num_cells: int | None = None,
        plate_algorithm: PlateAlgorithm | None = None,
    ) -> Path:
        """Validate caller-supplied settings before staging any files."""
        return self.create_from_request(
            WorldCreateRequest(
                name=name,
                seed=seed,
                template=template,
                title=title,
                num_cells=num_cells,
                plate_algorithm=plate_algorithm,
            )
        )

    def create_from_request(
        self, request: WorldCreateRequest, *, starter_only: bool = False
    ) -> Path:
        with self.stage_creation(request, starter_only=starter_only):
            pass
        return self.worlds_dir / request.name

    def create_with_heightmap(
        self,
        request: WorldCreateRequest,
        data: bytes,
        filename: str,
        mapping: ElevationMapping,
        *,
        notes: str | None = None,
        starter_only: bool = False,
    ) -> dict[str, Any]:
        from dreamulator.map.heightmap_import import install_heightmap
        from dreamulator.map.manager import MapManager

        if request.plate_algorithm is not None:
            raise ValueError("Heightmaps cannot use a plate generator")
        if request.preset or "planet.water_coverage" in request.parameters:
            raise ValueError("Heightmaps determine the coastline and cannot use a terrain preset")
        with self.stage_creation(request, starter_only=starter_only) as staged:
            planets = load_world(staged).planet_ids
            if not planets:
                raise ValueError("Template has no planet for a heightmap")
            result = install_heightmap(
                MapManager(staged), planets[0], data, filename, mapping, notes
            )
        return {"id": request.name, "planet_id": planets[0], **result}

    @contextmanager
    def stage_creation(
        self, request: WorldCreateRequest, *, starter_only: bool = False
    ) -> Iterator[Path]:
        """Prepare inputs privately, including an optional heightmap, then publish once."""
        from dreamulator.resolver import LayerResolver
        from dreamulator.world_parameters import configure_creation_grid, write_starter_values

        name = request.name
        world_dir = self.worlds_dir / name
        if world_dir.exists():
            raise FileExistsError(f"World '{name}' already exists at {world_dir}")

        info = self.get_template(request.template)
        if starter_only and not info.starter:
            raise ValueError("Template is unavailable for starter worlds")
        template_dir = _templates_dir() / info.id

        with TemporaryDirectory(prefix=".create-", dir=self.worlds_dir) as temporary:
            staged = Path(temporary) / "world"
            shutil.copytree(template_dir, staged, ignore=shutil.ignore_patterns("template.yaml"))
            self._configure_template(staged / "world.yaml", request)
            if request.settlement_options():
                path = staged / "layers/civilization/input/settlement_config.yaml"
                path.parent.mkdir(parents=True, exist_ok=True)
                options = yaml.safe_load(path.read_text(encoding="utf-8")) if path.exists() else {}
                path.write_text(
                    yaml.safe_dump({**(options or {}), **request.settlement_options()}),
                    encoding="utf-8",
                )
            if request.plate_algorithm and request.plate_algorithm != info.plate_algorithm:
                from dreamulator.world_upgrade import write_plate_algorithm

                if info.material_section is None:
                    raise ValueError("Template does not support the requested plate generator")
                write_plate_algorithm(staged, info.material_section, request.plate_algorithm)
            config = load_world(staged)
            if request.preset and request.preset not in info.presets:
                raise ValueError("Unknown template preset")
            values = info.presets[request.preset].values if request.preset else {}
            write_starter_values(
                LayerResolver(staged), info.parameter_defaults, values | request.parameters
            )
            yield staged
            configure_creation_grid(
                LayerResolver(staged),
                config.seed.seed,
                request,
                info.num_nodes,
            )
            publish_staged_world(staged, world_dir)

    @staticmethod
    def _configure_template(world_yaml: Path, request: WorldCreateRequest) -> None:
        now = datetime.now(UTC).isoformat()
        data: dict[str, Any] = {}
        if world_yaml.exists():
            with world_yaml.open("r", encoding="utf-8") as f:
                data = yaml.safe_load(f) or {}

        data.setdefault("metadata", {})
        data["metadata"]["name"] = request.name
        data["metadata"]["dreamulator_version"] = __version__
        data["metadata"]["created"] = now
        data["metadata"]["modified"] = now
        data["metadata"]["description"] = request.title or request.name
        tags = data["metadata"].setdefault("tags", [])
        if STARTER_TAG not in tags:
            tags.append(STARTER_TAG)
        data["seed"] = {"seed": request.resolve_seed()}

        with world_yaml.open("w", encoding="utf-8") as f:
            yaml.dump(data, f, default_flow_style=False, allow_unicode=True, sort_keys=False)

    def list_worlds(self) -> list[str]:
        """List all world names.

        Returns:
            Sorted list of world directory names.
        """
        if not self.worlds_dir.exists():
            return []
        return sorted(
            d.name for d in self.worlds_dir.iterdir() if d.is_dir() and not d.name.startswith(".")
        )

    def world_dir(self, name: str) -> Path:
        """Get the path to a world directory.

        Raises:
            FileNotFoundError: If the world does not exist.
        """
        world_dir = self.worlds_dir / name
        if not world_dir.exists():
            raise FileNotFoundError(f"World '{name}' not found")
        return world_dir

    def load_world(self, name: str) -> WorldConfig:
        """Load a world's configuration.

        Args:
            name: World name.

        Returns:
            Validated WorldConfig instance.
        """
        return load_world(self.world_dir(name))

    def delete_world(self, name: str) -> None:
        """Delete a world directory.

        Args:
            name: World name.

        Raises:
            FileNotFoundError: If the world does not exist.
        """
        world_dir = self.world_dir(name)
        history = world_dir / "branch-history"
        if (
            history.is_symlink()
            or history.is_junction()
            or (history.exists() and any(history.iterdir()))
        ):
            raise ValueError("World has saved branch history. Review it before deleting the world.")
        shutil.rmtree(world_dir)

    def validate_world(self, name: str, branch: str | None = None) -> list[str]:
        """Validate the project, or just the root and a selected branch's ancestry."""
        from dreamulator.branch_history import validated_chain
        from dreamulator.branch_manager import BranchManager
        from dreamulator.parameter_audit import audit_body_field_duplicates

        errors: list[str] = []
        world_dir = self.world_dir(name)

        # Check required files
        required = ["world.yaml"]
        for f in required:
            if not (world_dir / f).exists():
                errors.append(f"Missing required file: {f}")

        # Try to load and validate world.yaml
        if (world_dir / "world.yaml").exists():
            try:
                self.load_world(name)
            except Exception as e:
                errors.append(f"world.yaml validation error: {e}")

        errors.extend(_validate_inputs(world_dir, world_dir))
        errors.extend(audit_body_field_duplicates(world_dir))
        manager = BranchManager(world_dir)
        folder = manager.branches_dir
        if folder.is_symlink() or folder.is_junction():
            return [*errors, "Invalid branches directory"]
        if branch is not None:
            names = [branch]
        elif folder.is_dir():
            names = sorted(
                p.name for p in folder.iterdir() if p.is_dir() and not p.name.startswith(".")
            )
        else:
            return errors

        checked: set[str] = set()
        for name in names:
            try:
                for owner in validated_chain(world_dir, name):
                    if owner in checked:
                        continue
                    checked.add(owner)
                    info = manager.get_branch(owner)
                    if info.fork_layer is None:
                        errors.append(f"branches/{owner}/branch.yaml: missing fork layer")
                        continue
                    errors.extend(_validate_inputs(world_dir, folder / owner, info.fork_layer))
                    errors.extend(
                        f"branches/{owner}: {issue}"
                        for issue in audit_body_field_duplicates(world_dir, owner)
                    )
            except (OSError, ValueError, yaml.YAMLError) as error:
                errors.append(f"branches/{name}/branch.yaml: {error}")
        return errors


def _validate_inputs(world: Path, scope: Path, fork: str | None = None) -> list[str]:
    """Check local input syntax separately from inherited field audits."""
    from dreamulator.models.layers import get_layer_index

    errors: list[str] = []
    for path in sorted((scope / "layers").glob("*/input/*.yaml")):
        key = path.relative_to(world).as_posix()
        layer = path.parent.parent.name
        shared = fork == "climate" and layer == "geological" and path.name == "planets.yaml"
        try:
            if fork and not shared and get_layer_index(layer) < get_layer_index(fork):
                errors.append(f"{key}: input above fork layer {fork}")
            yaml.safe_load(path.read_text(encoding="utf-8"))
        except (OSError, ValueError, yaml.YAMLError) as error:
            errors.append(f"{key} parse error: {error}")
    return errors
