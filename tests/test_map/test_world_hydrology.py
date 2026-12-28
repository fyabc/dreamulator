from __future__ import annotations

import hashlib
import json
import math
from itertools import permutations
from typing import TYPE_CHECKING

import numpy as np
import pytest
import tifffile

from dreamulator.map.minecraft_export import minecraft_window
from dreamulator.map.published_terrain import published_windows
from dreamulator.map.pyramid_view import project_view, river_segments
from dreamulator.map.terrain_pyramid import TerrainPyramid, build_world_hydrology
from dreamulator.map.terrain_truth import truth_pixel_sha256
from dreamulator.map.water_snapshot import WaterSnapshot
from dreamulator.map.world_hydrology import (
    MONTH_SECONDS,
    OCEAN,
    LakeReplay,
    monthly_discharge_m3s,
    pixel_areas_km2,
    solve_world_water,
)
from dreamulator.map.world_runoff import ClimateRunoff
from dreamulator.media.carto_render import carto_snapshot

if TYPE_CHECKING:
    from pathlib import Path


def _climate(demand: float = 0) -> ClimateRunoff:
    return ClimateRunoff(np.array([[1, 0, 0]]), np.full((1, 12), 10.0), np.full((1, 12), demand))


def test_spherical_seam_poles_and_budget() -> None:
    dem = np.full((32, 64), -10.0)
    dem[8:24, :4] = np.arange(1, 5) + 10
    dem[8:24, -3:] = np.arange(8, 11)
    dem[0, 4:7] = 20
    dem[1, 4:7] = 30
    water = solve_world_water(dem, 6371, 0, _climate())
    areas = pixel_areas_km2(32, 6371)
    assert areas.sum() * 64 == pytest.approx(4 * math.pi * 6371**2)
    assert water.receiver[16, 0] == 16 * 64 + 63
    assert water.receiver[0, 5] // 64 == 0 and water.receiver[0, 5] % 64 > 32
    expected = (areas[:, None] * (dem > 0)).sum() * 10000 / MONTH_SECONDS
    assert water.discharge_m3s[water.bodies == OCEAN].sum() == pytest.approx(expected)
    assert np.all(water.receiver[dem > 0] >= 0)
    assert (water.active_months[dem > 0] == 12).all()
    with pytest.raises(ValueError, match="no ocean"):
        solve_world_water(abs(dem), 6371, 0, _climate())


@pytest.mark.parametrize("demand, spills", [(0.0, True), (1e6, False)])
def test_flat_basin_is_not_an_artificial_outlet(demand: float, spills: bool) -> None:
    dem = np.full((32, 64), 100.0)
    dem[:, 0] = -10
    dem[13:19, 26:34] = 10
    dem[12, 30] = 110
    water = solve_world_water(dem, 6371, 0, _climate(demand))
    assert water.lake_levels_m.tolist() == [100.0]
    assert bool(water.lake_outflow_m3s[0] > 0) == spills
    assert water.budget["overflow_lakes"] == int(spills)
    assert water.budget["terminal_basins"] == int(not spills)
    assert abs(water.budget["residual_m3s"]) < 1e-6
    budget = LakeReplay(water, _climate(demand), 6371).root
    assert (budget.storage_change_m3(0) is not None) == spills
    assert budget.annual_loss_m3[0] == pytest.approx(
        water.budget["net_lake_loss_m3s"] * 12 * MONTH_SECONDS
    )
    outlets = np.flatnonzero(water.bodies == OCEAN)
    monthly = monthly_discharge_m3s(water, _climate(demand), 6371, outlets)
    np.testing.assert_allclose(monthly.mean(axis=1), water.discharge_m3s.flat[outlets])
    with pytest.raises(ValueError, match="submerged"):
        monthly_discharge_m3s(water, _climate(demand), 6371, np.array([15 * 64 + 30]))


def test_exterior_lake_control_survives_equal_saddles_but_not_a_lower_breach() -> None:
    from dreamulator.map.native_water import NativeGrid, nested_drainage, review_exterior_spill

    dem = np.full((32, 64), -5.0)
    dem[4:28, 20:44] = 40
    dem[13:19, 29:35] = 5
    dem[4:13, 31] = np.arange(12, 21)
    dem[19:28, 31] = np.arange(20, 11, -1)
    dem[16, 20:28] = np.arange(10, 18)
    water = solve_world_water(dem, 6371, 0, _climate())
    grid = NativeGrid(4, 20, (24, 24), 1)
    patch = dem[15:18, 28:32].repeat(3, 0).repeat(3, 1)
    anchor = 24 * 24 + 4 * 12 + 7

    def review() -> int:
        solution = nested_drainage(
            dem[4:28, 20:44], patch, (11, 8, 14, 12), native_rows=(4, 32), radius_km=6371
        )
        return review_exterior_spill(water, grid, solution, 0, anchor)

    assert review() == water.lake_outlets[0]
    patch[4, :3] = 18
    patch[[3, 5], :3] = 51
    with pytest.raises(ValueError, match="minimum spill level"):
        review()


def test_annual_lake_fingerprint_sums_each_contributor_before_merging() -> None:
    from dreamulator.map.world_hydrology import _lake_budget

    local = np.full((2, 12), 0.1)
    local[1] = np.arange(12) + 0.7
    demand = np.zeros_like(local)
    demand[0] = 100
    result = _lake_budget(np.array([1, 0]), np.array([-1, 0]), local, demand)
    np.testing.assert_array_equal(result.supply_m3[0], local[0] + result.spill_m3[1])
    expected = local[0].sum() + result.spill_m3[1].sum()
    assert result.annual_loss_m3[0] == expected
    assert result.supply_m3[0].sum() == pytest.approx(expected)


