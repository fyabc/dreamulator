"""YAML generation profiles for ``dreamulator city build``.

Generation profiles live under ``data/profiles/city/`` in the repository
(or under ``$DREAMULATOR_CITY_PROFILE_DIR``).  Unlike render profiles there
are no command-line overrides: ``city build`` requires ``--profile`` and reads
every generation knob from the profile.
"""

from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Self

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from dreamulator.city.city_hydrology import DEFAULT_CITY_RIVER_MIN_Q_M3S
from dreamulator.city.styles import STYLE_PRESETS

CITY_BUILD_PROFILE_KIND = "city-plan"


class CityBuildProfile(BaseModel):
    """Settings for one ``dreamulator city build`` invocation."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["city-plan"] = "city-plan"
    version: Literal[1] = 1
    style: str = "voronoi"
    seed: int = 42
    rural_transition: float = Field(0.85, ge=0.0, le=1.0)
    water_influence: float = Field(1.8, ge=0.0, le=3.0)
    commercial_share: float = Field(0.09, ge=0.0, le=1.0)
    public_share: float = Field(0.07, ge=0.0, le=1.0)
    industrial_share: float = Field(0.18, ge=0.0, le=1.0)
    port_industrial_share: float = Field(0.25, ge=0.0, le=1.0)
    park_share: float = Field(0.08, ge=0.0, le=1.0)
    plaza_share: float = Field(0.012, ge=0.0, le=1.0)
    municipal_share: float = Field(0.02, ge=0.0, le=1.0)
    tier_id: str = "30m"
    river_min_q_m3s: float = Field(DEFAULT_CITY_RIVER_MIN_Q_M3S, gt=0.0)
    planet: str | None = None
    branch: str | None = None
    data_dir: str | None = None
    output: str | None = None

    @model_validator(mode="after")
    def _validate_share_budget(self) -> Self:
        common = (
            self.commercial_share
            + self.public_share
            + self.park_share
            + self.plaza_share
            + self.municipal_share
        )
        non_port = common + self.industrial_share
        port = common + self.port_industrial_share
        if non_port > 0.90 or port > 0.90:
            raise ValueError(
                "land-use shares leave too little residential land; "
                "the sum of non-residential shares must not exceed 0.90"
            )
        return self


@dataclass(frozen=True)
class LoadedCityBuildProfile:
    """A validated city build profile plus provenance metadata."""

    name: str
    path: Path
    sha256: str
    profile: CityBuildProfile


def city_profile_roots() -> list[Path]:
    """Return generation-profile search directories."""
    roots: list[Path] = []
    env = os.environ.get("DREAMULATOR_CITY_PROFILE_DIR")
    if env:
        roots.append(Path(env).expanduser())
    cwd_root = Path.cwd() / "data" / "profiles" / "city"
    repo_root = Path(__file__).resolve().parents[2] / "data" / "profiles" / "city"
    for candidate in (cwd_root, repo_root):
        if candidate not in roots:
            roots.append(candidate)
    return roots


def _profile_path(spec: str | Path) -> tuple[str, Path]:
    text = str(spec).strip()
    if not text:
        raise ValueError("City profile name must not be empty.")
    candidate = Path(text).expanduser()
    looks_like_path = (
        candidate.suffix.lower() in (".yaml", ".yml")
        or "/" in text
        or "\\" in text
        or candidate.is_file()
    )
    if looks_like_path:
        if not candidate.is_file():
            raise FileNotFoundError(f"City profile file not found: {candidate}")
        return candidate.stem, candidate
    for root in city_profile_roots():
        for option in (root / f"{text}.yaml", root / f"{text}.yml", root / text):
            if option.is_file():
                return text, option
    searched = ", ".join(str(root) for root in city_profile_roots())
    raise FileNotFoundError(
        f"Unknown city profile '{text}'. Searched: {searched}. "
        "Pass a YAML file path or a built-in profile name."
    )


def load_city_build_profile(spec: str | Path) -> LoadedCityBuildProfile:
    """Load and validate a city generation profile by name or YAML path."""
    name, path = _profile_path(spec)
    raw_bytes = path.read_bytes()
    raw = yaml.safe_load(raw_bytes.decode("utf-8")) or {}
    if not isinstance(raw, dict):
        raise ValueError(f"{path}: city profile top level must be a mapping")
    declared = raw.get("kind", CITY_BUILD_PROFILE_KIND)
    if declared != CITY_BUILD_PROFILE_KIND:
        raise ValueError(
            f"{path}: profile kind '{declared}' does not match city build "
            f"(expected '{CITY_BUILD_PROFILE_KIND}')"
        )
    try:
        profile = CityBuildProfile.model_validate(raw)
    except ValidationError as exc:
        raise ValueError(f"{path}: invalid city profile: {exc}") from exc
    if profile.style not in STYLE_PRESETS:
        valid = ", ".join(sorted(STYLE_PRESETS))
        raise ValueError(f"{path}: unknown city style '{profile.style}'; supported styles: {valid}")
    digest = hashlib.sha256(raw_bytes).hexdigest()
    return LoadedCityBuildProfile(name=name, path=path, sha256=digest, profile=profile)


def resolve_city_profile_path(
    value: str | None,
    loaded: LoadedCityBuildProfile,
) -> Path | None:
    """Resolve a path-valued city profile field relative to the profile file."""
    if value is None:
        return None
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = loaded.path.parent / path
    return path


def describe_city_build_profile(loaded: LoadedCityBuildProfile) -> str:
    """One-line provenance label for CLI output."""
    return f"{loaded.name} ({loaded.sha256[:8]})"
