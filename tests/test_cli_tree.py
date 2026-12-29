"""Command tree: object groups at the top level, old `export …` paths hidden but working."""

from __future__ import annotations

import re

from typer.testing import CliRunner

from dreamulator.cli import app

# Rich reads COLUMNS, not Click's terminal_width; without it a narrow CI
# environment collapses the help table and the box-drawing regex finds nothing
# (same convention as test_cli_sky.py).
runner = CliRunner(env={"COLUMNS": "120"})

_ANSI = re.compile(r"\x1b\[[0-9;]*m")


def _help(*path: str) -> str:
    res = runner.invoke(app, [*path, "--help"], terminal_width=120)
    assert res.exit_code == 0, res.output
    # Typer forces a terminal when GITHUB_ACTIONS is set, so the help box is
    # styled with ANSI codes even though the runner captures plain text.
    return _ANSI.sub("", res.output)


def _commands(*path: str) -> list[str]:
    """Command names in the order the help lists them."""
    return re.findall(r"^│ ([a-z][a-z-]*) ", _help(*path), flags=re.MULTILINE)


def test_object_groups_are_top_level() -> None:
    top = _commands()
    for group in ("map", "region", "canvas"):
        assert group in top
    # `terrain` and `render` moved into `map`/`region`; their old paths stay
    # hidden for one release.
    assert "render" not in top
    assert "terrain" not in top
    assert "export" not in top


def test_group_contents() -> None:
    assert _commands("map") == [
        "layer-catalog",
        "layers",
        "atlas",
        "globe",
        "migrate-layout",
        "plates",
        "info",
        "export",
        "validate",
        "open",
    ]
    assert _commands("region") == [
        "pack",
        "build",
        "prepare",
        "refine",
        "status",
        "export",
        "minecraft",
        "hydrology",
        "index",
        "hydrology-build",
        "hydrology-refine",
        "hydrology-join",
        "hydrology-export",
        "hydrology-query",
        "render",
    ]
    assert _commands("canvas") == [
        "plan",
        "refine",
        "generate",
        "status",
        "erode",
        "hydrology",
        "run",
        "window",
        "mosaic",
    ]
    assert "--backfill" in _help("canvas", "plan")
    assert "--river-threshold" in _help("canvas", "hydrology")


def test_region_commands_accept_rectangular_window() -> None:
    for cmd in ("refine", "export", "minecraft", "hydrology"):
        assert "--span-km-y" in _help("region", cmd)
    for cmd in ("export", "minecraft", "hydrology"):
        assert "--size-y" in _help("region", cmd)


def test_old_paths_still_resolve() -> None:
    for path in (
        ("export", "layers"),
        ("export", "globe"),
        ("export", "clouds"),
        ("export", "region"),
        ("export", "build"),
        ("export", "render"),
        ("export", "canvas", "hydrology"),
        ("export", "canvas", "mesh-sea-lake"),
        ("terrain", "info"),
        ("terrain", "export"),
        ("terrain", "validate"),
        ("terrain", "open"),
        ("render",),
    ):
        _help(*path)
