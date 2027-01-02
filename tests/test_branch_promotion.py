"""Promotions publish a standalone, checked world before retiring the leaf."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from typer.testing import CliRunner

from dreamulator.branch_manager import BranchManager
from dreamulator.cli import app
from dreamulator.world_copy import CopyPlan
from dreamulator.world_manager import WorldManager

NOTE = "documents/story.md"
PLANETS = "layers/geological/input/planets.yaml"
FORCING = "layers/climate/input/climate_forcing.yaml"


@pytest.fixture
def world(tmp_path: Path) -> Path:
    world = WorldManager(tmp_path).create_world("source", template="minimal", seed=42)
    (world / NOTE).parent.mkdir(parents=True)
    (world / NOTE).write_bytes(b"author")
    manager = BranchManager(world)
    parent = manager.create_branch("land", "geological")
    child = manager.create_branch("air", "climate", parent="land")
    data = yaml.safe_load((world / PLANETS).read_bytes())
    data["planets"][0]["axial_tilt_deg"] = 33
    (parent / PLANETS).write_text(yaml.safe_dump(data), encoding="utf-8")
    (child / FORCING).write_bytes(b"rotation_period_days: 2")
    return world


def test_promote_nested_world_cli(world: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(world.parent))
    parent = world / "branches/land"
    child = world / "branches/air"
    (parent / "design-notes").mkdir()
    (parent / "design-notes/intro.md").write_bytes(b"parent")
    (child / "layers/climate/derived/local.json").write_bytes(b"{}")
    (child / "build_profile.json").write_bytes(b'{"world":"source","branch":"air"}')
    (child / "private-note.txt").write_bytes(b"not generated")
    terrain = parent / "maps/planet/terrain/exchange.png"
    terrain.parent.mkdir(parents=True)
    terrain.write_bytes(b"terrain")
    (terrain.parent.parent / "climate").mkdir()
    (terrain.parent.parent / "climate/old.json").write_bytes(b"stale")
    (parent / "layers/climate/derived/old.json").write_bytes(b"stale")
    result = CliRunner().invoke(
        app, ["branch", "promote", "source", "air", "--as", "coast", "--yes"]
    )
    assert result.exit_code == 0, result.output
    new = world.parent / "coast"
    manager = WorldManager(world.parent)
    assert manager.validate_world("coast") == []
    assert manager.load_world("coast").metadata.name == "coast"
    assert not child.exists() and parent.exists()
    assert not (new / "branch.yaml").exists() and not (new / "branches").exists()
    assert not (new / "maps/planet/climate/old.json").exists()
    assert not (new / "layers/climate/derived/old.json").exists()
    assert (new / PLANETS).read_bytes() == (parent / PLANETS).read_bytes()
    assert (new / FORCING).read_bytes() == b"rotation_period_days: 2"
    assert (new / "design-notes/intro.md").read_bytes() == b"parent"
    assert (new / "layers/climate/derived/local.json").is_file()
    assert (new / "private-note.txt").read_bytes() == b"not generated"
    assert (new / terrain.relative_to(parent)).read_bytes() == b"terrain"
    assert json.loads((new / "build_profile.json").read_bytes()) == {
        "world": "coast",
        "branch": None,
    }
    (new / NOTE).write_bytes(b"edited")
    assert (world / NOTE).read_bytes() == b"author"


@pytest.mark.parametrize(
    "failure", ["name", "collision", "capacity", "changed", "publish", "retire", "invalid"]
)
def test_failure_keeps_original(world: Path, monkeypatch: pytest.MonkeyPatch, failure: str) -> None:
    child = world / "branches/air"
    name = "coast"
    dest = world.parent / name
    if failure == "name":
        name = "../invalid"
    elif failure == "collision":
        dest.mkdir()
        (dest / "existing").write_bytes(b"keep")
    elif failure == "capacity":
        monkeypatch.setattr(shutil, "disk_usage", lambda p: SimpleNamespace(free=0))
    elif failure == "changed":
        stage = CopyPlan.stage

        def change(self: CopyPlan, target: Path) -> None:
            stage(self, target)
            (world / NOTE).write_bytes(b"new")

        monkeypatch.setattr(CopyPlan, "stage", change)
    elif failure == "invalid":
        (child / FORCING).write_bytes(b"invalid: [")
    else:
        rename = Path.rename

        def fail(path: Path, target: Path) -> Path:
            if (failure == "retire" and path == child) or (
                failure == "publish" and target == dest / "world.yaml"
            ):
                raise PermissionError("busy")
            return rename(path, target)

        monkeypatch.setattr(Path, "rename", fail)
    original = (child / FORCING).read_bytes()
    with pytest.raises((OSError, ValueError, yaml.YAMLError)):
        BranchManager(world).promote_branch("air", name)
    assert (child / "branch.yaml").exists() and (child / FORCING).read_bytes() == original
    if failure == "collision":
        assert (dest / "existing").read_bytes() == b"keep"
    else:
        assert not dest.exists()


@pytest.mark.parametrize(
    "file",
    [
        "experiments/climate/job/result.json",
        "packs/coast/input/meta.json",
        "canvases/zone/canvas.json",
    ],
)
def test_external_branch_dependency_blocks_promotion(world: Path, file: str) -> None:
    path = world / file
    path.parent.mkdir(parents=True)
    ref = {"branch": "air"}
    path.write_text(
        json.dumps(ref if file.startswith("experiments") else {"source": ref}), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="Dependent"):
        BranchManager(world).promote_branch("air")
    assert (world / "branches/air/branch.yaml").exists()
    assert not (world.parent / "air").exists()


def test_late_edit_keeps_original(world: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator import branch_promotion

    publish = branch_promotion.publish_staged_world
    source = world / "branches/air" / FORCING

    def edit_during_publish(staged: Path, destination: Path) -> Path:
        result = publish(staged, destination)
        source.write_bytes(b"rotation_period_days: 3")
        return result

    monkeypatch.setattr(branch_promotion, "publish_staged_world", edit_during_publish)
    with pytest.raises(ValueError, match="Source changed"):
        BranchManager(world).promote_branch("air")
    assert source.read_bytes() == b"rotation_period_days: 3"
    assert not (world.parent / "air").exists()


def test_engine_branch_does_not_install_parent_pin(world: Path) -> None:
    from dreamulator.gcm.fields import GCM_FIELDS_FILENAME, provenance_path

    key = Path("layers/climate/input") / GCM_FIELDS_FILENAME
    pin = world / "branches/land" / key
    (world / "branches/air" / FORCING).unlink()
    (world / "branches/land/layers/climate/derived/fixed.json").write_bytes(b"{}")
    pin.write_bytes(b"parent")
    provenance_path(pin).write_bytes(b"{}")
    dest = BranchManager(world).promote_branch("air")
    assert pin.is_file()
    assert not (dest / "layers/climate/derived/fixed.json").exists()
    assert not (dest / key).exists()
    assert not provenance_path(dest / key).exists()


@pytest.mark.parametrize(
    "file", ["dreamulator-project.json", "branches/air/layers/climate/input/gcm_fields.msgpack.gz"]
)
def test_unsupported_or_incomplete_data_keeps_leaf(world: Path, file: str) -> None:
    (world / file).write_bytes(b"{}")
    with pytest.raises(ValueError):
        BranchManager(world).promote_branch("air")
    assert (world / "branches/air/branch.yaml").is_file()
    assert not (world.parent / "air").exists()
