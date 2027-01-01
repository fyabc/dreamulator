"""Stage and publish formal climate products without touching inherited world data."""

from __future__ import annotations

import os
import shutil
from pathlib import Path

from dreamulator.browser_creation import CREATION
from dreamulator.map.export import FIELDS_FILENAME, GEOMETRY_FILENAME, MESH_FILENAME
from dreamulator.resolver import LayerResolver


def stage_climate_inputs(world: Path, staging: Path, parent: str | None) -> None:
    """Provide the staged build with the normal relative paths and inherited derived data."""
    for source in LayerResolver(world, parent).iter_scope_dirs():
        target = staging / source.relative_to(world)
        target.mkdir(parents=True, exist_ok=True)
        metadata = source / ("world.yaml" if source == world else "branch.yaml")
        shutil.copyfile(metadata, target / metadata.name)
        for layer in (source / "layers").glob("*"):
            if layer.name not in {"physics", "chemistry", "astronomy", "geological", "climate"}:
                continue
            if (layer / "input").is_dir():
                shutil.copytree(
                    layer / "input",
                    target / "layers" / layer.name / "input",
                    copy_function=_link_or_copy,
                )
            if layer.name != "climate" and (layer / "derived").is_dir():
                shutil.copytree(
                    layer / "derived",
                    target / "layers" / layer.name / "derived",
                    copy_function=_link_or_copy,
                )
    if (world / CREATION).is_file():
        shutil.copyfile(world / CREATION, staging / CREATION)


def _link_or_copy(source: str, target: str) -> str:
    """Avoid duplicate data when possible, including on hosts without symlinks."""
    try:
        os.link(Path(source).resolve(), target)
    except OSError:
        return shutil.copy2(source, target)
    return target


def stage_water_surface(world: Path, parent: str | None, planet: str, destination: Path) -> bool:
    """Bind an adopted climate to all the inputs needed for monthly drainage."""
    from dreamulator.engine.climate import _inherit_water_surface
    from dreamulator.map.layout import planet_root_for
    from dreamulator.map.manager import MapManager

    manifest = MapManager(world, parent).find_map_artifact(planet, "truth_json")
    if manifest is None:
        return False
    _inherit_water_surface(planet_root_for(manifest), destination)
    return (destination / "terrain/truth.json").exists()


def publish_current_climate(
    staged: Path,
    target: Path,
    backup: Path,
    planet: str,
    extra_inputs: tuple[Path, ...] = (),
    removals: tuple[Path, ...] = (),
) -> None:
    """Install staged products, restoring prior files if a replace fails."""
    from dreamulator.map.published_terrain import pyramid_root

    planet_dir = staged / "maps" / planet
    files = [
        *sorted((planet_dir / "mesh").iterdir()),
        *sorted((planet_dir / "climate").iterdir()),
        *sorted((staged / "layers" / "climate" / "derived").iterdir()),
        *extra_inputs,
    ]
    root = pyramid_root(planet_dir)
    pointer = root / "current"
    if pointer.is_file():
        # Install every dependency before switching the active revision. Leave
        # earlier revisions available for readers and for rollback.
        revision = pointer.read_text(encoding="utf-8").strip()
        product = root / ("r-" + revision[:24])
        files.extend(sorted(product.iterdir()))
        if target.parent.name == "branches":
            files.extend(sorted((planet_dir / "terrain").glob("truth.*")))
        files.append(pointer)
    published: list[tuple[Path, Path | None]] = []
    destinations: list[tuple[Path | None, Path, Path | None]] = []
    changes: list[tuple[Path | None, Path]] = [
        (source, target / source.relative_to(staged)) for source in files
    ]
    if (planet_dir / "mesh" / MESH_FILENAME).is_file():
        old_mesh_dir = target / "maps" / planet
        changes.extend(
            (None, parent / filename)
            for parent in (old_mesh_dir, old_mesh_dir / "mesh")
            for filename in (GEOMETRY_FILENAME, FIELDS_FILENAME)
        )
    changes.extend((None, path) for path in removals)
    for source, destination in changes:
        relative = destination.relative_to(target)
        if any(path.is_symlink() for path in (destination, *destination.parents)):
            raise ValueError("The target climate directory cannot contain links")
        previous = None
        if destination.exists():
            if not destination.is_file():
                raise ValueError("The target climate product is not a file")
            previous = backup / relative
            previous.parent.mkdir(parents=True, exist_ok=True)
            _link_or_copy(str(destination), str(previous))
        destinations.append((source, destination, previous))
    try:
        for source, destination, previous in destinations:
            if source is None:
                if previous is None:
                    continue
                destination.unlink()
            else:
                destination.parent.mkdir(parents=True, exist_ok=True)
                source.replace(destination)
            published.append((destination, previous))
    except OSError:
        for destination, previous in reversed(published):
            if previous is None:
                destination.unlink()
            else:
                previous.replace(destination)
        raise
