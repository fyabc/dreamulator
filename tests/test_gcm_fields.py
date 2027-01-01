"""Pinned GCM climate (climate_source: gcm branches): field sets, guards, engine hook."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
import pytest
import yaml

from dreamulator.branch_manager import BranchManager
from dreamulator.engine.climate import ClimateEngine
from dreamulator.gcm.fields import (
    ANNUAL_FIELDS,
    GCM_FIELDS_FILENAME,
    OPTIONAL_ANNUAL_FIELDS,
    GcmFieldSet,
    StaleFieldSetError,
    apply_field_set,
    load_field_set,
    mesh_fingerprint,
    mesh_reference_geometry,
    provenance_path,
    save_field_set,
)
from dreamulator.map.models import CVTMesh, SurfaceGrid, VoronoiCell
from dreamulator.models.branch import BranchMetadata, ClimateSource
from dreamulator.models.layers import Layer

if TYPE_CHECKING:
    from pathlib import Path


def _mesh(elev0: float = 100.0) -> CVTMesh:
    cells = [
        VoronoiCell(id=i, lon=10.0 * i, lat=5.0 * i, elevation=[elev0, -50.0, 300.0][i])
        for i in range(3)
    ]
    for c in cells:
        c.biome = "grassland"
        c.sst_anomaly_c = 1.0
    return CVTMesh(seed=1, num_cells=3, cells=cells, adjacency={"0": [], "1": [], "2": []})


def _field_set(mesh: SurfaceGrid) -> GcmFieldSet:
    n = mesh.num_cells
    return GcmFieldSet(
        num_cells=n,
        mesh_fingerprint=mesh_fingerprint(mesh),
        annual={k: np.arange(n, dtype=float) + j for j, k in enumerate(ANNUAL_FIELDS)},
        monthly={
            "t_monthly_c": np.tile(np.arange(12.0), (n, 1)),
            "p_monthly_mm": np.full((n, 12), 50.0),
        },
        koppen=["Cfb", None, "BSk"],
        slp_reduction_unreliable=np.array([False, False, True]),
        provenance={"source_nc": "MOST.00000.nc", "pco2_ppm": 712},
    )


def test_cube_fields_bind_grid_and_survive_column_exchange(tmp_path) -> None:
    from dreamulator.map.export import load_surface_grid, save_surface_grid
    from dreamulator.map.material_grid import material_grid
    from dreamulator.map.pipeline_types import TerrainPipelineConfig

    mesh = material_grid(TerrainPipelineConfig(seed=1), 4)
    fs = _field_set(mesh)
    fs.koppen = ["Cfb", None, "BSk"] * (mesh.num_cells // 3)
    fs.slp_reduction_unreliable = np.zeros(mesh.num_cells, dtype=bool)
    fs.provenance["grid_id"] = "other"
    with pytest.raises(StaleFieldSetError, match="simulation grid"):
        apply_field_set(mesh, fs)
    fs.provenance["grid_id"] = mesh.grid_id
    apply_field_set(mesh, fs)
    path = tmp_path / "mesh.msgpack.gz"
    save_surface_grid(path, mesh)
    restored = load_surface_grid(path)
    assert restored.grid_id == mesh.grid_id
    assert restored.cells[0].koppen_class == "Cfb"
    assert restored.cells[1].koppen_class is None
    assert restored.cells[0].temperature_C == 5.5
    assert restored.cells[0].precipitation_mm == 600
    assert mesh_fingerprint(restored) == fs.mesh_fingerprint


def test_fingerprint_ignores_climate_fields_but_tracks_terrain() -> None:
    mesh = _mesh()
    before = mesh_fingerprint(mesh)
    mesh.cells[0].temperature_C = 12.0
    mesh.cells[0].koppen_class = "Cfb"
    assert mesh_fingerprint(mesh) == before
    assert mesh_fingerprint(_mesh(elev0=101.0)) != before


def test_save_load_round_trip_with_provenance(tmp_path: Path) -> None:
    mesh = _mesh()
    path = save_field_set(tmp_path / GCM_FIELDS_FILENAME, _field_set(mesh))
    assert provenance_path(path).exists()
    fs = load_field_set(path)
    assert fs.koppen == ["Cfb", None, "BSk"]
    assert np.allclose(fs.monthly["t_monthly_c"][2], np.arange(12.0))
    assert fs.provenance["pco2_ppm"] == 712
    # deterministic bytes: saving the same content again gives the same digest
    sha = provenance_path(path).read_text(encoding="utf-8")
    save_field_set(path, _field_set(mesh))
    assert provenance_path(path).read_text(encoding="utf-8") == sha


def test_load_refuses_binary_not_matching_provenance(tmp_path: Path) -> None:
    mesh = _mesh()
    path = save_field_set(tmp_path / GCM_FIELDS_FILENAME, _field_set(mesh))
    other = _field_set(mesh)
    other.provenance["pco2_ppm"] = 1400
    prov = provenance_path(path).read_text(encoding="utf-8")
    save_field_set(path, other)  # binary changes …
    provenance_path(path).write_text(prov, encoding="utf-8")  # … provenance stays old
    with pytest.raises(StaleFieldSetError, match="does not match"):
        load_field_set(path)


def test_apply_writes_fields_clears_engine_derived_and_attaches_monthly() -> None:
    mesh = _mesh()
    apply_field_set(mesh, _field_set(mesh))
    c0, c2 = mesh.cells[0], mesh.cells[2]
    assert c0.temperature_C == 0.0 and c2.precipitation_mm == 5.0  # precipitation is index 3
    assert c0.koppen_class == "Cfb" and mesh.cells[1].koppen_class is None
    assert c2.slp_reduction_unreliable is True
    assert c0.biome is None and c0.sst_anomaly_c is None
    assert mesh._t_monthly_c.shape == (3, 12)  # type: ignore[attr-defined]


def test_apply_writes_optional_cloud_fields_only_when_present() -> None:
    mesh = _mesh()
    apply_field_set(mesh, _field_set(mesh))  # older set without clouds
    assert mesh.cells[0].cloud_total_frac is None
    fs = _field_set(mesh)
    fs.annual.update({k: np.full(3, 0.1 * (j + 1)) for j, k in enumerate(OPTIONAL_ANNUAL_FIELDS)})
    apply_field_set(mesh, fs)
    assert mesh.cells[1].cloud_total_frac == pytest.approx(0.1)
    assert mesh.cells[2].cloud_high_frac == pytest.approx(0.4)


def test_apply_refuses_format1_field_set_on_a_different_mesh() -> None:
    fs = _field_set(_mesh())  # no reference geometry, as in format-1 files
    with pytest.raises(StaleFieldSetError, match="no reference geometry"):
        apply_field_set(_mesh(elev0=250.0), fs)


def _big_mesh(elev: np.ndarray) -> CVTMesh:
    n = len(elev)
    lat = np.linspace(-80.0, 80.0, n)
    lon = np.linspace(-179.0, 179.0, n)
    cells = [
        VoronoiCell(id=i, lon=float(lon[i]), lat=float(lat[i]), elevation=float(elev[i]))
        for i in range(n)
    ]
    return CVTMesh(seed=1, num_cells=n, cells=cells, adjacency={str(i): [] for i in range(n)})


def _big_field_set(mesh: CVTMesh) -> GcmFieldSet:
    n = mesh.num_cells
    return GcmFieldSet(
        num_cells=n,
        mesh_fingerprint=mesh_fingerprint(mesh),
        annual={k: np.zeros(n) for k in ANNUAL_FIELDS},
        monthly={},
        koppen=[None] * n,
        slp_reduction_unreliable=np.zeros(n, dtype=bool),
        reference_geometry=mesh_reference_geometry(mesh),
    )


def test_format2_round_trip_keeps_reference_geometry(tmp_path: Path) -> None:
    elev = np.random.default_rng(0).normal(0.0, 2000.0, 4000)
    mesh = _big_mesh(elev)
    path = save_field_set(tmp_path / GCM_FIELDS_FILENAME, _big_field_set(mesh))
    fs = load_field_set(path)
    assert fs.reference_geometry is not None
    assert np.array_equal(fs.reference_geometry["land"], elev >= 0.0)
    assert apply_field_set(_big_mesh(elev), fs) is None  # identical mesh: exact match


def test_apply_accepts_platform_noise_within_tolerance() -> None:
    # Builds on another CPU differ in a few coastline cells (2026-10-15): accepted.
    elev = np.random.default_rng(1).normal(0.0, 2000.0, 4000)
    fs = _big_field_set(_big_mesh(elev))
    noisy = elev.copy()
    noisy += 1e-4  # sub-metre noise everywhere
    coast = int(np.argmin(np.abs(elev)))
    noisy[coast] = -noisy[coast] - 30.0  # one cell crosses sea level and moves 30 m
    match = apply_field_set(_big_mesh(noisy), fs)
    assert match is not None and match.land_flips == 1 and match.changed_cells == 1
    assert "1 land-mask flips" in match.describe()


def test_apply_refuses_changed_terrain_beyond_tolerance() -> None:
    elev = np.random.default_rng(2).normal(0.0, 2000.0, 4000)
    fs = _big_field_set(_big_mesh(elev))
    changed = elev.copy()
    changed[:400] += 800.0  # an authored change: a tenth of the cells rise by 800 m
    with pytest.raises(StaleFieldSetError, match="beyond the platform tolerance"):
        apply_field_set(_big_mesh(changed), fs)


def test_gcm_climate_source_requires_climate_fork() -> None:
    ok = BranchMetadata(name="g", fork_layer=Layer.CLIMATE, climate_source=ClimateSource.GCM)
    assert ok.climate_source is ClimateSource.GCM
    with pytest.raises(ValueError, match="requires fork_layer"):
        BranchMetadata(name="g", fork_layer=Layer.GEOLOGICAL, climate_source="gcm")
    assert BranchMetadata(name="e", fork_layer=Layer.ECOLOGY).climate_source is ClimateSource.ENGINE


def test_create_branch_validates_before_writing(tmp_path: Path) -> None:
    mgr = BranchManager(tmp_path)
    with pytest.raises(ValueError):
        mgr.create_branch("bad", "geological", climate_source="gcm")
    assert not (tmp_path / "branches" / "bad").exists()
    branch_dir = mgr.create_branch("gcm-t42", "climate", climate_source="gcm")
    data = yaml.safe_load((branch_dir / "branch.yaml").read_text(encoding="utf-8"))
    assert data["climate_source"] == "gcm"


def _engine(world: Path, branch: str | None) -> ClimateEngine:
    maps = world / "maps" if branch is None else world / "branches" / branch / "maps"
    layer_inputs = {}
    if branch is not None:
        layer_inputs["climate"] = world / "branches" / branch / "layers" / "climate" / "input"
    return ClimateEngine(world, seed=42, maps_output_dir=maps, layer_input_dirs=layer_inputs)


def test_engine_resolves_climate_source(tmp_path: Path) -> None:
    BranchManager(tmp_path).create_branch("gcm-t42", "climate", climate_source="gcm")
    BranchManager(tmp_path).create_branch("plain", "climate")
    assert _engine(tmp_path, "gcm-t42")._climate_source() is ClimateSource.GCM
    assert _engine(tmp_path, "plain")._climate_source() is ClimateSource.ENGINE
    assert _engine(tmp_path, None)._climate_source() is ClimateSource.ENGINE

    root_pin = tmp_path / "layers/climate/input" / GCM_FIELDS_FILENAME
    save_field_set(root_pin, _field_set(_mesh()))
    assert _engine(tmp_path, None)._climate_source() is ClimateSource.GCM
    assert _engine(tmp_path, "plain")._climate_source() is ClimateSource.ENGINE
    assert _engine(tmp_path, "plain").find_input(GCM_FIELDS_FILENAME) is None


def test_engine_applies_pinned_climate_or_explains_why_not(tmp_path: Path) -> None:
    branch_dir = BranchManager(tmp_path).create_branch("gcm-t42", "climate", climate_source="gcm")
    engine = _engine(tmp_path, "gcm-t42")
    missing = engine._apply_pinned_gcm_climate(_mesh())
    assert isinstance(missing, str) and "worlds-data" in missing

    mesh = _mesh()
    save_field_set(
        branch_dir / "layers" / "climate" / "input" / GCM_FIELDS_FILENAME, _field_set(mesh)
    )
    stale = engine._apply_pinned_gcm_climate(_mesh(elev0=999.0))
    assert isinstance(stale, str) and "refused" in stale

    provenance = engine._apply_pinned_gcm_climate(mesh)
    assert provenance == {"source_nc": "MOST.00000.nc", "pco2_ppm": 712}
    assert mesh.cells[0].koppen_class == "Cfb"


def test_pinned_gcm_build_does_not_need_fast_runtime(tmp_path: Path, monkeypatch) -> None:
    from dreamulator.map import fast_climate
    from dreamulator.map.export import MESH_FILENAME, save_cvt_mesh
    from dreamulator.world_manager import WorldManager

    monkeypatch.setattr(fast_climate, "fast_climate_runtime", lambda: None)
    world = WorldManager(tmp_path).create_world("gcm-world", seed=42, template="earthlike")
    branch = BranchManager(world).create_branch("pinned", "climate", climate_source="gcm")
    geological = world / "layers" / "geological" / "input"
    (geological / "terrain_config.yaml").write_text(
        "export:\n  export_width: 64\n  export_height: 32\n", encoding="utf-8"
    )
    mesh = _mesh()
    mesh_path = world / "maps" / "planet_gaia" / MESH_FILENAME
    save_cvt_mesh(mesh_path, mesh)
    before = mesh_path.read_bytes()
    save_field_set(branch / "layers" / "climate" / "input" / GCM_FIELDS_FILENAME, _field_set(mesh))

    engine = _engine(world, "pinned")
    assert not engine.climate_build_choice().blocked
    result = engine.run()
    assert result.success, result.warnings
    assert result.metadata["climate_solver"] == "gcm"
    assert mesh_path.read_bytes() == before
