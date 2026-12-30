"""Source-stage capture preserves synthesis and exports its actual references."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

import numpy as np
import pytest

from dreamulator.map.island_source import VolcanicCone, catalogue_geometry
from dreamulator.map.orogen_contract import OrogenContract
from dreamulator.map.orogen_profile import orogen_relief
from dreamulator.map.terrain_cache import CacheConfig
from dreamulator.map.terrain_pipeline import run_terrain_pipeline
from dreamulator.map.terrain_source_export import (
    TerrainSourceTrace,
    capture_source_field,
    load_terrain_source_fields,
    save_terrain_source_fields,
)
from tests.legacy_cvt import LegacyGridConfig as TerrainPipelineConfig
from tests.legacy_cvt import generate_cvt_mesh

if TYPE_CHECKING:
    from pathlib import Path


def test_zero_shortening_has_empty_typed_profile_tables(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DREAMULATOR_MESH_CACHE", "")
    config = TerrainPipelineConfig(num_nodes=100, lloyd_iterations=1)
    mesh = generate_cvt_mesh(config)
    contract = OrogenContract(segments=[], escape={}, retained_km={0: 0.0}, warnings=[])
    tables = TerrainSourceTrace().tables
    relief, caps = orogen_relief(mesh, contract, config.radius_km, 9.81, 0.0, trace=tables)
    assert not np.any(relief) and np.isposinf(caps).all()
    assert tables["smoothing_pairs"].shape == (0, 2)
    for name in ("contact_cell_id", "segment_id", "retained_km", "smoothed_km", "profiles"):
        assert tables[name].shape == (0,)
    assert tables["profiles"]["before_root_m"].dtype == np.float64
    assert tables["profiles"]["source_cell_id"].dtype == np.int32


def test_sparse_trace_restores_plate_and_contact_history_without_changing_terrain(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DREAMULATOR_MESH_CACHE", "")
    config = TerrainPipelineConfig(
        num_nodes=2000,
        num_plates=8,
        lloyd_iterations=1,
        seed=7,
        crust_thickness_field_enabled=True,
        tectonic_duration_my=30,
        crust_rift_margins=True,
        tectonic_thickness_field_enabled=True,
    )
    stages = ["mesh", "plates", "tectonics", "boundaries", "terrain", "ice"]
    cache = CacheConfig(enabled=True)
    plain = run_terrain_pipeline(config, tmp_path, stages=stages, cache=cache)
    cold = TerrainSourceTrace()
    warm = TerrainSourceTrace()
    for trace in (cold, warm):
        result = run_terrain_pipeline(
            config, tmp_path, stages=stages, cache=cache, source_fields=trace
        )
        np.testing.assert_array_equal(
            trace["provisional_m"], [cell.elevation for cell in plain.mesh.cells]
        )
        np.testing.assert_array_equal(
            trace["provisional_m"], [cell.elevation for cell in result.mesh.cells]
        )
        np.testing.assert_array_equal(
            trace["plates.threshold_mask"], trace["plates.threshold_margin_score"] >= 0
        )
        np.testing.assert_array_equal(
            trace["plates.after_rift_mask"], trace["boundaries.continental_mask"]
        )
        edges = trace.tables["boundaries.edges"]
        contacts = np.flatnonzero(trace["boundaries.contact_type"] != "")
        np.testing.assert_array_equal(contacts, np.unique(edges))
        np.testing.assert_array_equal(trace["boundaries.origin_cell_id"][contacts], contacts)
        assert np.all(edges[:, 0] < edges[:, 1])
        assert not any(key.startswith("orogen.segment.") for key in trace)
        rows = trace.tables["profiles"]
        assert len(rows) > 0
        for values, name in (
            (rows["before_root_m"], "orogen_before_root_m"),
            (trace.tables["profile_after_root_m"], "active_orogen_m"),
        ):
            envelope = np.zeros(result.mesh.num_cells)
            np.maximum.at(envelope, rows["cell_id"], values)
            np.testing.assert_array_equal(envelope, trace[name])
        parents, neighbours = trace.tables["smoothing_pairs"].T
        retained = np.full(result.mesh.num_cells, np.nan)
        retained[trace.tables["contact_cell_id"]] = trace.tables["retained_km"]
        means = [
            retained[neighbours[parents == cell]].mean() for cell in trace.tables["contact_cell_id"]
        ]
        np.testing.assert_array_equal(means, trace.tables["smoothed_km"])
    for original, restored in ((cold, warm), (cold.tables, warm.tables)):
        assert original.keys() == restored.keys()
        for key, values in original.items():
            assert values.tobytes() == restored[key].tobytes(), key


def test_capture_replays_cached_inputs_and_preserves_surface_and_source_envelope(
    tmp_path: Path,
) -> None:
    cfg = TerrainPipelineConfig(
        num_nodes=2000,
        num_plates=8,
        lloyd_iterations=1,
        tectonic_duration_my=30,
        seed=7,
        export_width=64,
        export_height=32,
    )
    stages = ["mesh", "plates", "tectonics", "boundaries", "terrain", "export"]
    cache = CacheConfig(enabled=True)
    original = run_terrain_pipeline(cfg, tmp_path, stages=stages, cache=cache)
    fields: dict[str, np.ndarray] = {}
    captured = run_terrain_pipeline(cfg, tmp_path, stages=stages, cache=cache, source_fields=fields)
    np.testing.assert_array_equal(
        [c.elevation for c in original.mesh.cells],
        [c.elevation for c in captured.mesh.cells],
    )
    components = [v for k, v in fields.items() if k.startswith("orogen.segment.")]
    assert components
    np.testing.assert_array_equal(np.maximum.reduce(components), fields["active_orogen_m"])
    np.testing.assert_array_equal(
        np.maximum(fields["active_orogen_m"], fields["paleo_orogen_m"]),
        fields["combined_orogen_m"],
    )
    assert all(not a.flags.writeable for a in fields.values())
    restored, meta = load_terrain_source_fields(tmp_path / "geology" / "terrain_sources.npz")
    assert meta["cell_count"] == captured.mesh.num_cells
    assert meta["source"]["polarity_stage"] == "terrain-crust"
    assert meta["fields"]["cell_area_km2"]["units"] == "km²"
    np.testing.assert_array_equal(
        fields["cell_area_km2"], [cell.area_km2 for cell in captured.mesh.cells]
    )
    assert np.sum(fields["cell_area_km2"]) == pytest.approx(4 * np.pi * cfg.radius_km**2)
    assert meta["fields"]["coastal_lowland_target_m"]["units"] == "m"
    assert meta["fields"]["volcano_cell_mean_m"]["units"] == "m"
    assert meta["fields"]["arc_platform_m"]["units"] == "m"
    assert meta["fields"]["shelf_coast_width_m"]["units"] == "m"
    assert meta["fields"]["shelf_coast_drowned_width_m"]["units"] == "m"
    assert meta["fields"]["shelf_coast_type_width_m"]["units"] == "m"
    assert meta["fields"]["shelf_coast_type_active_mask"]["units"] == "boolean"
    assert meta["fields"]["shelf_continental_crust_mask"]["units"] == "boolean"
    assert "earlier tectonic labels" in meta["fields"]["shelf_continental_crust_mask"]["basis"]
    np.testing.assert_array_equal(
        fields["shelf_continental_crust_mask"],
        [cell.crust_type == "continental" for cell in captured.mesh.cells],
    )
    assert "global means" in meta["fields"]["shelf_coast_type_width_m"]["basis"]
    reachable = fields["shelf_coast_cell_id"] >= 0
    mean_m = cfg.shelf_width_km * 1000.0
    expected_type_m = np.where(
        fields["shelf_coast_type_active_mask"][reachable], 0.45 * mean_m, mean_m
    )
    np.testing.assert_allclose(fields["shelf_coast_type_width_m"][reachable], expected_type_m)
    # Cube receivers inherit the island-limited apron, with a bounded extension
    # for connected drowned crust. The geometric reach is a separate diagnostic.
    source = fields["shelf_coast_cell_id"][reachable].astype(int)
    width = fields["shelf_coast_width_m"]
    assert np.all(width[source] > 0)
    assert np.all(width[reachable] >= 0)
    assert np.all(width[reachable] <= width[source] + 1000 * cfg.tectonic_margin_width_km + 1e-6)
    assert np.all(fields["shelf_coast_drowned_width_m"][reachable] >= 0)
    assert meta["fields"]["shelf_noise_fraction"]["units"] == "dimensionless"
    assert meta["fields"]["shelf_coast_cell_id"]["units"] == "source cell index; -1 is unavailable"
    np.testing.assert_array_equal(fields["after_shelf_m"], fields["before_coastal_plain_m"])
    from dreamulator.map.orogen_profile import apply_orogen_cap

    np.testing.assert_array_equal(
        apply_orogen_cap(
            fields["after_initial_sea_level_m"], fields["orogen_cap_m"], cfg.sea_level_offset_m
        ),
        fields["after_orogen_cap_m"],
    )
    assert fields["interior_lowland_clamped_mask"].dtype == bool
    assert meta["fields"]["interior_lowland_clamped_mask"]["units"] == "boolean"
    assert "above the sea-level" in meta["fields"]["orogen_cap_m"]["basis"]
    assert "initial sea-level" in meta["fields"]["final_forearc_surface_m"]["basis"]
    np.testing.assert_array_equal(fields["after_deposition_fill_m"], fields["before_shelf_m"])
    np.testing.assert_array_equal(
        np.minimum(fields["after_coastal_plain_m"], fields["final_forearc_surface_m"]),
        fields["after_forearc_m"],
    )
    shift = fields["after_final_sea_level_m"] - fields["after_deep_ocean_clamp_m"]
    np.testing.assert_allclose(shift, shift[0], rtol=0, atol=1e-8)
    np.testing.assert_array_equal(
        fields["after_overlay_archipelago_m"], fields["final_elevation_m"]
    )
    assert captured.island_catalog is not None
    geometry = meta["source"]["island_geometry"]
    assert geometry == catalogue_geometry(captured.island_catalog)
    for record in geometry["profiles"]:
        assert VolcanicCone.from_record(record).to_record() == record
    for name in fields:
        np.testing.assert_array_equal(restored[name], fields[name])
    # A later cache replay exports the same surface after capture populated terrain.
    replay = run_terrain_pipeline(cfg, tmp_path, stages=stages, cache=cache)
    np.testing.assert_array_equal(
        [c.elevation for c in original.mesh.cells],
        [c.elevation for c in replay.mesh.cells],
    )
    sources_path = tmp_path / "geology" / "terrain_sources.npz"
    assert sources_path.exists()
    with pytest.raises(ValueError, match="fingerprint"):
        load_terrain_source_fields(sources_path, expected_terrain_fingerprint="another")
    cfg.coastal_plain_width_km += 10
    run_terrain_pipeline(cfg, tmp_path, stages=stages, cache=cache)
    assert not sources_path.exists()
    assert not (tmp_path / "geology" / "terrain_sources.json").exists()


def test_source_capture_freezes_arrays_and_archive_rejects_corruption(tmp_path: Path) -> None:
    fields: dict[str, np.ndarray] = {}
    xyz = np.eye(3)
    capture_source_field(fields, "xyz", xyz)
    capture_source_field(fields, "final_elevation_m", np.array([1.0, 2.0, 3.0]))
    xyz[:] = 0
    np.testing.assert_array_equal(fields["xyz"], np.eye(3))
    path = tmp_path / "sources.npz"
    save_terrain_source_fields(path, fields, radius_km=6371, source={"seed": 7})
    meta = json.loads(path.with_suffix(".json").read_text(encoding="utf-8"))
    path.write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="checksum"):
        load_terrain_source_fields(path)
    assert meta["fields"]["final_elevation_m"]["units"] == "m"


def test_material_archive_rejects_partial_and_inconsistent_sources(tmp_path: Path) -> None:
    path = tmp_path / "sources.npz"
    fields = {
        "xyz": np.eye(3),
        "terrane_id": np.array(["fragment", "fragment", ""]),
        "terrane_core_origin_mask": np.array([True, True, False]),
    }
    with pytest.raises(ValueError, match="both material masks"):
        save_terrain_source_fields(path, fields, radius_km=6371, source={})
    assert not path.exists()
    fields["terrane_reworked_mask"] = np.array([False, True, False])
    save_terrain_source_fields(path, fields, radius_km=6371, source={})
    fields["terrane_core_origin_mask"][0] = False
    np.savez_compressed(path, **fields)
    sidecar = path.with_suffix(".json")
    meta = json.loads(sidecar.read_text(encoding="utf-8"))
    meta["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
    sidecar.write_text(json.dumps(meta), encoding="utf-8")
    with pytest.raises(ValueError, match="conflicting core origins"):
        load_terrain_source_fields(path)
