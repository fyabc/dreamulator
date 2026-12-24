"""Replay terrain from an owned, fixed tectonic realization."""

from __future__ import annotations

import pickle
from copy import deepcopy
from dataclasses import replace

import numpy as np
import pytest

from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_pipeline import run_terrain_pipeline
from dreamulator.map.terrain_source_export import TerrainSourceTrace, load_terrain_source_fields


@pytest.fixture(scope="module")
def fixed_tectonics():
    cfg = TerrainPipelineConfig(num_nodes=128, num_plates=6, lloyd_iterations=1)
    state = run_terrain_pipeline(cfg, stages=["mesh", "plates", "boundaries"])
    return cfg, state


def test_fixed_state_replays_and_terrain_edits_preserve_source(fixed_tectonics, monkeypatch):
    cfg, state = fixed_tectonics
    before = pickle.dumps(state)

    def forbidden(*args, **kwargs):
        pytest.fail("Fixed tectonics must not be regenerated")

    monkeypatch.setattr("dreamulator.map.terrain_pipeline.generate_cvt_mesh", forbidden)
    monkeypatch.setattr("dreamulator.map.terrain_pipeline.generate_plate_state", forbidden)
    monkeypatch.setattr("dreamulator.map.terrain_pipeline.detect_boundaries", forbidden)
    a = run_terrain_pipeline(cfg, stages=["terrain"], tectonic_state=state)
    b = run_terrain_pipeline(cfg, stages=["terrain"], tectonic_state=state)
    edited = run_terrain_pipeline(
        replace(cfg, noise_amplitude_land_m=2 * cfg.noise_amplitude_land_m),
        stages=["terrain"],
        tectonic_state=state,
    )
    np.testing.assert_array_equal(
        [c.elevation for c in a.mesh.cells], [c.elevation for c in b.mesh.cells]
    )
    assert a.stages_completed == ["terrain"]
    assert any(
        x.elevation != y.elevation for x, y in zip(a.mesh.cells, edited.mesh.cells, strict=True)
    )
    assert [c.plate_id for c in a.mesh.cells] == [c.plate_id for c in edited.mesh.cells]
    assert before == pickle.dumps(state)


@pytest.mark.parametrize("algorithm", ["cortial2019_asymmetric", "cortial2019_gaussian"])
def test_explicit_terrane_survives_legacy_crust_cleanup(fixed_tectonics, algorithm):
    config, source = fixed_tectonics
    config = replace(config, terrain_algorithm=algorithm)
    state = deepcopy(source)
    for cell in state.mesh.cells:
        cell.crust_type = "oceanic"
    state.mesh.cells[0].crust_type = "continental"
    inferred = run_terrain_pipeline(config, stages=["terrain"], tectonic_state=state)
    assert inferred.mesh.cells[0].crust_type == "oceanic"
    ids = np.full(config.num_nodes, "", dtype="U16")
    ids[0] = "fragment-A"
    state.terrane_id = ids
    trace = {} if algorithm == "cortial2019_asymmetric" else None
    result = run_terrain_pipeline(
        config, stages=["terrain"], tectonic_state=state, source_fields=trace
    )
    assert result.mesh.cells[0].crust_type == "continental"
    assert state.mesh.cells[0].crust_type == "continental"
    if trace is not None:
        np.testing.assert_array_equal(trace["terrane_id"], ids)
        np.testing.assert_array_equal(trace["land_crust_mask"], ids != "")
        np.testing.assert_array_equal(trace["shelf_continental_crust_mask"], ids != "")
        assert not trace["terrane_id"].flags.writeable


def test_terrane_ids_reject_incomplete_or_inconsistent_ownership(fixed_tectonics):
    config, source = fixed_tectonics
    valid = np.array(
        ["block" if cell.crust_type == "continental" else "" for cell in source.mesh.cells]
    )
    wrong = valid.copy()
    wrong[0] = "" if valid[0] else "block"
    for invalid in (valid[:-1], valid[:, None], valid != "", wrong, np.full(len(valid), " ")):
        with pytest.raises(ValueError, match="terrane_id"):
            run_terrain_pipeline(
                config, stages=["terrain"], tectonic_state=replace(source, terrane_id=invalid)
            )


