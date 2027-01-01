from __future__ import annotations

import json
import math
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator import region_jobs, region_refine_worker
from dreamulator.api_routes import region_refinement as routes
from dreamulator.build_jobs import BuildBusyError, BuildJobs, BuildSummary
from dreamulator.media import terrain_refine
from dreamulator.region_jobs import RSS_LIMIT, RegionJobs, RegionPlan, RegionWork

PREFIX = "/api/region-refinement"
PACK_SOURCE = {"kind": "pack", "pack": "test-coast"}


@pytest.fixture
def setup(tmp_path, monkeypatch):
    root = tmp_path / "packs"
    td_repo = tmp_path / "terrain-diffusion"
    python = td_repo / ".venv/bin/python"
    python.parent.mkdir(parents=True)
    python.touch()
    monkeypatch.setenv("DREAMULATOR_TD_DIR", str(td_repo))
    # Keep the automatic search away from a real checkout on the test machine and
    # from the other tests' folders in the pytest session directory.
    empty = tmp_path / "nowhere" / "deeper"
    empty.mkdir(parents=True)
    monkeypatch.setattr(terrain_refine, "_detected_td", None)
    monkeypatch.setattr(terrain_refine, "_td_search_roots", lambda: [empty])
    monkeypatch.setenv("DREAMULATOR_PACKS_DIR", str(root))
    monkeypatch.setattr(routes, "available_memory_bytes", lambda: RSS_LIMIT)
    monkeypatch.setattr("dreamulator.region_jobs.available_memory_bytes", lambda: RSS_LIMIT)
    monkeypatch.setattr(routes, "region_jobs", RegionJobs())
    pack = root / PACK_SOURCE["pack"]
    source = pack / "input"
    source.mkdir(parents=True)
    (source / "meta.json").write_text(
        json.dumps(
            {
                "span_km": 100,
                "grid": {"w": 256, "h": 256},
                "projection": "azimuthal_equidistant",
                "extent_km": {"x": 100, "y": 100},
                "refinement_inputs": {"temperature_basis": "surface"},
                "cell_pitch_km": 0.5,
            }
        ),
        encoding="utf-8",
    )
    (source / "height.meters.npy").write_bytes(b"input")
    app = FastAPI()
    app.include_router(routes.router)
    return TestClient(app), root, pack, td_repo


@pytest.mark.parametrize("name, kind", [("NVIDIA GPU", "gpu"), (None, "cpu")])
def test_local_compute_device(setup, monkeypatch, name, kind):
    client, _, _, td_repo = setup

    def probe(repo):
        assert repo == td_repo
        return name

    monkeypatch.setattr(routes, "td_compute_device", probe)
    assert client.get(f"{PREFIX}/device").json() == {
        "kind": kind,
        "name": name,
        "reason": None,
        "location": "environment",
    }


def test_device_reports_an_automatically_found_checkout(setup, monkeypatch):
    client, _, _, td_repo = setup
    monkeypatch.delenv("DREAMULATOR_TD_DIR")
    monkeypatch.setattr(terrain_refine, "_td_search_roots", lambda: [td_repo.parent])
    monkeypatch.setattr(routes, "td_compute_device", lambda repo: "NVIDIA GPU")
    assert client.get(f"{PREFIX}/device").json() == {
        "kind": "gpu",
        "name": "NVIDIA GPU",
        "reason": None,
        "location": "detected",
    }


def test_unavailable_compute_device(setup, monkeypatch):
    client, _, _, _ = setup

    def timeout(_repo):
        raise subprocess.TimeoutExpired("td-device", 15)

    monkeypatch.setattr(routes, "td_compute_device", timeout)
    assert client.get(f"{PREFIX}/device").json() == {
        "kind": "unavailable",
        "name": None,
        "reason": "device_probe_failed",
        "location": None,
    }
    monkeypatch.delenv("DREAMULATOR_TD_DIR")
    assert client.get(f"{PREFIX}/device").json() == {
        "kind": "unavailable",
        "name": None,
        "reason": "td_dir_missing",
        "location": None,
    }


