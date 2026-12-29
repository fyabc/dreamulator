"""Release archives must respect the same city visibility as the website."""

from __future__ import annotations

import importlib
import json
import tarfile
from pathlib import Path

import pytest


def test_only_catalogued_city_plans_ship(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts" / "release"))
    publish = importlib.import_module("publish_world_data")
    worlds = tmp_path / "worlds"
    expected = set()
    for world in ("demo", "earth/branches/north"):
        derived = worlds / world / "layers/civilization/derived"
        cities = derived / "cities"
        (cities / "local-preview").mkdir(parents=True)
        preview = json.dumps({"hydrology": {"source": "local-preview"}})
        (cities / "local-preview/050088.json").write_text(preview, encoding="utf-8")
        (cities / "custom.json").write_text(preview, encoding="utf-8")
        (cities / "invalid.json").write_text("{", encoding="utf-8")
        for name in ("cities/official.json", "settlements.json"):
            path = derived / name
            path.write_text("{}", encoding="utf-8")
            expected.add(path.relative_to(worlds).as_posix())

    archive = tmp_path / "worlds.tar.gz"
    assert publish._package(worlds, archive) == len(expected)
    with tarfile.open(archive) as package:
        assert set(package.getnames()) == expected

    previous = archive.read_bytes()
    with pytest.raises(ValueError, match="non-public"):
        publish._package(worlds, archive, ("private/maps/test/" + "a" * 64,))
    assert archive.read_bytes() == previous


def test_city_window_selection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator.city.plan import _content_sha256

    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts" / "release"))
    featured = importlib.import_module("featured_windows")
    cities = tmp_path / "layers/civilization/derived/cities"
    cities.mkdir(parents=True)
    sid = "civ/settlement/test"
    document = {"planet": {"id": "test"}, "settlements": [{"id": sid}]}
    settlements = cities.parent / "settlements.json"
    settlements.write_text(json.dumps(document), encoding="utf-8")
    parent, pair, digest = "a" * 64, "b" * 64, "c" * 64
    tile = dict(parent=parent, pair=pair, window=digest, sha256=digest, tier_id="30m")
    plan = dict(
        planet="test",
        tile=tile,
        settlement_id=sid,
        checks={"passed": True},
        hydrology=dict(source="joint-window", water_mode="strict", strict_verified=True),
    )
    plan["content_sha256"] = _content_sha256(plan)
    path = cities / "test.json"
    path.write_text(json.dumps(plan), encoding="utf-8")
    assert featured.city_pins(tmp_path) == {"test": {digest: (parent, pair, "strict")}}
    plan["hydrology"].update(water_mode="simple", strict_verified=False)
    plan["content_sha256"] = _content_sha256(plan)
    path.write_text(json.dumps(plan), encoding="utf-8")
    assert featured.city_pins(tmp_path) == {"test": {digest: (parent, pair, "simple")}}
    settlements.write_text(json.dumps({**document, "settlements": []}), encoding="utf-8")
    with pytest.raises(ValueError, match="Invalid city"):
        featured.city_pins(tmp_path)
    settlements.write_text(json.dumps(document), encoding="utf-8")
    tile["parent"] = "d" * 64
    path.write_text(json.dumps(plan), encoding="utf-8")
    with pytest.raises(ValueError, match="Invalid city"):
        featured.city_pins(tmp_path)


def test_featured_extras_require_strict_water(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts" / "release"))
    featured = importlib.import_module("featured_windows")
    data = dict(
        state="accepted", pair="b" * 64, grid={"face_pixels": 512}, tier="90m", requested_tier="90m"
    )
    featured._check(data, None)
    simple = dict(
        data,
        state="display",
        water_mode="simple",
        strict_verified=False,
        parent="a" * 64,
        tier="30m",
        requested_tier="30m",
    )
    pin = (simple["parent"], simple["pair"], "simple")
    featured._check(simple, pin)
    for wrong in (None, (*pin[:2], "strict")):
        with pytest.raises(ValueError):
            featured._check(simple, wrong)
    for change in (
        dict(water_mode="display"),
        dict(strict_verified=True),
        dict(state="accepted"),
        dict(fallback="90m"),
        dict(tier="90m", requested_tier="90m"),
    ):
        with pytest.raises(ValueError):
            featured._check({**simple, **change}, pin)
    for change in (
        dict(water_mode="display"),
        dict(strict_verified=False),
        dict(requested_tier="30m"),
    ):
        with pytest.raises(ValueError, match="strict"):
            featured._check({**data, **change}, None)
