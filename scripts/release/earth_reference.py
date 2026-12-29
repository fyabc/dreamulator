"""Install the reviewed observation snapshot into an isolated release workspace.

The source may be a populated checkout or an unpacked release. The allowlist
and digests come from the repository, never from the supplied directory.
"""

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TypedDict

REFERENCE = Path(__file__).with_name("earth-reference.json")


class _Reference(TypedDict):
    release_sha256: str
    inputs: dict[str, str]
    maps: dict[str, str]


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _inputs(earth: Path) -> dict[str, str]:
    paths = [earth / "world.yaml", *earth.glob("layers/*/input/**/*")]
    return {
        path.relative_to(earth).as_posix(): hashlib.sha256(
            path.read_bytes().replace(b"\r\n", b"\n")
        ).hexdigest()
        for path in sorted(paths)
        if path.is_file()
    }


def _manifest(earth: Path) -> _Reference:
    manifest: _Reference = json.loads(REFERENCE.read_text(encoding="utf-8"))
    if not manifest["maps"] or not manifest["inputs"] or _inputs(earth) != manifest["inputs"]:
        raise ValueError("Earth inputs differ from the reviewed snapshot. Run the full import.")
    return manifest


def _verify(maps: Path, files: dict[str, str]) -> None:
    for name, digest in files.items():
        path = maps / name
        if not path.is_file() or _digest(path) != digest:
            raise ValueError(f"Missing or changed Earth observation: {name}. Run the full import.")


def install_reference(earth: Path, source: Path) -> str:
    """Copy only verified root maps. Never import branch results or overwrite user data."""
    manifest = _manifest(earth)
    target = earth / "maps"
    if any(
        any(earth.glob(pattern))
        for pattern in (
            "maps",
            "layers/*/derived",
            "branches/*/maps",
            "branches/*/layers/*/derived",
        )
    ):
        raise ValueError("Use a clean --worlds-dir with only Earth inputs for --earth-reference.")
    source = source.resolve()
    with TemporaryDirectory(dir=earth) as temp:
        stage = Path(temp) / "maps"
        for name in manifest["maps"]:
            src = source / name
            if not src.is_file() or not src.resolve().is_relative_to(source):
                raise ValueError(f"Missing or invalid Earth observation: {name}")
            dest = stage / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
        _verify(stage, manifest["maps"])
        stage.rename(target)
    return manifest["release_sha256"]


def check_reference(earth: Path, release: str) -> None:
    """Check the installed bytes again after building the climate branch."""
    manifest = _manifest(earth)
    if release != manifest["release_sha256"]:
        raise ValueError("Earth observation release changed")
    maps = earth / "maps"
    names = {p.relative_to(maps).as_posix() for p in maps.rglob("*") if p.is_file()}
    if names - {"_publish_stamp.json"} != set(manifest["maps"]):
        raise ValueError("Unexpected files in the published Earth observation set")
    _verify(maps, manifest["maps"])