def test_windows_td_venv_layout_is_supported(tmp_path, monkeypatch):
    td_repo = tmp_path / "td-win"
    python = td_repo / ".venv/Scripts/python.exe"
    python.parent.mkdir(parents=True)
    python.touch()
    monkeypatch.setenv("DREAMULATOR_TD_DIR", str(td_repo))
    monkeypatch.setattr(
        routes,
        "td_compute_device",
        lambda repo: "NVIDIA GeForce RTX 3060" if repo == td_repo else None,
    )
    app = FastAPI()
    app.include_router(routes.router)
    client = TestClient(app)
    assert client.get(f"{PREFIX}/device").json() == {
        "kind": "gpu",
        "name": "NVIDIA GeForce RTX 3060",
        "reason": None,
        "location": "environment",
    }


def test_pack_preflight(setup, monkeypatch):
    client, _, pack, _ = setup
    response = client.post(f"{PREFIX}/plan", json=PACK_SOURCE)
    assert response.json() == {
        "joint": None,
        "span_km": 100,
        "span_km_y": None,
        "input_px": 256,
        "output_px": 512,
        "output_px_y": None,
        "native_scale_km": 0.5,
        "mode": "redraw",
        "native_resolution_km": None,
        "preserve_wavelength_km": None,
        "river_threshold": None,
        "seed": 42,
        "residual_gain": 1.0,
        "tier": None,
        "center_lat": None,
        "center_lon": None,
    }
    meta_file = pack / "input/meta.json"
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    meta.update(span_km=551, extent_km={"x": 551, "y": 551})
    meta_file.write_text(json.dumps(meta), encoding="utf-8")
    assert client.post(f"{PREFIX}/jobs", json=PACK_SOURCE).status_code == 422
    meta.update(span_km=100, extent_km={"x": 100, "y": 100}, grid={"w": 2048, "h": 2048})
    meta_file.write_text(json.dumps(meta), encoding="utf-8")
    assert client.post(f"{PREFIX}/jobs", json=PACK_SOURCE).status_code == 422
    meta.update(grid={"w": 256, "h": 256})
    meta_file.write_text(json.dumps(meta), encoding="utf-8")
    monkeypatch.setattr(routes, "available_memory_bytes", lambda: RSS_LIMIT - 1)
    # A plan only describes the run; the memory is checked when a job starts.
    assert client.post(f"{PREFIX}/plan", json=PACK_SOURCE).status_code == 200
    assert client.post(f"{PREFIX}/jobs", json=PACK_SOURCE).status_code == 503
    monkeypatch.delenv("DREAMULATOR_TD_DIR")
    assert "DREAMULATOR_TD_DIR" in client.post(f"{PREFIX}/plan", json=PACK_SOURCE).json()["detail"]


def test_preflight_blend_requires_spacing_larger_than_output_pixel(setup):
    client, _, _, _ = setup
    source = {**PACK_SOURCE, "mode": "blend"}
    for spacing in (0, 0.19, "inf"):
        response = client.post(f"{PREFIX}/plan", json={**source, "native_resolution_km": spacing})
        assert response.status_code == 422
    response = client.post(f"{PREFIX}/plan", json={**source, "native_resolution_km": 0.36})
    assert response.status_code == 200
    assert response.json()["mode"] == "blend"
    assert response.json()["native_resolution_km"] == 0.36


def test_preflight_blend_defaults_to_recorded_input_spacing(setup):
    client, _, pack, _ = setup
    source = {**PACK_SOURCE, "mode": "blend"}
    assert client.post(f"{PREFIX}/plan", json=source).json()["native_resolution_km"] == 0.5
    path = pack / "input/meta.json"
    meta = json.loads(path.read_text(encoding="utf-8"))
    meta["source"] = {"px_km": 9.77}
    path.write_text(json.dumps(meta), encoding="utf-8")
    plan = client.post(f"{PREFIX}/plan", json=source).json()
    assert plan["native_scale_km"] == plan["native_resolution_km"] == 9.77


