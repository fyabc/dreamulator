"""Integration test for EcologyEngine.run() on a small synthetic mesh."""

import pytest
from pydantic import TypeAdapter

from dreamulator.engine.ecology import EcologyEngine
from dreamulator.map.models import CVTMesh, VoronoiCell


def _build_mesh_with_climate() -> CVTMesh:
    """Six-cell mesh: two land, one lake (land-class), three ocean.

    water_class is written explicitly — the authoritative water split — so the
    lake cell (water_class="land" + is_lake=True, elevation below sea level)
    exercises the inland-water semantics that a bare elevation sign misses.
    """
    cells = [
        VoronoiCell(
            id=0,
            lon=0.0,
            lat=10.0,
            elevation=200.0,
            crust_type="continental",
            water_class="land",
            temperature_C=12.0,
            precipitation_mm=800.0,
            neighbors=[1, 3],
        ),
        VoronoiCell(
            id=1,
            lon=10.0,
            lat=10.0,
            elevation=100.0,
            crust_type="continental",
            water_class="land",
            temperature_C=8.0,
            precipitation_mm=500.0,
            neighbors=[0, 2],
        ),
        VoronoiCell(
            id=2,
            lon=20.0,
            lat=10.0,
            elevation=-50.0,
            crust_type="continental",
            water_class="land",
            is_lake=True,
            temperature_C=10.0,
            precipitation_mm=600.0,
            neighbors=[1, 3],
        ),
        VoronoiCell(
            id=3,
            lon=30.0,
            lat=10.0,
            elevation=-500.0,
            crust_type="oceanic",
            water_class="ocean",
            temperature_C=15.0,
            precipitation_mm=1000.0,
            neighbors=[0, 2],
        ),
    ]
    adjacency = {str(c.id): c.neighbors for c in cells}
    return CVTMesh(seed=42, num_cells=4, cells=cells, adjacency=adjacency)


def _write_world(tmp_path):
    """Write a minimal world dir: maps/<planet>/cvt_mesh.json + planets.yaml."""
    planet_dir = tmp_path / "maps" / "satellite_demo"
    planet_dir.mkdir(parents=True)
    mesh = _build_mesh_with_climate()
    (planet_dir / "cvt_mesh.json").write_bytes(TypeAdapter(CVTMesh).dump_json(mesh))

    _write_planet(tmp_path)
    return tmp_path


def _write_planet(tmp_path):
    geo_input = tmp_path / "layers" / "geological" / "input"
    geo_input.mkdir(parents=True)
    (geo_input / "planets.yaml").write_text(
        "planets:\n"
        "  - id: satellite_demo\n"
        "    name: Demo\n"
        "    orbits: star_a\n"
        "    mass: 1.0\n"
        "    radius: 1.0\n",
        encoding="utf-8",
    )


def test_ecology_engine_populates_p1_fields(tmp_path) -> None:
    world = _write_world(tmp_path)
    engine = EcologyEngine(
        world,
        seed=42,
        layer_input_dirs={"geological": world / "layers" / "geological" / "input"},
        layer_derived_dirs={"ecology": world / "layers" / "ecology" / "derived"},
        layer_output_dir=world / "layers" / "ecology" / "derived",
        maps_output_dir=world / "maps",
    )
    result = engine.run()
    assert result.success, result.warnings

    # Reload the mesh and assert P1 fields are populated on land, None on ocean.
    from dreamulator.map.export import find_mesh_file, load_cvt_mesh_model

    mesh_file = find_mesh_file(world / "maps" / "satellite_demo")
    if mesh_file is None:
        pytest.skip("demo mesh not available (LFS not pulled or not built)")
    mesh = load_cvt_mesh_model(mesh_file)
    land = [c for c in mesh.cells if c.water_class == "land" and not c.is_lake]
    lake = [c for c in mesh.cells if c.is_lake]
    ocean = [c for c in mesh.cells if c.water_class == "ocean" and not c.is_lake]
    assert len(land) == 2 and len(ocean) == 1 and len(lake) == 1
    for c in land:
        assert c.soil_type is not None
        assert c.soil_fertility is not None
        assert c.biogeographic_province is not None
        assert c.biome != "ocean"
        assert c.npp_gc_m2_yr is not None
    for c in ocean:
        assert c.soil_type is None
        assert c.biogeographic_province is None
        assert c.biome == "ocean"
    # Inland-water invariants: a lake cell never materialises the chimeric
    # state (water_class=land + biome=ocean + NPP/soil=None + habitability=0
    # with no lake semantics) — it is an explicit lake surface instead.
    for c in lake:
        assert c.biome == "lake"
        assert c.npp_gc_m2_yr is None
        assert c.soil_type is None
        assert c.biogeographic_province is None

    # Summary YAML written.
    assert (world / "layers" / "ecology" / "derived" / "ecology_summary.yaml").exists()

    # Summary water-split stats follow water_class (not crust_type), with the
    # lake broken out: 2 land + 1 lake + 1 ocean here.
    import yaml

    summary = yaml.safe_load(
        (world / "layers" / "ecology" / "derived" / "ecology_summary.yaml").read_text(
            encoding="utf-8"
        )
    )
    assert summary["n_land"] == 2
    assert summary["n_ocean"] == 1
    assert summary["n_lake"] == 1
    assert summary["biome_counts"].get("lake") == 1


