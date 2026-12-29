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
    trial = load_cvt_mesh_model(path, reset_dynamic=True, columnar=True)
    assert trial.model_dump() == reset.model_dump()
    trial.cells[0].domesticable_tags.append("grain")
    assert trial.cells[1].domesticable_tags == []
    assert load_cvt_mesh_model(path).cells[0].temperature_C == 29.0


def test_float_truncation_preserves_the_existing_mesh_encoding():
    assert _truncate_float_precision(b"[-135.123456,1.234567e-06,3,0.1234,-0.000055]") == (
        b"[-135.1234,1.2345e-06,3,0.1234,-0.0000]"
    )
    assert _truncate_float_precision(b'["1.123456.234567","abc.234567"]') == (
        b'["1.1234.234567","abc.234567"]'
    )


def test_initial_columns_match_whole_mesh_json_precision():
    from pydantic import TypeAdapter

    from dreamulator.map.export import _normalize_build_mesh
    from dreamulator.map.mesh_columns import MeshColumns, pack_mesh

    original = _tiny_mesh()
    original.vertices = [[-0.000055, 1.2345678e-12, 0.12345678]]
    original.regions = [[0], [], [0, 0]]
    original.land_mean_elevation_m = [None, -1.01234567, 1.9876543e18]
    original.jitter_sigma = 0.1234567
    samples = [-0.000055, 1.123459e-15, -9.999999e21, -0.0, 10.99999, -10.99999, 5e-324, 0.0]
    for index, cell in enumerate(original.cells):
        cell.id = 100 - index
        cell.neighbors = [100, 99][: index % 3]
        cell.elevation = samples[index]
        cell.plate_id = f"1.12345{index}.234567"
        cell.domesticable_tags = ["a.123456", "2.123456"]
        cell.habitable_coast = [None, False, True][index % 3]
        cell.temperature_C = [None, float("inf"), float("nan"), -1.234567][index % 4]
    original.cells[0].distance_to_boundary_km = None
    original.cells[1].distance_to_boundary_km = float("-inf")
    original.cells[2].distance_to_boundary_km = 9.97654321
    original.adjacency = {str(cell.id): cell.neighbors for cell in original.cells}
    adapter = TypeAdapter(CVTMesh)
    source = adapter.dump_json(original, exclude_none=True)
    reference = adapter.validate_json(_truncate_float_precision(source))
    for cell in reference.cells:
        if cell.distance_to_boundary_km == float("inf"):
            cell.distance_to_boundary_km = None

    normalized = _normalize_build_mesh(original)
    assert isinstance(normalized.cells, MeshColumns)
    assert pack_mesh(normalized) == pack_mesh(reference)
    assert normalized.model_dump() == reference.model_dump()
    assert normalized.model_dump_json(exclude_none=True) == reference.model_dump_json(
        exclude_none=True
    )
    assert adapter.dump_json(original, exclude_none=True) == source
    assert normalized.cells[0].id == 100
    assert np.signbit(normalized.cells[0].elevation)


def test_build_column_writes_are_isolated_and_survive_repacking(tmp_path):
    from dreamulator.map.export import (
        MESH_FILENAME,
        load_cvt_mesh,
        load_cvt_mesh_model,
        reuse_build_meshes,
        save_cvt_mesh,
    )
    from dreamulator.map.grid_columns import cell_column, set_cell_column
    from dreamulator.map.mesh_columns import pack_mesh

    path = tmp_path / MESH_FILENAME
    original = _tiny_mesh()
    with reuse_build_meshes():
        save_cvt_mesh(path, original, normalize_initial=True)
        model = load_cvt_mesh_model(path)
        packed = pack_mesh(model)
        elevation = cell_column(model.cells, "elevation")
        assert not elevation.flags.writeable
        assert np.shares_memory(elevation, np.frombuffer(packed["columns"]["elevation"]["data"]))
        temperatures = np.linspace(-10.1234567, 8.7654321, len(model.cells))
        set_cell_column(model.cells, "temperature_C", temperatures)
        model.cells[0].temperature_C = None
        model.cells[0].agricultural_core = False
        model.cells[1].agricultural_core = True
        model.cells[0].neighbors.append(1)
        model.cells[0].domesticable_tags.append("grain")
        model.cells[1].biome = "desert"
        assert model.cells[1].domesticable_tags == []
        assert original.cells[0].neighbors == []
        assert original.cells[0].domesticable_tags == []
        assert original.cells[1].temperature_C is None
        model.adjacency["0"] = [1]
        plain = load_cvt_mesh(path)
        assert plain == model.model_dump(mode="json")
        plain["adjacency"]["0"].append(2)
        assert model.adjacency["0"] == [1]
        assert (
            pack_mesh(model)["columns"]["elevation"]["data"]
            is packed["columns"]["elevation"]["data"]
        )
        trial = load_cvt_mesh_model(path, reset_dynamic=True)
        assert trial.cells[1].temperature_C is None and trial.cells[0].domesticable_tags == []
        assert model.cells[1].temperature_C == temperatures[1]
        save_cvt_mesh(path, model)
    assert load_cvt_mesh_model(path).model_dump() == model.model_dump()