def test_preflight_applies_only_valid_settings(setup):
    client, _, _, _ = setup
    blend = {**PACK_SOURCE, "mode": "blend", "native_resolution_km": 0.36}
    for source in (
        {**blend, "preserve_wavelength_km": 0.7},
        {**PACK_SOURCE, "preserve_wavelength_km": 1.6},
        {**PACK_SOURCE, "river_threshold": 0},
        {**PACK_SOURCE, "river_threshold": 1.5},
        {**PACK_SOURCE, "river_threshold": 2**31},
        {**blend, "river_threshold": 9000},
        # The seed and the residual gain take the ranges of the browser pipeline.
        {**PACK_SOURCE, "seed": -1},
        {**PACK_SOURCE, "seed": 2**31},
        {**PACK_SOURCE, "seed": 7.5},
        {**PACK_SOURCE, "residual_gain": 0.5},
        {**PACK_SOURCE, "residual_gain": 3.5},
        {**blend, "residual_gain": 2},
    ):
        assert client.post(f"{PREFIX}/plan", json=source).status_code == 422
    response = client.post(f"{PREFIX}/plan", json={**blend, "preserve_wavelength_km": 1.6})
    assert response.status_code == 200
    assert response.json()["preserve_wavelength_km"] == 1.6
    assert response.json()["river_threshold"] is None
    response = client.post(
        f"{PREFIX}/plan", json={**PACK_SOURCE, "seed": 2**31 - 1, "residual_gain": 2}
    )
    assert response.status_code == 200
    assert (response.json()["seed"], response.json()["residual_gain"]) == (2**31 - 1, 2)


def test_job_carries_the_seed_and_the_residual_gain_to_the_worker(setup, monkeypatch):
    client, _, pack, _ = setup
    seen = {}

    def popen(args, **_kwargs):
        # The worker is started with a request file; it reads the settings from there.
        seen["request"] = json.loads(Path(args[-1]).read_text(encoding="utf-8"))
        return SimpleNamespace(
            wait=lambda: 0, terminate=lambda: None, kill=lambda: None, poll=lambda: 0
        )

    monkeypatch.setattr(region_jobs.subprocess, "Popen", popen)
    response = client.post(f"{PREFIX}/jobs", json={**PACK_SOURCE, "seed": 7, "residual_gain": 2})
    assert response.status_code == 202
    assert (response.json()["plan"]["seed"], response.json()["plan"]["residual_gain"]) == (7, 2)
    assert seen["request"]["seed"] == 7
    assert seen["request"]["residual_gain"] == 2
    assert seen["request"]["pack"] == str(pack)


def test_worker_passes_the_seed_and_the_residual_gain_to_the_refinement(tmp_path, monkeypatch):
    # The worker copies the input beside its request file and refines that copy.
    source = tmp_path / "source"
    (source / "input").mkdir(parents=True)
    (source / "input/meta.json").write_text("{}", encoding="utf-8")
    staging = tmp_path / "staging"
    staging.mkdir()
    request = staging / "request.json"
    request.write_text(
        json.dumps(
            {
                "td": None,
                "mode": "redraw",
                "native_resolution_km": None,
                "preserve_wavelength_km": None,
                "river_threshold": 9000,
                "seed": 7,
                "residual_gain": 2,
                "pack": str(source),
                "export_args": [],
                "limit": RSS_LIMIT,
            }
        ),
        encoding="utf-8",
    )
    seen = {}
    limits = []

    def refine(output, td, **kwargs):
        seen["output"], seen["td"] = output, td
        seen.update(kwargs)
        (output / "refined-out").mkdir()
        (output / "refined-out/height.meters.npy").write_bytes(b"result")

    # The cap is recorded, not applied: on the test process it would leave it unable to allocate.
    monkeypatch.setattr(region_refine_worker, "limit_memory", limits.append)
    monkeypatch.setattr(terrain_refine, "refine_region_pack", refine)
    region_refine_worker.main(request)
    assert limits == [RSS_LIMIT]
    assert seen["output"] == staging / "pack"
    assert seen["td"] is None
    assert seen["river_threshold"] == 9000
    assert seen["seed"] == 7
    assert seen["residual_gain"] == 2


