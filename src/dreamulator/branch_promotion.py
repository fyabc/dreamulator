"""Publish a self-contained branch without editing the source in place."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING

from .branch_history import validated_chain
from .build_origin import check_write
from .gcm.fields import GCM_FIELDS_FILENAME, local_gcm_pin, provenance_path
from .io.loader import load_world
from .models.branch import ClimateSource
from .models.layers import LAYER_ORDER, Layer, get_layer_index
from .project_copy import plan_project_copy, rename_project_files
from .resolver import LayerResolver
from .world_copy import CopyPlan, _digest
from .world_creation import WorldCreateRequest
from .world_manager import WorldManager
from .world_snapshot import publish_staged_world

if TYPE_CHECKING:
    from .branch_manager import BranchManager


def _check_dependencies(world: Path, branch: str) -> None:
    """Saved trials and working regions refer to a live branch by name."""
    for pattern in (
        "experiments/climate/*/result.json",
        "packs/**/input/meta.json",
        "canvases/**/layout.json",
        "canvases/**/canvas.json",
    ):
        for path in world.glob(pattern):
            if path.resolve() != world.resolve() / path.relative_to(world) or not path.is_file():
                raise ValueError("Invalid dependency path")
            record = json.loads(path.read_bytes())
            if not isinstance(record, dict):
                raise ValueError(f"Invalid record: {path.name}")
            source = record.get("source", {})
            if record.get("branch") == branch or (
                isinstance(source, dict) and source.get("branch") == branch
            ):
                raise ValueError(f"Dependent record: {path.relative_to(world)}")


def _include_tree(
    plan: CopyPlan, scope: Path, folder: Path, *, overlay: bool = False, terrain_only: bool = False
) -> None:
    """Copy regular files only. Never follow a link outside the branch being retired."""
    if not folder.exists() and not folder.is_symlink():
        return
    if folder.is_symlink() or folder.is_junction() or not folder.is_dir():
        raise ValueError("Invalid promotion directory")
    if folder.resolve() != scope.resolve() / folder.relative_to(scope):
        raise ValueError("Invalid promotion directory")
    for path in folder.iterdir():
        parts = path.relative_to(scope).parts
        if (
            terrain_only
            and len(parts) == 3
            and parts[2]
            not in {
                "terrain",
                "mesh",
                "geology",
                "map.yaml",
                "elevation.png",
                "cvt_mesh.msgpack.gz",
                "cvt_mesh.json",
            }
        ):
            continue
        if path.is_symlink() or path.is_junction():
            raise ValueError("Cannot promote linked files")
        if path.is_dir():
            _include_tree(plan, scope, path, overlay=overlay, terrain_only=terrain_only)
            continue
        key = path.relative_to(scope).as_posix()
        if key == "branch.yaml":
            continue
        if key == "world.yaml" or not path.is_file():
            raise ValueError(f"Invalid branch file: {key}")
        # The input copy plan already materializes _inherit YAML and source media.
        if key in plan.files and (not overlay or key.startswith("layers/")):
            continue
        plan.files[key] = path
        plan.hashes[key] = _digest(path)


def _inherited_products(plan: CopyPlan, resolver: LayerResolver) -> None:
    """Inherit unmodified upstream layers, never a different branch's downstream cache."""
    scopes = resolver.iter_scope_dirs()
    limit = len(LAYER_ORDER)
    for child, parent in zip(scopes, scopes[1:], strict=False):
        if any(p.is_file() for p in child.glob("layers/*/input/**/*")):
            fork = LayerResolver(resolver.world_dir, child.name).get_fork_layer()
            if fork is not None:
                limit = min(limit, get_layer_index(fork))
        if local_gcm_pin(parent) and not local_gcm_pin(child):
            limit = min(limit, get_layer_index(Layer.CLIMATE))
        if limit > get_layer_index(Layer.GEOLOGICAL):
            _include_tree(
                plan, parent, parent / "maps", terrain_only=limit <= get_layer_index(Layer.CLIMATE)
            )
        for layer in LAYER_ORDER[:limit]:
            derived = parent / "layers" / layer.value / "derived"
            if not any(k.startswith(f"layers/{layer.value}/derived/") for k in plan.files):
                _include_tree(plan, parent, derived)


