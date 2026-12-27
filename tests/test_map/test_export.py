"""Regression tests for map export (save_outputs).

v0.14.0 regression: the export step only "updated" ``map.yaml``.  When a
world was regenerated from scratch (no prior map.yaml existed), required
fields such as ``planet_id`` were silently missing and
``MapMetadata.model_validate`` crashed the maps API with a pydantic
ValidationError.  The export must write a self-contained map.yaml.
"""

import json

import numpy as np
import pytest
import yaml

from dreamulator.map.export import _truncate_float_precision, save_outputs
from dreamulator.map.models import (
    CVTMesh,
    EulerPole,
    MapMetadata,
    TectonicPlate,
    VoronoiCell,
)
from dreamulator.map.pipeline_types import TerrainPipelineConfig


def _tiny_mesh() -> CVTMesh:
    cells = []
    for i in range(8):
        lon = i * 45.0 - 180.0
        cells.append(
            VoronoiCell(
                id=i,
                lon=lon,
                lat=0.0,
                x=1.0,
                y=0.0,
                z=0.0,
                elevation=100.0 if i % 2 == 0 else -2000.0,
            )
        )
    return CVTMesh(seed=42, num_cells=len(cells), cells=cells)


def _one_plate() -> list[TectonicPlate]:
    return [
        TectonicPlate(
            id="plate_000",
            name="Test plate",
            cell_ids=list(range(8)),
            euler_pole=EulerPole(x=0.0, y=1.0, z=0.0, omega_rad_yr=1e-9),
        )
    ]


@pytest.mark.parametrize("legacy", [False, True])
def test_trial_mesh_load_resets_only_dynamic_fields(tmp_path, legacy):
    from dreamulator.map.export import (
        DYNAMIC_CELL_FIELDS,
        MESH_FILENAME,
        load_cvt_mesh_model,
        read_cvt_mesh_cell_count,
        save_cvt_mesh,
    )

    mesh = _tiny_mesh()
    cell = mesh.cells[0]
    cell.temperature_C = 29.0
    cell.wind_north_m_s = 3.0
    cell.biome = "desert"
    cell.habitability_score = 0.7
    path = tmp_path / MESH_FILENAME
    if legacy:
        path.write_text(mesh.model_dump_json(), encoding="utf-8")
    else:
        save_cvt_mesh(path, mesh)
    assert read_cvt_mesh_cell_count(path) == (None if legacy else mesh.num_cells)
    original = load_cvt_mesh_model(path)
    reset = load_cvt_mesh_model(path, reset_dynamic=True)
    assert original.cells[0].temperature_C == 29.0
    for item in original.cells:
        for name in DYNAMIC_CELL_FIELDS:
            field = VoronoiCell.model_fields[name]
            setattr(item, name, field.get_default(call_default_factory=True))
    assert reset == original
    assert load_cvt_mesh_model(path).cells[0].temperature_C == 29.0


def test_float_truncation_preserves_the_existing_mesh_encoding():
    assert _truncate_float_precision(b"[-135.123456,1.234567e-06,3,0.1234,-0.000055]") == (
        b"[-135.1234,1.2345e-06,3,0.1234,-0.0000]"
    )
    assert _truncate_float_precision(b'["1.123456.234567","abc.234567"]') == (
        b'["1.1234.234567","abc.234567"]'
    )


def test_save_outputs_writes_self_contained_map_yaml(tmp_path):
    """A fresh export (no pre-existing map.yaml) must validate on its own."""
    output_dir = tmp_path / "maps" / "planet_test"
    config = TerrainPipelineConfig(seed=7, num_nodes=8)
    grid = np.array([[100.0, -2000.0], [50.0, -1500.0]], dtype=np.float64)

    save_outputs(_tiny_mesh(), _one_plate(), grid, output_dir, config)

    catalog = output_dir / "geology/plates.json"
    assert json.loads(catalog.read_text(encoding="utf-8")) == [
        plate.model_dump(mode="json") for plate in _one_plate()
    ]
    map_yaml = output_dir / "map.yaml"
    assert map_yaml.exists()
    data = yaml.safe_load(map_yaml.read_text(encoding="utf-8"))

    # Must pass MapMetadata validation without any pre-existing file.
    meta = MapMetadata.model_validate(data)
    assert meta.planet_id == "planet_test"  # derived from output dir name
    assert meta.voronoi_seed == 7
    assert meta.voronoi_num_cells == 8
    assert meta.width == config.export_width
    assert meta.height == config.export_height


