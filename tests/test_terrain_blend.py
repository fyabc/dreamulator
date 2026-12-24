"""Frequency, coast, cache and adopted-terrain contracts of region modes."""

from __future__ import annotations

import json
import math
from typing import TYPE_CHECKING

import numpy as np
import pytest
from PIL import Image
from typer.testing import CliRunner

from dreamulator.cli import app
from dreamulator.media import terrain_refine as tr
from dreamulator.media.terrain_blend import (
    RefinementMode,
    blend_height,
    cap_depression_depth,
    detail_difference,
)
from tests import test_region_inputs as ri
from tests.test_region_inputs import make_local

if TYPE_CHECKING:
    from pathlib import Path


@pytest.fixture
def input_files(tmp_path: Path) -> tuple[Path, Path]:
    return ri.local_files.__wrapped__(tmp_path)


def test_difference_replaces_short_wave_without_double_counting() -> None:
    n = 128
    x = (np.arange(n) + 0.5) * np.pi / n
    long = np.broadcast_to(40 * np.cos(2 * x), (n, n))
    short = np.broadcast_to(np.cos(80 * x), (n, n))
    source = (300 + long + 6 * short).astype(np.float32)
    donor = (700 + 10 * short).astype(np.float32)
    merged = source + detail_difference(source, donor, 0.1, 1.6)
    np.testing.assert_allclose(merged, 300 + long + 10 * short, atol=1e-4)


def test_coast_seabed_and_float32_mask_contract(tmp_path: Path) -> None:
    source = np.full((64, 64), 0.03, np.float32)
    source[:, :16] = -4000
    delta = np.full(source.shape, -100, np.float32)
    result = blend_height(source, delta, 0.1, 0.8, 0)
    np.testing.assert_array_equal(result[source <= 0], source[source <= 0])
    np.testing.assert_array_equal(result > 0, source > 0)
    np.testing.assert_array_equal(result[[0, -1]], source[[0, -1]])
    # Integer metre exports erase sub-metre sign: the explicit classification
    # mask must survive PNG round-trip independently of those levels.
    mask = (result > 0).astype(np.uint8) * 255
    Image.fromarray(mask).save(tmp_path / "land.png")
    np.testing.assert_array_equal(np.asarray(Image.open(tmp_path / "land.png")) > 0, source > 0)
    assert np.any((result > 0) & (np.rint(result) == 0))


def test_depth_cap_is_explicit_and_leaves_seabed() -> None:
    source = np.full((48, 48), 100, np.float32)
    source[:, 0] = -20
    donor = source.copy()
    donor[10:30, 10:30] = 10
    capped = cap_depression_depth(donor, source, 0)
    np.testing.assert_array_equal(capped, source)


def fake_donor(monkeypatch: pytest.MonkeyPatch) -> list[tuple]:
    """Replace the TD inference; returns the arguments of every inference it was asked for."""
    monkeypatch.setattr(tr, "_td_revision", lambda _: "test-revision")
    monkeypatch.setattr(tr, "_td_python", lambda _: "unused-python")
    inference: list[tuple] = []
    monkeypatch.setattr(tr, "_run_td", lambda *args: inference.append(args))

    def export(pack: Path, fields: Path, **kwargs: object) -> int:
        fields.mkdir(parents=True)
        # The real TD driver converts ``fields/`` into ``cond/*.tif``; the
        # refined product hashes those tiffs, so the fake run writes them.
        import tifffile

        from dreamulator.map.region_conditions import TD_CONDITION_FILES

        cond = pack / "refine-tmp" / "cond"
        cond.mkdir(parents=True)
        for stem in TD_CONDITION_FILES.values():
            tifffile.imwrite(cond / f"{stem}.tif", np.full((2, 2), 1.0, dtype=np.float32))
        return 2

    def convert(args: list[str], **kwargs: object) -> None:
        target = int(args[-1])
        x = np.arange(target, dtype=np.float32)
        donor = np.broadcast_to(250 + 200 * np.cos(x), (target, target)).copy()
        np.save(args[-2], donor)

    monkeypatch.setattr(tr, "_export_conditioning", export)
    monkeypatch.setattr(tr.subprocess, "run", convert)
    return inference


