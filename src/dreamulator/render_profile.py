"""YAML render profiles shared by ``region render`` and ``city render``.

Profiles live under ``data/profiles/render/city/`` and
``data/profiles/render/region/`` in the repository (or under
``$DREAMULATOR_PROFILE_DIR``); ``<pack>/render.yaml`` is an optional
per-region-pack override.  Command-line flags win over profile values, and
profile values win over built-in defaults.
"""

from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError

ProfileKind = Literal["city", "region"]
RoadLevel = Literal["street", "collector", "main"]

CITY_PROFILE_KIND = "city-map"
REGION_PROFILE_KIND = "region-sheet"


class CityRenderProfile(BaseModel):
    """Settings for one ``dreamulator city render`` invocation."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["city-map"] = "city-map"
    version: Literal[1] = 1
    style: str = "zh_plan"
    dpi: int = Field(200, gt=0)
    svg: bool = False
    title: str | None = None
    hillshade: bool = False
    exit_labels: bool = True
    block_outlines: bool = False
    road_level: RoadLevel = "collector"
    world: str | None = None
    planet: str | None = None
    branch: str | None = None
    data_dir: str | None = None
    output: str | None = None


class RegionRenderProfile(BaseModel):
    """Settings for one ``dreamulator region render`` invocation."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["region-sheet"] = "region-sheet"
    version: Literal[1] = 1
    style: str = "satellite"
    gaea: str | None = None
    output: str | None = None
    texture: bool = True
    title: str | None = None
    res: int = Field(2048, gt=0)
    dpi: int = Field(300, gt=0)
    data_dir: str | None = None
    contour_labels: bool = False
    contours: bool = False
    hillshade_exaggeration: int = Field(1, ge=1, le=20)
    biome_legend: bool = False
    vegetation_palette: str | None = None
    svg: bool = False


@dataclass(frozen=True)
class LoadedRenderProfile[ProfileT: BaseModel]:
    """A validated profile plus the provenance needed for logging/tests."""

    name: str
    path: Path | None
    sha256: str | None
    profile: ProfileT


LoadedProfile = LoadedRenderProfile[CityRenderProfile] | LoadedRenderProfile[RegionRenderProfile]


def profile_roots() -> list[Path]:
    """Return render-profile root directories (each contains city/ and region/)."""
    roots: list[Path] = []
    env = os.environ.get("DREAMULATOR_PROFILE_DIR")
    if env:
        roots.append(Path(env).expanduser())
    cwd_root = Path.cwd() / "data" / "profiles" / "render"
    repo_root = Path(__file__).resolve().parents[2] / "data" / "profiles" / "render"
    for candidate in (cwd_root, repo_root):
        if candidate not in roots:
            roots.append(candidate)
    return roots


def _expected_kind(kind: ProfileKind) -> str:
    return CITY_PROFILE_KIND if kind == "city" else REGION_PROFILE_KIND


def _profile_path(kind: ProfileKind, spec: str | Path) -> tuple[str, Path]:
    text = str(spec).strip()
    if not text:
        raise ValueError("Render profile name must not be empty.")
    candidate = Path(text).expanduser()
    looks_like_path = (
        candidate.suffix.lower() in (".yaml", ".yml")
        or "/" in text
        or "\\" in text
        or candidate.is_file()
    )
    if looks_like_path:
        if not candidate.is_file():
            raise FileNotFoundError(f"Render profile file not found: {candidate}")
        return candidate.stem, candidate
    for root in profile_roots():
        folder = root / kind
        for option in (folder / f"{text}.yaml", folder / f"{text}.yml", folder / text):
            if option.is_file():
                return text, option
    searched = ", ".join(str(root / kind) for root in profile_roots())
    raise FileNotFoundError(
        f"Unknown {kind} render profile '{text}'. Searched: {searched}. "
        "Pass a YAML file path or a built-in profile name."
    )


def _read_raw(kind: ProfileKind, path: Path) -> tuple[dict[str, object], str]:
    raw_bytes = path.read_bytes()
    raw = yaml.safe_load(raw_bytes.decode("utf-8")) or {}
    if not isinstance(raw, dict):
        raise ValueError(f"{path}: render profile top level must be a mapping")
    expected = _expected_kind(kind)
    declared = raw.get("kind", expected)
    if declared != expected:
        raise ValueError(
            f"{path}: profile kind '{declared}' does not match {kind} render "
            f"(expected '{expected}')"
        )
    digest = hashlib.sha256(raw_bytes).hexdigest()
    return raw, digest


def _load_city_file(name: str, path: Path) -> LoadedRenderProfile[CityRenderProfile]:
    raw, digest = _read_raw("city", path)
    try:
        profile = CityRenderProfile.model_validate(raw)
    except ValidationError as exc:
        raise ValueError(f"{path}: invalid render profile: {exc}") from exc
    return LoadedRenderProfile(name=name, path=path, sha256=digest, profile=profile)


def _load_region_file(name: str, path: Path) -> LoadedRenderProfile[RegionRenderProfile]:
    raw, digest = _read_raw("region", path)
    try:
        profile = RegionRenderProfile.model_validate(raw)
    except ValidationError as exc:
        raise ValueError(f"{path}: invalid render profile: {exc}") from exc
    return LoadedRenderProfile(name=name, path=path, sha256=digest, profile=profile)


def load_city_profile(spec: str | Path | None) -> LoadedRenderProfile[CityRenderProfile] | None:
    """Resolve an optional city render profile."""
    if spec is None:
        return None
    name, path = _profile_path("city", spec)
    return _load_city_file(name, path)


def load_region_profile(
    spec: str | Path | None,
    *,
    pack_dir: Path | None = None,
) -> LoadedRenderProfile[RegionRenderProfile] | None:
    """Resolve a region render profile: explicit spec, then <pack>/render.yaml."""
    if spec is not None:
        name, path = _profile_path("region", spec)
        return _load_region_file(name, path)
    if pack_dir is not None:
        for candidate in (pack_dir / "render.yaml", pack_dir / "render.yml"):
            if candidate.is_file():
                return _load_region_file(candidate.stem, candidate)
    return None


def resolve_profile_path(value: str | None, loaded: LoadedProfile | None) -> Path | None:
    """Resolve a path-valued profile field relative to the profile file directory."""
    if value is None:
        return None
    path = Path(value).expanduser()
    if not path.is_absolute() and loaded is not None and loaded.path is not None:
        path = loaded.path.parent / path
    return path


def describe_profile(loaded: LoadedProfile | None) -> str:
    """One-line provenance label for CLI output."""
    if loaded is None:
        return "built-in defaults"
    digest = (loaded.sha256 or "")[:8]
    return f"{loaded.name} ({digest})"