def _plan(manager: BranchManager, branch: str) -> CopyPlan:
    world = manager.world_dir
    validated_chain(world, branch)
    manager.ensure_leaf(branch)
    check_write(world, branch, "branch")
    if (world / "dreamulator-project.json").exists():
        raise ValueError("Promote this indexed working folder in the browser")
    _check_dependencies(world, branch)
    plan = plan_project_copy(world, branch, False)
    resolver = LayerResolver(world, branch)
    leaf, *ancestors = resolver.iter_scope_dirs()
    for scope in reversed(ancestors[:-1]):
        _include_tree(plan, scope, scope / "design-notes", overlay=True)
    _include_tree(plan, leaf, leaf, overlay=True)
    _inherited_products(plan, resolver)

    # A child running the engine must never acquire a parent's fixed GCM result.
    pin = Path("layers/climate/input") / GCM_FIELDS_FILENAME
    for key in (pin.as_posix(), provenance_path(pin).as_posix()):
        if not (leaf / key).is_file():
            plan.files.pop(key, None)
            plan.hashes.pop(key, None)
    pinned = manager.get_branch(branch).climate_source == ClimateSource.GCM
    if pinned or (leaf / pin).exists() or provenance_path(leaf / pin).exists():
        provenance = provenance_path(leaf / pin)
        if not (leaf / pin).is_file() or not provenance.is_file():
            raise ValueError("Missing fixed climate data or provenance")
        record = json.loads(provenance.read_bytes())
        if not isinstance(record, dict) or record.get("sha256") != plan.hashes[pin.as_posix()]:
            raise ValueError("Invalid fixed climate checksum")
    return plan


def _validate(staged: Path, name: str, plan: CopyPlan) -> None:
    from .map.elevation_input import SOURCE_MANIFEST, load_elevation_sources

    config = load_world(staged)
    if config.metadata.name != name or config.branch is not None:
        raise ValueError("Invalid standalone world identity")
    errors = WorldManager(staged.parent).validate_world(name)
    if errors:
        raise ValueError(", ".join(errors))
    for key in ("layers/astronomy/input/stellar.yaml", "layers/geological/input/planets.yaml"):
        if key not in plan.files:
            raise ValueError(f"Missing inherited input: {key}")
    manifest = staged / "layers/geological/input" / SOURCE_MANIFEST
    if manifest.exists():
        for source in load_elevation_sources(manifest).values():
            if plan.hashes.get("layers/geological/input/" + source.relative_path) != source.sha256:
                raise ValueError("Missing or damaged original heightmap")


def promote(manager: BranchManager, branch: str, name: str) -> Path:
    """Stage and recheck the complete world before detaching its original leaf."""
    target = WorldCreateRequest(name=name)
    world = manager.world_dir
    destination = world.parent / target.name
    if any(p.name.casefold() == target.name.casefold() for p in world.parent.iterdir()):
        raise FileExistsError(f"World already exists: {name}")
    plan = _plan(manager, branch)
    metadata = {
        scope / "branch.yaml": _digest(scope / "branch.yaml")
        for scope in LayerResolver(world, branch).iter_scope_dirs()[:-1]
    }
    size = sum(len(f) if isinstance(f, bytes) else f.stat().st_size for f in plan.files.values())
    if size > shutil.disk_usage(world.parent).free:
        raise ValueError("Insufficient space for promotion")

    with TemporaryDirectory(
        dir=world.parent, prefix=".promote-", ignore_cleanup_errors=True
    ) as tmp:
        root = Path(tmp)
        staged = root / target.name
        plan.stage_as(staged, target.name)
        rename_project_files(staged, target, promoted=True)
        _validate(staged, target.name, plan)
        publish_staged_world(staged, destination)
        try:
            current = _plan(manager, branch)
            if current.revision != plan.revision or current.hashes != plan.hashes:
                raise ValueError("Source changed during promotion")
            if any(_digest(path) != digest for path, digest in metadata.items()):
                raise ValueError("Branch metadata changed during promotion")
            manager.branch_dir(branch).rename(root / ".retired")
        except BaseException:
            # Only the directory we just published can be moved back. The source
            # has not been removed or partially deleted if the rename fails.
            destination.rename(root / ".rollback")
            raise
    return destination
