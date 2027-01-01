"""Release fixtures must detect changes without updating their own expectations."""

import json
from pathlib import Path

import pytest

from dreamulator.world_manager import WorldManager
from dreamulator.world_snapshot import export_snapshot
from scripts.release import check_save_compatibility as saves


@pytest.fixture
def recorded(tmp_path: Path) -> Path:
    world = WorldManager(tmp_path / "source").create_world("archipelago", seed=42)
    folder = tmp_path / "fixtures"
    folder.mkdir()
    export_snapshot(world, folder / "world.tar.gz")
    saves.run(folder, record=True, port=5174, scratch=tmp_path, release=False)
    return folder


def test_baseline_is_not_replaced(recorded):
    baseline = recorded / "baseline.json"
    original = baseline.read_bytes()
    report = json.loads(original)["world.tar.gz"]
    assert report["seed"] == 42
    assert not report["policy"]["receipts"]
    assert "world.yaml" in report["inputs"]
    saves.run(recorded, record=False, port=5174, scratch=None, release=False)
    with pytest.raises(FileExistsError):
        saves.run(recorded, record=True, port=5174, scratch=None, release=False)
    assert baseline.read_bytes() == original


def test_reject_missing_or_changed_files(recorded):
    with (recorded / "world.tar.gz").open("ab") as file:
        file.write(b"tampered")
    with pytest.raises(ValueError, match="Archive changed"):
        saves.run(recorded, record=False, port=5174, scratch=None, release=False)
    (recorded / "extra.tar").touch()
    with pytest.raises(ValueError, match="unexpected"):
        saves.run(recorded, record=False, port=5174, scratch=None, release=False)


def test_policy_change_or_unexpected_read_side_effect_fails(recorded, monkeypatch):
    with monkeypatch.context() as context:
        context.setattr(saves, "policy", lambda *_: {"protected_layers": ["climate"]})
        with pytest.raises(ValueError, match="changed .*policy"):
            saves.run(recorded, record=False, port=5174, scratch=None, release=False)

    def mutate_copy(world):
        (world / "unwanted.log").touch()
        return {}

    monkeypatch.setattr(saves, "inspect_regions", mutate_copy)
    with pytest.raises(ValueError, match="Files changed"):
        saves.run(recorded, record=False, port=5174, scratch=None, release=False)


def test_release_requires_real_coverage():
    common = {
        "policy": {"receipts": sorted(saves.REVISIONS), "versions": ["2.0"]},
        "exporter": "2.0",
    }
    local = {**common, "linked_cities": ["city"], "branches": {"coast": {}}}
    browser = {**common, "notes": ["test.md"], "trials": ["trial"], "results": ["region"]}
    saves.require_release({"a": local, "b": browser})
    with pytest.raises(ValueError, match="snapshot"):
        saves.require_release({"a": {**local, "branches": {}}, "b": browser})
    with pytest.raises(ValueError, match="refined"):
        saves.require_release({"a": local, "b": {**browser, "results": []}})


def test_check_city_and_pair_identity(monkeypatch, tmp_path):
    city = {
        "settlement_key": "town",
        "planet": "planet",
        "tile": {"window": "w", "parent": "root", "pair": "pair"},
    }
    monkeypatch.setattr(saves, "city_catalog_from_derived_dir", lambda _: {"cities": [city]})
    roots = {"planet": {"revision": "root", "windows": {"w": "pair"}}}
    assert saves.inspect_cities(tmp_path, roots) == ["town"]
    roots["planet"]["windows"]["w"] = "other"
    with pytest.raises(ValueError, match="town"):
        saves.inspect_cities(tmp_path, roots)
