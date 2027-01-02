"""A native build must never publish half of a pipeline."""

import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from dreamulator import engine
from dreamulator.build_workspace import build_workspace
from dreamulator.cli import app
from dreamulator.engine.base import BaseEngine, EngineResult
from dreamulator.models.layers import Layer
from dreamulator.world_manager import WorldManager

PRODUCT = "layers/astronomy/derived/test.json"
MAP = "maps/terra/terrain/test.bin"


@pytest.fixture
def world(tmp_path: Path) -> Path:
    w = WorldManager(tmp_path).create_world("test", template="minimal", seed=42)
    for key in (PRODUCT, MAP, "build_profile.json"):
        (w / key).parent.mkdir(parents=True, exist_ok=True)
        (w / key).write_bytes(b"old")
    return w


def check_original(world: Path) -> None:
    for key in (PRODUCT, MAP, "build_profile.json"):
        assert (world / key).read_bytes() == b"old"
    assert not list(world.parent.glob(".build-*"))


@pytest.mark.parametrize("mode", ["failed", "exception", "cancel", "success"])
def test_cli_publishes_only_complete_builds(
    world: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    class First(BaseEngine):
        name = "first"
        layer = Layer.ASTRONOMY
        output_files = ["test.json"]

        def run(self, parameters=None, *, force=False):
            self.output_path("test.json").write_bytes(b"new catalog")
            (self.world_dir / MAP).write_bytes(b"new map")
            return EngineResult(engine_name=self.name, success=True)

    class Last(First):
        name = "last"
        layer = Layer.CLIMATE
        requires = ["first"]

        def run(self, parameters=None, *, force=False):
            assert (world / MAP).read_bytes() == b"old"
            assert (self.world_dir / PRODUCT).read_bytes() == b"new catalog"
            if mode == "exception":
                raise RuntimeError("stop")
            if mode == "cancel":
                raise KeyboardInterrupt()
            return EngineResult(engine_name=self.name, success=mode == "success")

    monkeypatch.setattr(engine, "get_all_engines", lambda: [First, Last])
    result = CliRunner().invoke(
        app, ["build", world.name, "--force", "--data-dir", str(world.parent)]
    )
    if mode == "success":
        assert result.exit_code == 0, result.output
        assert (world / PRODUCT).read_bytes() == b"new catalog"
        assert (world / MAP).read_bytes() == b"new map"
    else:
        assert result.exit_code != 0
        check_original(world)


def test_replace_error_rolls_back_previous_groups(
    world: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    rename = Path.rename
    with pytest.raises(PermissionError, match="locked"), build_workspace(world, None) as work:
        (work.path / MAP).write_bytes(b"new map")
        (work.path / PRODUCT).write_bytes(b"new catalog")

        def fail(src, dest):
            if src == work.path / "maps":
                assert (world / PRODUCT).read_bytes() == b"new catalog"
                raise PermissionError("locked")
            return rename(src, dest)

        monkeypatch.setattr(Path, "rename", fail)
        work.publish()
    check_original(world)


def test_late_edit_cancels_publication(world: Path) -> None:
    with pytest.raises(ValueError, match="changed"), build_workspace(world, None) as work:
        (work.path / MAP).write_bytes(b"new map")
        (world / "world.yaml").write_bytes(b"edited")
        work.publish()
    check_original(world)
    assert (world / "world.yaml").read_bytes() == b"edited"


def test_staging_preserves_empty_inputs_and_excludes_unrelated_projects(world: Path) -> None:
    empty = Path("layers/climate/input")
    (world / empty).mkdir(parents=True, exist_ok=True)
    (world / "branch-history").mkdir()
    with build_workspace(world, None) as work:
        assert (work.path / empty).is_dir()
        assert not (work.path / "branch-history").exists()
        work.publish()
    check_original(world)


@pytest.mark.parametrize("changed", [False, True])
def test_only_noop_build_keeps_portable_result_proof(world: Path, changed: bool) -> None:
    profile = world / "build_profile.json"
    proof = {"world": "digest", "outputs": {"map": "digest"}}
    profile.write_text(json.dumps({"browser_cache": proof}), encoding="utf-8")
    with build_workspace(world, None) as work:
        if changed:
            (work.path / PRODUCT).write_bytes(b"recomputed")
        (work.path / profile.name).write_text(
            '{"engines": [], "total_wall_seconds": 0.25}', encoding="utf-8"
        )
        work.publish()
    actual = json.loads(profile.read_bytes())
    assert actual["total_wall_seconds"] == 0.25
    assert actual.get("browser_cache") == (None if changed else proof)