class TestColumnarMesh:
    def _tiny_mesh(self) -> CVTMesh:
        # 30 cells on a Fibonacci spiral with plausible mixed-type fields.
        import math

        n = 30
        golden = math.pi * (3.0 - math.sqrt(5.0))
        cells = []
        for i in range(n):
            y = 1.0 - 2.0 * i / (n - 1)
            r = math.sqrt(max(0.0, 1.0 - y * y))
            th = golden * i
            x, z = r * math.cos(th), r * math.sin(th)
            land = i % 3 != 0
            cells.append(
                VoronoiCell(
                    id=i,
                    lon=math.degrees(math.atan2(z, x)),
                    lat=math.degrees(math.asin(y)),
                    x=x,
                    y=y,
                    z=z,
                    area_km2=2500.0 + i,
                    elevation=(400.0 + i * 7) if land else (-3000.0 - i * 5),
                    crust_type="continental" if land else "oceanic",
                    plate_id=f"plate_{i % 4}",
                    water_class="land" if land else "ocean",
                    neighbors=[(i + 1) % n, (i + 2) % n],
                    temperature_C=15.0 - 0.4 * i if land else None,
                    koppen_class=["Af", "BWk", "EF", None][i % 4],
                    wind_east_m_s=-1.5 + 0.1 * i,
                    is_lake=(i % 7 == 0),
                    ice_thickness_m=120.0 if (land and i % 6 == 0) else None,
                    domesticable_tags=(["large_herbivores_low"] if i % 4 == 1 else []),
                    habitable_coast=True if land and i % 2 == 0 else None,
                )
            )
        return CVTMesh(
            seed=7,
            num_cells=n,
            jitter_sigma=0.3,
            lloyd_iterations=2,
            cells=cells,
            adjacency={},
            vertices=[[c.x, c.y, c.z] for c in cells],
            regions=[[i, (i + 1) % n] for i in range(n)],
        )

    def test_full_double_precision_round_trip(self, tmp_path):
        import json

        from dreamulator.map.export import (
            MESH_FILENAME,
            decode_mesh_payload,
            load_cvt_mesh,
            save_cvt_mesh,
        )
        from dreamulator.map.mesh_columns import MESH_FORMAT

        mesh = self._tiny_mesh()
        mesh.adjacency = {str(c.id): c.neighbors for c in mesh.cells}
        mesh.cells[0].domesticable_tags = ["", "tag\x1fwith separator"]
        mesh.land_mean_elevation_m = [None, 12.3456789]
        path = tmp_path / MESH_FILENAME
        (tmp_path / "mesh_fields.msgpack.gz").touch()
        (tmp_path / "mesh_geometry.msgpack.gz").touch()
        save_cvt_mesh(path, mesh)
        assert list(tmp_path.iterdir()) == [path]
        payload = decode_mesh_payload(path.read_bytes())
        assert payload["format"] == MESH_FORMAT
        assert payload["adjacency"] is True
        assert load_cvt_mesh(path) == json.loads(mesh.model_dump_json())

    def test_deferred_mesh_packing_matches_disk_backed_build(self, tmp_path):
        from dreamulator.map.export import (
            MESH_FILENAME,
            defer_cvt_mesh_packing,
            load_cvt_mesh_model,
            reuse_build_meshes,
            save_cvt_mesh,
        )

        for context in (reuse_build_meshes, defer_cvt_mesh_packing):
            path = tmp_path / context.__name__ / MESH_FILENAME
            original = self._tiny_mesh()
            original.cells[0].temperature_C = 12.345678
            original.cells[0].distance_to_boundary_km = None
            with context():
                save_cvt_mesh(path, original, normalize_initial=True)
                intermediate = load_cvt_mesh_model(path)
                assert intermediate.cells[0].temperature_C == 12.3456
                assert intermediate.cells[0].distance_to_boundary_km is None
                intermediate.cells[1].biome = "tundra"
                intermediate.cells[1].temperature_C = 10.987654
                save_cvt_mesh(path, intermediate)
                assert load_cvt_mesh_model(path) is intermediate
            saved = load_cvt_mesh_model(path)
            assert saved.cells[1].biome == "tundra"
            assert saved.cells[1].temperature_C == 10.987654
        assert (tmp_path / "reuse_build_meshes" / MESH_FILENAME).read_bytes() == (
            tmp_path / "defer_cvt_mesh_packing" / MESH_FILENAME
        ).read_bytes()

    def test_copying_a_mesh_to_a_climate_branch_keeps_full_precision(self, tmp_path):
        from dreamulator.map.export import (
            MESH_FILENAME,
            load_cvt_mesh_model,
            reuse_build_meshes,
            save_cvt_mesh,
        )

        root = tmp_path / "root" / MESH_FILENAME
        branch = tmp_path / "branch" / MESH_FILENAME
        source = self._tiny_mesh()
        source.cells[0].lon = -53.87696
        save_cvt_mesh(root, source)
        with reuse_build_meshes():
            mesh = load_cvt_mesh_model(root)
            mesh.cells[0].temperature_C = 10.0
            save_cvt_mesh(branch, mesh)
        assert load_cvt_mesh_model(branch).cells[0].lon == source.cells[0].lon

    def test_binary_mesh_snapshot_serializes_nonfinite_values_as_null(self, tmp_path):
        from dreamulator.map.export import MESH_FILENAME, load_cvt_mesh, save_cvt_mesh

        mesh = self._tiny_mesh()
        mesh.cells[0].temperature_C = float("nan")
        mesh.cells[1].distance_to_boundary_km = float("inf")
        mesh.land_mean_elevation_m = [float("-inf"), None]
        mesh.vertices = [[0.0, 1.0, float("nan")]]
        path = tmp_path / MESH_FILENAME
        save_cvt_mesh(path, mesh)
        payload = load_cvt_mesh(path)

        assert payload["cells"][0]["temperature_C"] is None
        assert payload["cells"][1]["distance_to_boundary_km"] is None
        assert payload["land_mean_elevation_m"] == [None, None]
        assert payload["vertices"] == [[0.0, 1.0, None]]


