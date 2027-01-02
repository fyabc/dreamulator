"""Snapshot portability, integrity, and the local download and CLI contract."""

from __future__ import annotations

import errno
import gzip
import hashlib
import json
import shutil
import tarfile
from io import BytesIO
from pathlib import Path
from typing import BinaryIO, Never

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient
from typer.testing import CliRunner

from dreamulator import world_manager
from dreamulator.api_routes import worlds as worlds_route
from dreamulator.browser_build import build_world
from dreamulator.build_jobs import local_compute_slot
from dreamulator.cli import app
from dreamulator.resolver import LayerResolver
from dreamulator.world_manager import WorldManager
from dreamulator.world_parameters import grid_engine
from dreamulator.world_snapshot import export_snapshot, restore_snapshot


@pytest.fixture
def world(tmp_path: Path) -> Path:
    world = WorldManager(tmp_path / "original").create_world("snapshot-test", seed=42)
    files = {
        "layers/geological/input/elevation_sources/original.bin": b"original elevation",
        "layers/geological/input/elevation_mapping.yaml": b"meters_per_unit: 0.5\n",
        "layers/climate/derived/climate_summary.json": b'{"mean": 15}',
        "maps/planet_test/climate_monthly.npz": b"monthly climate",
        "branches/wet/branch.yaml": b"name: wet\n",
        "branches/wet/layers/climate/derived/climate_summary.json": b'{"mean": 16}',
        "packs/saved/refined-out/height.npy": b"saved region",
        "canvases/canvas/height.npy": b"saved canvas",
        "design-notes/地图说明.md": b"notes",
        "layers/astronomy/input/.scratch": b"temporary file",
    }
    for name, data in files.items():
        path = world / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return world


def _contents(world: Path) -> dict[str, bytes]:
    return {
        path.relative_to(world).as_posix(): path.read_bytes()
        for path in world.rglob("*")
        if path.is_file() and not path.name.startswith(".")
    }


@pytest.mark.parametrize(
    ("template", "planet"), [("minimal", "planet_terra"), ("earthlike", "planet_gaia")]
)
def test_starter_template_declares_planet_spin_axis(template: str, planet: str) -> None:
    """Non-locked template planets need an explicit spin-axis azimuth so the
    sky ephemeris (and explorer's true sky/time axis) can observe from them."""
    root = Path(__file__).resolve().parents[1]
    stellar = yaml.safe_load(
        (root / "data/templates" / template / "layers/astronomy/input/stellar.yaml").read_text(
            encoding="utf-8"
        )
    )
    body = next(entry for entry in stellar["bodies"] if entry["id"] == planet)
    assert body.get("spin_axis_ecliptic_longitude_deg") is not None


@pytest.mark.parametrize(
    ("template", "planet"), [("minimal", "planet_terra"), ("earthlike", "planet_gaia")]
)
def test_starter_creation_saves_template_without_building(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, template: str, planet: str
) -> None:
    manager = WorldManager(tmp_path / "worlds")
    monkeypatch.setattr(worlds_route, "_manager", manager)
    api = FastAPI()
    api.include_router(worlds_route.router)
    client = TestClient(api)
    settings = {"name": "first-world", "title": "我的世界", "template": template, "seed": 0}
    response = client.post("/api/worlds", json=settings)
    assert response.status_code == 201, response.text
    created = response.json()["data"]
    assert created["metadata"]["description"] == "我的世界"
    assert created["planet_ids"] == [planet]
    assert created["seed"]["seed"] == 0
    world = manager.world_dir("first-world")
    original = _contents(world)
    assert all(path == "world.yaml" or "/input/" in path for path in original)
    assert planet.encode() in original["layers/geological/input/planets.yaml"]
    terrain, _ = grid_engine(LayerResolver(world), created["seed"]["seed"])._load_terrain_config()
    assert terrain.seed == 0
    if template == "earthlike":
        assert terrain.crust_thickness_field_enabled
    else:
        assert terrain.continent_seeding_enabled
    assert client.post("/api/worlds", json={**settings, "seed": 8}).status_code == 409
    assert _contents(world) == original
    assert client.post("/api/worlds", json={**settings, "name": "../outside"}).status_code == 422
    assert client.post("/api/worlds", json={**settings, "name": "earth"}).status_code == 422
    invalid_seed = client.post("/api/worlds", json={**settings, "name": "bad-seed", "seed": -1})
    assert invalid_seed.status_code == 422
    assert manager.list_worlds() == ["first-world"]


