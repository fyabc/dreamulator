"""Restore verified browser inputs, history, notes, experiments and region layers."""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import tarfile
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import IO, Any

import yaml

from dreamulator import setting_files
from dreamulator.browser_creation import (
    MAX_CREATION_BYTES,
    browser_pin_files,
    validate_browser_creation,
)
from dreamulator.browser_results import restore_results, stage_product
from dreamulator.io.loader import load_world
from dreamulator.models.branch import BranchMetadata, ClimateSource
from dreamulator.models.layers import get_layer_index
from dreamulator.resolver import LayerResolver
from dreamulator.world_creation import STARTER_TAG, validate_creation_id
from dreamulator.world_snapshot import _safe_entry, _SnapshotEntry, restore_snapshot

# The web writer emits plain USTAR files. Only these small descriptors need parsing.
_LIMITS = {"world-data.json": 16 * 1024, "world.yaml": 16 * 1024, "checksums.json": 2 * 1024**2}
_CREATION = "creation.tar.gz"
_INDEX = "checksums.json"
_Digest = dict[str, tuple[int, str]]


def _verify_index(index: dict[str, Any], actual: _Digest) -> None:
    entries = index.get("entries")
    if (
        type(index.get("version")) is not int
        or index["version"] != 1
        or not isinstance(entries, list)
    ):
        raise ValueError("Unsupported browser backup checksum index")
    seen = set()
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(path := entry.get("path"), str):
            raise ValueError("Invalid browser backup checksum entry")
        if (
            path in seen
            or type(entry.get("bytes")) is not int
            or actual.get(path) != (entry["bytes"], entry.get("sha256"))
        ):
            raise ValueError(f"Browser backup checksum mismatch: {path!r}")
        seen.add(path)
    if seen != actual.keys():
        raise ValueError("Browser backup contains unlisted files")


def _digest_member(stream: IO[bytes], destination: Path | None) -> str:
    hasher = hashlib.sha256()
    with destination.open("xb") if destination else nullcontext() as output:
        while chunk := stream.read(1024 * 1024):
            hasher.update(chunk)
            if output is not None:
                output.write(chunk)
    return hasher.hexdigest()


def _branch_input(path: str, folder: Path, size: int) -> Path | None:
    """Stage portable author inputs. Stage build products separately."""
    product = stage_product(folder.parent / "products", path)
    if product is not None:
        return product
    if path.startswith(("experiments/", "packs/")):
        from dreamulator.browser_extras import stage_extra

        return stage_extra(folder.parent, path, size)
    if path.startswith("branch-history/"):
        if not re.fullmatch(r"branch-history/[a-f0-9]{64}\.(json|blob)", path):
            raise ValueError("Invalid branch history path")
        target = folder.parent / path
        target.parent.mkdir(exist_ok=True)
        return target
    match = re.fullmatch(
        r"branches/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})/"
        r"(branch\.yaml|browser-creation\.json|layers/[a-z]+/input/[a-zA-Z0-9_-]+\.yaml|"
        r"layers/climate/input/gcm_fields\.msgpack\.gz(?:\.provenance\.json)?)",
        path,
    )
    if not match:
        return None
    if not _safe_entry(path) or size > (16384 if match[2] == "branch.yaml" else MAX_CREATION_BYTES):
        raise ValueError("Invalid branch input")
    destination = folder / match[1] / match[2]
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        raise ValueError("Duplicate branch input")
    return destination


_PLANET_FILE = "layers/geological/input/planets.yaml"


def _protected_planet_inputs(path: Path) -> str:
    """Compare non-climate fields even when a climate branch owns planets.yaml."""
    from dreamulator.parameter_registry import load_registry, validate_parameter_value

    document = yaml.safe_load(path.read_text(encoding="utf-8"))
    planets = document.get("planets") if isinstance(document, dict) else None
    if not isinstance(planets, list) or not planets:
        raise ValueError("Invalid planet input")
    specs = [
        spec
        for spec in load_registry().parameters
        if spec.storage.file == _PLANET_FILE
        and all(get_layer_index(layer) >= get_layer_index("climate") for layer in spec.consumers)
    ]
    for planet in planets:
        if not isinstance(planet, dict):
            raise ValueError("Invalid planet")
        for spec in specs:
            parent = planet
            for key in spec.storage.path[2:-1]:
                parent = parent.get(key, {}) if isinstance(parent, dict) else {}
            leaf = spec.storage.path[-1]
            if isinstance(parent, dict) and leaf in parent and parent[leaf] is not None:
                validate_parameter_value(spec, parent.pop(leaf))
        atmosphere = planet.get("atmosphere")
        gases = atmosphere.get("composition") if isinstance(atmosphere, dict) else None
        if isinstance(gases, dict) and "N2" in gases:
            nitrogen = gases.pop("N2")
            if type(nitrogen) not in (float, int) or not 0 <= nitrogen <= 1:
                raise ValueError("Invalid nitrogen fraction")
    return json.dumps(document, sort_keys=True, default=str)


