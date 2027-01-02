"""Review and publish a new world without changing the selected source or branch."""

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from dreamulator.browser_creation import CREATION, EXPERIMENT, PLANET
from dreamulator.io.loader import load_world
from dreamulator.resolver import LayerResolver
from dreamulator.world_copy import CopyPlan, _digest, plan_copy
from dreamulator.world_creation import WorldCreateRequest
from dreamulator.world_snapshot import _files, publish_staged_world, snapshot_world_id


class ProjectCopy(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str
    title: str | None = None
    full: bool = False
    revision: str = Field(pattern="^[0-9a-f]{64}$")


def _include_heightmap(plan: CopyPlan, resolver: LayerResolver) -> None:
    """Keep the browser creation inputs that live outside layers/*/input."""
    scopes = resolver.iter_scope_dirs()

    def include(key: str) -> Path | None:
        for scope in scopes:
            path = scope / key
            if (
                path.is_symlink()
                or path.resolve()
                != resolver.world_dir.resolve() / path.relative_to(resolver.world_dir)
            ):
                raise ValueError("invalid")
            if path.is_file():
                plan.files[key] = path
                plan.hashes[key] = _digest(path)
                plan.summary["bytes"] += path.stat().st_size
                return path
        return None

    manifest = include(CREATION)
    if manifest is None:
        return
    if manifest.stat().st_size > 8192:
        raise ValueError("invalid")
    info = json.loads(manifest.read_bytes())
    if not isinstance(info, dict) or info.get("id") != resolver.world_dir.name:
        raise ValueError("invalid")
    include(f"maps/{PLANET}/map.yaml")
    mapping = info.get("mapping")
    if (
        isinstance(mapping, dict)
        and mapping.get("mode") == "threshold"
        and not include(f"maps/{PLANET}/terrain/exchange.png")
    ):
        include(f"maps/{PLANET}/elevation.png")
    if info.get("temperature") is True:
        include(f"{EXPERIMENT}/metadata.json")
        include(f"{EXPERIMENT}/temperature.json")


def plan_project_copy(world: Path, branch: str | None, full: bool) -> CopyPlan:
    snapshot_world_id(world.name)
    if world.is_symlink() or world.is_junction() or (world / "world.yaml").is_symlink():
        raise ValueError("invalid")
    if world.name == "earth" or load_world(world).reference_anchor:
        raise ValueError("reference")
    if branch is not None:
        if full:
            raise ValueError("branch")
        scope = world / "branches" / snapshot_world_id(branch)
        if (
            scope.resolve() != world.resolve() / "branches" / branch
            or (scope / "branch.yaml").is_symlink()
        ):
            raise ValueError("invalid")
        if not (scope / "branch.yaml").is_file():
            raise FileNotFoundError(branch)
    if full:
        # An indexed working folder also has a browser recovery archive. It must
        # be re-keyed by its owner, not duplicated with the original checksums.
        if (world / "dreamulator-project.json").exists():
            raise ValueError("browser_folder")
        inventory = _files(world, archive_limits=False)
    resolver = LayerResolver(world, branch)
    plan = plan_copy(resolver)
    if full:
        plan.files = {key: world / key for key in inventory}
        plan.hashes = {key: _digest(path) for key, path in plan.files.items()}
        plan.summary["bytes"] = sum(info[0] for info in inventory.values())
    else:
        _include_heightmap(plan, resolver)
    plan.revision = hashlib.sha256(
        json.dumps([plan.revision, full, plan.hashes], sort_keys=True).encode()
    ).hexdigest()
    return plan


def review_copy(world: Path, branch: str | None, full: bool) -> dict[str, Any]:
    plan = plan_project_copy(world, branch, full)
    return {**plan.summary, "revision": plan.revision}


def rename_project_files(
    staged: Path, target: WorldCreateRequest, *, promoted: bool = False
) -> None:
    # Checkpoints and provenance are immutable. Rewrite only live identity fields.
    for scope in (staged, *(staged / "branches").glob("*")):
        for filename in ("build_profile.json", CREATION):
            file = scope / filename
            if not file.is_file():
                continue
            record = json.loads(file.read_bytes())
            if not isinstance(record, dict):
                raise ValueError("invalid")
            if filename == "build_profile.json":
                record["world"] = target.name
                if scope != staged:
                    # Browser builds run in a flattened root before native restoration.
                    record["branch"] = scope.name
                elif promoted:
                    record["branch"] = None
            else:
                record.update(id=target.name, title=target.title or target.name)
            file.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")


def copy_project(world: Path, branch: str | None, request: ProjectCopy) -> Path:
    target = WorldCreateRequest(name=request.name, title=request.title)
    destination = world.parent / target.name
    if any(p.name.casefold() == target.name.casefold() for p in world.parent.iterdir()):
        raise FileExistsError(target.name)
    plan = plan_project_copy(world, branch, request.full)
    if request.revision != plan.revision:
        raise ValueError("stale")
    if plan.summary["bytes"] > shutil.disk_usage(world.parent).free:
        raise ValueError("capacity")
    with TemporaryDirectory(prefix=".copy-", dir=world.parent) as directory:
        staged = Path(directory)
        plan.stage_as(staged, target.name, target.title)
        rename_project_files(staged, target)
        if plan_project_copy(world, branch, request.full).revision != plan.revision:
            raise ValueError("stale")
        return publish_staged_world(staged, destination)