def test_build_column_handoff_validates_mutated_coordinates():
    from pydantic import ValidationError

    from dreamulator.map.export import _normalize_build_mesh

    mesh = _tiny_mesh()
    mesh.cells[0].lat = 100.0
    with pytest.raises(ValidationError):
        _normalize_build_mesh(mesh)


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

    def test_reopen_borrows_buffers_and_keeps_branch_edits_local(self, tmp_path):
        from dreamulator.map.export import (
            MESH_FILENAME,
            decode_mesh_payload,
            load_cvt_mesh_model,
            reuse_build_meshes,
            save_cvt_mesh,
        )
        from dreamulator.map.grid_columns import IndexRows, cell_edges
        from dreamulator.map.mesh_columns import (
            MeshColumns,
            SharedAdjacency,
            column_mesh,
            pack_mesh,
        )

        source = self._tiny_mesh()
        source.cells[0].id = 107
        source.cells[1].neighbors = []
        source.regions[0] = []
        source.adjacency = {str(cell.id): cell.neighbors for cell in source.cells}
        root = tmp_path / MESH_FILENAME
        branch = tmp_path / "branch" / MESH_FILENAME
        save_cvt_mesh(root, source)
        raw = root.read_bytes()
        payload = decode_mesh_payload(raw)
        model = column_mesh(payload)
        assert isinstance(model.cells, MeshColumns)
        assert isinstance(model.regions, IndexRows)
        assert isinstance(model.adjacency, SharedAdjacency)
        assert not model.vertices.flags.writeable
        assert np.shares_memory(model.vertices, np.frombuffer(payload["vertices"]))
        origins, targets = cell_edges(model.cells)
        assert targets.base is payload["neighbors"]["idx"]
        expected = load_cvt_mesh_model(root)
        np.testing.assert_array_equal((origins, targets), cell_edges(expected.cells))
        assert pack_mesh(model)["regions"]["off"] is payload["regions"]["off"]
        assert model.model_dump() == expected.model_dump()
        with reuse_build_meshes():
            reopened = load_cvt_mesh_model(root)
            assert isinstance(reopened.cells, MeshColumns)
            save_cvt_mesh(branch, reopened)
            assert branch.read_bytes() == raw
            reopened.cells[0].neighbors.append(99)
            reopened.cells[1].neighbors.extend([107, 4])
            reopened.cells[-1].neighbors.clear()
            reopened.regions[-1].append(0)
            reopened.cells[0].domesticable_tags.append("grain")
            reopened.cells[1].temperature_C = -1.23456789
            assert reopened.adjacency["107"] == [1, 2]
            assert cell_edges(reopened.cells)[1][:5].tolist() == [1, 2, 99, 107, 4]
            assert cell_edges(reopened.cells)[0][-1] == source.num_cells - 2
            save_cvt_mesh(branch, reopened)
        assert root.read_bytes() == raw
        assert load_cvt_mesh_model(branch).model_dump() == reopened.model_dump()
        assert load_cvt_mesh_model(branch, columnar=True).model_dump() == reopened.model_dump()

    def test_reopen_validates_buffers_and_accepts_older_optional_fields(self):
        from dreamulator.map.mesh_columns import column_mesh, pack_mesh, unpack_mesh

        source = self._tiny_mesh()
        payload = pack_mesh(source)
        del payload["columns"]["soil_type"]
        assert (
            column_mesh(payload).model_dump()
            == CVTMesh.model_validate(unpack_mesh(payload)).model_dump()
        )
        for field, key, data in (
            ("lat", "data", np.full(source.num_cells, 91, dtype="<f8").tobytes()),
            ("area_km2", "data", np.full(source.num_cells, -1, dtype="<f8").tobytes()),
            ("temperature_C", "data", b""),
            ("is_lake", "data", b"\x02" * source.num_cells),
            ("habitable_coast", "data", b"\x03" * source.num_cells),
            ("crust_type", "idx", b"\xff" * (4 * source.num_cells)),
            ("biome", "idx", b"\x10" * (4 * source.num_cells)),
            ("id", "t", "d"),
        ):
            payload = pack_mesh(source)
            payload["columns"][field][key] = data
            with pytest.raises(ValueError):
                column_mesh(payload)
        for name in ("neighbors", "regions"):
            payload = pack_mesh(source)
            offsets = np.frombuffer(payload[name]["off"], dtype="<u4").copy()
            offsets[2] = 0
            payload[name]["off"] = offsets.tobytes()
            with pytest.raises(ValueError, match="offsets"):
                column_mesh(payload)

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