def _validate_climate_overrides(staged: Path) -> None:
    for path in (staged / "branches").glob(f"*/{_PLANET_FILE}"):
        branch = path.parents[3].name
        resolver = LayerResolver(staged, branch)
        if resolver.get_fork_layer() != "climate":
            continue
        scopes = resolver.iter_scope_dirs()[1:]
        parent = next((p / _PLANET_FILE for p in scopes if (p / _PLANET_FILE).is_file()), None)
        if not parent or _protected_planet_inputs(parent) != _protected_planet_inputs(path):
            raise ValueError("Branch input above fork layer")


def _check_branches(folder: Path, meta: dict[str, Any], actual: _Digest) -> None:
    names = meta.get("branches", [])
    present = {key.split("/")[1] for key in actual if key.startswith("branches/")}
    if not names and not present and "branches" not in meta:
        return
    if (
        meta.get("version") != 2
        or not isinstance(names, list)
        or len(names) > 128
        or not all(isinstance(name, str) for name in names)
        or set(names) != present
        or len({name.lower() for name in names}) != len(names)
        or {p.name for p in folder.iterdir()} != present
    ):
        raise ValueError("Invalid browser branch index")
    for name in names:
        branch = folder / name
        info = branch / "branch.yaml"
        if not info.is_file():
            raise ValueError("Missing branch metadata")
        row = BranchMetadata.model_validate_json(info.read_bytes())
        if (
            row.name != name
            or not row.fork_layer
            or (row.parent is not None and row.parent not in present)
        ):
            raise ValueError("Invalid branch metadata")
        creation = branch / "browser-creation.json"
        if creation.exists():
            if (
                meta.get("creation") != "heightmap"
                or get_layer_index(row.fork_layer) > get_layer_index("geological")
                or creation.stat().st_size > 4 * 1024**2
            ):
                raise ValueError("Invalid branch creation settings")
            settings = json.loads(creation.read_bytes())
            if not isinstance(settings, dict) or settings.get("id") != meta["id"]:
                raise ValueError("Branch creation settings belong to another world")
        if bool(browser_pin_files(branch)) != (row.climate_source == ClimateSource.GCM):
            raise ValueError("Invalid branch climate source")
        for path in branch.glob("layers/*/input/*.yaml"):
            shared = (
                row.fork_layer == "climate" and path.relative_to(branch).as_posix() == _PLANET_FILE
            )
            if not shared and get_layer_index(path.parent.parent.name) < get_layer_index(
                row.fork_layer
            ):
                raise ValueError("Branch input above fork layer")
            try:
                yaml.safe_load(path.read_text(encoding="utf-8"))
            except yaml.YAMLError as error:
                raise ValueError("Invalid branch input") from error
    for name in names:
        LayerResolver(folder.parent, name).iter_scope_dirs()


def _read_envelope(
    source: Path, inner: Path, notes: dict[str, str]
) -> tuple[str, str, str, dict[str, Any]]:
    folder = inner.parent / "branches"
    folder.mkdir()
    headers: dict[str, dict[str, Any]] = {}
    actual: _Digest = {}
    remaining = setting_files.MAX_TOTAL
    # Keep the browser's exact two-block terminator. Do not accept appended archives.
    size = source.stat().st_size
    with tarfile.open(source, "r:", tarinfo=_SnapshotEntry) as archive:
        for entry in archive:
            path = entry.name
            if (
                len(actual) >= 4096
                or entry.type != tarfile.REGTYPE
                or entry.size < 0
                or path in actual
                or (not path.endswith(".md") and not re.fullmatch(r"[a-zA-Z0-9_./-]{1,256}", path))
                or any(part in ("", ".", "..") for part in path.split("/"))
            ):
                raise ValueError("Invalid or duplicate browser backup entry")
            # Never unpack the archive directly.
            stream = archive.extractfile(entry)
            if stream is None:
                raise ValueError("Unreadable browser backup entry")
            with stream:
                if path.endswith(".md"):
                    setting_files.note_key(path)
                    if (
                        entry.size > min(setting_files.MAX_NOTE_BYTES, remaining)
                        or len(notes) >= setting_files.MAX_NOTES
                    ):
                        raise ValueError("Oversized browser documents")
                    data = stream.read()
                    remaining -= len(data)
                    digest = hashlib.sha256(data).hexdigest()
                    notes[path] = data.decode("utf-8")
                elif path in _LIMITS:
                    if entry.size > _LIMITS[path]:
                        raise ValueError(f"Oversized browser backup metadata: {path}")
                    data = stream.read()
                    header = json.loads(data.decode("utf-8"))
                    if not isinstance(header, dict):
                        raise ValueError(f"Invalid browser backup metadata: {path}")
                    headers[path] = header
                    digest = hashlib.sha256(data).hexdigest()
                else:
                    if path == _CREATION and entry.size > MAX_CREATION_BYTES:
                        raise ValueError("Browser creation snapshot is too large")
                    destination = (
                        inner if path == _CREATION else _branch_input(path, folder, entry.size)
                    )
                    digest = _digest_member(stream, destination)
            actual[path] = (entry.size, digest)
        archive.fileobj.seek(archive.offset)
        if size != archive.offset + 1024 or archive.fileobj.read(1024) != bytes(1024):
            raise ValueError("Invalid end of browser backup")

    if notes and _INDEX not in actual:
        raise ValueError("Missing document checksums")
    setting_files.validate_notes(notes)
    envelope = _validate_envelope(headers, actual)
    _check_branches(folder, headers["world-data.json"], actual)
    from dreamulator.browser_extras import check_extras

    check_extras(inner.parent, headers["world-data.json"], actual)
    history = inner.parent / "branch-history"
    if history.exists():
        from dreamulator.branch_history import BranchHistory

        if _INDEX not in headers or any(
            actual[f"branch-history/{path.name}"][1] != path.stem for path in history.iterdir()
        ):
            raise ValueError("Invalid branch history digest")
        BranchHistory(inner.parent)
    return *envelope, headers["world-data.json"]


