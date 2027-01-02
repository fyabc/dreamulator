"""Read the effective inputs of one scope without copying its generated products."""

from __future__ import annotations

import hashlib
import json
import shutil
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

import yaml

from dreamulator.build_origin import build_compatibility
from dreamulator.models.layers import Layer

if TYPE_CHECKING:
    from dreamulator.resolver import LayerResolver

Source = Path | bytes


def _digest(source: Source) -> str:
    if isinstance(source, bytes):
        return hashlib.sha256(source).hexdigest()
    with source.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _effective(resolver: LayerResolver, layer: Layer, relative: str, item: Path) -> Source:
    if item.suffix not in {".yaml", ".yml"} or not resolver.branch_name:
        return item
    data = yaml.safe_load(item.read_bytes())
    if not isinstance(data, dict) or not data.get("_inherit"):
        return item
    merged = resolver.load_layer_yaml(layer, relative)
    if merged is None:
        raise ValueError("Missing inherited input")
    return yaml.safe_dump(merged, allow_unicode=True, sort_keys=False).encode()


def _files(resolver: LayerResolver) -> dict[str, Source]:
    world = resolver.world_dir
    result: dict[str, Source] = {"world.yaml": world / "world.yaml"}
    if (world / "world.yaml").is_symlink():
        raise ValueError("Cannot copy linked world")
    for scope in resolver.iter_scope_dirs():
        if scope.is_symlink() or not scope.resolve().is_relative_to(world.resolve()):
            raise ValueError("Invalid branch directory")
        for layer in Layer:
            folder = scope / "layers" / layer.value / "input"
            for item in folder.rglob("*"):
                if item.is_symlink() or item.resolve() != world.resolve() / item.relative_to(world):
                    raise ValueError("Cannot copy linked inputs")
                key = item.relative_to(scope).as_posix()
                if item.is_file() and key not in result:
                    result[key] = item
    # Check every inherited path before reading through the resolver.
    if resolver.branch_name:
        for key, source in result.items():
            if key.startswith("layers/") and isinstance(source, Path):
                _, name, _, relative = key.split("/", 3)
                result[key] = _effective(resolver, Layer(name), relative, source)
    # Notebook documents are world-wide, including decision history and trash.
    for name in ("documents", "design-notes"):
        folder = world / name
        if folder.is_symlink():
            raise ValueError("Cannot copy linked documents")
        for item in folder.rglob("*"):
            if item.is_symlink() or not item.resolve().is_relative_to(world.resolve()):
                raise ValueError("Cannot copy linked documents")
            if item.is_file():
                result[item.relative_to(world).as_posix()] = item
    return result


def _inventory(world: Path) -> dict[str, int]:
    # Count stored records across all branches. Do not load terrain arrays or create indexes.
    from dreamulator.map.window_catalog import revision_dir

    branches = [path.parent for path in (world / "branches").glob("*/branch.yaml")]
    regions = cities = 0
    unknown = False
    for scope in (world, *branches):
        cities += sum(1 for _ in (scope / "layers/civilization/derived/cities").glob("*.json"))
        for current in (scope / "maps").glob("*/refinement/terrain-pyramid/root/current"):
            try:
                revision = current.read_text(encoding="utf-8").strip()
                directory = revision_dir(current.parent, revision)
                regions += sum(1 for _ in (directory / "windows").glob("*.json"))
            except (OSError, ValueError):
                unknown = True
    return {
        "branches": len(branches),
        "regions": -1 if unknown else regions,
        "cities": cities,
        "trials": sum(1 for _ in (world / "experiments/climate").glob("*/result.json")),
    }


@dataclass
class CopyPlan:
    files: dict[str, Source]
    hashes: dict[str, str]
    summary: dict[str, Any]
    revision: str

    def stage(self, destination: Path) -> None:
        for key, source in self.files.items():
            target = destination / key
            target.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(source, bytes):
                target.write_bytes(source)
            else:
                shutil.copyfile(source, target)
            if _digest(target) != self.hashes[key]:
                raise ValueError("stale")

    def stage_as(self, destination: Path, name: str, title: str | None = None) -> None:
        self.stage(destination)
        path = destination / "world.yaml"
        data = yaml.safe_load(path.read_bytes())
        now = datetime.now(UTC).isoformat()
        data["metadata"].update(name=name, description=title or name, created=now, modified=now)
        path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")


def plan_copy(resolver: LayerResolver) -> CopyPlan:
    files = _files(resolver)
    hashes = {key: _digest(source) for key, source in files.items()}
    summary = {
        **_inventory(resolver.world_dir),
        "documents": sum(key.endswith(".md") and "/trash/" not in key for key in files),
        "merged": sum(isinstance(source, bytes) for source in files.values()),
        "bytes": sum(len(s) if isinstance(s, bytes) else s.stat().st_size for s in files.values()),
        "origin": build_compatibility(resolver),
    }
    identity = [resolver.world_dir.name, resolver.branch_name, hashes, summary]
    revision = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    summary["available"] = shutil.disk_usage(resolver.world_dir.parent).free
    return CopyPlan(files, hashes, summary, revision)
