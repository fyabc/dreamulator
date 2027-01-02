"""Isolate native builds until all requested layers have finished successfully."""

from __future__ import annotations

import json
import shutil
from contextlib import contextmanager
from pathlib import Path
from tempfile import mkdtemp
from typing import TYPE_CHECKING

from .branch_history import validated_chain
from .models.layers import Layer

if TYPE_CHECKING:
    from collections.abc import Iterator


# Only the selected branch, its ancestors and the root supply pipeline files.
# Never traverse unrelated history, author notebooks, canvases or other branches.
def _inventory(world: Path, scopes: list[Path]) -> dict[Path, tuple[int, int, int]]:
    result = {}

    def visit(path: Path) -> None:
        if path.is_symlink() or path.is_junction():
            raise ValueError(f"Cannot stage a linked build path: {path}")
        if path.is_dir():
            result[path.relative_to(world)] = (-1, 0, 0)
            for child in path.iterdir():
                visit(child)
        elif path.is_file():
            stat = path.stat()
            result[path.relative_to(world)] = (stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        elif path.exists():
            raise ValueError(f"Unsupported build path: {path}")

    for scope in scopes:
        for name in (
            "world.yaml",
            "branch.yaml",
            "browser-creation.json",
            "layers",
            "maps",
            "build_profile.json",
        ):
            visit(world / scope / name)
    return result


def _publish(world: Path, staged: Path, groups: list[Path]) -> None:
    """Swap changed output directories only. Retain backups if rollback itself fails."""
    backup = staged.parent.parent / ".previous"
    pending: list[tuple[Path, Path, Path]] = []
    try:
        for key in groups:
            live, new, old = world / key, staged / key, backup / key
            live.parent.mkdir(parents=True, exist_ok=True)
            old.parent.mkdir(parents=True, exist_ok=True)
            pending.append((live, new, old))
            if live.exists():
                live.rename(old)
            new.rename(live)
    except BaseException:
        for live, new, old in reversed(pending):
            if not new.exists() and live.exists():
                live.rename(new)
            if old.exists():
                old.rename(live)
        raise


def _carry_portable_proof(original: Path, current: Path) -> None:
    """A no-op build updates timing only. Retain the verified portable result index."""
    if max(original.stat().st_size, current.stat().st_size) > 2**21:
        return
    try:
        saved = json.loads(original.read_bytes())
        profile = json.loads(current.read_bytes())
    except (ValueError, RecursionError):
        return
    if not isinstance(profile, dict) or profile.get("engines") != []:
        return
    if isinstance(saved, dict) and isinstance(saved.get("browser_cache"), dict):
        profile["browser_cache"] = saved["browser_cache"]
        current.write_text(json.dumps(profile, ensure_ascii=False), encoding="utf-8")


class BuildWorkspace:
    def __init__(self, world: Path, staged: Path, branch: str | None):
        if world.is_symlink() or world.is_junction():
            raise ValueError("Cannot build a linked world")
        self.world = world
        self.path = staged
        staged.mkdir(parents=True)
        self.branch = branch
        self.scopes = [Path("."), *(Path("branches") / b for b in validated_chain(world, branch))]
        self.before = _inventory(world, self.scopes)
        if (
            sum(max(size, 0) for size, _, _ in self.before.values())
            > shutil.disk_usage(staged.parent).free
        ):
            raise ValueError("Insufficient space for a protected build")
        for key, (size, _, _) in self.before.items():
            dest = staged / key
            if size < 0:
                dest.mkdir(parents=True, exist_ok=True)
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(world / key, dest)

    def publish(self) -> None:
        after = _inventory(self.path, self.scopes)
        changes = {
            key
            for key in self.before.keys() | after.keys()
            if key not in after or key not in self.before or self.before[key][:2] != after[key][:2]
        }
        profile = self.scopes[-1] / "build_profile.json"
        if changes == {profile} and profile in self.before and profile in after:
            _carry_portable_proof(self.world / profile, self.path / profile)
        groups = []
        for scope in self.scopes:
            outputs = [scope / "layers" / layer.value / "derived" for layer in Layer]
            if scope == self.scopes[-1]:
                outputs.extend([scope / "maps", scope / "build_profile.json"])
            for key in outputs:
                if any(path.is_relative_to(key) for path in changes):
                    if not (self.path / key).exists():
                        raise ValueError(f"Missing build output: {key}")
                    groups.append(key)
        if validated_chain(self.world, self.branch) != [p.name for p in self.scopes[1:]] or (
            _inventory(self.world, self.scopes) != self.before
        ):
            raise ValueError("World changed during build. Retry with the current settings.")
        _publish(self.world, self.path, groups)


@contextmanager
def build_workspace(world: Path, branch: str | None) -> Iterator[BuildWorkspace]:
    """Keep partial output outside the live project, including subprocess failures."""
    folder = Path(mkdtemp(dir=world.parent, prefix=".build-"))
    try:
        yield BuildWorkspace(world, folder / "worlds" / world.name, branch)
    except BaseException:
        previous = folder / ".previous"
        if previous.exists() and any(p.is_file() for p in previous.rglob("*")):
            raise RuntimeError(f"Restore previous build files from {previous}") from None
        shutil.rmtree(folder, ignore_errors=True)
        raise
    else:
        shutil.rmtree(folder, ignore_errors=True)