def _validate_envelope(headers: dict[str, dict[str, Any]], actual: _Digest) -> tuple[str, str, str]:
    meta = headers.get("world-data.json", {})
    version = meta.get("version")
    if meta.get("type") != "dreamulator-world-data" or type(version) is not int:
        raise ValueError("Expected a Dreamulator browser backup or a local snapshot")
    if version == 2:
        if _INDEX not in actual:
            raise ValueError("Missing browser backup checksums.json")
        del actual[_INDEX]
        _verify_index(headers[_INDEX], actual)
    elif version != 1:
        raise ValueError(f"Unsupported browser backup version {version}. Update Dreamulator.")
    elif _INDEX in actual or "dreamulatorVersion" in meta or "build_state" in meta:
        raise ValueError("Inconsistent legacy browser backup")
    if meta.get("published") is True or "creation" not in meta:
        raise ValueError(
            "This backup only contains browser data. Import it in the web app for the "
            "original world. To create a local world, use a backup of a browser-created world."
        )
    kind, world_id = meta["creation"], meta.get("id")
    config = headers.get("world.yaml", {}).get("metadata")
    if (
        meta.get("published") is not False
        or kind not in ("starter", "heightmap")
        or not isinstance(world_id, str)
        or not isinstance(config, dict)
        or config.get("name") != world_id
        or _CREATION not in actual
    ):
        raise ValueError("Missing or inconsistent browser world settings or creation.tar.gz")
    return validate_creation_id(world_id), kind, actual["world.yaml"][1]


def restore_browser_backup(source: Path, worlds: Path, *, reused: list[str] | None = None) -> Path:
    """Publish verified author files separately from the browser build cache."""
    worlds.mkdir(parents=True, exist_ok=True)
    restored: list[str] = []
    with TemporaryDirectory(prefix=".browser-restore-", dir=worlds) as tmp:
        inner = Path(tmp) / _CREATION
        try:
            notes: dict[str, str] = {}
            expected, kind, config_hash, meta = _read_envelope(source, inner, notes)
        except (tarfile.TarError, EOFError, OverflowError, RecursionError) as error:
            raise ValueError("Invalid or truncated browser backup") from error

        def validate_creation(staged: Path, world_id: str) -> None:
            with (staged / "world.yaml").open("rb") as config:
                if (
                    world_id != expected
                    or hashlib.file_digest(config, "sha256").hexdigest() != config_hash
                ):
                    raise ValueError("Browser backup and creation snapshot do not match")
            if kind == "heightmap":
                validate_browser_creation(staged, world_id)
                return
            paths = {p.relative_to(staged).as_posix() for p in staged.rglob("*") if p.is_file()}
            if (
                STARTER_TAG not in load_world(staged).metadata.tags
                or not {
                    "layers/astronomy/input/stellar.yaml",
                    "layers/geological/input/planets.yaml",
                }
                <= paths
                or any(
                    not re.fullmatch(r"layers/[a-z]+/input/[a-z0-9_-]+\.yaml", p)
                    for p in paths - {"world.yaml"} - browser_pin_files(staged)
                )
            ):
                raise ValueError("Invalid browser template snapshot")

        def validate(staged: Path, world_id: str) -> None:
            validate_creation(staged, world_id)
            branches = inner.parent / "branches"
            if any(branches.iterdir()):
                shutil.copytree(branches, staged / "branches")
                _validate_climate_overrides(staged)
            restored.extend(restore_results(inner.parent, staged, world_id, meta, inner))
            for name in ("branch-history", "experiments", "packs"):
                extra = inner.parent / name
                if extra.exists():
                    shutil.copytree(extra, staged / name)
            for key, source_text in notes.items():
                destination = staged / key
                destination.parent.mkdir(parents=True, exist_ok=True)
                with destination.open("xb") as document:
                    document.write(source_text.encode("utf-8"))

        destination = restore_snapshot(
            inner, worlds, max_bytes=MAX_CREATION_BYTES, max_files=20, validate=validate
        )
        if reused is not None:
            reused.extend(restored)
        return destination
