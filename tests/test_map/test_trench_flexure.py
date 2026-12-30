"""Trench flexure of the subducting plate (map/trench_flexure.py)."""

from __future__ import annotations

import numpy as np
import pytest

from dreamulator.map.orogen_contract import build_orogen_contract, contact_polarity
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_pipeline import run_terrain_pipeline
from dreamulator.map.trench_flexure import (
    AXIS_DEFLECTION_M,
    cell_mean_factor,
    flexural_parameter_km,
    point_deflection_m,
    trench_relief,
    trench_sources,
)

TINY = dict(num_nodes=6 * 22**2, num_plates=8, seed=7, tectonic_duration_my=20.0)


def test_flexural_parameter_earth_and_gravity_scaling() -> None:
    # Te = 25 km, E = 70 GPa, ν = 0.25, ρm − ρw = 2270 kg/m³ → α ≈ 65 km on Earth
    assert flexural_parameter_km(9.81) == pytest.approx(64.6, abs=0.3)
    assert flexural_parameter_km(2 * 9.81) == pytest.approx(64.6 * 2**-0.25, abs=0.3)


def test_point_profile_and_outer_rise() -> None:
    alpha = flexural_parameter_km(9.81)
    phase = np.array([0, 0.5, 0.74, 0.75, 0.76, 1, 1.5, 2]) * np.pi
    profile = point_deflection_m(phase * alpha, alpha)
    assert profile[0] == -AXIS_DEFLECTION_M
    assert profile[1] == pytest.approx(0.0, abs=1e-10)
    assert profile.argmax() == 3
    assert profile[3] == pytest.approx(AXIS_DEFLECTION_M * np.exp(-0.75 * np.pi) / np.sqrt(2))
    np.testing.assert_array_equal(profile[-2:], 0.0)


def test_point_profile_recovers_native_means() -> None:
    alpha = flexural_parameter_km(10.0)
    width = 54.0
    end = 1.5 * np.pi * alpha
    start = np.array([0.0, width, 2 * width, end - 10, end + 10])
    nodes, weights = np.polynomial.legendre.leggauss(12)
    active = np.clip(end - start, 0.0, width)
    samples = start[:, None] + active[:, None] * (nodes + 1) / 2
    mean = (point_deflection_m(samples, alpha) @ weights) * active / (2 * width)
    expected = -AXIS_DEFLECTION_M * cell_mean_factor(start, width, alpha)
    np.testing.assert_allclose(mean, expected, rtol=0, atol=1e-10)


@pytest.mark.parametrize("distance, alpha", [(-1, 65), (np.nan, 65), (0, 0), (1, np.inf)])
def test_point_profile_rejects_invalid_geometry(distance: float, alpha: float) -> None:
    with pytest.raises(ValueError):
        point_deflection_m(np.array([distance]), alpha)


def test_cell_mean_factor() -> None:
    alpha = 64.6
    # 54 km axis cell averages 0.62 of the axis deflection; the next ring 0.10
    assert cell_mean_factor(np.array([0.0]), 54.0, alpha)[0] == pytest.approx(0.617, abs=0.005)
    assert cell_mean_factor(np.array([54.0]), 54.0, alpha)[0] == pytest.approx(0.105, abs=0.005)
    # tiny cells recover the point profile, including the outer rise (negative factor)
    x = np.array([0.0, np.pi * alpha])
    point = np.exp(-x / alpha) * np.cos(x / alpha)
    assert cell_mean_factor(x, 1e-3, alpha) == pytest.approx(point, abs=1e-4)
    # the profile ends at 3π/2·α where w = 0: beyond it nothing
    assert cell_mean_factor(np.array([1.5 * np.pi * alpha + 1.0]), 54.0, alpha)[0] == 0.0


@pytest.fixture(scope="module")
def built():
    cfg = TerrainPipelineConfig(**TINY)
    res = run_terrain_pipeline(
        cfg, stages=["mesh", "plates", "tectonics", "boundaries"], cache=None
    )
    contract = build_orogen_contract(res.mesh, res.plates, cfg.radius_km)
    return cfg, res, contract


def test_polarity_ocean_contacts_faster_plate_down(built) -> None:
    cfg, res, _ = built
    pol = contact_polarity(res.mesh, res.plates, cfg.radius_km)
    pairs: dict[frozenset[str], set[str]] = {}
    for kind, down, over in pol.values():
        assert down != over
        if kind == "ocean":
            pairs.setdefault(frozenset((down, over)), set()).add(down)
    # one down-going plate per ocean–ocean pair
    assert all(len(v) == 1 for v in pairs.values())


