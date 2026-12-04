"""Segmentation invariants on a small synthetic mesh."""

from __future__ import annotations

import numpy as np

from dreamulator.map.plate_inference.mesh import boundary_mask, generate_plate_mesh
from dreamulator.map.plate_inference.segmentation import segment_plates
from dreamulator.map.plate_inference.types import SegmentationParams


def _run():
    mesh = generate_plate_mesh(320, lloyd_iterations=1)
    field = np.where(np.abs(mesh.lat) < 8.0, 0.9, 0.08).astype(np.float64)
    params = SegmentationParams(init_regions=24, stop_confidence=0.45, smooth_passes=1)
    return mesh, segment_plates(field, mesh, params)


def test_labels_are_dense_and_topology_is_clean() -> None:
    mesh, result = _run()
    labels = result.labels
    assert labels.shape == (mesh.num_cells,)
    assert int(labels.min()) == 0
    assert int(labels.max()) + 1 == len(np.unique(labels))
    assert 2 <= len(np.unique(labels)) <= 8
    assert boundary_mask(mesh, labels).any()

    for pid in np.unique(labels):
        ids = np.flatnonzero(labels == pid)
        neighbors = set()
        for c in ids:
            for nb in mesh.neighbors[mesh.offsets[c] : mesh.offsets[c + 1]]:
                if labels[nb] != pid:
                    neighbors.add(int(labels[nb]))
        assert len(neighbors) != 1, f"plate {pid} has a single neighbour"


def test_segmentation_is_deterministic() -> None:
    _, a = _run()
    _, b = _run()
    np.testing.assert_array_equal(a.labels, b.labels)
