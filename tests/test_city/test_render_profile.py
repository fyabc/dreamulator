"""Tests for the shared city/region render profile loader."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from pathlib import Path

from dreamulator.render_profile import (
    CityRenderProfile,
    RegionRenderProfile,
    load_city_profile,
    load_region_profile,
    resolve_profile_path,
)


def test_builtin_city_and_region_profiles_load() -> None:
    plan = load_city_profile("zh_plan")
    assert plan is not None
    assert plan.profile.style == "zh_plan"
    assert plan.profile.hillshade is False
    topo = load_city_profile("zh_topo")
    assert topo is not None
    assert topo.profile.style == "zh_topo"
    assert topo.profile.hillshade is False
    survey = load_region_profile("survey")
    assert survey is not None
    assert survey.profile.style == "survey"
    assert survey.profile.res == 2048
    assert survey.profile.dpi == 300
    assert survey.sha256 is not None and len(survey.sha256) == 64
    assert load_city_profile(None) is None
    assert load_region_profile(None, pack_dir=None) is None


def test_profile_file_kind_validation_and_unknown_fields(tmp_path: Path) -> None:
    good = tmp_path / "my_city.yaml"
    good.write_text(
        "kind: city-map\nversion: 1\nstyle: zh_plan\n"
        "dpi: 144\nhillshade: true\nexit_labels: false\n"
        "block_outlines: false\n"
        "road_level: collector\n",
        encoding="utf-8",
    )
    loaded = load_city_profile(good)
    assert loaded is not None
    assert loaded.name == "my_city"
    assert loaded.profile.dpi == 144
    assert loaded.profile.hillshade is True
    assert loaded.profile.exit_labels is False
    assert loaded.profile.block_outlines is False
    assert loaded.profile.road_level == "collector"

    wrong_kind = tmp_path / "wrong.yaml"
    wrong_kind.write_text("kind: region-sheet\nstyle: survey\n", encoding="utf-8")
    with pytest.raises(ValueError, match="does not match city render"):
        load_city_profile(wrong_kind)

    unknown_field = tmp_path / "unknown.yaml"
    unknown_field.write_text("kind: city-map\nstyle: zh_plan\nfrobnicate: 1\n", encoding="utf-8")
    with pytest.raises(ValueError, match="invalid render profile"):
        load_city_profile(unknown_field)

    with pytest.raises(FileNotFoundError, match="Unknown city render profile"):
        load_city_profile("no_such_profile")


def test_pack_render_yaml_and_relative_paths(tmp_path: Path) -> None:
    pack = tmp_path / "pack"
    pack.mkdir()
    (pack / "render.yaml").write_text(
        "kind: region-sheet\nversion: 1\nstyle: relief\nres: 512\noutput: sheets\nsvg: true\n",
        encoding="utf-8",
    )
    loaded = load_region_profile(None, pack_dir=pack)
    assert loaded is not None
    assert loaded.name == "render"
    assert isinstance(loaded.profile, RegionRenderProfile)
    assert loaded.profile.style == "relief"
    assert loaded.profile.res == 512
    assert loaded.profile.svg is True
    assert resolve_profile_path(loaded.profile.output, loaded) == pack / "sheets"

    explicit = load_region_profile("survey", pack_dir=pack)
    assert explicit is not None
    assert explicit.profile.style == "survey"
    assert isinstance(explicit.profile, RegionRenderProfile)


def test_profile_defaults_match_command_defaults() -> None:
    city = CityRenderProfile()
    assert city.kind == "city-map"
    assert city.style == "zh_plan"
    assert city.dpi == 200
    assert city.hillshade is False
    assert city.exit_labels is True
    assert city.block_outlines is False
    assert city.road_level == "collector"
    region = RegionRenderProfile()
    assert region.kind == "region-sheet"
    assert region.style == "satellite"
    assert region.res == 2048
    assert region.dpi == 300
    assert region.texture is True