def _native_world(world, *, stale=False):
    import numpy as np

    from dreamulator.map.export import export_climate_layers, save_surface_grid
    from dreamulator.map.grid_columns import set_cell_column
    from dreamulator.map.material_grid import material_grid
    from dreamulator.map.pipeline_types import TerrainPipelineConfig

    _write_planet(world)
    config = TerrainPipelineConfig(radius_km=6300.0, seed=42)
    mesh = material_grid(config, 8)
    n = mesh.num_cells
    for name, value in (
        ("temperature_C", 12.0),
        ("temperature_hottest_month_C", 12.0),
        ("distance_to_coast_km", 80.0),
        ("precipitation_mm", 1200.0),
        ("elevation", 100.0),
    ):
        set_cell_column(mesh.cells, name, np.full(n, value))
    set_cell_column(mesh.cells, "water_class", np.where(np.arange(n) == 0, "ocean", "land"))
    set_cell_column(mesh.cells, "crust_type", np.where(np.arange(n) == 2, "oceanic", "continental"))
    set_cell_column(mesh.cells, "is_lake", np.arange(n) == 1)
    object.__setattr__(mesh, "_t_monthly_c", np.full((n, 12), 12.0, dtype=np.float32))
    object.__setattr__(mesh, "_p_monthly_mm", np.full((n, 12), 100.0, dtype=np.float32))
    planet = world / "maps/satellite_demo"
    (planet / "climate").mkdir(parents=True)
    export_climate_layers(mesh, planet / "climate", config, diagnostic_pngs=False)
    if stale:
        mesh.cells[4].temperature_C = 14.0
    path = planet / "mesh/cvt_mesh.msgpack.gz"
    path.parent.mkdir()
    save_surface_grid(path, mesh)
    branch = world / "branches/test"
    engine = EcologyEngine(
        world,
        seed=42,
        layer_input_dirs={"geological": world / "layers/geological/input"},
        maps_output_dir=branch / "maps",
        layer_output_dir=branch / "layers/ecology/derived",
    )
    return engine, path


def test_native_ecology_branch_uses_inherited_climate_and_shared_edges(tmp_path):
    import yaml

    from dreamulator.map.export import load_surface_grid
    from dreamulator.map.models import CubeSurfaceGrid

    engine, source = _native_world(tmp_path)
    original = source.read_bytes()
    for _ in range(2):
        result = engine.run()
        assert result.success, result.warnings
    assert source.read_bytes() == original
    grid = load_surface_grid(engine.maps_output_dir / "satellite_demo/mesh/cvt_mesh.msgpack.gz")
    assert isinstance(grid, CubeSurfaceGrid)
    assert grid.cells[0].biome == "ocean"
    assert grid.cells[1].biome == "lake"
    assert grid.cells[2].soil_type is None
    assert grid.cells[2].npp_gc_m2_yr > 0
    assert grid.cells[3].soil_type is not None and grid.cells[3].domesticable_tags
    assert grid.cells[2].biogeographic_province is not None
    assert len({c.biogeographic_province for c in grid.cells if c.id >= 2}) == 1
    summary = yaml.safe_load(engine.output_path("ecology_summary.yaml").read_text(encoding="utf-8"))
    assert summary["grid_id"] == grid.grid_id
    assert len(summary["source_monthly_sha256"]) == 64
    assert summary["soil"]["unclassified_land_cells"] == 1
    assert summary["npp_gc_m2_yr"]["land"]["area_weighted_mean"] == pytest.approx(
        grid.cells[2].npp_gc_m2_yr
    )


