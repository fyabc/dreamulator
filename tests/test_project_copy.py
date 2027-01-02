"""Copies use the same plan on the local website and CLI."""

from __future__ import annotations

import json
import shutil
from types import SimpleNamespace
from typing import TYPE_CHECKING

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient
from typer.testing import CliRunner

from dreamulator.api_routes import worlds
from dreamulator.branch_manager import BranchManager
from dreamulator.cli import app
from dreamulator.io.loader import load_world
from dreamulator.world_copy import CopyPlan
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path

URL = "/api/worlds/source/copy"
NOTES = "documents/overview/intro.md"


@pytest.fixture
def source(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, Path]:
    manager = WorldManager(tmp_path)
    root = manager.create_world("source", template="minimal", seed=42)
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(worlds, "_manager", manager)
    (root / NOTES).parent.mkdir(parents=True, exist_ok=True)
    (root / NOTES).write_text("original", encoding="utf-8")
    (root / "build_profile.json").write_text('{"world":"source"}', encoding="utf-8")
    branch = BranchManager(root).create_branch("dry", "climate")
    path = branch / "layers/climate/input/weather.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"rain: 10")
    web = FastAPI()
    web.include_router(worlds.router)
    return TestClient(web), root


def test_copy_preserves_history_and_source(source: tuple[TestClient, Path]) -> None:
    client, root = source
    history = root / "branch-history"
    history.mkdir(exist_ok=True)
    (history / "frozen.blob").write_bytes(b"source")
    plan = client.get(URL, params={"full": True}).raise_for_status().json()
    assert plan["branches"] == 1
    request = dict(name="new", title="My world", revision=plan["revision"], full=True)
    response = client.post(URL, json=request)
    assert response.status_code == 201, response.text
    target = root.parent / "new"
    assert load_world(target).metadata.description == "My world"
    assert json.loads((target / "build_profile.json").read_bytes())["world"] == "new"
    assert (target / "branch-history/frozen.blob").read_bytes() == b"source"
    assert (target / "branches/dry/branch.yaml").exists()
    (target / NOTES).write_bytes(b"changed")
    assert (root / NOTES).read_bytes() == b"original"
    assert client.post(URL, json=request).status_code == 409
    assert (target / NOTES).read_bytes() == b"changed"


def test_branch_is_copied_without_promotion(source: tuple[TestClient, Path]) -> None:
    client, root = source
    url = URL + "?branch=dry"
    plan = client.get(url).raise_for_status().json()
    request = dict(name="isolated", revision=plan["revision"])
    assert client.post(URL, json=request).status_code == 409
    assert client.post(url, json={**request, "full": True}).status_code == 422
    assert client.post(url, json=request).status_code == 201
    target = root.parent / "isolated"
    assert (target / NOTES).exists()
    assert (target / "layers/climate/input/weather.yaml").read_bytes() == b"rain: 10"
    assert (target / "layers/astronomy/input/stellar.yaml").exists()
    assert not (target / "branches").exists()
    assert not (target / "build_profile.json").exists()
    assert (root / "branches/dry/branch.yaml").exists()


def test_source_edit_and_unsafe_target_are_rejected(source: tuple[TestClient, Path]) -> None:
    client, root = source
    plan = client.get(URL + "?full=true").raise_for_status().json()
    body = dict(revision=plan["revision"], full=True)
    assert client.post(URL, json=dict(body, name="../escape")).status_code == 422
    (root / "build_profile.json").write_bytes(b"{}")
    assert client.post(URL, json=dict(body, name="new")).status_code == 409
    assert not (root.parent / "new").exists()
    assert client.get(URL + "?branch=missing").status_code == 404
    original = yaml.safe_load((root / "world.yaml").read_bytes())
    original["reference_anchor"] = True
    (root / "world.yaml").write_text(yaml.safe_dump(original), encoding="utf-8")
    assert client.get(URL).status_code != 200


def test_cli_copy(source: tuple[TestClient, Path]) -> None:
    _, root = source
    result = CliRunner().invoke(app, ["copy", "source", "mine", "--full"])
    assert result.exit_code == 0, result.output
    assert load_world(root.parent / "mine").metadata.name == "mine"
    assert (root.parent / "mine/branches/dry/branch.yaml").exists()


def test_capacity_and_mid_copy_changes_leave_no_world(
    source: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, root = source
    plan = client.get(URL).raise_for_status().json()
    body = dict(revision=plan["revision"], name="mine")
    with monkeypatch.context() as patch:
        patch.setattr(shutil, "disk_usage", lambda path: SimpleNamespace(free=0))
        assert client.post(URL, json=body).json()["detail"] == "capacity"
    stage = CopyPlan.stage

    def concurrent_write(self: CopyPlan, destination: Path) -> None:
        stage(self, destination)
        (root / NOTES).write_bytes(b"updated")

    monkeypatch.setattr(CopyPlan, "stage", concurrent_write)
    assert client.post(URL, json=body).json()["detail"] == "stale"
    assert (root / NOTES).read_bytes() == b"updated"
    assert not (root.parent / "mine").exists()
    assert not list(root.parent.glob(".copy-*"))


def test_exchange_template_settings(source: tuple[TestClient, Path]) -> None:
    _, root = source
    runner = CliRunner()
    config = root.parent / "settings.json"
    args = [
        "init",
        "source",
        "--template",
        "earthlike",
        "--seed",
        "0",
        "--quality",
        "draft",
        "--truth-face-pixels",
        "640",
        "--preset",
        "seasons",
        "--export-config",
        str(config),
    ]
    exported = runner.invoke(app, args)
    assert exported.exit_code == 0, (exported.output, exported.exception)
    assert runner.invoke(app, args).exit_code == 1
    settings = json.loads(config.read_bytes())
    assert settings["name"] == "source" and settings["seed"] == 0
    args = ["init", "fromfile", "--config", str(config)]
    assert runner.invoke(app, [*args, "--seed", "1"]).exit_code == 1
    restored = runner.invoke(app, args)
    assert restored.exit_code == 0, (restored.output, restored.exception)
    world = load_world(root.parent / "fromfile")
    assert world.seed.seed == 0 and world.metadata.name == "fromfile"
    assert not (root.parent / "fromfile/maps").exists()


def test_heightmap_creation_is_still_accessible(source: tuple[TestClient, Path]) -> None:
    client, root = source
    (root / "browser-creation.json").write_bytes(b'{"id":"source","mapping":{"mode":"range"}}')
    maps = root / "maps/planet_terra"
    maps.mkdir(parents=True, exist_ok=True)
    (maps / "map.yaml").write_bytes(b"planet_id: planet_terra")
    (maps / "computed.bin").write_bytes(b"result")
    preview = client.get(URL).raise_for_status().json()
    client.post(URL, json={"name": "mine", "revision": preview["revision"]}).raise_for_status()
    copy = root.parent / "mine"
    assert json.loads((copy / "browser-creation.json").read_bytes())["id"] == "mine"
    assert (copy / "maps/planet_terra/map.yaml").exists()
    assert not (copy / "maps/planet_terra/computed.bin").exists()
