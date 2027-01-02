"""The selected seed and start must respect the scope of the computation."""

from pathlib import Path

import pytest

from dreamulator.branch_manager import BranchManager
from dreamulator.engine import get_all_engines
from dreamulator.engine.galaxy_physics import world_galaxy_neighborhood
from dreamulator.engine.pipeline import run_pipeline
from dreamulator.models.layers import Layer
from dreamulator.resolver import LayerResolver
from dreamulator.world_manager import WorldManager


@pytest.fixture
def world(tmp_path: Path) -> Path:
    return WorldManager(tmp_path).create_world("options", seed=42, template="earthlike")


def test_neighborhood_uses_last_astronomy_seed_even_from_a_child(world: Path) -> None:
    original = world_galaxy_neighborhood(world)
    BranchManager(world).create_branch("air", "climate")
    run_pipeline(get_all_engines(), world, 0, only_engine="astronomy")
    temporary = world_galaxy_neighborhood(world)
    assert temporary != original
    assert world_galaxy_neighborhood(world, branch="air") == temporary
    run_pipeline(get_all_engines(), world, 42, only_engine="astronomy")
    assert world_galaxy_neighborhood(world) == original


def test_requested_start_checks_missing_changed_and_fork(world: Path) -> None:
    from dreamulator.engine.pipeline import resolve_build_start

    resolver = LayerResolver(world)
    engines = get_all_engines()
    assert resolve_build_start(engines, resolver, 42, Layer.CIVILIZATION) == Layer.ASTRONOMY
    run_pipeline(engines, world, 42, only_engine="astronomy")
    assert resolve_build_start(engines, resolver, 42, Layer.CIVILIZATION) == Layer.GEOLOGICAL
    assert resolve_build_start(engines, resolver, 0, Layer.CIVILIZATION) == Layer.ASTRONOMY
    BranchManager(world).create_branch("air", "climate")
    child = LayerResolver(world, "air")
    assert resolve_build_start(engines, child, 0, Layer.CIVILIZATION) == Layer.CLIMATE
    with pytest.raises(ValueError):
        resolve_build_start(engines, child, 0, Layer.GEOLOGICAL)
    stellar = world / "layers/astronomy/input/stellar.yaml"
    original = stellar.read_bytes()
    stellar.write_bytes(original.replace(b"Helios", b"Modified"))
    assert resolve_build_start(engines, resolver, 42, Layer.CIVILIZATION) == Layer.ASTRONOMY
    with pytest.raises(ValueError, match="Rebuild astronomy in root"):
        resolve_build_start(engines, child, 0, Layer.CIVILIZATION)
    stellar.write_bytes(original)
    (world / "layers/astronomy/derived/system_catalog.yaml").unlink()
    assert resolve_build_start(engines, resolver, 42, Layer.GEOLOGICAL) == Layer.ASTRONOMY


def test_branch_build_keeps_root_profile(world: Path) -> None:
    import json

    engines = get_all_engines()
    run_pipeline(engines, world, 42, only_engine="astronomy")
    root = world / "build_profile.json"
    before = root.read_bytes()
    branch = BranchManager(world).create_branch("stars", "astronomy")
    run_pipeline(engines, world, 0, branch="stars", only_engine="astronomy")
    assert root.read_bytes() == before
    assert json.loads((branch / "build_profile.json").read_bytes())["seed"] == 0
    assert world_galaxy_neighborhood(world, branch="stars").seed == 0
    assert world_galaxy_neighborhood(world).seed == 42


@pytest.mark.parametrize("parent_seed", [None, 0])
def test_cold_browser_branch_uses_owner_seeds(
    world: Path, monkeypatch: pytest.MonkeyPatch, parent_seed: int | None
) -> None:
    import json

    from dreamulator import browser_build
    from dreamulator.build_origin import ORIGIN, read_origin

    with (world / "layers/geological/input/terrain_config.yaml").open("a", encoding="utf-8") as f:
        f.write("\ntruth_face_pixels: 320\n")

    # Exercise the real astronomy engine. The terrain and climate solvers are
    # unnecessary for checking seed selection and sky generation.
    def astronomy_only(engines, root, seed, **kwargs):
        assert seed == 7
        prefix = kwargs["inherited_seeds"]
        assert prefix["geological"] == 42
        assert "climate" not in prefix
        return run_pipeline(engines, root, seed, only_engine="astronomy", **kwargs)

    monkeypatch.setattr(browser_build, "run_pipeline", astronomy_only)
    browser_build.build_world(
        world,
        lambda *_: None,
        lambda _: None,
        221_184,
        seed=7,
        fork_layer="climate",
        inherited_seeds={"astronomy": parent_seed} if parent_seed is not None else {},
    )
    derived = world / "layers/astronomy/derived"
    expected = 42 if parent_seed is None else parent_seed
    assert read_origin(derived / ORIGIN, "astronomy")["seed"] == str(expected)
    assert json.loads((derived / "galaxy_neighborhood.json").read_bytes())["seed"] == expected
