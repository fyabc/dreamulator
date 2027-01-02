"""Immutable branch checkpoints. Only history blobs are shared, never writable files."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field

from .branch_manager import BranchManager
from .io.loader import load_world
from .world_creation import validate_creation_id
from .world_snapshot import (
    MAX_BYTES,
    MAX_FILES,
    MAX_MANIFEST,
    _files,
    _safe_entry,
    publish_staged_world,
    snapshot_world_id,
)


class HistoryAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["pin", "restore", "remove", "reclaim"]
    revision: str = Field(pattern="^[0-9a-f]{64}$")
    branch: str | None = None
    checkpoint: str | None = None
    target: str | None = None


def _result_path(name: str) -> str:
    # Browser archives keep generated maps separate from creation inputs with
    # the same names. Only generated output paths can be unpacked this way.
    if not name.startswith("build/"):
        return name
    key = name.removeprefix("build/")
    if not re.fullmatch(
        r"build_profile\.json|layers/[a-z]+/derived/[\w.-]+|maps/[\w-]+/[\w./-]+", key
    ):
        raise ValueError("history_invalid")
    return key


class Checkpoint(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: Literal[1]
    created: datetime
    chain: list[str]
    # Relative path to (content address, modification time in nanoseconds).
    files: dict[str, tuple[str, int]]

    def validate_files(self, sizes: dict[str, int]) -> None:
        if "world.yaml" not in self.files or len(self.files) > MAX_FILES:
            raise ValueError("history_invalid")
        allowed = {snapshot_world_id(b) for b in self.chain}
        if len(allowed) != len(self.chain) or any(
            f"branches/{b}/branch.yaml" not in self.files for b in allowed
        ):
            raise ValueError("history_invalid")
        seen: set[str] = set()
        total = 0
        for name, (blob, _) in self.files.items():
            parts = name.split("/")
            if (
                not _safe_entry(_result_path(name))
                or name.casefold() in seen
                or parts[0].casefold() == "branch-history"
                or (
                    parts[0].casefold() == "branches"
                    and (len(parts) < 3 or parts[1] not in allowed)
                )
                or blob not in sizes
            ):
                raise ValueError("history_invalid")
            seen.add(name.casefold())
            total += sizes[blob]
            if total > MAX_BYTES:
                raise ValueError("history_invalid")


def validated_chain(world: Path, branch: str | None) -> list[str]:
    manager = BranchManager(world)
    result: list[str] = []
    while branch is not None:
        path = manager.branches_dir / snapshot_world_id(branch)
        if branch in result or any(
            p.is_symlink() or p.is_junction()
            for p in (manager.branches_dir, path, path / "branch.yaml")
        ):
            raise ValueError("invalid_branch")
        info = manager.get_branch(branch)
        if info.name != branch:
            raise ValueError("invalid_branch")
        result.append(branch)
        branch = info.parent
    return result[::-1]


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _space(folder: Path, size: int) -> None:
    if shutil.disk_usage(folder).free < size:
        raise ValueError("capacity")


class BranchHistory:
    """Rebuild reference counts from the manifests. No mutable index to keep in sync."""

    def __init__(self, world: Path, *, blob_sizes: dict[str, int] | None = None):
        self.world = world
        self.root = world / "branch-history"
        # Browser blobs remain in the project store. Only manifests enter MEMFS.
        self.sizes: dict[str, int] = dict(blob_sizes or {})
        self.external = blob_sizes is not None
        self.records: dict[str, Checkpoint] = {}
        if any(p.is_symlink() or p.is_junction() for p in (world, self.root)):
            raise ValueError("history_invalid")
        if self.root.exists():
            self._read()
        self.refs = {
            key: {digest for digest, _ in record.files.values()}
            for key, record in self.records.items()
        }
        self.counts = Counter(blob for refs in self.refs.values() for blob in refs)
        self.unused = self.sizes.keys() - self.counts.keys()
        self.revision = hashlib.sha256(
            json.dumps([sorted(self.records), sorted(self.sizes.items())]).encode()
        ).hexdigest()

    def _read(self) -> None:
        for path in self.root.iterdir():
            if (
                path.is_symlink()
                or not path.is_file()
                or not re.fullmatch(r"[a-f0-9]{64}\.(json|blob)", path.name)
            ):
                raise ValueError("history_invalid")
            size = path.stat().st_size
            if path.suffix == ".blob":
                self.sizes[path.stem] = size
            else:
                if size > MAX_MANIFEST or _digest(path) != path.stem:
                    raise ValueError("history_invalid")
                self.records[path.stem] = Checkpoint.model_validate_json(path.read_bytes())
        for record in self.records.values():
            record.validate_files(self.sizes)

    def report(self) -> dict[str, Any]:
        items = []
        for key, record in self.records.items():
            refs = self.refs[key]
            items.append(
                {
                    "id": key,
                    "created": record.created.isoformat(),
                    "chain": record.chain,
                    "bytes": sum(self.sizes[b] for b, _ in record.files.values()),
                    "exclusive": sum(self.sizes[b] for b in refs if self.counts[b] == 1),
                    "shared_with": sorted(
                        k
                        for k, other in self.refs.items()
                        if k != key and not other.isdisjoint(refs)
                    ),
                }
            )
        return {
            "revision": self.revision,
            "items": sorted(items, key=lambda x: x["created"], reverse=True),
            "stored": sum(self.sizes.values()),
            "available": shutil.disk_usage(self.world).free,
            "unused": sum(self.sizes[b] for b in self.unused),
            "unused_files": len(self.unused),
        }

    def apply(self, request: HistoryAction) -> None:
        if request.revision != self.revision:
            raise ValueError("stale")
        if request.action == "pin":
            self._pin(request.branch)
        elif request.action == "reclaim":
            self._purge(self.unused)
        else:
            key = request.checkpoint
            if not key or key not in self.records:
                raise ValueError("stale")
            if request.action == "restore":
                self._restore(self.records[key], validate_creation_id(request.target or ""))
            else:
                # Unlink the manifest first so interrupted cleanup is recoverable.
                (self.root / f"{key}.json").unlink()
                self._purge({b for b in self.refs[key] if self.counts[b] == 1})

    def _purge(self, blobs: set[str]) -> None:
        for blob in blobs:
            if self.external:
                del self.sizes[blob]
            else:
                (self.root / f"{blob}.blob").unlink()

    def _pin(self, branch: str | None) -> None:
        load_world(self.world)
        chain = validated_chain(self.world, branch)
        files = _files(self.world, chain=set(chain))
        record = Checkpoint(version=1, created=datetime.now(UTC), chain=chain, files={})
        self.root.mkdir(exist_ok=True)
        verified: set[str] = set()
        with TemporaryDirectory(dir=self.world.parent, prefix=".pin-") as tmp:
            stage = Path(tmp) / "payload"
            for name, (size, modified, _) in files.items():
                source = self.world / name
                blob = _digest(source)
                record.files[name] = (blob, modified)
                if blob in verified:
                    continue
                target = self.root / f"{blob}.blob"
                if blob in self.sizes:
                    if _digest(target) != blob:
                        raise ValueError("history_invalid")
                else:
                    _space(self.root, size)
                    shutil.copyfile(source, stage)
                    if _digest(stage) != blob:
                        raise ValueError("stale")
                    stage.rename(target)
                verified.add(blob)
            if files != _files(self.world, chain=set(chain)) or chain != validated_chain(
                self.world, branch
            ):
                raise ValueError("stale")
            self._save(record, stage)

    def _save(self, record: Checkpoint, stage: Path) -> None:
        if any(r.chain == record.chain and r.files == record.files for r in self.records.values()):
            raise ValueError("unchanged")
        payload = record.model_dump_json().encode()
        if len(payload) > MAX_MANIFEST:
            raise ValueError("capacity")
        stage.write_bytes(payload)
        stage.rename(self.root / (hashlib.sha256(payload).hexdigest() + ".json"))

    def apply_browser(self, request: HistoryAction, files: dict[str, tuple[str, int]]) -> None:
        """Use the same index over immutable blobs without copying maps into WASM."""
        if not self.external or request.revision != self.revision:
            raise ValueError("stale")
        if request.action == "restore":
            # The browser verifies and copies the referenced files in its own store.
            if request.checkpoint not in self.records:
                raise ValueError("stale")
            validate_creation_id(request.target or "")
            return
        if request.action != "pin":
            self.apply(request)
            return
        load_world(self.world)
        chain = validated_chain(self.world, request.branch)
        record = Checkpoint(version=1, created=datetime.now(UTC), chain=chain, files={})
        for name, (blob, size) in files.items():
            if (
                not re.fullmatch("[a-f0-9]{64}", blob)
                or size < 0
                or self.sizes.setdefault(blob, size) != size
            ):
                raise ValueError("history_invalid")
            # MEMFS mount times change on every open, even for identical files.
            record.files[name] = (blob, 946684800000000000)
        record.validate_files(self.sizes)
        self.root.mkdir(exist_ok=True)
        with TemporaryDirectory(dir=self.world.parent, prefix=".pin-") as tmp:
            self._save(record, Path(tmp) / "payload")

    def _restore(self, record: Checkpoint, target: str) -> None:
        destination = self.world.parent / snapshot_world_id(target)
        if destination.exists() or destination.is_symlink():
            raise FileExistsError(target)
        _space(self.world, sum(self.sizes[b] for b, _ in record.files.values()))
        with TemporaryDirectory(dir=self.world.parent, prefix=".history-") as tmp:
            stage = Path(tmp)
            for name in sorted(record.files, key=lambda key: key.startswith("build/")):
                blob, modified = record.files[name]
                path = stage / _result_path(name)
                if name.startswith("build/") and path.exists():
                    if not re.fullmatch(
                        r"build/maps/[\w-]+/(map\.yaml|terrain/exchange\.png|elevation\.png)", name
                    ):
                        raise ValueError("history_invalid")
                    path.unlink()
                path.parent.mkdir(parents=True, exist_ok=True)
                with (self.root / f"{blob}.blob").open("rb") as src, path.open("xb") as dst:
                    shutil.copyfileobj(src, dst)
                if _digest(path) != blob:
                    raise ValueError("history_invalid")
                os.utime(path, ns=(modified, modified))
            if record.chain and validated_chain(stage, record.chain[-1]) != record.chain:
                raise ValueError("history_invalid")
            config = stage / "world.yaml"
            data = yaml.safe_load(config.read_bytes())
            data["metadata"]["name"] = target
            config.write_text(
                yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8"
            )
            from .project_copy import rename_project_files
            from .world_creation import WorldCreateRequest

            rename_project_files(stage, WorldCreateRequest(name=target))
            publish_staged_world(stage, destination)