def test_lake_partitions_replace_runoff_once_and_cascade_in_every_order() -> None:
    dem = np.full((32, 64), -2.0)
    dem[7:25, 5:50] = np.arange(1, 46) * 10 + np.abs(np.arange(-9, 9))[:, None] * 3
    dem[13:19, 12:18] = 20
    dem[13:19, 32:38] = 150
    climate = _climate(10)
    climate.runoff_mm[:, :3] = 0
    water = solve_world_water(dem, 6371, 0, climate)
    replay = LakeReplay(water, climate, 6371)
    assert replay.basins.downstream.tolist() == [-1, 0]
    original = replay.root
    storage = original.storage_change_m3(1)
    assert storage is not None and (storage[:3] < 0).all() and (storage[3:] > 0).any()
    assert storage.sum() == pytest.approx(0, abs=1e-3)
    assert not original.spill_m3[:, :3].any()
    np.testing.assert_allclose(
        original.supply_m3[0], replay.basins.local_m3[0] + original.spill_m3[1]
    )
    sources = np.flatnonzero((replay.basins.first == 1) & (water.bodies.ravel() >= 0))
    rows, cols = np.divmod(sources, 64)
    quadrant = (rows >= 16) * 2 + (cols >= 35)
    pixels = np.array([sources[quadrant == part][0] for part in range(4)])
    unit = 1000 * replay.areas[pixels // 64, None] * climate.runoff_mm
    results = {}
    for order in permutations(range(4)):
        for count in range(1, 5):
            indexes = list(order[:count])
            trial = replay.replace_sources(
                pixels[indexes].repeat(2), np.tile([-2, OCEAN], count), np.tile([0.75, 0.25], count)
            )
            np.testing.assert_array_equal(trial.demand_m3, original.demand_m3)
            lost = unit[indexes].sum(axis=0) * 0.25
            np.testing.assert_allclose(trial.supply_m3[1], original.supply_m3[1] - lost)
            np.testing.assert_allclose(
                trial.supply_m3[0], replay.basins.local_m3[0] + trial.spill_m3[1]
            )
            assert trial.spill_m3[0].sum() == pytest.approx(original.spill_m3[0].sum() - lost.sum())
            other = results.setdefault(tuple(sorted(indexes)), trial.spill_m3)
            np.testing.assert_array_equal(trial.spill_m3, other)
    assert replay.replace_sources(pixels, np.full(4, -2), np.ones(4)) is original
    for shares in ([0.5, 0.4], [1, 1]):
        with pytest.raises(ValueError, match="partitions"):
            replay.replace_sources(pixels[:1].repeat(2), np.array([-2, -1]), np.array(shares))
    for pixel, target in ((pixels[0], -3), (pixels[0], 0), (13 * 64 + 32, -1)):
        with pytest.raises(ValueError, match="source replacement"):
            replay.replace_sources(np.array([pixel]), np.array([target]), np.ones(1))


def test_monthly_replay_preserves_nested_seasonal_gauges() -> None:
    dem = np.full((16, 32), -10.0)
    dem[4:12, 10:18] = np.arange(1, 9) * 10
    climate = _climate()
    climate.runoff_mm[:, :4] = 0
    water = solve_world_water(dem, 6371, 0, climate)
    start = 8 * 32 + 14
    next_pixel = int(water.receiver.flat[start])
    stations = np.array([next_pixel, start, next_pixel])
    result = monthly_discharge_m3s(water, climate, 6371, stations)
    assert not result[:, :4].any()
    assert (result[:, 4:] > 0).all()
    assert result[0, 4] > result[1, 4]
    np.testing.assert_array_equal(result[0], result[2])
    np.testing.assert_allclose(result.mean(axis=1), water.discharge_m3s.flat[stations])
    with pytest.raises(ValueError, match="does not match"):
        monthly_discharge_m3s(water, _climate(), 6371, stations)


@pytest.fixture
def planet(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    directory = tmp_path / "maps" / "test"
    for folder in ("terrain", "climate", "mesh"):
        (directory / folder).mkdir(parents=True)
    heights = np.tile(np.arange(512, dtype=np.uint16), (256, 1))
    heights[:, :241] = 0
    heights[:, 272:] = 0
    meta = {
        "width": 512,
        "height": 256,
        "sha256": truth_pixel_sha256(heights),
        "radius_km": 6371,
        "sea_level_m": 0,
        "projection": "equirectangular",
        "planet_id": "test",
        "encoding": {"offset_m": 0, "scale_m": 1},
    }
    tifffile.imwrite(directory / "terrain/truth.tif", heights)
    (directory / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")
    (directory / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    (directory / "climate/climate_monthly.msgpack").write_bytes(b"climate")
    (directory / "mesh/cvt_mesh.msgpack.gz").write_bytes(b"geometry")
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda directory: _climate()))
    return directory


def test_global_rim_retains_fine_ground_without_fabricating_water(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import coastal_review, terrain_preview
    from dreamulator.map.inland_pair import InlandRejectionError, refine_inland
    from dreamulator.map.native_spline import parent_means, row_weights

    scales = {"overview": 1, "intermediate": 3, "90m": 6, "30m": 18}
    for module in (terrain_preview, coastal_review):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    for box in ((0, 250, 2, 253), (254, 0, 256, 2)):
        with pytest.raises(InlandRejectionError) as failure:
            refine_inland(store, box, "30m", terrain_720m="spline")
        report = failure.value.report
        assert failure.value.tier == "720m" and report["accepted_parent"] is None
        assert report["tiers"]["720m"]["failures"] == ["unsupported_footprint"]
        folder = store.directory / "candidates" / report["requested_candidate"]
        manifest = json.loads((folder / "manifest.json").read_bytes())
        assert manifest["tier"] == "30m" and tuple(manifest["box"]) == box
        assert manifest["state"] == "unverified" and manifest["water"] is None
        top, left, bottom, right = box
        root = store.truth.metres(store.truth.values[top:bottom, np.arange(left, right) % 512])
        field = np.load(folder / "elevation_m.npy", allow_pickle=False)
        weights = row_weights(top, len(root), store.truth.height, scales["30m"])
        np.testing.assert_allclose(parent_means(field, weights), root, atol=1e-4, rtol=0)
    with pytest.raises(ValueError, match="outside the root grid"):
        refine_inland(store, (122, 510, 124, 1023), "30m")
    assert not (store.directory / "pairs").exists()
    for box in ((128, 510, 130, 512), (122, 510, 124, 514)):
        joint = refine_inland(store, box, "30m", terrain_720m="spline")
        assert joint.report["schema"] == "coastal-water-review-v1"
        assert all(not record["failures"] for record in joint.report["tiers"].values())
    view = store.around(90 - 123 * store.step, -180, 30, tier="30m", pair=joint.revision)
    assert not view["fallback"] and set(view["bodies"]) == {"ocean"}


@pytest.fixture
def lake_store(planet: Path, monkeypatch: pytest.MonkeyPatch) -> TerrainPyramid:
    from dreamulator.map import coastal_review

    def runoff(self, pixels, width, *, lake):
        rows, cols = np.divmod(pixels, width)
        return ((rows == 128) & (cols == 290))[:, None] * np.arange(12)[None, :]

    monkeypatch.setattr(ClimateRunoff, "sample", runoff)
    scales = {"overview": 1, "intermediate": 3, "90m": 6, "30m": 18}
    monkeypatch.setattr(
        coastal_review,
        "native_subdivision_plan",
        lambda *_: {"subdivisions_per_native_pixel": scales},
    )
    heights = np.zeros((256, 512), np.uint16)
    heights[84:172, 180:320] = 50 + np.arange(140)
    heights[104:152, 208:256] = 28 + np.arange(48)
    heights[104:152, 256:320] = 78 + 3 * np.arange(64)
    meta = json.loads((planet / "terrain/truth.json").read_bytes())
    meta["sha256"] = truth_pixel_sha256(heights)
    tifffile.imwrite(planet / "terrain/truth.tif", heights)
    (planet / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")
    (planet / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    return TerrainPyramid(planet, build_world_hydrology(planet))


def test_lake_shore_replays_external_river_and_exports_verified_stack(
    lake_store: TerrainPyramid, tmp_path: Path
) -> None:
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError, refine_inland

    store = lake_store
    box = (124, 252, 132, 260)
    middle = refine_inland(store, box, "720m", terrain_720m="spline")
    fine = refine_inland(store, box, "30m", parent=middle.revision)
    cold = TerrainPyramid(store.planet)
    assert InlandPair.open(cold, fine.revision).report == fine.report
    assert fine.report["tiers"]["720m"] == middle.report["tiers"]["720m"]
    assert fine.report["lake"]["identity"] == "lake/1"
    assert fine.report["previous_pair"] == middle.revision
    for record in fine.report["tiers"].values():
        assert sum(item["incoming_m3s"] for item in record["exchanges"]) > 0
        np.testing.assert_allclose(record["lake_supply_m3"], fine.report["lake"]["supply_m3"])
        np.testing.assert_allclose(
            np.add(record["audited_supply_m3"], fine.report["lake"]["unchanged_supply_m3"]),
            record["lake_supply_m3"],
        )
        assert record["verified_rings"][1] > 1
        assert record["wet_edges"]["west"] and not record["wet_edges"]["east"]
    output = tmp_path / "lake.json"
    revision = cold.export_view(
        -0.35, 0, 220, tier="30m", pair=fine.revision, output=output, publish=True
    )
    view = WaterSnapshot(output, revision=revision, parent=store.revision).registered_view()
    assert view["tiles"] == {"30m/lake": fine.revision} and not view["fallback"]
    assert view["bodies"]["lake/1"]["level_m"] == store.water.lake_levels_m[0]
    assert any(item.get("downstream") == "lake/1" for item in view["bodies"].values())
    wet = np.asarray(view["water"]) == "lake/1"
    assert np.array_equal(np.asarray(view["receiver_pixel"]) < 0, wet)
    with pytest.raises(InlandRejectionError) as failure:
        refine_inland(cold, (100, 204, 156, 260), "720m", terrain_720m="spline")
    report = failure.value.report
    path = store.directory / "candidates" / report["requested_candidate"] / "manifest.json"
    assert json.loads(path.read_bytes())["water"] is None
    assert InlandPair.open(cold, middle.revision).report == middle.report


@pytest.fixture
def valley_lake(lake_store: TerrainPyramid, monkeypatch: pytest.MonkeyPatch) -> TerrainPyramid:
    from dreamulator.map import coastal_review, native_landscape, terrain_preview

    monkeypatch.setattr(
        terrain_preview, "native_subdivision_plan", coastal_review.native_subdivision_plan
    )

    def landscape(store, box, factor):
        altered = next(coastal_review.coastal_surfaces(store, box, 1))[0].copy()
        altered[:, ::factor] += 0.01
        altered[:, 1::factor] -= 0.01
        return altered

    monkeypatch.setattr(native_landscape, "landscape", landscape)
    return lake_store


def test_pinned_lake_replays_the_same_valley_baseline(valley_lake: TerrainPyramid) -> None:
    from dreamulator.map import coastal_review, native_landscape
    from dreamulator.map.inland_pair import refine_inland

    lake_store = valley_lake
    box = (124, 252, 132, 260)
    original, *_ = next(coastal_review.coastal_surfaces(lake_store, box, 1))
    middle = refine_inland(lake_store, box, "720m")
    record = middle.report["tiers"]["720m"]
    assert record["terrain_cost"]["generator"] == native_landscape.GENERATOR
    assert not np.array_equal(middle.tiers["720m"].elevation_m, original)
    surface = refine_inland(lake_store, box, "90m", parent=middle.revision)
    assert surface.report["tiers"]["720m"] == record


def test_valley_coastal_stack_crosses_the_meridian(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import coastal_review, native_landscape, terrain_preview
    from dreamulator.map.inland_pair import refine_inland

    scales = {"overview": 1, "intermediate": 3, "90m": 6, "30m": 18}
    for module in (coastal_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    box = (122, 510, 124, 514)
    pair = refine_inland(store, box, "720m")
    assert pair.report["schema"] == "coastal-water-review-v1"
    assert pair.report["tiers"]["720m"]["terrain_cost"]["generator"] == native_landscape.GENERATOR
    np.testing.assert_array_equal(pair.tiers["720m"].elevation_m, np.zeros((6, 12)))


@pytest.mark.parametrize("generator", ["spline", "valleys"])
def test_lake_rectangles_replay_without_replacing_old_surfaces(
    valley_lake: TerrainPyramid, generator: str
) -> None:
    from dreamulator.map import native_landscape
    from dreamulator.map.inland_pair import InlandPair, refine_inland

    lake_store = valley_lake
    boxes = [
        (top, left, top + 4, right)
        for top in (124, 128)
        for left, right in ((248, 252), (252, 260))
    ]
    parts = [refine_inland(lake_store, box, "30m", terrain_720m=generator) for box in boxes]
    versions = tuple(item.revision for item in parts)
    north = InlandPair.join_cores(lake_store, versions[:2])
    cold = TerrainPyramid(lake_store.planet)
    joined = InlandPair.join_cores(cold, (north.revision, *versions[2:]))
    assert InlandPair.join_cores(cold, versions[::-1]).revision == joined.revision
    assert joined.report["lake_join"]["pairs"] == list(versions)
    if generator == "valleys":
        assert (
            joined.report["tiers"]["720m"]["terrain_cost"]["generator"]
            == native_landscape.GENERATOR
        )
        spline = refine_inland(cold, boxes[0], "30m", terrain_720m="spline")
        with pytest.raises(ValueError, match="same 720m terrain generator"):
            InlandPair.join_cores(cold, (spline.revision, versions[1]))
    for tier, product in joined.tiers.items():
        record = joined.report["tiers"][tier]
        np.testing.assert_allclose(record["lake_supply_m3"], joined.report["lake"]["supply_m3"])
        originals = [item.tiers[tier].elevation_m for item in parts]
        np.testing.assert_array_equal(product.elevation_m, np.block([originals[:2], originals[2:]]))
    mixed = refine_inland(cold, boxes[0], "720m", terrain_720m="spline")
    with pytest.raises(ValueError, match="matching tiers"):
        InlandPair.join_cores(cold, (mixed.revision, versions[1]))
    with pytest.raises(ValueError, match="overlap"):
        InlandPair.join_cores(cold, (north.revision, versions[0]))
    with pytest.raises(ValueError, match="rectangle"):
        InlandPair.join_cores(cold, versions[:3])
    for item in parts:
        assert InlandPair.open(cold, item.revision).report == item.report


def test_diagonal_lake_contact_uses_lowest_unprotected_saddle() -> None:
    from dreamulator.map.lake_review import _DetachedWaterError
    from dreamulator.map.native_water import LakeRoutingError

    water = np.eye(2, dtype=bool)
    isolated = water.copy()
    isolated[1, 1] = False
    issue = _DetachedWaterError(water, isolated)
    terrain = np.array([[-1, 0.03], [0.5, -2]])
    dry = np.zeros_like(water)
    np.testing.assert_array_equal(issue.bridge(terrain, dry), [[True, True], [False, True]])
    dry[0, 1] = True
    np.testing.assert_array_equal(issue.bridge(terrain, dry), [[True, False], [True, True]])
    dry[1, 0] = True
    with pytest.raises(LakeRoutingError, match="No free saddle"):
        issue.bridge(terrain, dry)


def test_lake_join_rejects_new_shared_wet_interval() -> None:
    from dreamulator.map.inland_review import _digest
    from dreamulator.map.lake_review import verify_lake_piece
    from dreamulator.map.native_water import LakeRoutingError

    mask = np.ones((4, 4), bool)
    mask[0, 2] = False
    record = {"factor": 2, "lake_mask": _digest(mask[:, :2]), "wet_edges": {"east": [[1, 4]]}}
    verify_lake_piece(mask, (10, 10, 12, 12), (10, 10, 12, 11), record)
    mask[0, 2] = True
    with pytest.raises(LakeRoutingError, match="contact changed"):
        verify_lake_piece(mask, (10, 10, 12, 12), (10, 10, 12, 11), record)
    mask[2, 0] = False
    with pytest.raises(LakeRoutingError, match="coverage changed"):
        verify_lake_piece(mask, (10, 10, 12, 12), (10, 10, 12, 11), record)


def test_native_coast_separates_river_from_its_marine_receiver(planet: Path) -> None:
    from dreamulator.map.inland_pair import InlandPair
    from dreamulator.map.inland_review import InlandFields
    from dreamulator.map.inland_view import _cut

    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    revision = "b" * 64
    links = np.arange(1, 17, dtype=np.int32).reshape(4, 4)
    links[:, -1] = -1
    fields = InlandFields(
        np.tile(np.array([3, 2, 1, -1], np.float32), (4, 1)),
        links.ravel(),
        np.full(16, 10.0),
        np.full(16, 12, np.uint8),
    )
    report = {
        "schema": "coastal-water-review-v1",
        "tiers": {"30m": {"factor": 4}},
        "fine_box": [128, 240, 129, 241],
    }
    pair = InlandPair(revision, store.revision, report, {"30m": fields})
    view = _cut(store, pair, "30m", "30m", (512, 960, 513, 964), (128, 240, 129, 241), 0)
    assert view["tiles"] == {"30m/coast": revision}
    assert view["water"][0][-1] == "ocean"
    assert view["bodies"]["ocean"] == {"kind": "ocean", "level_m": 0}
    assert view["bodies"][view["water"][0][-2]]["downstream"] == "ocean"
    assert view["receiver_pixel"][0][-2:] == [512 * 2048 + 963, -1]
    assert view["discharge_m3s"][0][-1] == 10.0


@pytest.mark.parametrize(("rivers", "shift"), [((), 0), ((125, 130), 0), ((125, 130), 271)])
def test_coastal_stack_tracks_separate_mouths_and_pinned_parent(
    planet: Path,
    monkeypatch: pytest.MonkeyPatch,
    rivers: tuple[int, ...],
    shift: int,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app
    from dreamulator.map import coastal_review
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError, refine_inland
    from dreamulator.map.native_water import MarineRoutingError

    def runoff(self, pixels, width, *, lake):
        rows, cols = np.divmod(pixels, width)
        sources = np.isin(rows, rivers) & (cols == (259 + shift) % width)
        return sources[:, None] * np.linspace(15, 45, 12)[None, :]

    monkeypatch.setattr(ClimateRunoff, "sample", runoff)
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    monkeypatch.setattr(
        coastal_review,
        "native_subdivision_plan",
        lambda *_: {"subdivisions_per_native_pixel": scales},
    )
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    heights = tifffile.imread(planet / "terrain/truth.tif")
    heights[:, :241] = np.arange(241)
    heights = np.roll(heights, shift, axis=1)
    meta["sha256"] = truth_pixel_sha256(heights)
    meta["encoding"]["offset_m"] = -240.5
    tifffile.imwrite(planet / "terrain/truth.tif", heights)
    path.write_text(json.dumps(meta), encoding="utf-8")
    (planet / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    box = (122, 237 + shift, 134, 246 + shift)
    middle = refine_inland(store, box, "720m", terrain_720m="spline")
    assert set(middle.tiers) == {"720m"}
    assert set(middle.report["mouths"]) == {str(row * 512 + (241 + shift) % 512) for row in rivers}
    fine = refine_inland(store, box, "30m", parent=middle.revision)
    assert fine.report["previous_pair"] == middle.revision
    assert fine.report["marine_access"] == middle.report["marine_access"]
    for key in ("marine_access", "mouths"):
        with pytest.raises(ValueError, match="Parent marine access"):
            InlandPair._check_parents(middle, {**fine.report, key: None})
    changed = {**fine.report["tiers"]["720m"], "secondary_contacts_yx": {"extra": [[1, 2]]}}
    with pytest.raises(ValueError, match="Parent marine contacts"):
        InlandPair._check_parents(middle, {**fine.report, "tiers": {"720m": changed}})
    cold = TerrainPyramid(planet)
    assert InlandPair.open(cold, fine.revision).report == fine.report
    direct = refine_inland(cold, box, "30m", terrain_720m="spline")
    command = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        store.revision,
        "--tier",
        "30m",
        "--terrain-720m",
        "spline",
        "--box",
        *map(str, box),
    ]
    accepted = CliRunner().invoke(app, command)
    assert accepted.exit_code == 0, accepted.output
    assert accepted.stdout.strip() == direct.revision
    with pytest.raises(ValueError, match="coarser coastal parent"):
        InlandPair.build_coast(store, box, "720m", prior=middle)
    for tier, record in fine.report["tiers"].items():
        assert record == direct.report["tiers"][tier]
        assert set(record["mouth_cells_yx"]) == set(fine.report["mouths"])
        assert record["season"]["monthly_m3s"] == fine.report["root_season"]["monthly_m3s"]
        assert not record["failures"]
    view = cold.window(
        top=124, left=239 + shift, bottom=132, right=244 + shift, tier="30m", pair=fine.revision
    )
    assert not view["fallback"] and view["bodies"]["ocean"]["level_m"] == 0
    assert sum(body.get("downstream") == "ocean" for body in view["bodies"].values()) == len(rivers)
    with pytest.raises(ValueError, match="same root rectangle"):
        refine_inland(cold, (123, 238, 132, 245), "90m", parent=middle.revision)
    with monkeypatch.context() as patch:

        def reject(*args):
            raise MarineRoutingError("A registered river lost or shared its marine outlet")

        patch.setattr(coastal_review, "_match_mouths", reject)
        with pytest.raises(InlandRejectionError) as failure:
            refine_inland(cold, box, "30m", terrain_720m="spline")
        report = failure.value.report
        assert failure.value.tier == "720m" and report["requested_tier"] == "30m"
        assert [item["tier"] for item in report["attempts"]] == ["720m", "90m", "30m"]
        version = report["requested_candidate"]
        for tier in ("30m", "90m", "720m"):
            folder = store.directory / "candidates" / version
            manifest = json.loads((folder / "manifest.json").read_bytes())
            assert manifest["water"] is None and manifest["tier"] == tier
            assert manifest["attempts"][0]["adjustment"]["peak_m"] == 0
            np.testing.assert_array_equal(
                np.load(folder / "elevation_m.npy"), fine.tiers[tier].elevation_m
            )
            version = manifest["parent"]
        assert version == store.revision
        rejected = CliRunner().invoke(app, command)
        assert rejected.exit_code == 1, rejected.output
        assert json.loads(rejected.stderr)["candidate"] == report["requested_candidate"]


def test_root_publication_and_joint_fallback(planet: Path, tmp_path: Path) -> None:
    from dreamulator.map.manager import MapManager

    revision = build_world_hydrology(planet)
    assert build_world_hydrology(planet) == revision
    pyramid = TerrainPyramid(planet)
    assert pyramid.revision == revision
    west = pyramid.window(top=124, left=249, bottom=132, right=256)
    east = pyramid.window(top=124, left=256, bottom=132, right=263)
    assert set(west["tiles"]).isdisjoint(east["tiles"])
    exits = [edge for edge in east["river_sections"] if edge["direction"] == "out"]
    entries = [edge for edge in west["river_sections"] if edge["direction"] == "in"]
    assert entries and entries == [{**edge, "direction": "in"} for edge in exits]
    assert west["water"][3][-1] == east["water"][3][0]
    output = tmp_path / "native.json"
    manager = MapManager(tmp_path)
    with pytest.raises(ValueError, match="No verified 30m coverage"):
        pyramid.export_view(0, 0, 700, tier="30m", output=output, publish=True)
    assert not output.exists()
    pyramid.export_view(0, 0, 700, tier="30m", output=output, publish=False, allow_fallback=True)
    assert not published_windows(manager, "test")
    digest = pyramid.export_view(
        0, 0, 700, tier="30m", output=output, publish=True, allow_fallback=True
    )
    assert digest == hashlib.sha256(output.read_bytes()).hexdigest()
    assert digest == pyramid.export_view(
        0.0,
        0.0,
        700.0,
        tier="30m",
        output=tmp_path / "floats.json",
        publish=False,
        allow_fallback=True,
    )
    assert published_windows(manager, "test")[f"windows/{digest}.json"] == output.read_bytes()
    asset = f"windows/{digest}.json"
    assert published_windows(manager, "test", asset=asset) == {asset: output.read_bytes()}
    index = published_windows(manager, "test", asset="windows/index.json")
    assert list(index) == ["windows/index.json"]
    assert list(json.loads(index["windows/index.json"])["windows"]) == [digest]
    assert not published_windows(manager, "test", asset="windows/unknown.json")
    assert not published_windows(MapManager(tmp_path, branch="other"), "test")
    snapshot = WaterSnapshot(output, revision=digest, parent=revision)
    view = snapshot.registered_view()
    assert view["tier"] == "truth" and view["fallback"] == "no_joint_fine_coverage"
    assert len(view["tiles"]) == 2
    assert len(river_segments(view)[0]) > 0
    projected = project_view(view, 64, 64)
    height, water = minecraft_window(view, 64, 64)
    np.testing.assert_array_equal(height, projected["elevation_m"])
    assert water.channels.any() and water.revision == revision
    carto_snapshot(snapshot, tmp_path / "sheet", res=64, dpi=40)
    receipt = json.loads((tmp_path / "sheet/topo.source.json").read_bytes())
    assert receipt["parent"] == revision and receipt["tiles"] == view["tiles"]
    assert receipt["river_segments"] == len(river_segments(view)[0])
    (planet / "climate/climate_monthly.msgpack").write_bytes(b"changed")
    assert not published_windows(manager, "test")
    with pytest.raises(ValueError, match="Stale"):
        TerrainPyramid(planet, revision)


def test_site_query_pins_the_complete_current_window(
    planet: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from dreamulator.api_routes import maps
    from dreamulator.map.manager import MapManager
    from dreamulator.map.water_snapshot import query_published_site
    from dreamulator.world_manager import WorldManager

    parent = build_world_hydrology(planet)
    pyramid = TerrainPyramid(planet)
    path = tmp_path / "site.json"
    revision = pyramid.export_view(
        0, 0, 700, allow_fallback=True, tier="30m", output=path, publish=True
    )
    query = {
        "lat": 0,
        "lon": 0,
        "radius_km": 200,
        "kinds": ["perennial_river"],
        "max_spacing_m": 200_000,
    }
    denied = query_published_site(path.read_bytes(), "test", revision, parent, query)
    assert denied["status"] == "insufficient_precision" and denied["distance_km"] is None
    query["allow_fallback"] = True
    expected = query_published_site(path.read_bytes(), "test", revision, parent, query)
    assert expected["status"] == "found" and expected["geometry"] == "native_pixel_footprint"
    assert expected["tier"] == "truth" and expected["fallback"] == "no_joint_fine_coverage"
    monkeypatch.setattr(maps, "_manager", WorldManager(tmp_path.parent))
    app = FastAPI()
    app.include_router(maps.router)
    client = TestClient(app)
    url = f"/api/worlds/{tmp_path.name}/maps/test/terrain-pyramid/site"
    request = {**query, "revision": revision, "parent": parent}
    assert client.post(url, json=request).json() == expected
    assert client.post(url, json={**request, "allow_fallback": False}).json() == denied
    assert client.post(url, json={**request, "allow_fallback": "false"}).status_code == 422
    assert client.post(url + "?branch=other", json=request).json()["status"] == "missing"
    assert client.post(url, json={**request, "parent": "0" * 64}).json()["status"] == "stale"
    assert client.post(url, json={**request, "allow_simulation": True}).status_code == 422
    assert client.post(url, json={**request, "kinds": ["pond"]}).status_code == 422
    invalid = json.loads(path.read_bytes())
    invalid["elevation_m"][0][0] += 1
    payload = json.dumps(invalid, separators=(",", ":"), sort_keys=True).encode()
    forged = hashlib.sha256(payload).hexdigest()
    (pyramid.directory / "windows" / f"{forged}.json").write_bytes(payload)
    assert not published_windows(MapManager(tmp_path), "test", asset=f"windows/{forged}.json")
    assert client.post(url, json={**request, "revision": forged}).json()["status"] == "missing"


def test_rejected_native_pair_is_pinned_without_replacing_the_authority(
    planet: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import inland_review
    from dreamulator.map.manager import MapManager

    root = build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    manager = MapManager(tmp_path)
    monkeypatch.setattr(
        inland_review,
        "native_subdivision_plan",
        lambda *_: {"subdivisions_per_native_pixel": {"intermediate": 2, "90m": 4, "30m": 12}},
    )
    box = (125, 254, 131, 258)
    ground = store.truth.metres(store.truth.values[125:131, 254:258]).astype("<f4")
    middle = ground.repeat(2, 0).repeat(2, 1)
    surface = middle.repeat(2, 0).repeat(2, 1)
    fine = surface[4:-4, 4:-4].repeat(3, 0).repeat(3, 1)
    prior = store.export_view(
        0, 0, 300, allow_fallback=True, tier="30m", output=tmp_path / "old.json", publish=True
    )
    old_windows = published_windows(manager, "test")
    old_key = f"windows/{prior}.json"
    assert old_windows[old_key] == (tmp_path / "old.json").read_bytes()
    review = store.review_inland(box, 256, middle, surface, fine=((126, 255, 130, 257), fine))
    receipt = store.directory / "reviews" / f"{review}.json"
    payload = receipt.read_bytes()
    result = json.loads(payload)
    assert result["root"] == root and result["tiers"]["720m"]["failures"]
    assert result["inlet_count"] == 6
    assert result["root_season"]["max_residual_m3s"] < 1e-9
    for index, section in enumerate(result["sections"]):
        monthly = result["root_season"]["monthly_m3s"][f"forward/{index}"]
        assert np.mean(monthly) == pytest.approx(
            store.water.discharge_m3s.flat[section["source_pixel"]]
        )
    for record in result["tiers"].values():
        if record["season"] is None:
            assert "unverified_monthly_storage" in record["failures"]
        else:
            assert set(record["season"]["comparisons"]) == set(record["budgets"])
            assert record["season"]["max_residual_m3s"] < 1e-9
    assert "ancestor_rejected" in result["tiers"]["30m"]["failures"]
    assert set(result["tiers"]["30m"]["budgets"]) == {"truth", "720m", "90m"}
    assert published_windows(manager, "test") == old_windows
    original = store.around(0, 0, 300, allow_fallback=True, tier="30m")
    path = tmp_path / "fallback.json"
    revision = store.export_view(
        0, 0, 300, allow_fallback=True, tier="30m", output=path, publish=True, review=review
    )
    view = WaterSnapshot(path, revision=revision, parent=root).registered_view()
    assert view.pop("rejection") == {
        "revision": review,
        "tier": "720m",
        "failures": result["tiers"]["720m"]["failures"],
    }
    assert view.pop("fallback") == "joint_water_rejected"
    assert original.pop("fallback") == "no_joint_fine_coverage"
    assert view == original
    assert TerrainPyramid(planet).revision == root
    assert published_windows(manager, "test")[old_key] == old_windows[old_key]
    assert (
        json.loads(published_windows(manager, "test")["windows/index.json"])["windows"][revision][
            "rejection"
        ]["revision"]
        == review
    )
    with pytest.raises(ValueError, match="outside"):
        store.around(0, 30, 300, allow_fallback=True, tier="30m", review=review)
    surface[0, 0] += 1
    with pytest.raises(ValueError, match="parent means"):
        store.review_inland(box, 256, middle, surface)
    assert list(receipt.parent.glob("*.json")) == [receipt]
    receipt.write_bytes(payload[::-1])
    assert published_windows(manager, "test") == old_windows
    receipt.unlink()
    assert published_windows(manager, "test") == old_windows


def test_independent_spline_stack_checks_ungauged_outlets_without_preview(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    box = (125, 254, 131, 258)
    middle = InlandPair.build_intermediate(store, box, 256, terrain_720m="spline")
    assert middle.report["sections"] == [] and middle.report["destinations"]
    assert middle.preview == store.revision
    assert set(middle.tiers) == {"720m"}
    assert middle.report["tiers"]["720m"]["terrain_cost"]["adjustment"]["peak_m"] == 0
    surface = InlandPair.build_surface(store, middle.revision)
    fine = InlandPair.extend_spline(store, surface.revision, (126, 255, 130, 257), repair=True)
    assert fine.report["tiers"]["30m"]["budgets"].keys() == {"truth", "720m", "90m"}
    assert not (store.directory / "preview").exists()
    reopened = TerrainPyramid(planet)
    assert InlandPair.open(reopened, fine.revision).report == fine.report
    path = tmp_path / "ungauged.json"
    reopened.export_view(0, 0, 10, tier="30m", pair=fine.revision, output=path, publish=False)
    view = json.loads(path.read_bytes())
    assert view["tier"] == "30m" and view["river_sections"] and not view["fallback"]
    thresholds = store.meta["river_q_m3s"]
    for section in view["river_sections"]:
        assert thresholds["30m"] <= section["q_m3s"] < thresholds["truth"]
    near_sea = InlandPair.build_intermediate(
        store, (125, 250, 131, 254), None, terrain_720m="spline"
    )
    assert near_sea.report["fixed_water_pixels"] > 0
    assert near_sea.report["schema"] == "inland-water-review-v1"
    assert near_sea.report["tiers"]["720m"]["season"]["max_residual_m3s"] < 1e-9
    assert InlandPair.open(reopened, near_sea.revision).report == near_sea.report
    with pytest.raises(InlandRejectionError, match="new_lake") as rejected:
        InlandPair.build_intermediate(store, (125, 242, 131, 246), 244, terrain_720m="spline")
    folder = store.directory / "candidates" / rejected.value.report["unverified_candidate"]
    manifest = json.loads((folder / "manifest.json").read_bytes())
    assert manifest["water"] is None and manifest["parent"] == store.revision
    assert (
        manifest["ground"]
        == hashlib.sha256(np.load(folder / "elevation_m.npy").tobytes()).hexdigest()
    )
    assert InlandPair.open(reopened, fine.revision).report == fine.report


def test_inland_dateline_support_preserves_the_downstream_pixel_and_monthly_sources(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, refine_inland
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    terrain = planet / "terrain/truth.tif"
    heights = np.roll(tifffile.imread(terrain), 256, axis=1)
    meta = json.loads((planet / "terrain/truth.json").read_bytes())
    meta["sha256"] = truth_pixel_sha256(heights)
    tifffile.imwrite(terrain, heights)
    (planet / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")
    (planet / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    for left in (0, 510):
        box = (125, left, 131, left + 2)
        frame = inland_review._reference(store, box, 5)
        source = 8 * frame.grid.shape[1] + (5 - left) % 512
        assert frame.links[source] == source - 1
        assert frame.destinations[str(128 * 512 + 498)]["sea"] == 128 * 512 + 496
        middle = refine_inland(store, box, "720m", terrain_720m="spline")
        assert middle.report["split"] is None
        assert middle.report["tiles"] == [[0, 0, 6, 2]] and not middle.report["sections"]
        assert InlandPair.open(TerrainPyramid(planet), middle.revision).report == middle.report
        record = middle.report["tiers"]["720m"]
        assert not record["failures"] and record["terrain_cost"]["adjustment"]["peak_m"] == 0

    root = store.window(top=125, left=510, bottom=131, right=514)
    assert set(root["tiles"]) == {"truth/0/0", "truth/0/1"}
    np.testing.assert_array_equal(root["elevation_m"], heights[125:131, [510, 511, 0, 1]])
    for item in root["river_sections"]:
        source, target = item["from_pixel"], item["to_pixel"]
        assert abs(source % 512 - target % 512) < 256
    joint = refine_inland(store, (126, 511, 130, 513), "30m", terrain_720m="spline")
    assert joint.report["box"] == [124, 509, 132, 515]
    assert joint.report["tiles"][:2] == [[0, 0, 8, 3], [0, 3, 8, 6]]
    edge = refine_inland(store, (126, 0, 130, 2), "30m", terrain_720m="spline")
    assert edge.report["box"] == [124, 510, 132, 516]
    assert edge.report["fine_box"] == [126, 512, 130, 514]
    resumed = refine_inland(store, (126, 0, 130, 2), "30m", parent=edge.report["previous_pair"])
    assert resumed.revision == edge.revision
    cut = store.around(0, -180 + store.step, 15, tier="30m", pair=edge.revision)
    assert -180 < cut["grid"]["west_deg"] < -180 + store.step
    with pytest.raises(ValueError, match="longitude chart"):
        refine_inland(store, (126, 0, 130, 2), "30m", preview=store.revision)
    for tier, pair in (("truth", None), ("30m", joint.revision)):
        span = 330 if pair is None else 60
        seam = store.around(0, -180, span, tier=tier, pair=pair)
        east = store.around(0, 180, span, tier=tier, pair=pair)
        assert seam["water"] == east["water"] and seam["grid"] == east["grid"]
        assert seam["receiver_pixel"] == east["receiver_pixel"]
        assert seam["grid"]["west_deg"] < 180
        width = seam["global_width"]
        links = np.asarray(seam["receiver_pixel"])
        assert (links[:, links.shape[1] // 2] % width == width - 1).all()
        assert not seam["fallback"] and seam["tier"] == tier
        projected = project_view(seam, 31, 33)
        assert np.isfinite(projected["elevation_m"]).all()
        np.testing.assert_allclose(
            projected["elevation_m"], project_view(east, 31, 33)["elevation_m"]
        )
        target = planet / f"{tier}-seam.json"
        version = store.export_view(
            0, -180, span, tier=tier, pair=pair, output=target, publish=True
        )
        snapshot = WaterSnapshot(target, revision=version, parent=store.revision)
        assert snapshot.status == "accepted"
        for column in (-1, 0):
            lon = (column % width + 0.5) * 360 / width - 180
            result = snapshot.nearest(
                lat=-180 / width,
                lon=lon,
                radius_km=90 if not pair else 10,
                kinds=["perennial_river"],
                max_spacing_m=100000,
            )
            if pair:
                assert result["status"] == "found"
                assert result["pixel_q_m3s"] >= store.meta["river_q_m3s"][tier]
            else:
                assert result["status"] == "no_match"


def test_ocean_snapshot_wraps_native_pixels_and_queries(planet: Path) -> None:
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    target = planet / "ocean-seam.json"
    version = store.export_view(0, 180, 360, tier="truth", output=target, publish=False)
    snapshot = WaterSnapshot(target, revision=version, parent=store.revision)
    width = store.truth.width
    for column in (-1, 0):
        lon = (column % width + 0.5) * store.step - 180
        result = snapshot.nearest(
            lat=-store.step / 2, lon=lon, radius_km=90, kinds=["ocean"], max_spacing_m=100000
        )
        assert result["status"] == "found"
        assert result["pixel"] == width // 4 * width + column % width
        assert result["nearest"]["lon"] == pytest.approx(lon)


def test_valley_cli_builds_only_the_requested_intermediate(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from click import unstyle
    from typer.testing import CliRunner

    from dreamulator.cli import app
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair
    from dreamulator.map.native_landscape import GENERATOR

    climate = _climate()
    climate.runoff_mm[:] = 0.001
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 3, "90m": 6, "30m": 18}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    root = build_world_hydrology(planet)
    args = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        root,
        "--tier",
        "720m",
        "--box",
        "121",
        "249",
        "125",
        "253",
    ]
    runner = CliRunner()
    failure = runner.invoke(app, [*args, "--terrain-720m", "unknown"])
    assert failure.exit_code != 0 and "valleys" in failure.output
    for option in ("--parent", "--preview"):
        for generator in ("valleys", "spline"):
            failure = runner.invoke(app, [*args, "--terrain-720m", generator, option, root])
            assert failure.exit_code != 0 and "Omit --terrain-720m" in unstyle(failure.output)
    result = runner.invoke(app, args)
    assert result.exit_code == 0, result.output
    explicit = runner.invoke(app, [*args, "--terrain-720m", "valleys"])
    assert explicit.exit_code == 0 and explicit.stdout == result.stdout
    store = TerrainPyramid(planet, root)
    pair = InlandPair.open(store, result.stdout.strip())
    assert set(pair.tiers) == {"720m"}
    assert pair.tiers["720m"].elevation_m.shape == (12, 12)
    cost = pair.report["tiers"]["720m"]["terrain_cost"]
    assert cost["generator"] == GENERATOR and cost["settling"]["peak_m"] >= 0
    other = runner.invoke(app, [*args, "--terrain-720m", "spline"])
    assert other.exit_code == 0 and other.stdout != result.stdout
    spline = InlandPair.open(store, other.stdout.strip())
    assert spline.report["tiers"]["720m"]["terrain_cost"]["generator"] == "native-spline-v1"
    assert not (store.directory / "preview").exists()


def test_joint_cli_td_respects_pinned_tiers_and_unverified_ancestors(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app
    from dreamulator.map import inland_review, native_td, terrain_preview
    from dreamulator.map.inland_pair import InlandPair
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    calls = []

    def provider(*args, tier_id, model_revision, **kwargs):
        calls.append((tier_id, model_revision))
        return None

    def sample(self, chart, lat, lon, **kwargs):
        rows, cols = np.indices((len(lat), lon.size))
        return ((rows + cols) % 2 * 0.0001).astype("<f4"), 0, 1

    monkeypatch.setattr(native_td, "make_td_tile_provider", provider)
    monkeypatch.setattr(native_td, "_load_climate_cells", lambda *_: (None,) * 6)
    monkeypatch.setattr(native_td, "_chart_channels", lambda *_: {"elevation_m": np.ones((2, 2))})
    monkeypatch.setattr(native_td.RefinementStore, "_sample_chart_window", sample)
    root = build_world_hydrology(planet)
    store = TerrainPyramid(planet, root)
    args = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        root,
        "--tier",
        "30m",
        "--terrain-30m",
        "td",
    ]
    runner = CliRunner()
    fresh = [*args, "--terrain-720m", "spline", "--terrain-90m", "td"]
    box = ["--box", "126", "255", "130", "257"]
    accepted = runner.invoke(app, [*fresh, *box])
    assert accepted.exit_code == 0, accepted.output
    pair = InlandPair.open(store, accepted.stdout.strip())
    assert [item[0] for item in calls] == ["90m", "30m"]
    assert calls[0][1] != calls[1][1]
    for tier, key in (("90m", "terrain_cost"), ("30m", "source")):
        assert pair.report["tiers"][tier][key]["generator"] == native_td.GENERATOR
    pinned = [*args, "--parent", pair.report["previous_pair"], *box]
    invalid = runner.invoke(app, [*pinned, "--terrain-90m", "td"])
    assert invalid.exit_code != 0 and "only for a new" in invalid.output
    retry = runner.invoke(app, pinned)
    assert retry.stdout == accepted.stdout and len(calls) == 3
    rejected = runner.invoke(app, [*fresh, "--box", "126", "244", "130", "246"])
    assert rejected.exit_code == 1, rejected.output
    record = json.loads(rejected.stderr)
    assert record["failed_tier"] == "720m" and record["water"] is None
    assert calls[-2:] == calls[:2] and len(calls) == 5


def test_refinement_cli_keeps_requested_ground_if_parent_cannot_be_verified(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, refine_inland
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    root = build_world_hydrology(planet)
    store = TerrainPyramid(planet, root)
    args = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        root,
        "--tier",
        "30m",
    ]
    runner = CliRunner()
    unsupported = runner.invoke(app, [*args, "--box", "126", "255", "130", "257"])
    assert unsupported.exit_code != 0 and "subdivision" in unsupported.output
    assert not (store.directory / "pairs").exists()
    args.extend(["--terrain-720m", "spline", "--box"])
    accepted = runner.invoke(app, [*args, "126", "255", "130", "257"])
    assert accepted.exit_code == 0, accepted.output
    pair = InlandPair.open(store, accepted.stdout.strip())
    assert pair.reserved == ((125, 254, 131, 258), (126, 255, 130, 257))
    assert pair.tiers["30m"].elevation_m.shape == (48, 24)
    previous = pair.report["previous_pair"]
    repeat = refine_inland(store, (126, 255, 130, 257), "30m", parent=previous)
    assert repeat.revision == pair.revision
    with pytest.raises(ValueError, match="coarser"):
        refine_inland(store, (126, 255, 130, 257), "30m", parent=pair.revision)
    with pytest.raises(ValueError, match="not both"):
        refine_inland(store, (126, 255, 130, 257), "30m", parent=previous, preview=root)
    rejected = runner.invoke(app, [*args, "126", "244", "130", "246"])
    assert rejected.exit_code == 1 and not rejected.stdout, rejected.output
    record = json.loads(rejected.stderr)
    assert record["state"] == "unverified" and record["water"] is None
    assert record["failed_tier"] == "720m" and record["requested_tier"] == "30m"
    assert "new_lake" in record["failures"] and "unverified_monthly_storage" in record["failures"]
    version = record["candidate"]
    for tier, shape in (("30m", (48, 24)), ("90m", (24, 16)), ("720m", (16, 12))):
        folder = store.directory / "candidates" / version
        assert {item.name for item in folder.iterdir()} == {"manifest.json", "elevation_m.npy"}
        payload = (folder / "manifest.json").read_bytes()
        assert hashlib.sha256(payload).hexdigest() == version
        manifest = json.loads(payload)
        assert manifest["water"] is None and manifest["tier"] == tier
        assert np.load(folder / "elevation_m.npy").shape == shape
        version = manifest["parent"]
    assert version == root
    assert InlandPair.open(store, pair.revision).report == pair.report
    with monkeypatch.context() as patch:
        from dreamulator.map.native_spline import ParentMeanError

        def reject_mean(*args: object, **kwargs: object) -> None:
            raise ParentMeanError("Child ground does not reproduce its parent")

        patch.setattr(inland_review, "inland_contacts", reject_mean)
        rejected_mean = runner.invoke(app, [*args, "126", "255", "130", "257"])
        assert rejected_mean.exit_code == 1, rejected_mean.output
        failure = json.loads(rejected_mean.stderr)
        assert failure["failures"] == ["parent_mean"] and failure["water"] is None
        folder = store.directory / "candidates" / failure["candidate"]
        assert np.load(folder / "elevation_m.npy").shape == (48, 24)
        assert InlandPair.open(store, pair.revision).report == pair.report
    with monkeypatch.context() as patch:
        patch.setattr("dreamulator.utils.resources.available_memory_bytes", lambda: 512)
        with pytest.raises(MemoryError):
            refine_inland(store, (126, 255, 130, 257), "30m")


def test_ungauged_reservation_only_reports_visits_without_changing_terrain(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import inland_pair, inland_review

    scales = {"intermediate": 3, "90m": 6, "30m": 18}
    monkeypatch.setattr(
        inland_review,
        "native_subdivision_plan",
        lambda *_: {"subdivisions_per_native_pixel": scales},
    )
    terrain = planet / "terrain/truth.tif"
    heights = tifffile.imread(terrain)
    heights[:, 244] = 4 + abs(np.arange(256) - 128)
    heights[128, 241:244] = (1, 2, 3)
    meta = json.loads((planet / "terrain/truth.json").read_bytes())
    meta["sha256"] = truth_pixel_sha256(heights)
    tifffile.imwrite(terrain, heights)
    (planet / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")
    (planet / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    box = (124, 256, 132, 260)
    area = (125, 257, 131, 259)
    base = store.truth.metres(store.truth.values[124:132, 256:260])
    raw = np.tile(256.0 + (np.arange(12) - 1) / 3, (24, 1)).astype("<f4")
    raw[2, 10:12] += (-0.25, 0.25)
    raw[3, 9:12] += (-0.25, 0.25, 0)
    original = raw.copy()
    before = inland_review.review_inland(store, box, None, raw, reserved=(area,))
    assert not before["sections"] and not before["tiers"]["720m"]["failures"]
    depths = {(1, 1, 7, 3): 1}
    assert inland_pair._incompatible_reservation(before, "720m", depths)
    report, fields, _ = inland_pair._fit_parent(
        store,
        box,
        None,
        store.revision,
        raw,
        np.ones_like(raw),
        base=base,
        reserved=(area,),
        target_720m=None,
    )
    assert inland_pair._incompatible_reservation(report, "720m", depths)
    np.testing.assert_array_equal(fields["720m"].elevation_m, original)
    accepted = fields["720m"]
    replay = inland_review.review_inland(store, box, None, accepted.elevation_m, reserved=(area,))
    assert replay["tiers"] == report["tiers"]
    np.testing.assert_array_equal(raw, original)


def test_nested_transition_preserves_the_ring_and_both_core_orders(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app as cli
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError, refine_inland
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    outer = (123, 253, 133, 260)
    area = (124, 254, 132, 259)
    core_box = (125, 255, 131, 258)
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.build_intermediate(
            store, outer, 256, reserved=(core_box, area), terrain_720m="spline"
        )
    middle = InlandPair.build_intermediate(
        store, outer, 256, reserved=(area, core_box), terrain_720m="spline"
    )
    check = InlandPair.preflight(store, middle.revision, area, core=core_box)
    assert list(map(tuple, middle.report["tiles"])) == check["tiles"]
    assert check["audit_core"] == core_box and not check["tiers"]["720m"]["failures"]
    assert check["tiles"][2:] == [(1, 1, 9, 3), (1, 3, 9, 6), (2, 2, 8, 3), (2, 3, 8, 5)]
    assert check["tiers"]["720m"]["projection"]["tiles"] == check["tiles"][2:]
    narrow = refine_inland(store, (126, 255, 130, 256), "720m", terrain_720m="spline")
    assert narrow.report["split"] is None
    assert narrow.report["tiles"] == [[0, 0, 6, 2], [0, 2, 6, 3], [1, 1, 5, 2]]
    assert narrow.report["target_720m"] == [126, 255, 130, 256]
    assert not narrow.reserved
    assert len(narrow.report["tiers"]["720m"]["budgets"]["truth"]) == 3
    narrow_child = refine_inland(store, (126, 255, 130, 256), "90m", parent=narrow.revision)
    assert narrow_child.report["tiles"] == narrow.report["tiles"]
    assert len(narrow_child.report["tiers"]["90m"]["budgets"]["truth"]) == 3
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.preflight(store, middle.revision, area, core=area)
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.build_surface(store, middle.revision, crop=(123, 254, 132, 259))
    surface = InlandPair.build_surface(store, middle.revision, crop=area)
    repeat = refine_inland(store, core_box, "30m", parent=middle.revision)
    assert repeat.report["split"] == 256
    assert repeat.report["previous_pair"] == surface.revision
    for tier, count in (("720m", 2), ("90m", 4), ("30m", 6)):
        record = repeat.report["tiers"][tier]
        assert len(record["exchanges"]) == count
        assert all(len(group) == count for group in record["budgets"].values())
        assert record.get("projection", {}).get("tiles", []) == repeat.report["tiles"][count:]
        assert len(record["budgets"]) == count // 2
    unreserved = InlandPair.build_intermediate(store, outer, 256, terrain_720m="spline")
    late = refine_inland(store, core_box, "30m", parent=unreserved.revision)
    intermediate = InlandPair.open(store, late.report["previous_pair"])
    assert intermediate.report["planned_core"] == list(core_box)
    assert intermediate.report["tiles"] == late.report["tiles"] == surface.report["tiles"]
    assert intermediate.report["previous_pair"] == unreserved.revision
    np.testing.assert_array_equal(
        late.tiers["720m"].elevation_m, unreserved.tiers["720m"].elevation_m
    )
    with monkeypatch.context() as patch:
        compare = inland_review._compare

        def reject_ancestor(trace, prior, failures, limit, **kwargs):
            if len(trace.grids) == 2:
                failures.add("inherited_runoff")
            return compare(trace, prior, failures, limit, **kwargs)

        patch.setattr(inland_review, "_compare", reject_ancestor)
        with pytest.raises(InlandRejectionError) as rejected:
            refine_inland(store, core_box, "30m", parent=unreserved.revision)
        failure = rejected.value.report
        assert failure["tiers"]["90m"]["failures"] == ["ancestor_rejected"]
        folder = store.directory / "candidates" / failure["requested_candidate"]
        manifest = json.loads((folder / "manifest.json").read_bytes())
        assert manifest["tier"] == "30m" and manifest["water"] is None
        assert manifest["parent"] == failure["unverified_candidate"]
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.extend_spline(store, surface.revision, (125, 254, 131, 258))
    cores = tuple(
        InlandPair.extend_spline(store, surface.revision, (125, left, 131, left + 1), repair=True)
        for left in (255, 257)
    )
    versions = tuple(core.revision for core in cores)
    pair = InlandPair.join_separated(store, versions)
    cold = TerrainPyramid(planet)
    reverse = InlandPair.join_separated(cold, versions[::-1])
    assert reverse.revision == pair.revision
    for version in (middle, surface, *cores, reverse):
        assert version.reserved == (area, core_box)
        tiles = list(map(tuple, version.report["tiles"]))
        assert len(tiles) == len(set(tiles))
    assert len(pair.report["tiers"]["30m"]["grids"]) == 5
    np.testing.assert_array_equal(
        pair.tiers["30m"].elevation_m,
        np.concatenate([core.tiers["30m"].elevation_m.ravel() for core in cores]),
    )
    for tier, previous in (("720m", middle), ("90m", surface)):
        np.testing.assert_array_equal(
            pair.tiers[tier].elevation_m, previous.tiers[tier].elevation_m
        )
        assert pair.report["tiers"][tier]["season"] == previous.report["tiers"][tier]["season"]
    for record in pair.report["tiers"].values():
        assert not record["failures"]
        assert all(abs(tile["residual_m3s"]) < 1e-10 for tile in record["exchanges"])
        for outlet, expected in pair.report["root_season"]["monthly_m3s"].items():
            np.testing.assert_allclose(record["season"]["monthly_m3s"][outlet], expected)
    gap = cold.window(top=127, left=256, bottom=129, right=257, tier="90m", pair=pair.revision)
    assert gap["tier"] == "90m" and not gap["fallback"]
    np.testing.assert_array_equal(gap["elevation_m"], surface.tiers["90m"].elevation_m[12:20, 8:12])

    runner = CliRunner()
    command = [
        "region",
        "hydrology-join",
        tmp_path.name,
        "--revision",
        store.revision,
        "--data-dir",
        str(tmp_path.parent),
    ]
    replay = runner.invoke(cli, [*command, "--pair", versions[1], "--pair", versions[0]])
    assert replay.exit_code == 0 and replay.stdout.strip() == pair.revision, replay.output
    bridge = InlandPair.extend_spline(store, surface.revision, (125, 256, 131, 257), repair=True)
    joined = runner.invoke(cli, [*command, "--pair", pair.revision, "--pair", bridge.revision])
    assert joined.exit_code == 0, joined.output
    complete = InlandPair.open(TerrainPyramid(planet), joined.stdout.strip())
    reordered = InlandPair.join_cores(cold, (versions[1], bridge.revision, versions[0]))
    assert reordered.revision == complete.revision
    assert complete.report["fine_box"] == list(core_box)
    assert len(complete.report["protected_boxes"]) == 3
    np.testing.assert_array_equal(
        complete.tiers["30m"].elevation_m,
        np.hstack([item.tiers["30m"].elevation_m for item in (cores[0], bridge, cores[1])]),
    )
    for original in (*cores, pair, bridge):
        assert InlandPair.open(cold, original.revision).report == original.report
    with pytest.raises(ValueError, match="overlap"):
        InlandPair.join_cores(cold, (versions[0], pair.revision))
    assert runner.invoke(cli, [*command, "--pair", versions[0]]).exit_code != 0

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from dreamulator.api_routes import refinement_repo

    monkeypatch.setattr(refinement_repo, "_planet_dir", lambda *_: planet)
    app = FastAPI()
    app.include_router(refinement_repo.router)
    client = TestClient(app)
    url = "/api/worlds/example/maps/test/refinement-repo/hydrology-window"
    params = {"lat": 0, "lon": 0, "tier": "30m", "pair": pair.revision, "span_km": 10}
    assert client.get(url, params=params).status_code == 422
    coarse = client.get(url, params={**params, "allow_fallback": True})
    assert coarse.status_code == 200, coarse.text
    assert coarse.headers["X-Terrain-Tier"] == "90m"
    assert coarse.headers["X-Terrain-Fallback"] == "no_joint_fine_coverage"
    assert float(coarse.headers["X-Terrain-Spacing-M"]) == pytest.approx(
        math.radians(store.step / 4) * 6371000
    )
    assert client.get(url, params={**params, "local_preview": True}).status_code == 422
    direct = client.get(url, params={**params, "lon": -store.step / 2})
    assert direct.status_code == 200 and direct.headers["X-Terrain-Tier"] == "30m"


def test_core_groups_support_partial_edges_only_when_the_union_is_rectangular() -> None:
    from dreamulator.map.inland_pair import _assemble_cores

    west = ((1, 1, 3, 2), np.full((4, 2), 1, dtype="<f4"))
    north = ((1, 2, 2, 3), np.full((2, 2), 2, dtype="<f4"))
    south = ((2, 2, 3, 3), np.full((2, 2), 3, dtype="<f4"))
    island = ((1, 4, 2, 5), np.full((2, 2), 4, dtype="<f4"))
    with pytest.raises(ValueError, match="complete rectangle"):
        _assemble_cores([west, north], 2)
    merged, single = _assemble_cores([island, north, west, south], 2)
    assert merged[0] == (1, 1, 3, 3) and single[0] == island[0]
    np.testing.assert_array_equal(merged[1], np.hstack([west[1], np.vstack([north[1], south[1]])]))
    np.testing.assert_array_equal(single[1], island[1])


@pytest.mark.parametrize("amplitude", [0.0, 0.03125])
def test_native_intermediate_uses_its_own_candidate_without_finer_donor(
    planet: Path, monkeypatch: pytest.MonkeyPatch, amplitude: float
) -> None:
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (6000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    box = (125, 254, 131, 258)
    preview = terrain_preview.TerrainPreview(store)
    preview.add("root", "overview", box, store.truth.metres(store.truth.values[125:131, 254:258]))
    columns = np.arange(508, 516)
    heights = (columns + 0.5) / 2 - 0.5 + np.where(columns % 2, amplitude, -amplitude)
    baseline = np.tile(heights, (12, 1)).astype("<f4")
    for offset in (6, 0):
        preview.add(
            f"band-{offset}",
            "intermediate",
            (250 + offset, 508, 256 + offset, 516),
            baseline[offset : offset + 6],
            parent="root",
            inference={"amplitude": amplitude},
        )
    revision = preview.publish()
    if amplitude:
        with pytest.raises(InlandRejectionError, match="local_runoff") as rejected:
            InlandPair.adopt_intermediate(store, revision, box, 256)
        measured = rejected.value.report["tiers"]["720m"]["terrain_cost"]
        assert not (store.directory / "pairs").exists()
    else:
        direct = InlandPair.adopt_intermediate(store, revision, box, 256)
        measured = direct.report["tiers"]["720m"]["terrain_cost"]
    assert measured["baseline"] == hashlib.sha256(baseline.tobytes()).hexdigest()
    assert measured["adjustment"]["peak_m"] == 0 and measured["correction"] is None
    if amplitude:
        with pytest.raises(InlandRejectionError) as automatic:
            InlandPair.adopt_intermediate(store, revision, box, 256, repair=True)
        receipt = automatic.value.report
        folder = store.directory / "candidates" / receipt["unverified_candidate"]
        assert {path.name for path in folder.iterdir()} == {"manifest.json", "elevation_m.npy"}
        manifest = json.loads((folder / "manifest.json").read_bytes())
        assert manifest["state"] == "unverified" and manifest["water"] is None
        assert manifest["parent"] == revision and manifest["ground"] == measured["baseline"]
        np.testing.assert_array_equal(np.load(folder / "elevation_m.npy"), baseline)
        assert not (store.directory / "pairs").exists()
    else:
        auto = InlandPair.adopt_intermediate(store, revision, box, 256, repair=True)
        assert [item["stage"] for item in auto.report["attempts"]] == ["baseline"]
        np.testing.assert_array_equal(auto.tiers["720m"].elevation_m, baseline)
    delta = np.zeros_like(baseline)
    if amplitude:
        delta[:, ::2], delta[:, 1::2] = amplitude, -amplitude
    else:
        delta[4, 2:4] = [-0.03125, 0.03125]
    edited = InlandPair.adopt_intermediate(store, revision, box, 256, correction_m=delta)
    cost = edited.report["tiers"]["720m"]["terrain_cost"]
    assert cost["baseline"] == measured["baseline"] and cost["adjustment"]["peak_m"] == 0.03125
    np.testing.assert_array_equal(edited.tiers["720m"].elevation_m, baseline + delta)
    with pytest.raises(ValueError, match="Incomplete"):
        InlandPair.adopt_intermediate(store, revision, (125, 253, 131, 258), 256)
    with pytest.raises(InlandRejectionError, match="terrain_adjustment"):
        InlandPair.adopt_intermediate(store, revision, box, 256, correction_m=delta * 640)


def test_joint_pair_requires_every_ancestor_and_reopens_without_the_preview(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError
    from dreamulator.map.manager import MapManager
    from dreamulator.map.water_snapshot import query_published_site
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (6000 * pixel_areas_km2(256, 6371)[128])
    climate.runoff_mm[:, :4] = 0
    climate.runoff_mm[:, 4:] *= 1.5
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    detail = 1 / 128
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    box, crop = (125, 254, 131, 258), (126, 255, 130, 257)

    def stage(*, flat: bool) -> str:
        preview = terrain_preview.TerrainPreview(store)
        ground = store.truth.metres(store.truth.values[125:131, 254:258])
        preview.add("control", "overview", box, ground)
        for side in ("east", "west"):
            parent = "control"
            for tier in ("intermediate", "90m", "30m"):
                scale = scales[tier]
                top, left, bottom, right = crop if tier == "30m" else box
                if side == "west":
                    right = 256
                else:
                    left = 256
                bounds = (top * scale, left * scale, bottom * scale, right * scale)
                row = np.arange(bounds[1], bounds[3])
                values = row // scale if flat else (row + 0.5) / scale - 0.5
                if not flat and tier in {"90m", "30m"}:
                    values += np.where((row // (scale // 4)) % 2, detail, -detail)
                field = np.tile(values, (bounds[2] - bounds[0], 1))
                key = f"{side}-{tier}"
                preview.add(key, tier, bounds, field, parent=parent, inference={"plane": not flat})
                parent = key
        return preview.publish()

    revision = stage(flat=False)
    accepted = InlandPair.adopt(store, revision, box, 256, fine_box=crop)
    assert set(accepted.tiers) == {"720m", "90m", "30m"}
    assert accepted.preview == revision
    assert accepted.tiers["30m"].elevation_m.shape == (48, 24)
    assert not accepted.tiers["30m"].receiver.flags.writeable
    assert accepted.tiers["30m"].active_months.max() == 8
    assert InlandPair.adopt(store, revision, box, 256, fine_box=crop).revision == accepted.revision
    middle = accepted.tiers["720m"].elevation_m
    first = InlandPair.adopt_intermediate(store, revision, box, 256, middle)
    assert set(first.tiers) == {"720m"}
    assert first.report["tiers"]["720m"]["terrain_cost"]["relative_to_short"]["tier"] == "normal"
    changed = middle.copy()
    changed[4, 4:6] += [20, -20]
    with pytest.raises(InlandRejectionError, match="terrain_adjustment"):
        InlandPair.adopt_intermediate(store, revision, box, 256, changed)
    surface = accepted.tiers["90m"].elevation_m
    smooth = surface.copy()
    smooth[:, ::2] += detail
    smooth[:, 1::2] -= detail
    with pytest.raises(InlandRejectionError, match="shortwave_loss"):
        InlandPair.extend_surface(store, first.revision, smooth)
    second = InlandPair.extend_surface(store, first.revision, surface)
    assert second.report["previous_pair"] == first.revision
    assert set(second.tiers) == {"720m", "90m"}
    with pytest.raises(ValueError, match="verified 90m"):
        InlandPair.extend_spline(store, first.revision, crop)
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.extend_spline(store, second.revision, (126, 256, 130, 258))
    single_versions = set()
    siblings = []
    for left in (255, 256):
        core = (126, left, 130, left + 1)
        preflight = InlandPair.preflight(store, second.revision, core)
        assert preflight["tiles"] == [(0, 0, 6, 2), (0, 2, 6, 4), (1, left - 254, 5, left - 253)]
        for single in (
            InlandPair.extend_spline(store, second.revision, core),
            InlandPair.adopt(store, revision, box, 256, fine_box=core),
        ):
            single_versions.add(single.revision)
            if single.report.get("previous_pair") == second.revision:
                siblings.append(single.revision)
            assert single.tiers["30m"].elevation_m.shape == (48, 12)
            assert len(single.report["tiers"]["30m"]["budgets"]["truth"]) == 3
            for tier in ("720m", "90m"):
                np.testing.assert_array_equal(
                    single.tiers[tier].elevation_m, second.tiers[tier].elevation_m
                )
                np.testing.assert_array_equal(
                    single.tiers[tier].receiver, second.tiers[tier].receiver
                )
            output = tmp_path / f"core-{single.revision}.json"
            longitude = (left + 0.5) * store.step - 180
            digest = store.export_view(
                0, longitude, 12, tier="30m", pair=single.revision, output=output, publish=False
            )
            view = WaterSnapshot(output, revision=digest, parent=store.revision).registered_view()
            assert view["tiles"] == {"30m/core": single.revision}
            assert view["tier"] == "30m" and view["fallback"] is None
            outer = store.around(
                0, -longitude, 12, allow_fallback=True, tier="30m", pair=single.revision
            )
            assert outer["tier"] == "90m" and outer["fallback"] == "no_joint_fine_coverage"
    joined = InlandPair.join_adjacent(store, *siblings)
    assert InlandPair.join_adjacent(store, *reversed(siblings)).revision == joined.revision
    assert joined.report["protected_boxes"] == [[126, 255, 130, 256], [126, 256, 130, 257]]
    with pytest.raises(ValueError, match="distinct"):
        InlandPair.join_separated(store, (siblings[0], siblings[0]))
    with pytest.raises(ValueError, match="parent gap"):
        InlandPair.join_separated(store, tuple(siblings))
    cities = [
        InlandPair.extend_spline(store, second.revision, (row, 255, row + 1, 257))
        for row in (126, 129)
    ]
    versions = tuple(city.revision for city in cities)
    separate = InlandPair.join_separated(store, versions)
    assert InlandPair.join_separated(store, versions[::-1]).revision == separate.revision
    single_versions.update((*versions, separate.revision))
    packed = separate.tiers["30m"]
    np.testing.assert_array_equal(
        packed.elevation_m,
        np.concatenate([city.tiers["30m"].elevation_m.ravel() for city in cities]),
    )
    for row, city in zip((126, 129), cities, strict=True):
        latitude = 90 - (row + 0.5) * store.step
        window = store.around(latitude, 0, 12, tier="30m", pair=separate.revision)
        original = store.around(latitude, 0, 12, tier="30m", pair=city.revision)
        assert window["tier"] == "30m" and window["fallback"] is None
        for field in ("elevation_m", "receiver_pixel", "discharge_m3s", "bodies"):
            assert window[field] == original[field]
    with pytest.raises(ValueError, match="No verified 30m coverage"):
        store.around(0, 0, 12, tier="30m", pair=separate.revision)
    gap = store.around(0, 0, 12, allow_fallback=True, tier="30m", pair=separate.revision)
    assert gap["tier"] == "90m" and gap["fallback"] == "no_joint_fine_coverage"
    with pytest.raises(ValueError, match="full edge"):
        InlandPair.join_adjacent(store, siblings[0], siblings[0])
    with pytest.raises(ValueError, match="same parent"):
        InlandPair.join_adjacent(store, siblings[0], second.revision)
    baseline = InlandPair.extend_spline(store, second.revision, crop)
    direct = InlandPair.extend_spline(store, second.revision, crop, repair=True)
    assert direct.report["attempts"][0]["changed_pixels"] == 0
    np.testing.assert_array_equal(direct.tiers["30m"].receiver, baseline.tiers["30m"].receiver)
    with pytest.raises(ValueError, match="manual and automatic"):
        InlandPair.extend_spline(store, second.revision, crop, repair=True, correction_m=surface)
    assert baseline.report["previous_pair"] == second.revision
    assert baseline.report["tiers"]["30m"]["source"] == {"recipe": "native-spline-v1", "halo": 4}
    assert baseline.tiers["30m"].elevation_m.shape == (48, 24)
    correction = np.zeros_like(baseline.tiers["30m"].elevation_m)
    with pytest.raises(ValueError, match="float32 spline correction"):
        InlandPair.extend_spline(store, second.revision, crop, correction_m=correction[:1])
    with pytest.raises(ValueError, match="parent means"):
        InlandPair.extend_spline(store, second.revision, crop, correction_m=correction + 1)
    correction[8, 6:8] = [20, -20]
    with pytest.raises(InlandRejectionError, match="terrain_adjustment"):
        InlandPair.extend_spline(store, second.revision, crop, correction_m=correction)
    correction[8, 6:8] = [0.001, -0.001]
    edited = InlandPair.extend_spline(store, second.revision, crop, correction_m=correction)
    assert (
        edited.report["tiers"]["30m"]["source"]["baseline"]
        == baseline.report["tiers"]["30m"]["ground"]
    )
    assert edited.report["tiers"]["30m"]["source"]["adjustment"]["tier"] == "normal"
    np.testing.assert_array_equal(
        edited.tiers["30m"].elevation_m, baseline.tiers["30m"].elevation_m + correction
    )
    cut = store.around(0, 0, 30, tier="30m", pair=baseline.revision)
    assert cut["tier"] == "30m" and cut["fallback"] is None
    assert cut["global_width"] == 512 * 12
    assert store.around(0, 0, 30, allow_fallback=True, tier="30m")["tier"] == "truth"
    assert (
        store.around(0, 0, 700, allow_fallback=True, tier="30m", pair=baseline.revision)["tier"]
        == "truth"
    )
    middle_cut = store.window(
        top=127, left=255, bottom=129, right=257, tier="720m", pair=second.revision
    )
    assert middle_cut["tier"] == "720m"
    assert (
        store.around(0, 0, 30, allow_fallback=True, tier="720m", pair=second.revision)["tier"]
        == "truth"
    )
    with pytest.raises(ValueError, match="pinned"):
        store.around(0, 0, 30, tier="90m", pair="bad", allow_fallback=True)
    output = tmp_path / "paired.json"
    digest = store.export_view(
        0, 0, 30, allow_fallback=True, tier="30m", pair=second.revision, output=output, publish=True
    )
    fine = WaterSnapshot(output, revision=digest, parent=store.revision).registered_view()
    assert fine["tier"] == "90m" and fine["fallback"] == "no_joint_fine_coverage"
    assert fine["pair"] == second.revision
    assert fine["grid"]["step_deg"] == store.step / 4
    np.testing.assert_array_equal(fine["elevation_m"], surface[8:16, 4:12])
    assert fine["bodies"] and fine["river_sections"]
    assert all(body["kind"] == "seasonal_river" for body in fine["bodies"].values())
    west = store.window(top=127, left=255, bottom=129, right=256, tier="90m", pair=second.revision)
    east = store.window(top=127, left=256, bottom=129, right=257, tier="90m", pair=second.revision)
    exits = [item for item in east["river_sections"] if item["direction"] == "out"]
    entries = [item for item in west["river_sections"] if item["direction"] == "in"]
    assert entries and entries == [dict(item, direction="in") for item in exits]
    assert west["water"][0][-1] == east["water"][0][0]
    assert east["receiver_pixel"][0][0] == 127 * 4 * 2048 + 256 * 4 - 1
    published = published_windows(MapManager(tmp_path), "test")
    assert published[f"windows/{digest}.json"] == output.read_bytes()
    assert json.loads(published["windows/index.json"])["windows"][digest]["pair"] == second.revision
    query = {
        "lat": 0,
        "lon": 0,
        "radius_km": 40,
        "kinds": ["seasonal_river"],
        "max_spacing_m": 30000,
    }
    denied = query_published_site(output.read_bytes(), "test", digest, store.revision, query)
    assert denied["status"] == "insufficient_precision"
    query["allow_fallback"] = True
    actual = query_published_site(output.read_bytes(), "test", digest, store.revision, query)
    assert actual["status"] == "found"
    unpinned = json.loads(output.read_bytes())
    del unpinned["pair"]
    payload = json.dumps(unpinned).encode("utf-8")
    unverified = query_published_site(
        payload, "test", hashlib.sha256(payload).hexdigest(), store.revision, query
    )
    assert unverified["status"] == "corrupt"
    proof = store.review_inland(box, 256, middle, surface)
    reviews = store.directory / "reviews"
    for key, value in (("box", [124, 254, 130, 258]), ("split", 255)):
        report = json.loads((reviews / f"{proof}.json").read_bytes())
        report[key] = value
        report["tiers"]["30m"] = {"failures": ["local_runoff"]}
        report["fine_box"] = crop
        payload = json.dumps(report).encode("utf-8")
        other = hashlib.sha256(payload).hexdigest()
        (reviews / f"{other}.json").write_bytes(payload)
        with pytest.raises(ValueError, match="different footprint or split"):
            store.around(
                0, 0, 30, allow_fallback=True, tier="30m", pair=second.revision, review=other
            )
    for tier in second.tiers:
        assert (
            baseline.report["tiers"][tier]["receiver"] == second.report["tiers"][tier]["receiver"]
        )
        assert (
            baseline.report["tiers"][tier]["terrain_cost"]
            == second.report["tiers"][tier]["terrain_cost"]
        )
    with pytest.raises(ValueError, match="verified 90m"):
        InlandPair.extend_spline(store, baseline.revision, crop)
    for pair in (first, second):
        report = InlandPair.preflight(store, pair.revision, crop)
        assert report["audit_box"] == crop and report["fine_box"] is None
        assert report["previous_pair"] == pair.revision
        assert set(report["tiers"]) == set(pair.tiers)
        assert len(report["tiles"]) == 4
        for tier, record in report["tiers"].items():
            assert json.loads(json.dumps(record)) == accepted.report["tiers"][tier]
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.preflight(store, first.revision, (126, 256, 130, 256))
    with pytest.raises(ValueError, match="only parent"):
        InlandPair.preflight(store, accepted.revision, crop)
    with pytest.raises(ValueError, match="cannot publish"):
        inland_review.review_inland(store, box, 256, middle, audit_box=crop, products={})
    bad = surface.copy()
    bad[8, 8:10] += [20, -20]
    with pytest.raises(InlandRejectionError, match="terrain_adjustment"):
        InlandPair.extend_surface(store, first.revision, bad)
    assert InlandPair.open(store, first.revision).report == first.report
    rejected = stage(flat=True)
    with pytest.raises(ValueError, match="Stale preview"):
        InlandPair.adopt(store, revision, box, 256, fine_box=crop)
    with pytest.raises(ValueError, match="Rejected joint"):
        InlandPair.adopt(store, rejected, box, 256, fine_box=crop)
    directory = store.directory / "pairs" / accepted.revision
    assert {path.name for path in directory.parent.iterdir()} == {
        *single_versions,
        joined.revision,
        direct.revision,
        first.revision,
        second.revision,
        baseline.revision,
        edited.revision,
        accepted.revision,
    }
    assert InlandPair.open(store, accepted.revision).preview == revision
    assert TerrainPyramid(planet).revision == store.revision
    target = directory / "720m-active_months.npy"
    # Windows prevents truncating a file while the accepted pair has it memory-mapped.
    with target.open("r+b") as stream:
        stream.seek(-1, 2)
        damaged = stream.read(1)[0] ^ 1
        stream.seek(-1, 2)
        stream.write(bytes([damaged]))
    with pytest.raises(ValueError, match="Corrupt joint"):
        InlandPair.open(store, accepted.revision)


def test_preview_is_atomic_and_never_adopts_ground(planet: Path, tmp_path: Path) -> None:
    from dreamulator.map.manager import MapManager
    from dreamulator.map.node_runtime import node_ts_runtime
    from dreamulator.map.terrain_preview import TerrainPreview, published_preview

    if node_ts_runtime() is None:
        pytest.skip("Node >= 22.18 required for native grid registration")
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    manager = MapManager(tmp_path)
    preview = TerrainPreview(store)
    view = store.window(top=125, left=254, bottom=127, right=258, allow_fallback=True, tier="30m")
    root = np.asarray(view["elevation_m"])
    preview.add("root", "overview", (125, 254, 127, 258), root)
    scale = preview.scales["intermediate"]
    for side, left in enumerate((254, 256)):
        box = (125 * scale, left * scale, 127 * scale, (left + 2) * scale)
        tile = root[:, left - 254 : left - 252].repeat(scale, 0).repeat(scale, 1)
        preview.add(str(side), "intermediate", box, tile, parent="root", inference={"seed": 42})
    with pytest.raises(ValueError, match="Overlapping"):
        preview.add("more", "intermediate", box, tile, parent="root", inference={"seed": 42})
    assert not published_preview(manager, "test")
    revision = preview.publish()
    paths = published_preview(manager, "test")
    assert f"preview/{revision}.json" in paths
    assert not published_preview(MapManager(tmp_path, "other"), "test")
    assert not published_windows(manager, "test")
    reopened = TerrainPreview.open(store)
    assert np.array_equal(reopened.read("1"), tile)
    reopened.records["root"]["inference"] = {"new": True}
    with pytest.raises(ValueError, match="Stale"):
        reopened.publish()
    asset = paths[f"preview/{preview.records['0']['path']}"]
    payload = asset.read_bytes()
    asset.unlink()
    assert not published_preview(manager, "test")
    asset.write_bytes(payload[::-1])
    assert not published_preview(manager, "test")
    asset.write_bytes(payload)
    index = paths["preview/index.json"]
    index.write_text(json.dumps({"parent": "0" * 64, "revision": revision}), encoding="utf-8")
    assert not published_preview(manager, "test")
    assert (
        TerrainPyramid(planet).window(
            top=125, left=254, bottom=127, right=258, allow_fallback=True, tier="30m"
        )
        == view
    )
    assert view["fallback"] == "no_joint_fine_coverage"
    preview.publish()
    assert published_preview(manager, "test")
    (planet / "climate/climate_monthly.msgpack").write_bytes(b"changed")
    assert not published_preview(manager, "test")


def test_same_pixels_survive_recompression_but_not_a_changed_cell(planet: Path) -> None:
    revision = build_world_hydrology(planet)
    path = planet / "terrain/truth.tif"
    pixels = tifffile.imread(path)
    original = path.read_bytes()
    tifffile.imwrite(path, pixels, compression="deflate")
    assert path.read_bytes() != original
    for metadata in (planet / "terrain/truth.json", planet / "climate/climate_metadata.json"):
        contents = json.loads(metadata.read_bytes())
        metadata.write_text(json.dumps(contents, indent=2), encoding="utf-8", newline="\r\n")
    assert TerrainPyramid(planet).revision == build_world_hydrology(planet) == revision
    pixels[32, 256] += 1
    tifffile.imwrite(path, pixels)
    with pytest.raises(ValueError, match="pixel digest"):
        TerrainPyramid(planet)
    with pytest.raises(ValueError, match="pixel digest"):
        build_world_hydrology(planet)


def test_corrupt_root_never_becomes_a_different_window(planet: Path) -> None:
    revision = build_world_hydrology(planet)
    directory = TerrainPyramid(planet, revision).directory
    (directory / "receiver.npy").write_bytes(b"broken")
    with pytest.raises(ValueError, match="Corrupt hydrology data"):
        TerrainPyramid(planet)
