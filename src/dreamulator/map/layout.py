"""Logical paths for the per-planet map directory.

The map directory is moving from a flat layout to one subdirectory per kind of
artifact.  Readers resolve a logical artifact name through this module so a
world can stay half-migrated: canonical paths win, the old flat names remain
readable for one release.  Writers always write canonical paths.

This module deliberately depends on nothing from the map pipeline; callers
pass plain directories.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import yaml

if TYPE_CHECKING:
    from pathlib import Path

LAYOUT_VERSION = 1

#: Logical artifact name -> path relative to maps/<planet>/.
ARTIFACTS: dict[str, str] = {
    "map_yaml": "map.yaml",
    "truth_tif": "terrain/truth.tif",
    "truth_json": "terrain/truth.json",
    "truth_png": "terrain/truth.png",
    "exchange_png": "terrain/exchange.png",
    "mesh_combined": "mesh/cvt_mesh.msgpack.gz",
    "mesh_geometry": "mesh/mesh_geometry.msgpack.gz",
    "mesh_fields": "mesh/mesh_fields.msgpack.gz",
    "plates_json": "geology/plates.json",
    "orogen_contract_json": "geology/orogen_contract.json",
    "island_catalog_json": "geology/island_catalog.json",
    "continents_json": "geology/continents.json",
    "terrain_sources_npz": "geology/terrain_sources.npz",
    "terrain_sources_json": "geology/terrain_sources.json",
    "temperature_png": "climate/temperature.png",
    "precipitation_png": "climate/precipitation.png",
    "koppen_json": "climate/koppen.json",
    "koppen_observed_msgpack": "climate/koppen-observed.msgpack.gz",
    "climate_metadata_json": "climate/climate_metadata.json",
    "climate_monthly_msgpack": "climate/climate_monthly.msgpack",
    "climate_monthly_npz": "climate/climate_monthly.npz",
    "climate_yearly_msgpack": "climate/climate_yearly.msgpack",
    "display_colour": "display/colour.jpg",
    "display_dem": "display/dem16.tif",
    "display_meta": "display/meta.json",
}

#: Old flat names accepted by readers.  A tuple because a mesh may still be a
#: legacy gzip-JSON ``cvt_mesh.json``.
LEGACY_ARTIFACTS: dict[str, tuple[str, ...]] = {
    "truth_tif": (),
    "truth_json": (),
    "exchange_png": ("elevation.png",),
    "mesh_combined": ("cvt_mesh.msgpack.gz", "cvt_mesh.json"),
    "mesh_geometry": ("mesh_geometry.msgpack.gz",),
    "mesh_fields": ("mesh_fields.msgpack.gz",),
    "plates_json": ("plates.json",),
    "orogen_contract_json": ("orogen_contract.json",),
    "island_catalog_json": ("island_catalog.json",),
    "continents_json": ("continents.json",),
    "terrain_sources_npz": ("terrain_sources.npz",),
    "terrain_sources_json": ("terrain_sources.json",),
    "temperature_png": ("temperature.png",),
    "precipitation_png": ("precipitation.png",),
    "koppen_json": ("koppen.json",),
    "koppen_observed_msgpack": ("koppen-observed.msgpack.gz",),
    "climate_metadata_json": ("climate_metadata.json",),
    "climate_monthly_msgpack": ("climate_monthly.msgpack",),
    "climate_monthly_npz": ("climate_monthly.npz",),
    "climate_yearly_msgpack": ("climate_yearly.msgpack",),
    "display_colour": ("display/colour.jpg",),
    "display_dem": ("display/dem16.tif",),
    "display_meta": ("display/meta.json",),
}

ARTIFACT_DIRS = frozenset({"terrain", "mesh", "geology", "climate", "display"})


def planet_id_from_map_yaml(root: Path) -> str | None:
    """Read ``planet_id`` from map.yaml, or None when it cannot be read."""
    try:
        data: Any = yaml.safe_load((root / "map.yaml").read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError):
        return None
    if not isinstance(data, dict):
        return None
    value = data.get("planet_id")
    return str(value) if value else None


def layout_version(root: Path) -> int:
    """Return the recorded data-model layout version (0 for legacy worlds)."""
    try:
        data: Any = yaml.safe_load((root / "map.yaml").read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError):
        return 0
    if not isinstance(data, dict):
        return 0
    block = data.get("data_model")
    if not isinstance(block, dict):
        return 0
    try:
        return int(block.get("layout_version", 0))
    except (TypeError, ValueError):
        return 0


def planet_root_for(artifact: Path) -> Path:
    """Planet root that owns an artifact path, canonical or legacy."""
    if artifact.parent.name in ARTIFACT_DIRS and (artifact.parent.parent / "map.yaml").is_file():
        return artifact.parent.parent
    return artifact.parent


def is_map_product(directory: Path) -> bool:
    """Whether *directory* holds a planet map, in either layout."""
    if not directory.is_dir():
        return False
    if (directory / "map.yaml").is_file():
        return True
    for key in ("mesh_combined", "exchange_png"):
        for name in (ARTIFACTS[key], *LEGACY_ARTIFACTS.get(key, ())):
            if (directory / name).is_file():
                return True
    return False


def iter_planet_dirs(maps_root: Path) -> list[Path]:
    """Planet directories under a maps root, skipping scratch directories."""
    if not maps_root.is_dir():
        return []
    return [
        child
        for child in sorted(maps_root.iterdir())
        if child.is_dir() and not child.name.startswith(("_", ".")) and is_map_product(child)
    ]


@dataclass(frozen=True)
class PlanetLayout:
    """Paths of one planet's map artifacts."""

    root: Path
    planet_id: str

    @classmethod
    def for_planet(cls, root: Path, planet_id: str | None = None) -> PlanetLayout:
        """Resolve a planet layout from its directory.

        A directory named like one of the artifact subdirectories must carry a
        map.yaml that names the planet; using the directory name there would
        turn ``terrain`` into a planet id.
        """
        resolved = planet_id or planet_id_from_map_yaml(root)
        if resolved is None:
            if root.name in ARTIFACT_DIRS:
                raise ValueError(
                    f"cannot infer a planet id from artifact directory {root}; "
                    "pass planet_id explicitly"
                )
            resolved = root.name
        return cls(root=root, planet_id=resolved)

    def path(self, key: str, *, for_write: bool = False) -> Path:
        """Canonical path for a logical artifact."""
        relative = ARTIFACTS[key]
        target = self.root / relative
        if for_write:
            target.parent.mkdir(parents=True, exist_ok=True)
        return target

    def read_path(self, key: str) -> Path | None:
        """Canonical path when present, otherwise the first legacy alias."""
        candidates = (ARTIFACTS[key], *LEGACY_ARTIFACTS.get(key, ()))
        for name in candidates:
            path = self.root / name
            if path.is_file():
                return path
        return None

    def exists(self, key: str) -> bool:
        return self.read_path(key) is not None

    @property
    def display_dir(self) -> Path:
        return self.root / "display"

    def remove_legacy(self, key: str) -> None:
        """Remove old flat copies after a canonical write succeeded."""
        canonical = ARTIFACTS[key]
        for name in LEGACY_ARTIFACTS.get(key, ()):
            if name == canonical:
                continue
            (self.root / name).unlink(missing_ok=True)


