"""Generation inputs used to decide whether existing canvas chunks can be reused."""

from __future__ import annotations

import copy
import json
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from typer.testing import CliRunner

from dreamulator import cli_export_canvas as cli
from dreamulator.cli_export_canvas import _stale_reason
from dreamulator.map import td_canvas_build as tb
from dreamulator.world_manager import WorldManager


def test_canvas_orbit_prefers_current_climate_directory(tmp_path: Path) -> None:
    orbit = {
        "stellar_luminosity_sol": 1.0,
        "orbital_distance_au": 1.0,
        "orbital_period_days": 365.25,
        "axial_tilt_deg": 23.5,
    }
    assert tb.load_astronomy(tmp_path) is None
    legacy = tmp_path / "climate_metadata.json"
    legacy.write_text(json.dumps(orbit), encoding="utf-8")
    assert tb.load_astronomy(tmp_path)["axial_tilt_deg"] == 23.5
    current = tmp_path / "climate" / legacy.name
    current.parent.mkdir()
    current.write_text(json.dumps({**orbit, "axial_tilt_deg": 19.9}), encoding="utf-8")
    assert tb.load_astronomy(tmp_path)["axial_tilt_deg"] == 19.9


def test_canvas_preview_requires_explicit_water(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.media.canvas_pipeline import FILL_FORMAT
    from dreamulator.media.canvas_window import CanvasSource

    calls = []
    (tmp_path / "canvas.json").write_text("{}", encoding="utf-8")
    monkeypatch.setattr(cli, "_erode_one", lambda *args: calls.append("erosion"))
    monkeypatch.setattr(cli, "_run_hydrology", lambda *args, **kwargs: calls.append("water"))
    runner = CliRunner()
    assert runner.invoke(cli.canvas_app, ["run", str(tmp_path)]).exit_code == 0
    assert calls == ["erosion"]
    run = ["run", str(tmp_path), "--local-preview", "--no-erode"]
    assert runner.invoke(cli.canvas_app, run).exit_code == 0
    assert calls == ["erosion", "water"]
    source = SimpleNamespace(increments=None)
    monkeypatch.setattr(CanvasSource, "load", lambda *args, **kwargs: source)
    window = ["window", str(tmp_path), "--lat", "1", "--lon", "2"]
    missing = runner.invoke(cli.canvas_app, window)
    assert missing.exit_code == 2 and "canvas hydrology" in missing.output
    hydro = tmp_path / "hydro"
    hydro.mkdir()
    meta = {
        "routing": "constrained-two-ring-v1",
        "threshold_cells": 27000,
        "fill_format": FILL_FORMAT,
    }
    (hydro / "rivers.meta.json").write_text(json.dumps(meta), encoding="utf-8")
    (hydro / "surface.json").write_text('{"surface":"td"}', encoding="utf-8")
    (hydro / "rivers.line.npy").touch()
    assert cli._current_canvas_water(tmp_path, "td", 27000)
    assert not cli._current_canvas_water(tmp_path, "surface-process", 27000)
    assert runner.invoke(cli.canvas_app, [*window, "--river-threshold", "5"]).exit_code == 2
    assert calls == ["erosion", "water"]


def test_canvas_reports_memory_failure_as_a_command_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.media.canvas_pipeline import CanvasStore

    store = SimpleNamespace(work=tmp_path, surface="td", chunks=[(0, 0)])
    monkeypatch.setattr(cli, "_targets", lambda *a: [tmp_path])
    monkeypatch.setattr(CanvasStore, "load", lambda *a, **k: store)

    def rejected_fill(*args: Any, **kwargs: Any) -> None:
        raise MemoryError("Insufficient memory: 9 GiB required, 4 GiB budget")

    monkeypatch.setattr("dreamulator.media.canvas_pipeline.run_canvas_fill", rejected_fill)
    result = CliRunner().invoke(cli.canvas_app, ["hydrology", str(tmp_path)])
    assert result.exit_code == 2
    assert "Insufficient memory" in result.output and "4 GiB budget" in result.output
    assert "Traceback" not in result.output


def _canvas_metadata() -> dict[str, Any]:
    return {
        "geometry": {"ncell": 8},
        "conditioning_sha256": {"heightmap": "unchanged-height-condition"},
        "generation": {"seed": 42},
        "structure": {"fixed": True},
        "coarse_source": {
            "format": "fixed-coarse-statistics-v1",
            "field": {"sha256": "accepted-field"},
            "reference": {"sha256": "accepted-statistical-reference"},
            "query_prefix": [[0, 0]],
        },
    }


@pytest.mark.parametrize(
    "changed", ["field", "reference", "query_prefix", "query_policy", "added", "removed"]
)
def test_shared_field_changes_invalidate_existing_chunks(tmp_path: Path, changed: str) -> None:
    """Equal height conditions alone do not imply equal TD generation inputs."""
    (tmp_path / "chunks").mkdir()
    (tmp_path / "chunks/r000_c000.npy").write_bytes(b"existing-generated-chunk")
    old = _canvas_metadata()
    new = copy.deepcopy(old)
    if changed in ("field", "reference"):
        new["coarse_source"][changed]["sha256"] = "different-shared-field"
    elif changed == "query_prefix":
        new["coarse_source"]["query_prefix"] = [[1, 0]]
    elif changed == "query_policy":
        new["coarse_source"]["query_policy"] = "last-prefix-result-v1"
    elif changed == "added":
        del old["coarse_source"]
    else:
        del new["coarse_source"]
    assert _stale_reason(old, new, tmp_path) == "coarse_source"


def _stub_plan_inputs(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    fail_second: bool = False,
    stale_second: bool = True,
) -> Path:
    """Exercise the command's batch IO with two deterministic input producers."""
    from dreamulator.map import export

    world = tmp_path / "world"
    world.mkdir()
    root = tmp_path / "canvases"
    root.mkdir()
    plans = [
        SimpleNamespace(
            canvas_id=name,
            chunks=[[0, 0]],
            max_anisotropy=1.0,
            land_km2=100.0,
            geometry=SimpleNamespace(center_lat=0.0, center_lon=0.0, ncell=8),
        )
        for name in ("first", "second")
    ]
    old_metadata = {}
    (root / "layout.json").write_text('{"previous_layout": true}', encoding="utf-8")
    (root / "owner_points.npy").write_bytes(b"old-owner-points")
    (root / "owner_canvas.npy").write_bytes(b"old-owner-canvases")
    for plan in plans:
        out = root / plan.canvas_id
        for folder in ("conditioning", "climate", "chunks"):
            (out / folder).mkdir(parents=True)
        meta = _canvas_metadata()
        if plan.canvas_id == "first":
            del meta["coarse_source"]
        old_metadata[plan.canvas_id] = meta
        (out / "canvas.json").write_text(json.dumps(meta), encoding="utf-8")
        (out / "conditioning/heightmap.npy").write_bytes(b"unchanged-height")
        (out / "climate/temperature.C.npy").write_bytes(b"old-climate")
        (out / "chunks/r000_c000.npy").write_bytes(b"accepted-height-chunk")
        (out / "chunks.sha256").write_bytes(b"accepted-checksums")

    def write_layout(path: Path, *_args: Any) -> None:
        path.mkdir(parents=True, exist_ok=True)
        (path / "layout.json").write_text(
            json.dumps({"canvases": [{"id": p.canvas_id} for p in plans]}), encoding="utf-8"
        )
        (path / "owner_points.npy").write_bytes(b"new-owner-points")
        (path / "owner_canvas.npy").write_bytes(b"new-owner-canvases")

    def write_inputs(path: Path, plan: Any, *_args: Any, **_kwargs: Any) -> Path:
        if fail_second and plan.canvas_id == "second":
            raise ValueError("second input producer failed")
        out = path / plan.canvas_id
        for folder in ("conditioning", "climate"):
            (out / folder).mkdir(parents=True, exist_ok=True)
        meta = copy.deepcopy(old_metadata[plan.canvas_id])
        if stale_second and plan.canvas_id == "second":
            del meta["coarse_source"]
        (out / "conditioning/heightmap.npy").write_bytes(b"unchanged-height")
        (out / "climate/temperature.C.npy").write_bytes(b"new-climate")
        (out / "canvas.json").write_text(json.dumps(meta), encoding="utf-8")
        return out

    monkeypatch.setattr(WorldManager, "world_dir", lambda *_args: world)
    monkeypatch.setattr(
        cli,
        "_plan_world",
        lambda *_args: (None, SimpleNamespace(plans=plans), 6371.0, world, world, {"world": "toy"}),
    )
    monkeypatch.setattr(export, "load_climate_monthly", lambda *_args: (None, None))
    monkeypatch.setattr(tb.MeshColumns, "from_mesh", lambda *_args: None)
    monkeypatch.setattr(tb, "write_layout", write_layout)
    monkeypatch.setattr(tb, "write_canvas_inputs", write_inputs)
    return root


def _file_contents(root: Path) -> dict[str, bytes]:
    return {
        str(path.relative_to(root)): path.read_bytes() for path in root.rglob("*") if path.is_file()
    }


def test_rejected_plan_preserves_all_existing_inputs(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stale second canvas must also leave the first canvas and ownership files intact."""
    root = _stub_plan_inputs(tmp_path, monkeypatch)
    before = _file_contents(root)
    result = CliRunner().invoke(cli.canvas_app, ["plan", "toy", "--root", str(root)])
    assert result.exit_code == 1, result.output
    assert "coarse_source" in result.output
    assert _file_contents(root) == before


def test_matching_plan_updates_inputs_and_preserves_generated_chunks(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = _stub_plan_inputs(tmp_path, monkeypatch, stale_second=False)
    result = CliRunner().invoke(cli.canvas_app, ["plan", "toy", "--root", str(root)])
    assert result.exit_code == 0, result.output
    for canvas in ("first", "second"):
        assert (root / canvas / "climate/temperature.C.npy").read_bytes() == b"new-climate"
        assert (root / canvas / "chunks/r000_c000.npy").read_bytes() == b"accepted-height-chunk"
        assert (root / canvas / "chunks.sha256").read_bytes() == b"accepted-checksums"
    assert (root / "owner_points.npy").read_bytes() == b"new-owner-points"


def _symlink_privilege() -> bool:
    """Whether this interpreter may create symlinks (Windows needs Developer Mode)."""
    if sys.platform != "win32":
        return True
    with tempfile.TemporaryDirectory() as td:
        try:
            (Path(td) / "probe").symlink_to(Path(td) / "missing")
        except OSError:
            return False
        return True


@pytest.mark.skipif(
    not _symlink_privilege(), reason="no symlink privilege on this Windows (WinError 1314)"
)
def test_planning_replaces_input_symlink_without_overwriting_its_source(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = _stub_plan_inputs(tmp_path, monkeypatch, stale_second=False)
    archive = tmp_path / "accepted-climate.npy"
    archive.write_bytes(b"old-climate")
    target = root / "first/climate/temperature.C.npy"
    target.unlink()
    target.symlink_to(archive)
    result = CliRunner().invoke(cli.canvas_app, ["plan", "toy", "--root", str(root)])
    assert result.exit_code == 0, result.output
    assert archive.read_bytes() == b"old-climate"
    assert not target.is_symlink()
    assert target.read_bytes() == b"new-climate"