def test_terrane_provenance_preserves_surface_and_distinguishes_origins(fixed_tectonics, tmp_path):
    config, source = fixed_tectonics
    config = replace(config, export_width=64, export_height=32)
    land = np.array([cell.crust_type == "continental" for cell in source.mesh.cells])
    first, second, third = np.flatnonzero(land)[:3]
    origin = np.zeros_like(land)
    origin[[first, second]] = True
    reworked = np.zeros_like(land)
    reworked[[second, third]] = True
    ids = np.where(origin, "core", np.where(land, "rim", ""))
    legacy = replace(source, terrane_id=ids)
    state = replace(legacy, terrane_core_origin_mask=origin, terrane_reworked_mask=reworked)
    before = pickle.dumps(state)
    stages = ["terrain", "export"]
    baseline = run_terrain_pipeline(config, stages=stages, tectonic_state=legacy, source_fields={})
    plain = run_terrain_pipeline(config, stages=stages, tectonic_state=state)
    trace = TerrainSourceTrace()
    result = run_terrain_pipeline(
        config, tmp_path, stages=stages, tectonic_state=state, source_fields=trace
    )
    assert pickle.dumps(state) == before
    for candidate in (plain, result):
        np.testing.assert_array_equal(candidate.elevation_grid, baseline.elevation_grid)
        np.testing.assert_array_equal(
            [cell.elevation for cell in candidate.mesh.cells],
            [cell.elevation for cell in baseline.mesh.cells],
        )
    path = tmp_path / "geology" / "terrain_sources.npz"
    fields, meta = load_terrain_source_fields(path)
    for key in ("terrane_core_origin_mask", "terrane_reworked_mask"):
        assert meta["fields"][key]["units"] == "boolean"
        assert meta["fields"][key]["basis"]
        assert not trace[key].flags.writeable and not fields[key].flags.writeable
        assert not np.shares_memory(trace[key], getattr(result, key))
        np.testing.assert_array_equal(fields[key], getattr(state, key))
        np.testing.assert_array_equal(fields[key], trace[key])
    np.testing.assert_array_equal(
        fields["craton_core_mask"], baseline.continent_framework.craton_code
    )
    assert not np.array_equal(origin, fields["craton_core_mask"])
    changed = replace(state, terrane_reworked_mask=np.zeros_like(land))
    run_terrain_pipeline(config, tmp_path, stages=stages, tectonic_state=changed, source_fields={})
    with pytest.raises(ValueError, match="fingerprint"):
        load_terrain_source_fields(
            path, expected_terrain_fingerprint=meta["source"]["terrain_fingerprint"]
        )


def test_invalid_terrane_provenance_is_rejected_without_source_capture(fixed_tectonics):
    config, source = fixed_tectonics
    land = np.array([cell.crust_type == "continental" for cell in source.mesh.cells])
    ids = np.where(land, "one", "")
    partial = land.copy()
    partial[np.argmax(land)] = False
    for names, origin, reworked in (
        (None, land, land),
        (ids, None, land),
        (ids, land, None),
        (ids, land[:-1], land),
        (ids, land, land[:, None]),
        (ids, land.astype(int), land),
        (ids, land, land.astype(float)),
        (ids, land, ~land),
        (ids, ~land, land),
        (ids, partial, land),
    ):
        state = replace(
            source,
            terrane_id=names,
            terrane_core_origin_mask=origin,
            terrane_reworked_mask=reworked,
        )
        with pytest.raises(ValueError, match="[Tt]errane"):
            run_terrain_pipeline(config, stages=["terrain"], tectonic_state=state)
