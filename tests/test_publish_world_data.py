"""Release archives must respect the same city visibility as the website."""

from __future__ import annotations

import hashlib
import importlib
import json
import sys
import tarfile
from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.fixture
def reference(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts" / "release"))
    ref = importlib.import_module("earth_reference")
    publish = importlib.import_module("publish_world_data")
    worlds = tmp_path / "worlds"
    earth = worlds / "earth"
    earth.mkdir(parents=True)
    (earth / "world.yaml").write_bytes(b"name: earth\r\n")
    source = tmp_path / "snapshot"
    source.mkdir()
    (source / "map.yaml").write_bytes(b"observed")
    (source / "unexpected").write_bytes(b"private")
    manifest = {
        "release_sha256": "f" * 64,
        "inputs": {"world.yaml": hashlib.sha256(b"name: earth\n").hexdigest()},
        "maps": {"map.yaml": hashlib.sha256(b"observed").hexdigest()},
    }
    index = tmp_path / "earth-reference.json"
    index.write_text(json.dumps(manifest), encoding="utf-8")
    monkeypatch.setattr(ref, "REFERENCE", index)
    monkeypatch.setattr(publish, "_code_digest", lambda: "a" * 64)
    return ref, publish, worlds, source


def test_reference_earth_refreshes_catalog_and_branch_only(reference, monkeypatch):
    _, pub, worlds, source = reference
    (worlds / "earth/branches/climate-dev").mkdir(parents=True)
    monkeypatch.setattr(pub, "_project_root", lambda: worlds.parent)
    monkeypatch.setattr(
        sys,
        "argv",
        ["publish", "--earth-reference", str(source), "--worlds-dir", str(worlds), "--dry-run"],
    )
    calls = []
    monkeypatch.setattr(pub, "_dreamulator_cli", lambda: Path(sys.executable))
    monkeypatch.setattr(
        pub, "subprocess", SimpleNamespace(run=lambda cmd, **kwargs: calls.append(cmd))
    )
    monkeypatch.setattr(pub, "_import_world", lambda *a, **kw: pytest.fail("unexpected importer"))
    monkeypatch.setattr(pub, "_upload", lambda *a: pytest.fail("unexpected upload"))
    pub.main()
    assert [cmd[2] for cmd in calls] == ["demo", "earth", "earth"]
    assert "--only" in calls[1] and "astronomy" in calls[1]
    assert calls[2][-2:] == ["--branch", "climate-dev"]
    with tarfile.open(worlds.parent / "exports/release/worlds-data.tar.gz") as archive:
        assert archive.getnames() == ["DATA.txt", "earth/maps/map.yaml"]
    (worlds / "earth/maps/map.yaml").write_bytes(b"modified")
    with pytest.raises(ValueError, match="changed Earth observation"):
        pub._check_stamps(worlds)


def test_reference_never_installs_bad_maps_or_overwrites_existing_data(reference):
    ref, _, worlds, source = reference
    earth = worlds / "earth"
    (source / "map.yaml").write_bytes(b"other")
    with pytest.raises(ValueError, match="changed Earth observation"):
        ref.install_reference(earth, source)
    assert not (earth / "maps").exists()
    (earth / "maps").mkdir()
    (earth / "maps/local").write_bytes(b"mine")
    with pytest.raises(ValueError, match="clean"):
        ref.install_reference(earth, source)
    assert (earth / "maps/local").read_bytes() == b"mine"


def test_reference_binds_earth_inputs_and_does_not_bypass_other_stamps(reference):
    ref, pub, worlds, source = reference
    earth = worlds / "earth"
    release = ref.install_reference(earth, source)
    pub._write_stamp(worlds, "earth", earth_reference=release)
    with pytest.raises(SystemExit):
        pub._check_stamps(worlds)  # No demo build.
    pub._write_stamp(worlds, "demo")
    (earth / "world.yaml").write_bytes(b"name: edited")
    with pytest.raises(ValueError, match="inputs differ"):
        pub._check_stamps(worlds)


def test_reference_rejects_unlisted_result_and_cross_branch_stamp(reference):
    ref, pub, worlds, source = reference
    earth = worlds / "earth"
    release = ref.install_reference(earth, source)
    pub._write_stamp(worlds, "demo")
    pub._write_stamp(worlds, "earth", earth_reference=release)
    pub._write_stamp(worlds, "earth", "climate-dev", earth_reference=release)
    with pytest.raises(SystemExit):
        pub._check_stamps(worlds)
    pub._write_stamp(worlds, "earth", "climate-dev")
    pub._check_stamps(worlds)
    (earth / "maps/extra.json").write_bytes(b"{}")
    with pytest.raises(ValueError, match="Unexpected files"):
        pub._check_stamps(worlds)


@pytest.mark.parametrize("result", ["current", "recovered", "mismatch"])
def test_city_siting_rechecks_only_civilization_before_stamping(reference, monkeypatch, result):
    from dreamulator.city import catalog
    from dreamulator.engine.civilization_water import SCHEMA

    _, pub, worlds, _ = reference
    parent = "e" * 64
    city = {"settlement_key": "sample", "tile": {"window": "d" * 64, "parent": parent}}
    monkeypatch.setattr(catalog, "city_catalog_from_derived_dir", lambda _: {"cities": [city]})
    monkeypatch.setattr(pub, "_dreamulator_cli", lambda: Path(sys.executable))
    branch = worlds / "demo/branches/test"
    output = branch / "layers/civilization/derived/settlements.json"
    output.parent.mkdir(parents=True)
    calls = []

    def build(cmd, *, check):
        assert check
        calls.append(cmd)
        current = result == "current" or (len(calls) == 2 and result == "recovered")
        record = {"schema": SCHEMA, "revision": parent if current else None, "stale": not current}
        output.write_text(json.dumps({"inputs": {"hydrology": [record]}}), encoding="utf-8")

    monkeypatch.setattr(pub, "subprocess", SimpleNamespace(run=build))
    if result == "mismatch":
        with pytest.raises(ValueError, match="hydrology still mismatched"):
            pub._build_world("demo", worlds, "test")
        assert not pub._stamp_path(worlds, "demo", "test").exists()
    else:
        pub._build_world("demo", worlds, "test")
        assert pub._stamp_path(worlds, "demo", "test").exists()
    assert len(calls) == (1 if result == "current" else 2)
    if len(calls) == 2:
        assert calls[1] == [*calls[0], "--only", "civilization"]
        assert "--branch" in calls[1] and "test" in calls[1]


@pytest.mark.parametrize("option", ["--allow-stale", "--skip-build"])
def test_reference_cannot_disable_checks(reference, monkeypatch, option):
    _, pub, worlds, source = reference
    monkeypatch.setattr(
        sys,
        "argv",
        ["publish", "--earth-reference", str(source), "--worlds-dir", str(worlds), option],
    )
    with pytest.raises(SystemExit) as exc:
        pub.main()
    assert exc.value.code == 2
    assert not (worlds / "earth/maps").exists()


def test_only_catalogued_city_plans_ship(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts" / "release"))
    publish = importlib.import_module("publish_world_data")
    worlds = tmp_path / "worlds"
    (worlds / "demo/maps").mkdir(parents=True)
    (worlds / "demo/maps/cvt_mesh.msgpack.gz.prev").write_bytes(b"backup")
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
        assert set(package.getnames()) == expected | {"DATA.txt"}

    previous = archive.read_bytes()
    with pytest.raises(ValueError, match="non-public"):
        publish._package(worlds, archive, ("private/maps/test/" + "a" * 64,))
    assert archive.read_bytes() == previous


def test_demo_without_water_cannot_replace_package(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts" / "release"))
    publish = importlib.import_module("publish_world_data")
    world = tmp_path / "worlds/demo"
    (world / "maps/test").mkdir(parents=True)
    path = world / "layers/civilization/derived/settlements.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"planet": {"id": "test"}, "settlements": []}), encoding="utf-8")
    archive = tmp_path / "previous.tar.gz"
    archive.write_bytes(b"previous")
    with pytest.raises(ValueError, match="Missing global hydrology overview"):
        publish._package(world.parent, archive)
    assert archive.read_bytes() == b"previous"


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
