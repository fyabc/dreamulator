"""Verify a portable browser build before making it visible in a native world."""

from __future__ import annotations

import gzip
import hashlib
import json
import re
import shutil
import zlib
from datetime import datetime
from pathlib import Path
from typing import Any

import yaml

from dreamulator.build_origin import ORIGIN, REVISIONS, build_compatibility, read_origin
from dreamulator.models.layers import get_layer_index
from dreamulator.resolver import LayerResolver
from dreamulator.result_contract import FORMAT_VERSION
from dreamulator.world_snapshot import _safe_entry

_PROFILE = "build_profile.json"
_PRODUCT = re.compile(r"build_profile\.json|layers/[a-z]+/derived/[\w.-]+|maps/[\w-]+/[\w./-]+")


def stage_product(root: Path, name: str) -> Path | None:
    """Keep products outside the validated author tree, including branch caches."""
    branch = re.fullmatch(r"branches/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})/(.+)", name)
    if branch:
        key = branch[2]
    elif name.startswith("build/") or name == "build.json":
        key = name.removeprefix("build/")
    else:
        return None
    if key != "build.json" and not _PRODUCT.fullmatch(key):
        return None
    if not _safe_entry(key) or (branch and not _safe_entry(name)) or name == "build/build.json":
        raise ValueError("Invalid build path")
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    return target


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _json(path: Path, limit: int = 2**21) -> dict[str, Any]:
    if path.stat().st_size > limit:
        raise ValueError("Oversized build metadata")
    value = json.loads(path.read_bytes())
    if not isinstance(value, dict):
        raise ValueError("Invalid build metadata")
    return value


def _expand(path: Path, size: int) -> None:
    if (path.suffix != ".npy" and path.name != "settlements.json") or (
        type(size) is not int or not 0 < size <= 512 * 1024**2
    ):
        raise ValueError("Invalid compressed branch product")
    temp = path.with_suffix(path.suffix + ".unpacking")
    with gzip.open(path, "rb") as source, temp.open("xb") as output:
        while chunk := source.read(1024**2):
            size -= len(chunk)
            if size < 0:
                raise ValueError("Oversized branch product")
            output.write(chunk)
    if size:
        raise ValueError("Truncated branch product")
    temp.replace(path)


def _verify_files(
    products: Path, info: dict[str, Any], world: Path, branch: str | None
) -> dict[str, Any]:
    profile = _json(products / _PROFILE)
    cache = profile["browser_cache"]
    hashes = cache["outputs"]
    if profile["world"] != world.name or cache["world"] != _digest(world / "world.yaml"):
        raise ValueError("Different world")
    shared = info.get("shared", []) if branch else []
    packed = info.get("gzip", {}) if branch else {}
    if not isinstance(hashes, dict) or not isinstance(shared, list) or not isinstance(packed, dict):
        raise ValueError("Invalid build index")
    paths = {p.relative_to(products).as_posix() for p in products.rglob("*") if p.is_file()}
    paths.discard(_PROFILE)
    paths.discard("build.json")
    if (
        paths.intersection(shared)
        or len(set(shared)) != len(shared)
        or not packed.keys() <= paths
        or paths.union(shared) != hashes.keys()
    ):
        raise ValueError("Incomplete build index")
    for key, expected in hashes.items():
        if not _PRODUCT.fullmatch(key) or not _safe_entry(key) or key == _PROFILE:
            raise ValueError("Invalid product path")
        path = products / key
        if key in shared:
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(world / key, path)
        elif key in packed:
            _expand(path, packed[key])
        if not path.stat().st_size or _digest(path) != expected:
            raise ValueError("Changed product")
    return profile


def _check_map(products: Path, maps: dict[str, Any], hashes: dict[str, str]) -> None:
    from dreamulator.map.terrain_pyramid import TerrainPyramid

    if not isinstance(maps, dict) or not maps:
        raise ValueError("Missing maps")
    for planet, meta in maps.items():
        if (
            not re.fullmatch(r"[a-zA-Z0-9_-]+", planet)
            or meta["planet_id"] != planet
            or meta["format_version"] != FORMAT_VERSION
        ):
            raise ValueError("Unsupported map")
        prefix = f"maps/{planet}/"
        for key in (
            "map.yaml",
            "terrain/exchange.png",
            "mesh/cvt_mesh.msgpack.gz",
            "climate/climate_monthly.msgpack",
            "climate/climate_yearly.msgpack",
        ):
            if prefix + key not in hashes:
                raise ValueError("Incomplete map")
        path = products / prefix / "map.yaml"
        if path.stat().st_size > 2**20:
            raise ValueError("Oversized map metadata")
        try:
            saved = yaml.safe_load(path.read_text(encoding="utf-8"))
        except yaml.YAMLError as error:
            raise ValueError("Invalid map metadata") from error
        for field in ("planet_id", "simulation_grid", "terrain_product"):
            if saved.get(field) != meta.get(field):
                raise ValueError("Different map metadata")
        root = prefix + "refinement/terrain-pyramid/root/"
        current = products / root / "current"
        if current.stat().st_size > 128:
            raise ValueError("Invalid water revision")
        revision = current.read_text(encoding="utf-8").strip()
        if not re.fullmatch("[a-f0-9]{64}", revision):
            raise ValueError("Invalid water revision")
        directory = root + "r-" + revision[:24] + "/"
        manifest = products / directory / "manifest.json"
        if manifest.stat().st_size > 16 * 1024**2:
            raise ValueError("Oversized water manifest")
        # Use the native reader for both raw and compressed NPY columns. It
        # verifies the source terrain, climate, routing, columns and tile index.
        water = TerrainPyramid(products / prefix, revision, regional=True)
        if water.meta["planet"] != planet or water.grid is None:
            raise ValueError("Invalid water data")
        del water