def test_hydrology_job_does_not_require_td(setup, monkeypatch):
    client, _, _, _ = setup
    monkeypatch.delenv("DREAMULATOR_TD_DIR")

    def run_worker(_jobs, job, work, staging, _cancelled):
        assert job.plan.mode == "hydrology"
        assert job.plan.river_threshold == 9000
        assert work.td is None
        output = staging / "pack/refined-out"
        output.mkdir(parents=True)
        (output / "height.meters.npy").write_bytes(b"result")

    monkeypatch.setattr(RegionJobs, "_run_worker", run_worker)
    response = client.post(
        f"{PREFIX}/jobs", json={**PACK_SOURCE, "mode": "hydrology", "river_threshold": 9000}
    )
    assert response.status_code == 202
    job = client.get(f"{PREFIX}/jobs/{response.json()['id']}").json()
    assert job["state"] == "succeeded"
    assert job["plan"]["mode"] == "hydrology"


def test_world_requires_monthly_climate(setup, tmp_path, monkeypatch):
    client, _, _, _ = setup
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path))
    world = tmp_path / "test-world"
    world.mkdir()
    (world / "world.yaml").write_text("name: test-world\n", encoding="utf-8")
    maps = world / "maps" / "planet_gaia"
    maps.mkdir(parents=True)
    (maps / "cvt_mesh.json").touch()
    monkeypatch.setattr(routes.MapManager, "get_map_metadata", lambda *_: SimpleNamespace())
    response = client.post(
        f"{PREFIX}/plan",
        json={
            "kind": "world",
            "world": "test-world",
            "planet": "planet_gaia",
            "lat": 45,
            "lon": -123,
            "span_km": 550,
        },
    )
    assert response.status_code == 422
    assert "monthly climate" in response.json()["detail"]


def test_world_plan_takes_its_source_scale_from_the_truth_raster(setup, tmp_path, monkeypatch):
    """A selection is cut from the truth raster, so its scale is the raster's and not the mesh's."""
    client, _, _, _ = setup
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path))
    world = tmp_path / "test-truth"
    maps = world / "maps" / "planet_gaia"
    (maps / "climate").mkdir(parents=True)
    (world / "world.yaml").write_text("name: test-truth\n", encoding="utf-8")
    (maps / "cvt_mesh.json").touch()
    (maps / "climate" / "climate_monthly.msgpack").touch()
    monkeypatch.setattr(
        routes.MapManager, "get_map_metadata", lambda *_: SimpleNamespace(voronoi_num_cells=200_000)
    )
    monkeypatch.setattr(routes, "read_radius_km", lambda *_: 6816.97)
    request = {
        "kind": "world",
        "world": "test-truth",
        "planet": "planet_gaia",
        "lat": 45,
        "lon": -123,
        "span_km": 200,
    }
    # Without a truth raster the scale falls back to the pitch of the model mesh.
    mesh_pitch = round(6816.97 * math.sqrt(4 * math.pi / 200_000), 2)
    assert client.post(f"{PREFIX}/plan", json=request).json()["native_scale_km"] == mesh_pitch
    terrain = maps / "terrain"
    terrain.mkdir()
    (terrain / "truth.json").write_text(
        json.dumps({"width": 8192, "height": 4096}), encoding="utf-8"
    )
    # With one, it is the raster's row spacing, as `region pack` records it.
    scale = client.post(f"{PREFIX}/plan", json=request).json()["native_scale_km"]
    assert scale == pytest.approx(math.pi * 6816.97 / 4096)


