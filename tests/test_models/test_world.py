"""Tests for world manager."""

import pytest

from dreamulator.world_manager import WorldManager


class TestWorldManager:
    def test_create_and_list_world(self, tmp_worlds_dir):
        mgr = WorldManager(worlds_dir=tmp_worlds_dir)

        # Create a world using the earthlike template
        world_dir = mgr.create_world("test_world", template="earthlike", seed=42)
        assert world_dir.exists()
        assert (world_dir / "world.yaml").exists()
        assert (world_dir / "layers").exists()
        assert (world_dir / "layers" / "astronomy" / "input").exists()

        # List should contain the world
        worlds = mgr.list_worlds()
        assert "test_world" in worlds

    def test_create_duplicate_fails(self, tmp_worlds_dir):
        mgr = WorldManager(worlds_dir=tmp_worlds_dir)
        mgr.create_world("test_world", template="earthlike")

        with pytest.raises(FileExistsError):
            mgr.create_world("test_world", template="earthlike")

    def test_load_world(self, tmp_worlds_dir):
        mgr = WorldManager(worlds_dir=tmp_worlds_dir)
        mgr.create_world("test_world", template="earthlike", seed=42)

        config = mgr.load_world("test_world")
        assert config.metadata.name == "test_world"
        assert config.seed.seed == 42
        assert "astronomy" in config.layers
        assert config.layers["astronomy"].configured is True

    def test_delete_world(self, tmp_worlds_dir):
        mgr = WorldManager(worlds_dir=tmp_worlds_dir)
        mgr.create_world("test_world", template="earthlike")
        assert "test_world" in mgr.list_worlds()

        mgr.delete_world("test_world")
        assert "test_world" not in mgr.list_worlds()

    def test_validate_world(self, tmp_worlds_dir):
        mgr = WorldManager(worlds_dir=tmp_worlds_dir)
        mgr.create_world("test_world", template="earthlike")

        errors = mgr.validate_world("test_world")
        assert len(errors) == 0

    def test_invalid_template(self, tmp_worlds_dir):
        mgr = WorldManager(worlds_dir=tmp_worlds_dir)

        with pytest.raises(FileNotFoundError, match="Template"):
            mgr.create_world("test_world", template="nonexistent")


def test_validate_project_includes_child_inputs_and_respects_branch_selection(tmp_worlds_dir):
    from dreamulator.branch_manager import BranchManager

    manager = WorldManager(tmp_worlds_dir)
    world = manager.create_world("sample", template="earthlike")
    branches = BranchManager(world)
    branches.create_branch("land", "geological")
    child = branches.create_branch("air", "climate", parent="land")
    path = child / "layers/climate/input/climate.yaml"
    path.write_text("invalid: [", encoding="utf-8")
    assert manager.validate_world("sample", "land") == []
    errors = manager.validate_world("sample")
    assert len(errors) == 1 and "branches/air/layers/climate/input/climate.yaml" in errors[0]
    assert manager.validate_world("sample", "air") == errors
    path.write_text("{}", encoding="utf-8")
    assert manager.validate_world("sample") == []
    (child / "branch.yaml").write_text(
        "name: air\nparent: air\nfork_layer: climate\n", encoding="utf-8"
    )
    assert "branches/air" in manager.validate_world("sample")[0]
    (child / "branch.yaml").write_text("name: different", encoding="utf-8")
    assert "branches/air" in manager.validate_world("sample")[0]
    assert "missing" in manager.validate_world("sample", "missing")[0]
