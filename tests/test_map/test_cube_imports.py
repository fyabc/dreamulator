"""End-to-end checks for observation imports on native six-face grids."""

from pathlib import Path

import numpy as np
import pytest

from dreamulator.engine.civilization_grid import prepare
from dreamulator.import_earth_elevation import (
    build_grid_from_elevation,
    save_elevation_png,
    save_yaml_map,
)
from dreamulator.import_solar_common import (
    apply_climate_to_mesh,
    build_mesh_from_dem,
    write_climate_monthly,
)
from dreamulator.map.export import (
    find_mesh_file,
    load_climate_monthly,
    load_surface_grid,
    save_surface_grid,
)
from dreamulator.map.layout import PlanetLayout
from dreamulator.map.manager import MapManager
from dreamulator.map.models import CubeSurfaceGrid


@pytest.mark.parametrize("planet", ["earth", "mars"])
def test_observations_keep_grid_through_climate_and_civilization(
    tmp_path: Path, planet: str
) -> None:
    folder = tmp_path / "maps" / planet
    folder.mkdir(parents=True)
    dem = np.arange(32 * 64, dtype=float).reshape(32, 64) - 1024.0
    count = 6 * 8**2
    if planet == "earth":
        grid = build_grid_from_elevation(dem, num_nodes=count)
        save_elevation_png(dem, folder, -1200, 1200)
        save_yaml_map(folder, 64, 32, -1200, 1200, grid=grid)
        layout = PlanetLayout.for_planet(folder, planet)
        save_surface_grid(layout.path("mesh_combined", for_write=True), grid)
    else:
        grid = build_mesh_from_dem(
            dem,
            lat_start=90,
            dlat=-180 / 31,
            lon_start=-180,
            dlon=360 / 64,
            radius_km=3390,
            num_nodes=count,
            output_dir=folder,
            planet_id=planet,
            source="synthetic",
            source_resolution="64x32",
        )
    assert grid.face_size == 8
    manager = MapManager(tmp_path)
    meta = manager.get_map_metadata(planet)
    assert meta and meta.simulation_grid and meta.simulation_grid.id == grid.grid_id
    assert manager.get_voronoi(planet) is None
    temps = np.linspace(-50, 30, count * 12).reshape(count, 12)
    rain = temps + 60
    write_climate_monthly(folder, temps, rain)
    apply_climate_to_mesh(folder, temps.mean(axis=1), rain.sum(axis=1))
    path = find_mesh_file(folder)
    assert path is not None
    result = load_surface_grid(path)
    assert isinstance(result, CubeSurfaceGrid)
    assert result.grid_id == grid.grid_id and result.radius_km == grid.radius_km
    t, p = load_climate_monthly(folder, grid=result)
    np.testing.assert_allclose(t, temps, atol=0.01)
    np.testing.assert_allclose(p, rain, atol=0.01)
    inputs = prepare(result, planet, manager, np.ones(count), 1)
    assert inputs.meta["source"] == "truth" and inputs.water.cube


def test_plate_grid_identity_and_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator.map.plate_inference.mesh import (
        build_raster_grid,
        load_or_generate_base_mesh,
        load_plate_mesh,
    )

    monkeypatch.setenv("DREAMULATOR_MESH_CACHE", str(tmp_path))
    count = 6 * 8**2
    fresh = load_or_generate_base_mesh(count, radius_km=3390)
    cached = load_or_generate_base_mesh(count, radius_km=3390)
    assert cached.source == "cached"
    assert cached.radius_km == pytest.approx(3390)
    grid = build_grid_from_elevation(np.zeros((32, 64)), num_nodes=count)
    path = tmp_path / "cvt_mesh.msgpack.gz"
    save_surface_grid(path, grid)
    external = load_plate_mesh(path)
    assert external.grid_id == cached.grid_id == fresh.grid_id == grid.grid_id
    assert external.radius_km != cached.radius_km
    np.testing.assert_array_equal(
        build_raster_grid(cached, 64, 32), build_raster_grid(external, 64, 32)
    )
    old = next(tmp_path.glob("*.npz"))
    with np.load(old) as src:
        fields = dict(src)
    fields["grid_id"] = np.array("other-order:8")
    np.savez(old, **fields)
    regenerated = load_or_generate_base_mesh(count, radius_km=3390)
    assert regenerated.source == "generated" and regenerated.grid_id == cached.grid_id


def test_pixel_edge_roundoff_keeps_the_same_cell_in_both_runtimes() -> None:
    from dreamulator.map.elevation_input import raster_indices

    lon = np.array([-45 - 1e-9, np.nextafter(-45.0, -np.inf), -45.0, 180.0])
    lat = np.array([45 + 1e-9, np.nextafter(45.0, np.inf), 45.0, -90.0])
    x, y = raster_indices(lon, lat, 4096, 2048)
    np.testing.assert_array_equal(x, [1535, 1536, 1536, 4095])
    np.testing.assert_array_equal(y, [511, 512, 512, 2047])
