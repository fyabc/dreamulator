"""Logical map artifacts, legacy fallback and the one-time layout migration."""

from __future__ import annotations

from typing import TYPE_CHECKING

import yaml

if TYPE_CHECKING:
    from pathlib import Path

from dreamulator.map.layout import (
    LAYOUT_VERSION,
    PlanetLayout,
    is_map_product,
    iter_planet_dirs,
    layout_version,
    migrate_planet_dir,
    planet_id_from_map_yaml,
)


def _write_map(root: Path, planet_id: str = "planet_a") -> None:
    root.mkdir(parents=True, exist_ok=True)
    (root / "map.yaml").write_text(
        yaml.safe_dump({"planet_id": planet_id, "width": 4, "height": 2}),
        encoding="utf-8",
    )


def test_read_path_prefers_canonical_then_legacy(tmp_path: Path) -> None:
    root = tmp_path / "maps" / "planet_a"
    _write_map(root)
    (root / "elevation.png").write_bytes(b"legacy")
    layout = PlanetLayout.for_planet(root)

    assert layout.planet_id == "planet_a"
    assert layout.read_path("exchange_png") == root / "elevation.png"
    assert not (root / "terrain" / "exchange.png").exists()

    canonical = layout.path("exchange_png", for_write=True)
    canonical.write_bytes(b"canonical")
    assert layout.read_path("exchange_png") == canonical


def test_planet_id_comes_from_map_yaml_not_directory_name(tmp_path: Path) -> None:
    root = tmp_path / "maps" / "terrain"
    _write_map(root, "planet_from_yaml")
    assert planet_id_from_map_yaml(root) == "planet_from_yaml"
    assert PlanetLayout.for_planet(root).planet_id == "planet_from_yaml"


def test_artifact_directory_without_map_yaml_needs_explicit_id(tmp_path: Path) -> None:
    root = tmp_path / "maps" / "terrain"
    root.mkdir(parents=True)
    try:
        PlanetLayout.for_planet(root)
    except ValueError as error:
        assert "pass planet_id" in str(error)
    else:  # pragma: no cover - assertion helper
        raise AssertionError("subdirectory root must be rejected")


def test_migration_is_idempotent_and_records_the_version(tmp_path: Path) -> None:
    root = tmp_path / "maps" / "planet_a"
    _write_map(root)
    (root / "elevation.png").write_bytes(b"elevation")
    (root / "cvt_mesh.msgpack.gz").write_bytes(b"mesh")
    (root / "mesh_geometry.msgpack.gz").write_bytes(b"geometry")
    (root / "temperature.png").write_bytes(b"temperature")
    (root / "plates.json").write_text("{}", encoding="utf-8")

    first = migrate_planet_dir(root)
    assert "elevation.png -> terrain/exchange.png" in first["moved"]
    assert (root / "terrain" / "exchange.png").read_bytes() == b"elevation"
    assert (root / "mesh" / "cvt_mesh.msgpack.gz").read_bytes() == b"mesh"
    assert (root / "climate" / "temperature.png").read_bytes() == b"temperature"
    assert (root / "geology" / "plates.json").is_file()
    assert layout_version(root) == LAYOUT_VERSION

    second = migrate_planet_dir(root)
    assert second["moved"] == []
    assert layout_version(root) == LAYOUT_VERSION


def test_existing_canonical_file_is_not_overwritten(tmp_path: Path) -> None:
    root = tmp_path / "maps" / "planet_a"
    _write_map(root)
    (root / "elevation.png").write_bytes(b"legacy")
    canonical = root / "terrain" / "exchange.png"
    canonical.parent.mkdir(parents=True)
    canonical.write_bytes(b"canonical")

    report = migrate_planet_dir(root)
    assert report["conflicts"] == ["elevation.png -> terrain/exchange.png"]
    assert canonical.read_bytes() == b"canonical"
    assert (root / "elevation.png").read_bytes() == b"legacy"


def test_is_map_product_and_iteration_skip_scratch_dirs(tmp_path: Path) -> None:
    maps = tmp_path / "maps"
    _write_map(maps / "planet_a")
    scratch = maps / "_draft"
    _write_map(scratch)
    (maps / "notes").mkdir()

    assert is_map_product(maps / "planet_a")
    assert not is_map_product(maps / "notes")
    assert [path.name for path in iter_planet_dirs(maps)] == ["planet_a"]