def test_seed_and_detail_gain_reach_the_inference_and_the_cache(
    tmp_path: Path, input_files: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    pack, _ = make_local(tmp_path, input_files)
    inference = fake_donor(monkeypatch)
    tr.refine_region_pack(pack, tmp_path, seed=7, residual_gain=2)
    # The driver is given the seed and the gain after the output it writes.
    assert inference[-1][-2:] == (7, 2)
    out = pack / "refined-out"
    manifest = json.loads((out / "meta.json").read_text(encoding="utf-8"))
    assert manifest["td_seed"] == 7
    assert manifest["td_residual_gain"] == 2
    assert manifest["cache_contract"]["td_seed"] == 7
    assert manifest["cache_contract"]["td_residual_gain"] == 2
    tr.refine_region_pack(pack, None, reuse_height=True, seed=7, residual_gain=2)
    # Another seed or gain is another terrain: the saved donor does not serve it.
    for kwargs in ({"seed": 8}, {"residual_gain": 1.5}, {"residual_gain": 1}):
        with pytest.raises(ValueError, match="cached mode, input or scale changed"):
            tr.refine_region_pack(pack, None, reuse_height=True, **kwargs)
    # Hydrology loads no model and records neither.
    tr.refine_region_pack(pack, None, mode=RefinementMode.HYDROLOGY)
    manifest = json.loads((out / "meta.json").read_text(encoding="utf-8"))
    assert manifest["td_seed"] is None
    assert manifest["td_residual_gain"] is None
    assert manifest["cache_contract"]["td_seed"] is None
    for kwargs in (
        {"seed": -1},
        {"seed": tr.TD_MAX_SEED + 1},
        {"seed": True},
        {"residual_gain": 0.5},
        {"residual_gain": tr.TD_MAX_RESIDUAL_GAIN + 0.5},
        {"residual_gain": math.inf},
        # The gain edits a redraw; a blend keeps the source instead.
        {"mode": RefinementMode.BLEND, "residual_gain": 2},
    ):
        with pytest.raises(ValueError):
            tr.refine_region_pack(pack, None, **kwargs)


def test_modes_cache_and_routing_use_adopted_bed(
    tmp_path: Path, input_files: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    pack, _ = make_local(tmp_path, input_files)
    fake_donor(monkeypatch)
    import dreamulator.map.prog_erosion as erosion

    original_flood = erosion.priority_flood
    routed = []

    def capture(height: np.ndarray, land: np.ndarray, **kwargs: object):
        routed.append(height.copy())
        return original_flood(height, land, **kwargs)

    monkeypatch.setattr(erosion, "priority_flood", capture)
    plain = tr.refine_region_pack(pack, tmp_path, mode=RefinementMode.BLEND)
    assert not routed and plain["hydrology"] == "not_requested"
    result = tr.refine_region_pack(pack, tmp_path, mode=RefinementMode.BLEND, local_preview=True)
    assert result["mode"] == "blend"
    out = pack / "refined-out"
    adopted = np.load(out / "height.meters.npy")
    np.testing.assert_array_equal(adopted, routed[-1])
    np.testing.assert_array_equal(adopted, np.load(out / "height.blended.npy"))
    np.testing.assert_array_equal(adopted, np.load(out / "height.pre-equilibrium.npy"))
    manifest = json.loads((out / "meta.json").read_text(encoding="utf-8"))
    assert manifest["cache_contract"]["native_resolution_km"] == 2
    assert manifest["cache_contract"]["preserve_wavelength_km"] == 8
    assert manifest["hydrology_routing"]["scheme"] == "two-ring-constrained-v1"
    tr.refine_region_pack(pack, None, mode=RefinementMode.BLEND, reuse_height=True)
    np.testing.assert_array_equal(adopted, np.load(out / "height.meters.npy"))
    assert not (out / "rivers.line.npy").exists()
    for kwargs in (
        {"mode": RefinementMode.REDRAW},
        {"mode": RefinementMode.BLEND, "native_resolution_km": 4},
    ):
        with pytest.raises(ValueError, match="cached mode, input or scale changed"):
            tr.refine_region_pack(pack, None, reuse_height=True, **kwargs)
    donor = out / "height.donor.npy"
    donor.write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="damaged"):
        tr.refine_region_pack(pack, None, mode=RefinementMode.BLEND, reuse_height=True)
    np.testing.assert_array_equal(adopted, np.load(out / "height.meters.npy"))
    tr.refine_region_pack(pack, None, mode=RefinementMode.HYDROLOGY)
    np.testing.assert_array_equal(
        np.load(out / "height.source.npy"), np.load(out / "height.meters.npy")
    )
    assert not donor.exists()  # a new mode does not retain stale stage products


def test_hydrology_cli_needs_no_td_and_rejects_broken_forcing(
    tmp_path: Path, input_files: tuple[Path, Path]
) -> None:
    pack, _ = make_local(tmp_path, input_files)
    result = CliRunner().invoke(app, ["region", "build", str(pack), "--mode", "hydrology"])
    assert result.exit_code == 0, result.output
    assert (pack / "refined-out/height.meters.npy").exists()
    path = pack / "input/refinement/elevation_m.npy"
    path.unlink()
    result = CliRunner().invoke(app, ["region", "build", str(pack), "--mode", "hydrology"])
    assert result.exit_code == 2 and "rejected" in result.output


def test_redraw_cli_finds_the_checkout_when_td_is_omitted(
    tmp_path: Path, input_files: tuple[Path, Path], monkeypatch
) -> None:
    """The command line shares the lookup of the web refinement."""
    pack, _ = make_local(tmp_path, input_files)
    work = tmp_path / "work"
    work.mkdir()
    repo = work / "tools" / "terrain-diffusion"
    python = repo / ".venv/bin/python"
    python.parent.mkdir(parents=True)
    python.touch()
    monkeypatch.delenv("DREAMULATOR_TD_DIR", raising=False)
    monkeypatch.setattr(tr, "_detected_td", None)
    monkeypatch.setattr(tr, "_td_search_roots", lambda: [work])
    used: list[Path | None] = []
    settings: dict[str, object] = {}

    def refine(_pack: Path, td: Path | None, **kwargs: object) -> dict[str, object]:
        used.append(td)
        settings.clear()
        settings.update(kwargs)
        return {"res": 512, "lakes_pct": 0.0, "river_segments": 0}

    monkeypatch.setattr(tr, "refine_region_pack", refine)
    result = CliRunner().invoke(app, ["region", "build", str(pack)])
    assert result.exit_code == 0, result.output
    assert used == [repo]
    assert "found automatically" in result.output
    # A plain redraw runs with the default seed and without a gain.
    assert settings["seed"] == tr.TD_SEED and settings["residual_gain"] == 1
    result = CliRunner().invoke(
        app, ["region", "build", str(pack), "--seed", "7", "--residual-gain", "2"]
    )
    assert result.exit_code == 0, result.output
    assert settings["seed"] == 7 and settings["residual_gain"] == 2
    python.unlink()
    monkeypatch.setattr(tr, "_detected_td", None)
    result = CliRunner().invoke(app, ["region", "build", str(pack)])
    assert result.exit_code == 2 and "No terrain-diffusion checkout found" in result.output


def test_parent_crop_overlap_is_identical_and_independent_blends_differ() -> None:
    rng = np.random.default_rng(12)
    source = rng.uniform(100, 400, (96, 96)).astype(np.float32)
    donor = rng.uniform(100, 400, source.shape).astype(np.float32)
    delta = detail_difference(source, donor, 0.1, 1.6)
    parent = blend_height(source, delta, 0.1, 0.8, 0)
    a, b = parent[:, :64].copy(), parent[:, 32:].copy()
    np.testing.assert_array_equal(a[:, 32:], b[:, :32])
    # The negative control prevents calling whole-window DCT a tile-local method.
    cropped_delta = detail_difference(source[:, :64], donor[:, :64], 0.1, 1.6)
    assert np.max(np.abs(cropped_delta - delta[:, :64])) > 1


def test_depth_cap_adoption_and_failed_build_keep_previous_product(
    tmp_path: Path, input_files: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    pack, _ = make_local(tmp_path, input_files)
    fake_donor(monkeypatch)
    tr.refine_region_pack(
        pack, tmp_path, mode=RefinementMode.BLEND, depth_cap=True, local_preview=True
    )
    out = pack / "refined-out"
    adopted = np.load(out / "height.meters.npy")
    np.testing.assert_array_equal(adopted, np.load(out / "height.depth-capped.npy"))
    np.testing.assert_array_equal(adopted, np.load(out / "height.pre-equilibrium.npy"))
    import dreamulator.map.prog_erosion as erosion

    def fail(*args: object, **kwargs: object) -> None:
        raise ValueError("forcing failed after preparing the new terrain")

    monkeypatch.setattr(erosion, "terminal_equilibrium_routing", fail)
    with pytest.raises(ValueError, match="forcing failed"):
        tr.refine_region_pack(pack, tmp_path, mode=RefinementMode.REDRAW, local_preview=True)
    np.testing.assert_array_equal(adopted, np.load(out / "height.meters.npy"))
    manifest = json.loads((out / "meta.json").read_text(encoding="utf-8"))
    assert manifest["mode"] == "blend"