def test_trench_only_on_down_going_oceanic_cells(built) -> None:
    cfg, res, contract = built
    sources = trench_sources(res.mesh, res.plates, contract, cfg.radius_km)
    relief, axis, sub = trench_relief(res.mesh, res.plates, contract, cfg.radius_km, 9.81)
    if not sources:
        pytest.skip("tiny world has no subducting oceanic contact")
    cells = res.mesh.cells
    down_plates = set(sources.values())
    touched = np.flatnonzero(relief != 0.0)
    assert sub[touched].all()
    for i in touched:
        assert cells[i].crust_type == "oceanic"
        assert cells[i].plate_id in down_plates
    # moat bounded by the axis deflection; the outer rise is small
    assert relief.min() >= -AXIS_DEFLECTION_M
    assert relief.max() <= 0.05 * AXIS_DEFLECTION_M
    # the axis point lies W0 below the seafloor, i.e. below the cell mean
    ax = np.flatnonzero(np.isfinite(axis))
    assert set(ax.tolist()) == set(sources)
    assert np.allclose(relief[ax] + axis[ax], -AXIS_DEFLECTION_M)
    assert (axis[ax] < 0.0).all()


def test_forearc_wedge(built) -> None:
    import math

    from dreamulator.map.trench_flexure import FOREARC_SLOPE_DEG, forearc

    cfg, res, contract = built
    n = len(res.mesh.cells)
    # This grid samples an oceanic axis for each downgoing plate.
    axis_mean = np.full(n, -40000.0)
    trace = {}
    surface, width = forearc(res.mesh, contract, axis_mean, cfg.radius_km, trace=trace)
    andean = [s for s in contract.segments if s.kind == "andean"]
    if not andean:
        pytest.skip("tiny world has no ocean–continent margin")
    # the wedge reaches sea level at |axis| / tan α
    expect = 40.0 / math.tan(math.radians(FOREARC_SLOPE_DEG))
    assert all(w == pytest.approx(expect) for w in width.values())
    assert set(width) == {k for s in andean for k in s.cell_ids}
    cap = np.isfinite(surface)
    assert cap.any()
    assert (surface[cap] >= -40000.0).all() and (surface[cap] < 6000.0 + 1e-6).all()
    # Nearby arcs can overlap. Every cap must come from an axis on a
    # different plate, even when another zone is subducting at that site.
    cells = res.mesh.cells
    axes = trace["forearc_surface_axis_id"]
    assert np.all((axes >= 0) == cap)
    for k in np.flatnonzero(cap):
        assert cells[axes[k]].plate_id != cells[k].plate_id


def test_continuous_forearc_and_mountain_toe_share_one_axis() -> None:
    from dreamulator.map.trench_flexure import FOREARC_SLOPE_DEG, forearc_coordinates

    slope = np.tan(np.radians(FOREARC_SLOPE_DEG)) * 1000
    bottom = np.array([-150 * slope] * 3 + [100.0])
    distance = np.array([120.0, 150.0, 180.0, 5.0])
    surface, toe = forearc_coordinates(bottom, distance)
    np.testing.assert_allclose(toe, [-30, 0, 30, 5], atol=1e-10)
    np.testing.assert_allclose(surface, slope * toe + np.maximum(bottom, 0), atol=1e-10)
    with pytest.raises(ValueError, match="nonnegative"):
        forearc_coordinates(bottom, -distance)


def test_forearc_trace_distinguishes_width_and_surface() -> None:
    from types import SimpleNamespace

    from dreamulator.map.orogen_contract import OrogenContract, OrogenSegment
    from dreamulator.map.trench_flexure import FOREARC_SLOPE_DEG, forearc

    angles = np.arange(5) * 0.01
    xyz = np.column_stack([np.cos(angles), np.zeros(5), np.sin(angles)])
    cells = [
        SimpleNamespace(
            plate_id=plate,
            crust_type="continental" if plate == "upper" else "oceanic",
            neighbors=[other for other in range(5) if abs(other - index) == 1],
        )
        for index, plate in enumerate(["west", "upper", "upper", "upper", "east"])
    ]
    mesh = SimpleNamespace(cells=cells, cell_xyz=xyz)
    segments = [
        OrogenSegment(plate, "andean", plate, "upper", ids, 1, 1, 1, 1, 0.026)
        for plate, ids in [("west", [0, 1]), ("east", [3, 4])]
    ]
    contract = OrogenContract(segments, {}, {}, [])
    axis = np.array([-1000.0, 0.0, 0.0, 0.0, -6000.0])
    slope = np.tan(np.radians(FOREARC_SLOPE_DEG)) * 1000
    trace: dict[str, np.ndarray] = {}
    surface, widths = forearc(mesh, contract, axis, 6000, trace=trace)
    plain, original = forearc(mesh, contract, axis, 6000)
    np.testing.assert_array_equal(surface, plain)
    assert widths == original
    assert widths[1] == pytest.approx(1000 / slope)
    assert trace["forearc_width_axis_id"][1] == 0
    assert trace["forearc_width_axis_id"][2] == -1
    assert trace["forearc_surface_axis_id"][1] == 4
    assert trace["forearc_surface_distance_km"][1] == pytest.approx(180)
    assert surface[1] == pytest.approx(-6000 + slope * 180)
    forearc(mesh, OrogenContract([], {}, {}, []), axis, 6000, trace=trace)
    assert np.isnan(trace["forearc_surface_distance_km"]).all()
    assert np.all(trace["forearc_surface_axis_id"] == -1)
    assert np.all(trace["forearc_width_axis_id"] == -1)