def test_browser_build_checks_the_authored_grid_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    world = WorldManager(tmp_path).create_world("large-grid", template="earthlike", seed=42)
    terrain = world / "layers/geological/input/terrain_config.yaml"
    terrain.write_text("terrain:\n  num_nodes: 200001\n", encoding="utf-8")

    def unexpected_build(*_, **__):
        pytest.fail("An oversized grid must be rejected before the pipeline starts")

    monkeypatch.setattr("dreamulator.browser_build.run_pipeline", unexpected_build)
    with pytest.raises(ValueError, match="at most 200,000 cells"):
        build_world(world, unexpected_build, lambda _: None, 200_000)
    assert not (world / "maps").exists()


def test_browser_build_marks_maps_and_writes_trial_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json
    from types import SimpleNamespace

    from dreamulator import browser_build
    from dreamulator.climate_trial import TrialSource
    from dreamulator.map.pipeline_types import TerrainPipelineConfig

    world = WorldManager(tmp_path).create_world("browser-world", template="earthlike", seed=42)
    with pytest.raises(ValueError, match="browser_native_grid_limit"):
        build_world(world, lambda *_: None, lambda _: None, 200_000)
    with (world / "layers/geological/input/terrain_config.yaml").open("a", encoding="utf-8") as f:
        f.write("\ntruth_face_pixels: 320\n")
    planet = "planet_gaia"
    mesh = world / "maps" / planet / "mesh" / "cvt_mesh.msgpack.gz"
    mesh.parent.mkdir(parents=True)
    mesh.write_bytes(b"mesh")
    (world / "maps" / planet / "map.yaml").write_text(
        yaml.safe_dump(
            {
                "planet_id": planet,
                "width": 128,
                "height": 64,
                "voronoi_num_cells": 321,
            }
        ),
        encoding="utf-8",
    )
    source = TrialSource(TerrainPipelineConfig(axial_tilt_deg=28.0), mesh)
    monkeypatch.setattr(browser_build, "resolve_trial_source", lambda *_args: source)
    (world / "layers/astronomy/derived").mkdir(parents=True)

    def fake_pipeline(*_, **__):
        assert "geological" not in __.get("engine_parameters", {})
        return [
            SimpleNamespace(success=True, engine_name=name, warnings=[])
            for name in ("astronomy", "geological", "climate", "ecology", "civilization")
        ]

    monkeypatch.setattr(browser_build, "run_pipeline", fake_pipeline)
    maps = json.loads(build_world(world, fake_pipeline, lambda _: None, 200_000))
    assert maps[planet]["browser_heightmap"] is True
    manifest = json.loads(
        (world / "maps" / planet / "climate_trial.json").read_text(encoding="utf-8")
    )
    assert manifest["cells"] == 321
    assert manifest["mesh"] == "mesh/cvt_mesh.msgpack.gz"
    assert manifest["forcing"]["axial_tilt_deg"] == 28.0
    galaxy_file = world / "layers/astronomy/derived/galaxy_neighborhood.json"
    assert json.loads(galaxy_file.read_text(encoding="utf-8"))["schema_version"] == (
        "galaxy-neighborhood-v1"
    )


