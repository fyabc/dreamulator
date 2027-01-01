"""A comparison or trial must never update its source, including inherited inputs."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient
from typer.testing import CliRunner

from dreamulator.api_routes import worlds
from dreamulator.cli import app
from dreamulator.world_manager import WorldManager
from dreamulator.world_upgrade import check_upgrade

if TYPE_CHECKING:
    from pathlib import Path

ENDPOINT = "/api/worlds/legacy/upgrade"
SKY = "layers/astronomy/input/stellar.yaml"
TERRAIN = "layers/geological/input/terrain_config.yaml"
AXIS = "spin_axis_ecliptic_longitude_deg"
PHASE = "prime_meridian_phase_at_epoch_deg"


def contents(path: Path) -> dict[str, bytes]:
    return {str(p.relative_to(path)): p.read_bytes() for p in path.rglob("*") if p.is_file()}


@pytest.fixture
def legacy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, Path]:
    manager = WorldManager(tmp_path)
    source = manager.create_world("legacy", template="minimal", seed=0)
    sky = yaml.safe_load((source / SKY).read_bytes())
    body = sky["bodies"][0]
    body[AXIS] = 213.5
    del body[PHASE]
    sky["bodies"].insert(0, {"id": "other", "name": "Other", "body_type": "planet"})
    (source / SKY).write_text(yaml.safe_dump(sky), encoding="utf-8")
    monkeypatch.setattr(worlds, "_manager", manager)
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path))
    api = FastAPI()
    api.include_router(worlds.router)
    return TestClient(api), source


def test_copy_only_keeps_original_inputs_and_leaves_results(
    legacy: tuple[TestClient, Path],
) -> None:
    client, source = legacy
    result = source / "layers/astronomy/derived/build-origin.json"
    result.parent.mkdir(parents=True, exist_ok=True)
    result.write_bytes(b"unsupported")
    before = contents(source)
    report = check_upgrade(source, "earthlike")
    args = dict(
        name="isolated",
        template="earthlike",
        revision=report["revision"],
        inputs_only=True,
        options=[],
    )
    assert client.post(ENDPOINT, json={**args, "options": ["plates"]}).status_code == 422
    assert client.post(ENDPOINT, json=args).status_code == 201
    copy = source.parent / "isolated"
    assert (copy / SKY).read_bytes() == (source / SKY).read_bytes()
    assert not (copy / result.relative_to(source)).exists()
    assert client.post(ENDPOINT, json=args).status_code == 409
    assert contents(source) == before


def test_report_and_copy(legacy: tuple[TestClient, Path]) -> None:
    client, source = legacy
    (source / "maps").mkdir()
    (source / "maps" / "old").write_bytes(b"old")
    before = contents(source)
    assert client.get(ENDPOINT).status_code == 422
    report = client.get(ENDPOINT, params={"template": "earthlike"}).json()
    assert report["missing"] == {PHASE: 0}
    assert report["options"] == ["orientation", "plates"]
    assert report["current"]["planet"] == "planet_terra"
    assert report["current"]["cells"] == 100000
    assert not report["current"]["explicit"]
    assert contents(source) == before
    args = {
        "template": "earthlike",
        "revision": report["revision"],
        "name": "trial",
        "options": report["options"],
    }
    response = client.post(ENDPOINT, json=args)
    assert response.status_code == 201, response.text
    trial = source.parent / "trial"
    bodies = yaml.safe_load((trial / SKY).read_bytes())["bodies"]
    assert PHASE not in bodies[0] and bodies[1][AXIS] == 213.5 and bodies[1][PHASE] == 0
    assert not (trial / "maps").exists()
    assert yaml.safe_load((trial / "world.yaml").read_bytes())["seed"]["seed"] == 0
    after = check_upgrade(trial, "earthlike")
    assert after["current"]["algorithm"] == "material" and after["options"] == []
    assert after["current"]["cells"] == 100000
    assert client.post(ENDPOINT, json=args).status_code == 409
    assert contents(source) == before


def test_invalid_stale_and_inapplicable(legacy: tuple[TestClient, Path]) -> None:
    client, source = legacy
    params = {"template": "earthlike"}
    report = client.get(ENDPOINT, params=params).json()
    args = {**params, "name": "trial", "revision": report["revision"], "options": ["plates"]}
    for bad in ({"options": []}, {"options": ["custom"]}, {"name": "../trial"}, {"branch": "x"}):
        assert client.post(ENDPOINT, json={**args, **bad}).status_code == 422
    with (source / TERRAIN).open("a", encoding="utf-8") as stream:
        stream.write("\ntectonic_mode: evolving\n")
    assert client.post(ENDPOINT, json=args).status_code == 409
    report = client.get(ENDPOINT, params=params).json()
    assert report["plates"] == "unsupported"
    response = client.post(ENDPOINT, json={**args, "revision": report["revision"]})
    assert response.status_code == 422
    assert not (source.parent / "trial").exists()
    assert client.get(ENDPOINT, params={**params, "branch": "../invalid"}).status_code == 422


def test_cli_branch_and_overrides(legacy: tuple[TestClient, Path]) -> None:
    _, source = legacy
    branch = source / "branches/alternative"
    (branch / TERRAIN).parent.mkdir(parents=True)
    (branch / "branch.yaml").write_text(
        "name: alternative\nfork_layer: geological\n", encoding="utf-8"
    )
    (branch / TERRAIN).write_text(
        "plates: {plate_algorithm: material, tectonic_mode: quick}\n"
        "plate_algorithm: cortial2019\nnum_nodes: 3500\n",
        encoding="utf-8",
    )
    before = contents(source)
    args = ["check-upgrade", "legacy", "--template", "earthlike", "--branch", "alternative"]
    runner = CliRunner()
    result = runner.invoke(app, args)
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["current"]["cells"] == 3500
    result = runner.invoke(app, [*args, "--copy-to", "trial", "--plates"])
    assert result.exit_code == 0, result.output
    trial = source.parent / "trial"
    assert yaml.safe_load((trial / TERRAIN).read_bytes())["plate_algorithm"] == "material"
    assert (trial / SKY).read_bytes() == (source / SKY).read_bytes()
    assert not (trial / "branches").exists()
    assert contents(source) == before


def test_import_and_reference_are_not_plate_candidates(legacy: tuple[TestClient, Path]) -> None:
    _, source = legacy
    (source / TERRAIN).write_text("elevation_source: imported\n", encoding="utf-8")
    report = check_upgrade(source, "earthlike")
    assert report["plates"] == "imported" and "plates" not in report["options"]
    with (source / "world.yaml").open("a", encoding="utf-8") as stream:
        stream.write("\nreference_anchor: true\n")
    assert check_upgrade(source, "earthlike")["options"] == []


def test_merged_inputs_and_documents_are_reviewed_together(legacy):
    client, source = legacy
    branch = source / "branches/winter"
    (branch / "layers/climate/input").mkdir(parents=True)
    (branch / "branch.yaml").write_text("name: winter\nfork_layer: climate\n", encoding="utf-8")
    config = "layers/climate/input/climate.yaml"
    (source / config).parent.mkdir(parents=True, exist_ok=True)
    (source / config).write_text("planet: {tilt: 15, day: 24}\n", encoding="utf-8")
    (branch / config).write_text("_inherit: true\nplanet: {tilt: 30}\n", encoding="utf-8")
    for path in ("design-notes/choice.md", "documents/coast.md"):
        (source / path).parent.mkdir(exist_ok=True)
        (source / path).write_bytes(b"# Original\r\n")
    query = {"template": "earthlike", "branch": "winter"}
    report = client.get(ENDPOINT, params=query).json()
    info = report["migration"]
    assert info["merged"] == 1 and info["branches"] == 1 and info["documents"] >= 2
    assert info["bytes"] > 0
    request = dict(
        name="winter-copy",
        template="earthlike",
        revision=report["revision"],
        inputs_only=True,
        options=[],
    )
    (source / "documents/coast.md").write_text("# Updated", encoding="utf-8")
    response = client.post(ENDPOINT, params=query, json=request)
    assert response.status_code == 409 and response.json()["detail"] == "stale"
    copy = source.parent / "winter-copy"
    assert not copy.exists()
    before = contents(source)
    request["revision"] = client.get(ENDPOINT, params=query).json()["revision"]
    assert client.post(ENDPOINT, params=query, json=request).status_code == 201
    assert yaml.safe_load((copy / config).read_bytes()) == {"planet": {"tilt": 30, "day": 24}}
    assert (copy / "documents/coast.md").read_bytes() == b"# Updated"
    assert (copy / "design-notes/choice.md").read_bytes() == b"# Original\r\n"
    assert not (copy / "branches").exists()
    assert before == contents(source)


def test_capacity_rechecked_before_publication(legacy, monkeypatch):
    from types import SimpleNamespace

    client, source = legacy
    before = contents(source)
    report = check_upgrade(source, "earthlike")
    monkeypatch.setattr(
        "dreamulator.world_copy.shutil.disk_usage", lambda _: SimpleNamespace(free=0)
    )
    response = client.post(
        ENDPOINT,
        json=dict(
            name="low-space",
            template="earthlike",
            revision=report["revision"],
            inputs_only=True,
            options=[],
        ),
    )
    assert response.status_code == 409 and response.json()["detail"] == "capacity"
    assert not (source.parent / "low-space").exists()
    assert before == contents(source)