def test_branch_plan_reuses_root_truth_raster(setup, tmp_path, monkeypatch):
    """A climate branch inherits root terrain truth instead of failing as unbuilt."""
    client, _, _, _ = setup
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path))
    world = tmp_path / "test-branch-truth"
    root_maps = world / "maps" / "planet_gaia"
    branch = world / "branches" / "climate-dev"
    branch_maps = branch / "maps" / "planet_gaia"
    (root_maps / "terrain").mkdir(parents=True)
    (root_maps / "climate").mkdir(parents=True)
    (branch_maps / "climate").mkdir(parents=True)
    (world / "world.yaml").write_text("name: test-branch-truth\n", encoding="utf-8")
    (branch / "branch.yaml").write_text(
        "name: climate-dev\nfork_layer: climate\n", encoding="utf-8"
    )
    (root_maps / "cvt_mesh.json").touch()
    (root_maps / "climate" / "climate_monthly.msgpack").touch()
    (branch_maps / "cvt_mesh.json").touch()
    (branch_maps / "climate" / "climate_monthly.msgpack").touch()
    (root_maps / "terrain" / "truth.json").write_text(
        json.dumps({"width": 8192, "height": 4096}), encoding="utf-8"
    )
    monkeypatch.setattr(
        routes.MapManager, "get_map_metadata", lambda *_: SimpleNamespace(voronoi_num_cells=200_000)
    )
    monkeypatch.setattr(routes, "read_radius_km", lambda *_: 6816.97)
    response = client.post(
        f"{PREFIX}/plan",
        json={
            "kind": "world",
            "world": "test-branch-truth",
            "planet": "planet_gaia",
            "branch": "climate-dev",
            "lat": 45,
            "lon": -123,
            "span_km": 200,
            "tier": "90m",
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["native_scale_km"] == pytest.approx(math.pi * 6816.97 / 4096)


def _rect_world(tmp_path, monkeypatch):
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path))
    world = tmp_path / "test-rect"
    maps = world / "maps" / "planet_gaia"
    (maps / "climate").mkdir(parents=True)
    (world / "world.yaml").write_text("name: test-rect\n", encoding="utf-8")
    (maps / "cvt_mesh.json").touch()
    (maps / "climate" / "climate_monthly.msgpack").touch()
    terrain = maps / "terrain"
    terrain.mkdir()
    (terrain / "truth.json").write_text(
        json.dumps({"width": 8192, "height": 4096}), encoding="utf-8"
    )
    monkeypatch.setattr(
        routes.MapManager, "get_map_metadata", lambda *_: SimpleNamespace(voronoi_num_cells=200_000)
    )
    monkeypatch.setattr(routes, "read_radius_km", lambda *_: 6816.97)
    return {
        "kind": "world",
        "world": "test-rect",
        "planet": "planet_gaia",
        "lat": 45,
        "lon": -123,
        "span_km": 200,
        "span_km_y": 120,
    }


def test_world_rectangular_without_tier_is_rejected(setup, tmp_path, monkeypatch):
    client, _, _, _ = setup
    request = _rect_world(tmp_path, monkeypatch)
    response = client.post(f"{PREFIX}/plan", json=request)
    assert response.status_code == 422
    assert "choose an output tier" in response.json()["detail"]


def test_world_rectangular_repo_plan_has_dual_output(setup, tmp_path, monkeypatch):
    client, _, _, _ = setup
    request = {**_rect_world(tmp_path, monkeypatch), "tier": "90m"}
    response = client.post(f"{PREFIX}/plan", json=request)
    assert response.status_code == 200, response.text
    plan = response.json()
    assert plan["span_km_y"] == 120
    assert plan["output_px_y"] < plan["output_px"]
    assert plan["output_px_y"] > 0