def _current(world: Path, branch: str | None) -> bool:
    from dreamulator.terrain_reuse import inspect_terrain_reuse
    from dreamulator.world_layer_status import compute_build_plan

    if build_compatibility(LayerResolver(world, branch))["protected_layers"]:
        return False
    plan = compute_build_plan(world, branch, published=True)
    return (
        bool(plan.layers)
        and all(
            layer.derived_fresh == "fresh" and layer.freshness_basis == "projection"
            for layer in plan.layers
        )
        and inspect_terrain_reuse(world, branch)["status"] == "ready"
    )


def _install(world: Path, branch: str | None, products: Path, info: dict[str, Any]) -> None:
    datetime.fromisoformat(info["savedAt"])
    profile = _verify_files(products, info, world, branch)
    if profile.get("temporary_seed") is not None:
        raise ValueError("Temporary build seed")
    cache = profile["browser_cache"]
    hashes = cache["outputs"]
    resolver = LayerResolver(world, branch)
    fork = resolver.get_fork_layer()
    scope = resolver.iter_scope_dirs()[0]
    for layer in REVISIONS:
        directory = f"layers/{layer}/derived/"
        receipt = read_origin(products / directory / ORIGIN, layer)
        for key, digest in receipt["outputs"].items():
            path = key if key.startswith("maps/") else directory + key
            if hashes.get(path) != digest:
                raise ValueError("Incomplete layer output")
        if fork and get_layer_index(layer) < get_layer_index(fork):
            parent = resolver.find_derived_dir(layer)
            if not parent or read_origin(parent / ORIGIN, layer)["revision"] != receipt["revision"]:
                raise ValueError("Missing matching parent result")
            continue
        source = products / directory
        target = scope / directory
        target.mkdir(parents=True, exist_ok=True)
        for path in source.iterdir():
            path.rename(target / path.name)

    if (scope / "maps").exists():
        (scope / "maps").rename(products / "creation-maps")
    (products / "maps").rename(scope / "maps")
    if not _current(world, branch):
        raise ValueError("Unverified or incompatible build")
    _check_map(scope, info["maps"], hashes)
    # Native writers replace the profile on rebuild. Only this exact generation
    # can therefore be reopened with the browser's map metadata.
    inputs: dict[str, str] = {}
    for owner in reversed(resolver.iter_scope_dirs()):
        for path in [owner / "browser-creation.json", *owner.glob("layers/*/input/**/*")]:
            if path.is_file() and path.suffix != ".md":
                inputs[path.relative_to(owner).as_posix()] = _digest(path)
    cache["inputs"] = inputs
    cache["chain"] = [
        [path.name, _digest(path / "branch.yaml")] for path in resolver.iter_scope_dirs()[:-1]
    ]
    cache["maps"] = info["maps"]
    cache["savedAt"] = info["savedAt"]
    profile["branch"] = branch
    (scope / _PROFILE).write_text(json.dumps(profile, ensure_ascii=False), encoding="utf-8")


def restore_results(
    root: Path, staged: Path, world_id: str, meta: dict[str, Any], creation: Path
) -> list[str]:
    """Try each scope independently. Never publish partial or incompatible output."""
    if (
        meta.get("version") != 2
        or meta.get("build_state") != "current"
        or meta.get("build") is not True
    ):
        return []
    world = root / "candidate" / world_id
    shutil.copytree(staged, world)
    names = sorted(
        meta.get("branches", []), key=lambda name: len(LayerResolver(world, name).iter_scope_dirs())
    )
    accepted: list[str] = []
    for name in [None, *names]:
        relative = Path("branches") / name if name else Path(".")
        products = root / "products" / (relative if name else Path("build"))
        descriptor = (products if name else products.parent) / "build.json"
        if not descriptor.is_file():
            if not name:
                return []
            continue
        try:
            info = _json(descriptor, 16384)
            if not name and info["inputHash"] != _digest(creation):
                return []
            _install(world, name, products, info)
        except (
            ValueError,
            KeyError,
            IndexError,
            TypeError,
            AttributeError,
            FileNotFoundError,
            EOFError,
            gzip.BadGzipFile,
            zlib.error,
            RecursionError,
            OverflowError,
        ):
            if not name:
                return []
            # Restore the branch's authored files before checking any descendants.
            (world / relative).rename(products / "rejected")
            shutil.copytree(staged / relative, world / relative)
            continue
        accepted.append(name or "")
    for name in accepted:
        relative = Path("branches") / name if name else Path(".")
        source = world / relative
        dest = staged / relative
        for group in ["maps", _PROFILE, "layers"]:
            if (dest / group).exists():
                backup = root / "inputs" / relative / group
                backup.parent.mkdir(parents=True, exist_ok=True)
                (dest / group).rename(backup)
            (source / group).rename(dest / group)
    return accepted
