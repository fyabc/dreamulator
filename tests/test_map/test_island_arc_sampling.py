"""Local reproducibility of non-catalogue island arcs."""

from types import SimpleNamespace

import numpy as np
import pytest

from dreamulator.map import terrain_synthesizer as terrain
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_synthesizer import _arc_candidate_order


@pytest.mark.parametrize("weighted", [False, True])
def test_candidate_draws_follow_the_cell_not_the_roster_position(weighted):
    rates = np.linspace(0.05, 4, 256)
    cells = list(range(7, 220, 3))

    def ordered(candidates):
        weights = rates[candidates] if weighted else None
        order = _arc_candidate_order(75, len(rates), candidates, weights)
        return np.asarray(candidates)[order].tolist()

    reference = ordered(cells)
    assert sorted(reference) == cells
    assert ordered(cells[::-1]) == reference
    assert [cell for cell in ordered([5, *cells, 229]) if cell in cells] == reference
    assert ordered(cells[1:]) == [cell for cell in reference if cell != cells[0]]
    rates[cells[1]] *= 1000
    assert [cell for cell in ordered(cells) if cell != cells[1]] == [
        cell for cell in reference if cell != cells[1]
    ]


def test_draw_frequency_tracks_relative_weights():
    weights = np.array([1.0, 3.0])
    first = [_arc_candidate_order(seed, 2, [0, 1], weights)[0] for seed in range(4096)]
    assert abs(np.mean(first) - 0.75) < 5 * np.sqrt(0.75 * 0.25 / len(first))


def test_sparse_provinces_do_not_draw_children_from_the_other_hemisphere(monkeypatch):
    centres = []
    points = np.array([[1, 0, 0], [0, 0, 1], [-1, 0, 0], [0, 0, -1]], dtype=float)
    cells = [
        SimpleNamespace(
            plate_id=str(index),
            boundary_type="convergent",
            convergence_rate_cm_yr=5.0,
            crust_type="oceanic",
            neighbors=[(index + 1) % 4],
        )
        for index in range(4)
    ]
    mesh = SimpleNamespace(cells=cells, cell_xyz=points)
    config = TerrainPipelineConfig(
        seed=15,
        island_arc_gap_fraction=0.0,
        island_arc_province_length_km=900,
        island_arc_province_centres_min=5,
        island_arc_province_centres_max=5,
    )

    def neighbours(grid, seeds, radius_km, *, max_dist_km):
        if len(seeds) == len(cells):
            return dict.fromkeys(seeds, config.island_arc_center_offset_km)
        centres.extend(seeds)
        return dict.fromkeys(seeds, 0.0)

    monkeypatch.setattr(terrain, "geodesic_bfs", neighbours)
    terrain._apply_island_arcs(mesh, np.zeros(len(cells)), config)
    assert sorted(centres) == list(range(len(cells)))
