"""Tests for required city generation profiles."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from dreamulator.city_profile import (
    CityBuildProfile,
    load_city_build_profile,
    resolve_city_profile_path,
)

if TYPE_CHECKING:
    from pathlib import Path


def test_builtin_city_profiles_load() -> None:
    voronoi = load_city_build_profile("voronoi")
    assert voronoi.profile.kind == "city-plan"
    assert voronoi.profile.style == "voronoi"
    assert voronoi.profile.seed == 42
    assert voronoi.profile.rural_transition == 0.85
    assert voronoi.profile.water_influence == 1.8
    assert voronoi.profile.tier_id == "30m"
    assert voronoi.profile.river_min_q_m3s == 0.5
    assert voronoi.profile.commercial_share == 0.09
    assert voronoi.profile.public_share == 0.07
    assert voronoi.profile.industrial_share == 0.18
    assert voronoi.profile.port_industrial_share == 0.25
    assert voronoi.profile.park_share == 0.08
    assert voronoi.profile.plaza_share == 0.012
    assert voronoi.profile.municipal_share == 0.02
    assert len(voronoi.sha256) == 64
    grid = load_city_build_profile("planned_grid")
    assert grid.profile.style == "planned_grid"
    assert grid.profile.rural_transition == 0.85


def test_profile_file_validation_and_relative_paths(tmp_path: Path) -> None:
    good = tmp_path / "my_city.yaml"
    good.write_text(
        "kind: city-plan\nversion: 1\nstyle: planned_grid\nseed: 7\n"
        "rural_transition: 0.6\noutput: out/plan.json\ndata_dir: worlds\n",
        encoding="utf-8",
    )
    loaded = load_city_build_profile(good)
    assert loaded.name == "my_city"
    assert loaded.profile.style == "planned_grid"
    assert loaded.profile.seed == 7
    assert loaded.profile.rural_transition == 0.6
    assert resolve_city_profile_path(loaded.profile.output, loaded) == tmp_path / "out/plan.json"
    assert resolve_city_profile_path(loaded.profile.data_dir, loaded) == tmp_path / "worlds"
    assert resolve_city_profile_path(None, loaded) is None

    wrong_kind = tmp_path / "wrong.yaml"
    wrong_kind.write_text("kind: city-map\nstyle: voronoi\n", encoding="utf-8")
    with pytest.raises(ValueError, match="does not match city build"):
        load_city_build_profile(wrong_kind)

    unknown_field = tmp_path / "unknown.yaml"
    unknown_field.write_text("kind: city-plan\nstyle: voronoi\nfrobnicate: 1\n", encoding="utf-8")
    with pytest.raises(ValueError, match="invalid city profile"):
        load_city_build_profile(unknown_field)

    bad_range = tmp_path / "range.yaml"
    bad_range.write_text(
        "kind: city-plan\nstyle: voronoi\nrural_transition: 1.5\n", encoding="utf-8"
    )
    with pytest.raises(ValueError, match="invalid city profile"):
        load_city_build_profile(bad_range)

    bad_style = tmp_path / "style.yaml"
    bad_style.write_text("kind: city-plan\nstyle: medieval_organic\n", encoding="utf-8")
    with pytest.raises(ValueError, match="unknown city style"):
        load_city_build_profile(bad_style)

    bad_shares = tmp_path / "shares.yaml"
    bad_shares.write_text(
        "kind: city-plan\nstyle: voronoi\ncommercial_share: 0.5\npublic_share: 0.5\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="leave too little residential"):
        load_city_build_profile(bad_shares)

    with pytest.raises(FileNotFoundError, match="City profile file not found"):
        load_city_build_profile(tmp_path / "no_such.yaml")
    with pytest.raises(FileNotFoundError, match="Unknown city profile"):
        load_city_build_profile("no_such_profile")
    assert CityBuildProfile().rural_transition == 0.85
    assert CityBuildProfile().water_influence == 1.8