def test_native_ecology_rejects_stale_annual_climate(tmp_path):
    engine, _ = _native_world(tmp_path, stale=True)
    result = engine.run()
    assert not result.success and "Stale annual climate" in result.warnings[-1]
    assert not engine.output_path("ecology_summary.yaml").exists()


def test_native_ecology_rejects_partial_branch_climate(tmp_path):
    engine, _ = _native_world(tmp_path)
    assert engine.run().success
    climate = engine.maps_output_dir / "satellite_demo/climate"
    climate.mkdir()
    (climate / "climate_monthly.msgpack").write_bytes(b"incomplete")
    result = engine.run()
    assert not result.success and "monthly climate" in result.warnings[-1]


def test_ecology_never_updates_another_planet(tmp_path):
    world = _write_world(tmp_path)
    geo = world / "layers/geological/input"
    planets = geo / "planets.yaml"
    planets.write_text(
        planets.read_text(encoding="utf-8").replace("satellite_demo", "other"), encoding="utf-8"
    )
    result = EcologyEngine(world, seed=42, layer_input_dirs={"geological": geo}).run()
    assert not result.success and "other" in result.warnings[-1]
    assert not (world / "maps/satellite_demo/mesh").exists()


def test_native_civilization_requires_matching_ecology_and_keeps_branch_local(tmp_path):
    import yaml

    from dreamulator.engine.civilization import CivilizationEngine
    from dreamulator.engine.habitability import agriculture_score
    from dreamulator.map.export import load_surface_grid
    from dreamulator.map.node_runtime import node_ts_runtime
    from dreamulator.models.settlement import SettlementDocument

    if not node_ts_runtime():
        pytest.skip("Node is required by the shared civilization solver")
    ecology, base = _native_world(tmp_path)
    original = base.read_bytes()
    assert ecology.run().success
    civ = CivilizationEngine(
        tmp_path,
        seed=42,
        layer_input_dirs=ecology.layer_input_dirs,
        layer_derived_dirs={"ecology": ecology.layer_output_dir},
        maps_output_dir=ecology.maps_output_dir,
        layer_output_dir=tmp_path / "branches/test/layers/civilization/derived",
    )
    path = ecology.output_path("ecology_summary.yaml")
    good = path.read_bytes()
    summary = yaml.safe_load(good)
    for field in ("source_monthly_sha256", "grid_terrain_sha256", "grid_id"):
        path.write_text(yaml.safe_dump({**summary, field: "wrong"}), encoding="utf-8")
        failure = civ.run()
        assert not failure.success and "stale ecology" in failure.warnings[-1]
        assert not civ.output_path("settlements.json").exists()
    path.write_bytes(good)
    result = civ.run()
    assert result.success, result.warnings
    mesh = load_surface_grid(civ.maps_output_dir / "satellite_demo/mesh/cvt_mesh.msgpack.gz")
    assert base.read_bytes() == original
    assert mesh.cells[0].agriculture_score == mesh.cells[1].agriculture_score == 0
    assert mesh.cells[2].soil_fertility is None
    assert mesh.cells[2].agriculture_score == agriculture_score(
        temperature_hottest_month_c=12,
        precipitation_mm=1200,
        soil_fertility="medium",
        is_ocean=False,
    )
    doc = SettlementDocument.model_validate_json(civ.output_path("settlements.json").read_bytes())
    assert doc.inputs.grid_id == mesh.grid_id
    assert doc.inputs.hydrology[0]["projection"] == "eac-v1"
    assert doc.grid.cells == 4 * mesh.num_cells
    assert doc.settlements and all(s.cell_id not in (0, 1) for s in doc.settlements)