def test_load_climate_monthly_roundtrip(tmp_path):
    """The reading inverse of export_climate_layers' monthly writer."""
    import msgpack

    from dreamulator.map.export import _quantize_int16, load_climate_monthly

    rng = np.random.default_rng(7)
    t = rng.uniform(-30.0, 40.0, size=(5, 12))
    p = rng.uniform(0.0, 400.0, size=(5, 12))
    tq, ts, to = _quantize_int16(t)
    pq, ps, po = _quantize_int16(p)
    monthly = {
        "num_cells": 5,
        "months": 12,
        "dtype": "int16",
        "t_monthly": tq,
        "t_scale": ts,
        "t_offset": to,
        "p_monthly": pq,
        "p_scale": ps,
        "p_offset": po,
    }
    (tmp_path / "climate_monthly.msgpack").write_bytes(msgpack.packb(monthly))
    t2, p2 = load_climate_monthly(tmp_path)
    assert t2.shape == (5, 12) and p2.shape == (5, 12)
    assert np.allclose(t2, t, atol=2e-3)  # int16 quantisation tolerance
    assert np.allclose(p2, p, atol=1e-2)
    with pytest.raises(FileNotFoundError):
        load_climate_monthly(tmp_path / "elsewhere")


def test_monthly_scientific_precision_and_source_binding(tmp_path):
    """Science consumers preserve small rainfall and reject a mismatched display file."""
    from dreamulator.map.export import load_climate_monthly, write_climate_monthly_scientific

    display = tmp_path / "climate_monthly.msgpack"
    display.write_bytes(b"display-version")
    t = np.full((2, 12), 13.456789, dtype=np.float32)
    p = np.full((2, 12), 0.0000123, dtype=np.float32)
    write_climate_monthly_scientific(tmp_path, t, p)
    actual_t, actual_p = load_climate_monthly(tmp_path)
    np.testing.assert_array_equal(actual_t, t.astype(np.float64))
    np.testing.assert_array_equal(actual_p, p.astype(np.float64))
    from scripts.climate.regen_climate_yearly import _load_monthly

    yearly_t, yearly_p = _load_monthly(display)
    np.testing.assert_array_equal(yearly_t, actual_t)
    np.testing.assert_array_equal(yearly_p, actual_p)
    display.write_bytes(b"different-display-version")
    with pytest.raises(ValueError, match="does not match"):
        load_climate_monthly(tmp_path)