def write_layout_version(root: Path, version: int = LAYOUT_VERSION) -> None:
    """Record the layout version in map.yaml without disturbing other keys."""
    map_yaml = root / "map.yaml"
    if not map_yaml.is_file():
        return
    try:
        data: Any = yaml.safe_load(map_yaml.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError):
        return
    if not isinstance(data, dict):
        return
    block = data.get("data_model")
    if not isinstance(block, dict):
        block = {}
    block["layout_version"] = version
    data["data_model"] = block
    map_yaml.write_text(yaml.safe_dump(data, sort_keys=False, allow_unicode=True), encoding="utf-8")


def write_world_layout_version(world_dir: Path, version: int = LAYOUT_VERSION) -> None:
    """Record the layout version in world.yaml after a tree migration."""
    world_yaml = world_dir / "world.yaml"
    if not world_yaml.is_file():
        return
    try:
        data: Any = yaml.safe_load(world_yaml.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError):
        return
    if not isinstance(data, dict):
        return
    block = data.get("data_model")
    if not isinstance(block, dict):
        block = {}
    block["layout_version"] = version
    data["data_model"] = block
    world_yaml.write_text(
        yaml.safe_dump(data, sort_keys=False, allow_unicode=True), encoding="utf-8"
    )


def migrate_planet_dir(root: Path, *, dry_run: bool = False) -> dict[str, list[str]]:
    """Move one planet's flat artifacts into the canonical layout.

    Returns ``{"moved": [...], "skipped": [...], "conflicts": [...]}``.  A
    conflict means the canonical file already exists and the legacy file was
    left in place; nothing is overwritten.
    """
    report: dict[str, list[str]] = {"moved": [], "skipped": [], "conflicts": []}
    for key, relative in ARTIFACTS.items():
        legacy_names = LEGACY_ARTIFACTS.get(key, ())
        if not legacy_names:
            continue
        canonical = root / relative
        for name in legacy_names:
            legacy = root / name
            if name == relative or not legacy.is_file():
                continue
            if canonical.is_file():
                report["conflicts"].append(f"{name} -> {relative}")
                continue
            if dry_run:
                report["moved"].append(f"{name} -> {relative}")
                continue
            canonical.parent.mkdir(parents=True, exist_ok=True)
            legacy.replace(canonical)
            report["moved"].append(f"{name} -> {relative}")
    if not dry_run:
        write_layout_version(root)
    return report


def migrate_maps_tree(maps_root: Path, *, dry_run: bool = False) -> dict[str, dict[str, list[str]]]:
    """Migrate every planet directory under a maps root."""
    return {
        planet.name: migrate_planet_dir(planet, dry_run=dry_run)
        for planet in iter_planet_dirs(maps_root)
    }