def test_starting_during_another_job_names_the_busy_slot(setup, monkeypatch):
    client, root, _, td_repo = setup
    job = routes.region_jobs.reserve(
        RegionPlan(span_km=100, input_px=256, output_px=512, native_scale_km=None)
    )
    try:
        # The running job holds much of the memory. A preview still answers, and
        # a second start is refused for the slot and not for a lack of memory.
        monkeypatch.setattr(routes, "available_memory_bytes", lambda: RSS_LIMIT - 1)
        assert client.post(f"{PREFIX}/plan", json=PACK_SOURCE).status_code == 200
        response = client.post(f"{PREFIX}/jobs", json=PACK_SOURCE)
        assert response.status_code == 409
        assert "already active" in response.json()["detail"]
    finally:
        routes.region_jobs.get(job.id, cancel=True)
        routes.region_jobs.execute(job.id, RegionWork(root, td_repo))


@pytest.mark.parametrize("state", ["succeeded", "cancelled", "failed"])
def test_job_publication_is_atomic(setup, monkeypatch, state):
    client, root, pack, _ = setup

    def run_worker(self, job, work, staging, cancelled):
        assert work.pack == pack
        output = staging / "pack/refined-out"
        output.mkdir(parents=True)
        (output / "height.meters.npy").write_bytes(b"result")
        if state == "cancelled":
            self.get(job.id, cancel=True)
            assert cancelled.is_set()
        if state == "failed":
            raise RuntimeError("Test worker failed")

    monkeypatch.setattr(RegionJobs, "_run_worker", run_worker)
    response = client.post(f"{PREFIX}/jobs", json=PACK_SOURCE)
    assert response.status_code == 202
    key = response.json()["id"]
    job = client.get(f"{PREFIX}/jobs/{key}").json()
    assert job["state"] == state
    assert list(root.glob(".refinement-*")) == []
    assert (pack / "input/height.meters.npy").read_bytes() == b"input"
    results = list(root.glob("web-region-*"))
    if state == "succeeded":
        assert results == [root / job["result_pack"]]
        assert (results[0] / "refined-out/height.meters.npy").read_bytes() == b"result"
    else:
        assert results == []
        assert job["result_pack"] is None
        assert job["error"] == ("Test worker failed" if state == "failed" else None)


def test_region_and_world_build_share_compute_slot(setup):
    client, root, _, td_repo = setup
    builds = BuildJobs()
    build = builds.reserve(root, branch=None, engine=None, force=False)
    try:
        assert client.post(f"{PREFIX}/jobs", json=PACK_SOURCE).status_code == 409
    finally:
        builds.execute(build.id, lambda _: BuildSummary(status="success"))

    plan = RegionPlan(span_km=100, input_px=256, output_px=512, native_scale_km=None)
    job = routes.region_jobs.reserve(plan)
    try:
        with pytest.raises(BuildBusyError):
            builds.reserve(root, branch=None, engine=None, force=False)
        assert client.post(f"{PREFIX}/jobs/{job.id}/cancel").status_code == 200
    finally:
        routes.region_jobs.get(job.id, cancel=True)
        routes.region_jobs.execute(job.id, RegionWork(root, td_repo))
    assert client.get(f"{PREFIX}/jobs/{job.id}").json()["state"] == "cancelled"


def test_joint_write_rejected_before_job_or_raster_load(setup, tmp_path, monkeypatch):
    from dreamulator.build_origin import ORIGIN

    client, *_ = setup
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path))
    world = tmp_path / "protected"
    planet = world / "maps/gaia"
    planet.mkdir(parents=True)
    (world / "world.yaml").write_text("name: protected", encoding="utf-8")
    path = world / "layers/geological/derived" / ORIGIN
    path.parent.mkdir(parents=True)
    path.write_bytes(b"damaged")
    response = client.post(
        f"{PREFIX}/jobs",
        json={
            "kind": "joint",
            "world": "protected",
            "planet": "gaia",
            "root": "a" * 64,
            "lat": 3,
            "lon": 10,
            "span_km": 90,
            "span_km_y": 90,
            "tier": "90m",
            "water_mode": "simple",
        },
    )
    assert response.status_code == 409, response.text
    assert "protected" in response.text
    assert not list(planet.iterdir())