def test_invalid_starter_template_does_not_leave_a_world(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    templates = tmp_path / "templates"
    template = templates / "minimal"
    shutil.copytree(world_manager._templates_dir() / "minimal", template)
    (template / "world.yaml").write_text("layers: broken\n", encoding="utf-8")
    monkeypatch.setattr(world_manager, "_templates_dir", lambda: templates)
    manager = WorldManager(tmp_path / "worlds")

    with pytest.raises(ValueError, match="layers"):
        manager.create_world("starter", seed=0, title="Starter", template="minimal")

    assert not list(manager.worlds_dir.iterdir())


def test_cli_round_trip(world: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DREAMULATOR_DATA_DIR", raising=False)
    runner = CliRunner()
    archive = tmp_path / "snapshot.tar.gz"
    export_args = [
        "snapshot",
        "export",
        world.name,
        "-o",
        str(archive),
        "--data-dir",
        str(world.parent),
    ]
    result = runner.invoke(app, export_args)
    assert result.exit_code == 0, result.output
    original_archive = archive.read_bytes()
    assert runner.invoke(app, export_args).exit_code == 1
    assert archive.read_bytes() == original_archive

    worlds = tmp_path / "restored"
    restore_args = ["snapshot", "restore", str(archive), "--data-dir", str(worlds)]
    result = runner.invoke(app, restore_args)
    assert result.exit_code == 0, result.output
    contents = _contents(worlds / world.name)
    assert contents == _contents(world)
    assert not (worlds / world.name / "layers/astronomy/input/.scratch").exists()
    result = runner.invoke(app, restore_args)
    assert result.exit_code == 1
    assert "already exists" in result.output
    assert _contents(worlds / world.name) == contents
    assert list(worlds.iterdir()) == [worlds / world.name]


def _browser_tar(target: Path, files: dict[str, bytes], *, version: int = 2) -> None:
    """Mirror the browser's USTAR framing, without Python's extra record padding."""
    if version == 2:
        entries = [
            {"path": name, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            for name, data in files.items()
        ]
        files = {**files, "checksums.json": json.dumps({"version": 1, "entries": entries}).encode()}
    with target.open("wb") as output:
        for name, data in files.items():
            header = tarfile.TarInfo(name)
            header.size = len(data)
            output.write(header.tobuf(format=tarfile.USTAR_FORMAT))
            output.write(data)
            output.write(bytes(-len(data) % 512))
        output.write(bytes(1024))


@pytest.mark.parametrize("issue", ["ok", "short", "long", "missing", "changed", "extra", "unsafe"])
def test_browser_branch_products_are_verified_before_reuse(tmp_path: Path, issue: str) -> None:
    from dreamulator.browser_results import _verify_files, stage_product

    world = tmp_path / "world"
    world.mkdir()
    config = b'{"metadata":{"name":"world"}}'
    (world / "world.yaml").write_bytes(config)
    shared = "maps/p/terrain/exchange.png"
    original = world / shared
    original.parent.mkdir(parents=True)
    original.write_bytes(b"terrain")
    key = "layers/civilization/derived/settlements.json"
    folder = tmp_path / "products"
    product = stage_product(folder, "branches/wet/" + key)
    assert product
    data = b"compressed data"
    product.write_bytes(gzip.compress(data))
    hashes = {shared: hashlib.sha256(b"terrain").hexdigest(), key: hashlib.sha256(data).hexdigest()}
    shared_keys = [shared]
    if issue == "missing":
        product.unlink()
    if issue == "extra":
        (product.parent / "extra.json").write_bytes(b"unlisted")
    if issue == "unsafe":
        shared_keys.append("maps/p/../../world.yaml")
        hashes[shared_keys[-1]] = hashlib.sha256(config).hexdigest()
    if issue == "changed":
        original.write_bytes(b"unknown")
    cache = {"outputs": hashes, "world": hashlib.sha256(config).hexdigest()}
    path = folder / "branches/wet"
    (path / "build_profile.json").write_text(
        json.dumps({"world": world.name, "browser_cache": cache}), encoding="utf-8"
    )
    size = len(data) + {"short": -1, "long": 1}.get(issue, 0)
    info = {"shared": shared_keys, "gzip": {key: size}}
    if issue != "ok":
        with pytest.raises(ValueError):
            _verify_files(path, info, world, "wet")
    else:
        _verify_files(path, info, world, "wet")
        assert product.read_bytes() == data
        assert (path / shared).read_bytes() == b"terrain"
    assert (world / "world.yaml").read_bytes() == config


@pytest.mark.parametrize("version", [1, 2])
def test_restore_browser_template(tmp_path: Path, version: int) -> None:
    from dreamulator.browser_backup import restore_browser_backup
    from dreamulator.world_creation import STARTER_TAG

    world = WorldManager(tmp_path / "base").create_world("template-test", template="minimal")
    config = world / "world.yaml"
    metadata = yaml.safe_load(config.read_text(encoding="utf-8"))
    metadata["metadata"]["tags"] = [STARTER_TAG]
    config.write_text(json.dumps(metadata), encoding="utf-8")
    inner = tmp_path / "inner"
    export_snapshot(world, inner)
    header = dict(
        type="dreamulator-world-data",
        version=version,
        id=world.name,
        name="Starter",
        layers=[],
        published=False,
        creation="starter",
    )
    backup = tmp_path / "starter.tar"
    key = "layers/civilization/input/延林城志.md"
    notes = {key: "# 城志\r\n".encode()} if version == 2 else {}
    _browser_tar(
        backup,
        {
            "world-data.json": json.dumps(header).encode(),
            "world.yaml": config.read_bytes(),
            "creation.tar.gz": inner.read_bytes(),
            **notes,
        },
        version=version,
    )
    restored = restore_browser_backup(backup, tmp_path / "loaded")
    assert _contents(restored) == {**_contents(world), **notes}


def test_browser_attachments_survive_cli_restore_and_open_in_api(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.api_routes import climate_trials
    from dreamulator.browser_backup import restore_browser_backup

    world = _browser_creation_snapshot(tmp_path / "browser-world", threshold=False)
    inner = tmp_path / "creation"
    export_snapshot(world, inner)
    key = "aaaaaaaa-bbbb-4ccc-8ddd-123456789abc"
    header = dict(
        type="dreamulator-world-data",
        version=2,
        id=world.name,
        name="Test",
        layers=[key],
        climate_trials=[key],
        temperature_drafts=[key],
        published=False,
        creation="heightmap",
    )
    trial = dict(
        format=2,
        id=key,
        solver="orogen",
        branch=None,
        planet="p",
        cells=320,
        saved_at="2027-01-01T00:00:00Z",
        elapsed_seconds=1,
        inputs=dict(
            solver_version="1",
            mesh_sha256="a" * 64,
            config_sha256="b" * 64,
            radius_km=6371,
            forcing=dict(axial_tilt_deg=23, rotation_period_days=1),
        ),
        surface=dict(planet_id="p", width=128, height=64),
    )
    header["branches"] = ["island"]
    base = f"experiments/climate/{key}"
    pack = f"packs/browser-{key}/input"
    region = dict(
        grid=dict(w=2, h=2),
        source=dict(world=world.name),
        browser=dict(kind="elevation-source", original=dict(bytes=3)),
    )
    import numpy as np

    array = BytesIO()
    np.save(array, np.zeros((2, 2), dtype="<f4"))
    assets = {name: name.encode() for name in ("mesh", "monthly", "yearly", "elevation", "terrain")}
    extras = {
        "branches/island/branch.yaml": b'{"name":"island","fork_layer":"geological"}',
        "branches/island/browser-creation.json": (world / "browser-creation.json").read_bytes(),
        f"{base}/result.json": json.dumps(trial).encode(),
        **{f"{base}/{name}": data for name, data in assets.items()},
        f"experiments/temperature/{key}.json": b'{"planet":"p","params":{}}',
        f"experiments/temperature/{key}.f32": bytes(180 * 90 * 4),
        f"{pack}/meta.json": json.dumps(region).encode(),
        f"{pack}/original.png": b"png",
        f"{pack}/height.meters.npy": array.getvalue(),
    }
    files = {
        "world-data.json": json.dumps(header).encode(),
        "world.yaml": (world / "world.yaml").read_bytes(),
        "creation.tar.gz": inner.read_bytes(),
        **extras,
    }
    backup = tmp_path / "backup.tar"
    target = tmp_path / "loaded"
    for bad in [
        {k: v for k, v in files.items() if k != f"{base}/monthly"},
        {**files, "branches/island/browser-creation.json": b'{"id":"elsewhere"}'},
        {**files, f"{pack}/extra": b"undeclared"},
        {**files, f"{pack}/height.meters.npy": b"invalid"},
        {**files, f"experiments/temperature/{key}.f32": b"truncated"},
        {**files, "world-data.json": json.dumps({**header, "climate_trials": []}).encode()},
    ]:
        _browser_tar(backup, bad)
        with pytest.raises((ValueError, OSError)):
            restore_browser_backup(backup, target)
        assert not (target / world.name).exists()

    _browser_tar(backup, files)
    restored = restore_browser_backup(backup, target)
    assert all((restored / path).read_bytes() == data for path, data in extras.items())
    monkeypatch.setattr(climate_trials, "_manager", WorldManager(target))
    api = FastAPI()
    api.include_router(climate_trials.router)
    url = f"/api/worlds/{world.name}/climate-results"
    with TestClient(api) as client:
        assert [entry["id"] for entry in client.get(url).json()] == [key]
        assert client.get(f"{url}/{key}").json()["cells"] == 320
        for name in ("mesh", "monthly", "yearly", "elevation"):
            assert client.get(f"{url}/{key}/products/{name}").content == assets[name]
        (restored / "dreamulator-project.json").write_text("{}", encoding="utf-8")
        assert client.delete(f"{url}/{key}").status_code == 409
        assert client.get(f"{url}/{key}").status_code == 200


@pytest.mark.parametrize(
    "problem",
    ["none", "cycle", "unknown", "mismatch", "above", "missing", "pin", "pressure", "tilt"],
)
def test_restore_browser_branches(tmp_path: Path, problem: str) -> None:
    from dreamulator.browser_backup import restore_browser_backup
    from dreamulator.world_creation import STARTER_TAG

    world = WorldManager(tmp_path / "base").create_world("template-test", template="minimal")
    config = world / "world.yaml"
    metadata = yaml.safe_load(config.read_text(encoding="utf-8"))
    metadata["metadata"]["tags"] = [STARTER_TAG]
    config.write_text(json.dumps(metadata), encoding="utf-8")
    inner = tmp_path / "inner"
    export_snapshot(world, inner)
    header = dict(
        type="dreamulator-world-data",
        version=2,
        id=world.name,
        name="Starter",
        layers=[],
        published=False,
        creation="starter",
    )
    backup = tmp_path / "starter.tar"
    header["branches"] = ["warm", "island"]
    parent = dict(name="warm", fork_layer="climate", parent=None)
    child = dict(name="island", fork_layer="climate", parent="warm")
    if problem == "cycle":
        parent["parent"] = "island"
    if problem == "unknown":
        child["parent"] = "../bad"
    if problem == "mismatch":
        child["name"] = "different"
    if problem == "pin":
        child["climate_source"] = "gcm"
    layer = "geological" if problem == "above" else "climate"
    inputs = {
        "branches/warm/branch.yaml": json.dumps(parent).encode(),
        "branches/island/branch.yaml": json.dumps(child).encode(),
        f"branches/island/layers/{layer}/input/climate_forcing.yaml": b"solver: orogen",
    }
    if problem in ("pressure", "tilt"):
        key = "layers/geological/input/planets.yaml"
        planets = yaml.safe_load((world / key).read_bytes())
        planets["planets"][0]["atmosphere"]["surface_pressure_atm"] = 1.4
        if problem == "tilt":
            planets["planets"][0]["axial_tilt_deg"] = 55
        inputs["branches/island/" + key] = yaml.safe_dump(planets).encode()
    if problem == "missing":
        del inputs["branches/island/branch.yaml"]
    _browser_tar(
        backup,
        {
            "world-data.json": json.dumps(header).encode(),
            "world.yaml": config.read_bytes(),
            "creation.tar.gz": inner.read_bytes(),
            "branches/island/layers/climate/derived/fake.json": b"{}",
            **inputs,
        },
    )
    worlds = tmp_path / "loaded"
    if problem in ("none", "pressure"):
        restored = restore_browser_backup(backup, worlds)
        assert _contents(restored) == {**_contents(world), **inputs}
    else:
        with pytest.raises(ValueError):
            restore_browser_backup(backup, worlds)
        assert not (worlds / world.name).exists()


@pytest.mark.parametrize(
    "problem",
    [
        "attachments",
        "bad-index",
        "unlisted",
        "missing-inner",
        "corrupt-inner",
        "wrong-config",
        "future",
        "truncated",
        "extra-data",
        "unsafe",
        "wrong-kind",
    ],
)
def test_invalid_browser_backup_never_publishes(tmp_path: Path, problem: str) -> None:
    from dreamulator.browser_backup import restore_browser_backup

    world = _browser_creation_snapshot(tmp_path / "browser-world", threshold=False)
    inner = tmp_path / "inner"
    export_snapshot(world, inner)
    header = dict(
        type="dreamulator-world-data",
        version=3 if problem == "future" else 2,
        id=world.name,
        name="Test",
        layers=[],
        published=problem == "attachments",
        creation="starter" if problem == "wrong-kind" else "heightmap",
    )
    files = {
        "world-data.json": json.dumps(header).encode(),
        "world.yaml": (world / "world.yaml").read_bytes(),
        "creation.tar.gz": inner.read_bytes(),
        "build/result": b"test-result",
    }
    if problem in ("missing-inner", "attachments"):
        del files["creation.tar.gz"]
    elif problem == "corrupt-inner":
        files["creation.tar.gz"] = b"invalid"
    elif problem == "wrong-config":
        files["world.yaml"] += b" "
    elif problem == "unsafe":
        files["../invalid"] = b""
    backup = tmp_path / "backup.tar"
    _browser_tar(backup, files)
    if problem == "truncated":
        backup.write_bytes(backup.read_bytes()[:-512])
    elif problem == "extra-data":
        backup.write_bytes(backup.read_bytes() + bytes(512))
    elif problem == "bad-index":
        backup.write_bytes(backup.read_bytes().replace(b"test-result", b"bad--result", 1))
    elif problem == "unlisted":
        extra = tarfile.TarInfo("extra.txt").tobuf(format=tarfile.USTAR_FORMAT)
        backup.write_bytes(extra + backup.read_bytes())
    target = tmp_path / "loaded"
    with pytest.raises(
        (ValueError, OSError), match="web app" if problem == "attachments" else None
    ):
        restore_browser_backup(backup, target)
    assert not target.exists() or not list(target.iterdir())


@pytest.mark.parametrize("kind", ["checksum", "truncated", "traversal", "link", "sparse"])
def test_restore_rejects_bad_archives(world: Path, tmp_path: Path, kind: str) -> None:
    archive = tmp_path / "snapshot.tar.gz"
    if kind in {"checksum", "truncated"}:
        export_snapshot(world, archive)
        original = tmp_path / "original.tar.gz"
        archive.rename(original)
        if kind == "truncated":
            archive.write_bytes(original.read_bytes()[:-8])
        else:
            with tarfile.open(original) as source, tarfile.open(archive, "w:gz") as target:
                for entry in source:
                    if entry.name.endswith("height.npy"):
                        target.addfile(entry, BytesIO(b"!" * entry.size))
                    else:
                        target.addfile(entry, source.extractfile(entry))
    else:
        with tarfile.open(archive, "w:gz") as target:
            entry = tarfile.TarInfo(f"{world.name}/layers/geological/input/world.yaml")
            if kind == "traversal":
                entry.name = f"{world.name}/layers/../../escape.yaml"
            elif kind == "link":
                entry.type = tarfile.SYMTYPE
                entry.linkname = "/tmp"
            else:
                entry.pax_headers = {"GNU.sparse.major": "1", "GNU.sparse.minor": "0"}
            target.addfile(entry)
    worlds = tmp_path / "restored"
    with pytest.raises(ValueError):
        restore_snapshot(archive, worlds)
    assert not list(worlds.iterdir())
    assert not (tmp_path / "escape.yaml").exists()


@pytest.mark.parametrize("stage", ["export", "extract", "publish"])
@pytest.mark.parametrize("interrupted", [False, True])
def test_partial_snapshot_is_removed(
    world: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stage: str, interrupted: bool
) -> None:
    original = _contents(world)
    archive = tmp_path / "snapshot.tar.gz"
    destination = tmp_path / "restored"
    destination.mkdir()

    def abort() -> Never:
        if interrupted:
            raise KeyboardInterrupt
        raise OSError(errno.ENOSPC, "simulated full disk")

    if stage != "export":
        export_snapshot(world, archive)
        backup = archive.read_bytes()

    if stage == "publish":
        rename = Path.rename

        def fail_last(path: Path, target: Path) -> Path:
            if path.name == "world.yaml":
                assert any(target.parent.iterdir())
                abort()
            return rename(path, target)

        monkeypatch.setattr(Path, "rename", fail_last)
    elif stage == "extract":
        copy = shutil.copyfileobj

        def fail_write(source: BinaryIO, output: BinaryIO, length: int = 0) -> None:
            copy(source, output, length)
            abort()

        monkeypatch.setattr(shutil, "copyfileobj", fail_write)
    else:
        add = tarfile.TarFile.addfile

        def fail_add(container: tarfile.TarFile, entry: tarfile.TarInfo, stream: BinaryIO) -> None:
            add(container, entry, stream)
            abort()

        monkeypatch.setattr(tarfile.TarFile, "addfile", fail_add)

    with pytest.raises(KeyboardInterrupt if interrupted else OSError) as failure:
        if stage == "export":
            export_snapshot(world, archive)
        else:
            restore_snapshot(archive, destination)
    if not interrupted:
        assert isinstance(failure.value, OSError) and failure.value.errno == errno.ENOSPC
    assert _contents(world) == original
    assert not list(destination.iterdir())
    if stage == "export":
        assert not archive.exists()
    else:
        assert archive.read_bytes() == backup


def test_local_download(world: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(worlds_route, "_manager", WorldManager(world.parent))
    downloads = tmp_path / "downloads"
    downloads.mkdir()

    def temp_directory(*, prefix: str) -> str:
        directory = downloads / (prefix + "test")
        directory.mkdir()
        return str(directory)

    monkeypatch.setattr(worlds_route, "mkdtemp", temp_directory)
    api = FastAPI()
    api.include_router(worlds_route.router)
    client = TestClient(api)
    url = f"/api/worlds/{world.name}/snapshot"
    with local_compute_slot:
        assert client.get(url).status_code == 409
    assert client.get("/api/worlds/missing/snapshot").status_code == 404
    response = client.get(url)
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/gzip"
    assert response.headers["cache-control"] == "no-store"
    assert f"{world.name}.dreamulator.tar.gz" in response.headers["content-disposition"]
    assert not list(downloads.iterdir())
    archive = tmp_path / "download.tar.gz"
    archive.write_bytes(response.content)
    restored = restore_snapshot(archive, tmp_path / "restored")
    assert _contents(restored) == _contents(world)


def test_non_ascii_world_id(world: Path, tmp_path: Path) -> None:
    renamed = world.rename(world.with_name("海岸世界"))
    archive = tmp_path / "snapshot.tar.gz"
    export_snapshot(renamed, archive)
    restored = restore_snapshot(archive, tmp_path / "restored")
    assert restored.name == renamed.name
    assert _contents(restored) == _contents(renamed)


def test_create_heightmap_endpoint_does_not_restore_arbitrary_world_snapshots(
    world: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive = tmp_path / "snapshot.tar.gz"
    export_snapshot(world, archive)
    destination = tmp_path / "new-worlds"
    monkeypatch.setattr(worlds_route, "_manager", WorldManager(destination))
    api = FastAPI()
    api.include_router(worlds_route.router)
    response = TestClient(api).post(
        "/api/worlds/from-heightmap", files={"file": (archive.name, archive.read_bytes())}
    )
    assert response.status_code == 422
    assert not list(destination.iterdir())


def _browser_creation_snapshot(root: Path, *, threshold: bool) -> Path:
    """The file set the browser creation workflow exports, for validator tests."""
    import hashlib
    import io
    import json

    import numpy as np
    from PIL import Image

    from dreamulator.browser_creation import CREATION, GEO_INPUT, PLANET

    root.mkdir(parents=True, exist_ok=True)
    buffer = io.BytesIO()
    Image.fromarray(np.zeros((2, 4), dtype=np.uint8), mode="L").save(buffer, format="PNG")
    original = buffer.getvalue()
    digest = hashlib.sha256(original).hexdigest()
    mapping: dict[str, object] = (
        {
            "mode": "threshold",
            "sea_level": 0.05,
            "max_m": 4000.0,
            "seafloor_m": -3800.0,
            "curve": "linear",
            "gamma": 1.0,
        }
        if threshold
        else {"mode": "range", "min_m": -2000.0, "max_m": 4000.0, "sea_level_m": 0.0}
    )
    created = "2026-01-01T00:00:00Z"
    (root / "world.yaml").write_text(
        json.dumps(
            {
                "metadata": {
                    "name": "browser-world",
                    "description": "t",
                    "created": created,
                    "modified": created,
                },
                "seed": {"seed": 42},
                "planet_ids": [PLANET],
                "layers": {
                    "astronomy": {"engine": "astronomy", "configured": True},
                    "geological": {"engine": "geological", "configured": True},
                },
            }
        ),
        encoding="utf-8",
    )
    astronomy = root / "layers/astronomy/input"
    astronomy.mkdir(parents=True, exist_ok=True)
    (astronomy / "stellar.yaml").write_text(
        json.dumps(
            {
                "name": "t",
                "stars": [
                    {
                        "id": "star_primary",
                        "name": "Primary",
                        "spectral_class": "G2",
                        "luminosity_class": "V",
                        "luminosity": 1.0,
                    }
                ],
                "orbits": [
                    {
                        "body_id": PLANET,
                        "parent_id": "star_primary",
                        "semi_major_axis_au": 1.0,
                        "eccentricity": 0.0,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    geo = root / GEO_INPUT
    geo.mkdir(parents=True, exist_ok=True)
    (geo / "planets.yaml").write_text(
        json.dumps(
            {
                "planets": [
                    {
                        "id": PLANET,
                        "name": "t",
                        "orbits": "star_primary",
                        "planet_type": "terrestrial",
                        "mass": 1.0,
                        "radius": 1.0,
                        "rotation_period_days": 1.0,
                        "axial_tilt_deg": 23.44,
                        "albedo": 0.3,
                        "atmosphere": {
                            "surface_pressure_atm": 1.0,
                            "composition": {"N2": 0.78, "O2": 0.21},
                            "greenhouse_factor": 33.0,
                        },
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    (geo / "terrain_config.yaml").write_text(json.dumps({"num_nodes": 256}), encoding="utf-8")
    (geo / "elevation_imports.yaml").write_text(
        json.dumps(
            {
                PLANET: {
                    "sha256": digest,
                    "provenance": {
                        "source_format": "png-8bit",
                        "source_filename": "map.png",
                        "source_resolution": [4, 2],
                        "output_resolution": [4, 2],
                        "mapping": mapping,
                        "imported_at": created,
                    },
                }
            }
        ),
        encoding="utf-8",
    )
    (geo / "elevation_sources").mkdir(parents=True, exist_ok=True)
    (geo / "elevation_sources" / f"{digest}.bin").write_bytes(original)
    map_dir = root / "maps" / PLANET
    map_dir.mkdir(parents=True, exist_ok=True)
    (map_dir / "map.yaml").write_text(
        json.dumps(
            {
                "planet_id": PLANET,
                "projection": "equirectangular",
                "width": 4,
                "height": 2,
                "elevation_min_m": -3800.0 if threshold else -2000.0,
                "elevation_max_m": 4000.0,
                "sea_level_m": 0.0,
            }
        ),
        encoding="utf-8",
    )
    if threshold:
        buffer = io.BytesIO()
        Image.fromarray(np.zeros((2, 4), dtype=np.uint16)).save(buffer, format="PNG")
        (map_dir / "elevation.png").write_bytes(buffer.getvalue())
    (root / CREATION).write_text(
        json.dumps(
            {
                "version": 1,
                "id": "browser-world",
                "title": "t",
                "created": created,
                "seed": 42,
                "meshCells": 256,
                "filename": "map.png",
                "sha256": digest,
                "params": {},
                "mapping": mapping,
                "temperature": False,
            }
        ),
        encoding="utf-8",
    )
    return root


@pytest.mark.parametrize("threshold", [False, True])
def test_browser_creation_snapshot_accepts_the_exported_file_set(
    tmp_path: Path, threshold: bool
) -> None:
    from dreamulator.browser_creation import validate_browser_creation

    staged = _browser_creation_snapshot(tmp_path / "browser-world", threshold=threshold)
    validate_browser_creation(staged, "browser-world")


def test_heightmap_snapshot_accepts_valid_eps_surface_only(tmp_path: Path) -> None:
    from dreamulator.browser_creation import PLANET, validate_browser_creation

    staged = _browser_creation_snapshot(tmp_path / "browser-world", threshold=False)
    path = staged / "layers/climate/input/eps.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"planets: [{{id: {PLANET}, mixed_layer_depth_m: 18}}]", encoding="utf-8")
    validate_browser_creation(staged, "browser-world")
    path.write_text(f"planets: [{{id: {PLANET}, mixed_layer_depth_m: -1}}]", encoding="utf-8")
    with pytest.raises(ValueError, match="mixed_layer_depth_m"):
        validate_browser_creation(staged, "browser-world")


def test_threshold_browser_snapshot_requires_its_derived_raster(tmp_path: Path) -> None:
    from dreamulator.browser_creation import validate_browser_creation

    staged = _browser_creation_snapshot(tmp_path / "browser-world", threshold=True)
    (staged / "maps/planet_terra/elevation.png").unlink()
    with pytest.raises(ValueError, match="Unexpected content"):
        validate_browser_creation(staged, "browser-world")


def test_browser_creation_keeps_verified_artwork(tmp_path: Path) -> None:
    import hashlib
    import json

    from PIL import Image

    from dreamulator.browser_creation import CREATION, GEO_INPUT, validate_browser_creation

    staged = _browser_creation_snapshot(tmp_path / "browser-world", threshold=False)
    drawing = staged / GEO_INPUT / "source-artwork.bin"
    Image.new("RGB", (4, 2)).save(drawing, format="PNG")
    manifest = staged / CREATION
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["artworkSha256"] = hashlib.sha256(drawing.read_bytes()).hexdigest()
    manifest.write_text(json.dumps(data), encoding="utf-8")
    validate_browser_creation(staged, "browser-world")
    drawing.write_bytes(b"wrong")
    with pytest.raises(ValueError, match="artwork checksum"):
        validate_browser_creation(staged, "browser-world")


def test_browser_creation_grid_matches_manifest(tmp_path: Path) -> None:
    import json

    from dreamulator.browser_creation import CREATION, validate_browser_creation

    staged = _browser_creation_snapshot(tmp_path / "browser-world", threshold=False)
    path = staged / CREATION
    data = json.loads(path.read_text(encoding="utf-8"))
    data["meshCells"] = 512
    path.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(ValueError, match="grid does not match"):
        validate_browser_creation(staged, "browser-world")


def test_heightmap_creation_preserves_extra_moons_without_adding_maps(tmp_path: Path) -> None:
    import json

    from dreamulator.browser_creation import GEO_INPUT, PLANET, validate_browser_creation

    staged = _browser_creation_snapshot(tmp_path / "browser-world", threshold=False)
    star = staged / "layers/astronomy/input/stellar.yaml"
    geo = staged / GEO_INPUT / "planets.yaml"
    system = json.loads(star.read_text(encoding="utf-8"))
    planets = json.loads(geo.read_text(encoding="utf-8"))
    key = "satellite_1234567890abcdef"
    system["bodies"] = [dict(id=key, name="Moon", body_type="natural_satellite")]
    system["orbits"].append(
        dict(body_id=key, parent_id=PLANET, semi_major_axis_au=0.002, eccentricity=0)
    )
    planets["planets"].append(dict(id=key, name="Moon", mass=0.01, radius=0.2, orbits=PLANET))
    star.write_text(json.dumps(system), encoding="utf-8")
    geo.write_text(json.dumps(planets), encoding="utf-8")
    validate_browser_creation(staged, "browser-world")
    for parent in ["star_primary", key, "missing"]:
        planets["planets"][1]["orbits"] = parent
        geo.write_text(json.dumps(planets), encoding="utf-8")
        with pytest.raises(ValueError):
            validate_browser_creation(staged, "browser-world")
