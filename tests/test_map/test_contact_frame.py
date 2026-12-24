"""Order-independent contact ownership on finite, oriented great-circle arcs."""

import numpy as np
import pytest

from dreamulator.map.contact_frame import ContactFrame, FootKind
from dreamulator.map.display_raster import _lonlat_to_xyz
from dreamulator.map.plate_footprint import PlateContacts

RADIUS = 6817.0


def local(*pairs):
    points = np.column_stack((np.ones(len(pairs)), np.array(pairs)))
    return points / np.linalg.norm(points, axis=1, keepdims=True)


def frame(points, edges, source=None, *, reverse=False, sides=None):
    nodes = np.asarray(edges)
    names = np.array([f"v{index}" for index in range(len(points))])
    labels = np.array(sides if sides is not None else [["north", "south"]] * len(edges))
    lineage = np.array(source if source is not None else ["axis"] * len(edges))
    if reverse:
        nodes, labels, lineage = nodes[::-1, ::-1], labels[::-1, ::-1], lineage[::-1]
    contacts = PlateContacts(names[nodes], points[nodes], labels, np.zeros_like(nodes))
    return ContactFrame(contacts, lineage, radius_km=RADIUS)


@pytest.mark.parametrize("reverse", [True, False])
def test_subdividing_a_finite_axis_preserves_its_side_source_and_distance(reverse):
    points = local((-0.5, 0), (0, 0), (0.5, 0))
    query = local((-0.2, 0.1), (0, -0.1), (0, 0), (0.2, -0.1), (0.6, 0.1))
    first = frame(points, [[0, 2]]).measure(query)
    split = frame(points, [[0, 1], [1, 2]], reverse=reverse).measure(query)
    assert split.kind.tolist() == [
        FootKind.INTERIOR,
        FootKind.JOIN,
        FootKind.JOIN,
        FootKind.INTERIOR,
        FootKind.TERMINAL,
    ]
    assert split.plate.tolist() == ["north", "south", "", "south", ""]
    assert split.source.tolist() == ["axis"] * 4 + [""]
    np.testing.assert_array_equal(split.source, first.source)
    np.testing.assert_array_equal(split.plate, first.plate)
    np.testing.assert_allclose(split.distance_km, first.distance_km, atol=1e-9, rtol=0)
    expected = np.arcsin(abs(query[:-1, 2])) * RADIUS
    np.testing.assert_allclose(split.distance_km[:-1], expected, atol=1e-9, rtol=0)
    near = frame(points, [[0, 1], [1, 2]], reverse=reverse).measure(local((1e-8, 0.1)))
    assert near.kind[0] == FootKind.INTERIOR and near.plate[0] == "north"


@pytest.mark.parametrize("reverse", [False, True])
def test_outside_corner_retains_both_arms_and_inside_tie_is_ambiguous(reverse):
    points = local((-0.25, 0), (0, 0), (0, 0.25))
    geometry = frame(points, [[0, 1], [1, 2]], reverse=reverse)
    query = local((0.1, -0.1), (-0.1, 0.1), (1e-9, -1e-9))
    result = geometry.measure(query)
    assert result.kind.tolist() == [FootKind.JOIN, FootKind.AMBIGUOUS, FootKind.JOIN]
    assert result.plate.tolist() == ["south", "", "south"]
    assert result.assigned.tolist() == [True, False, True]
    assert result.arcs.tolist() == [[0, 1], [-1, -1], [0, 1]]
    assert result.distance_km[2] == pytest.approx(RADIUS * np.sqrt(2) * 1e-9, abs=1e-12)
    assert result.distance_km[0] == pytest.approx(RADIUS * np.arctan(np.sqrt(0.02)))


def test_unsupported_arc_blocks_nearer_valid_sources_including_at_its_nodes():
    points = local((-0.4, 0), (-0.1, 0), (0.1, 0), (0.4, 0))
    geometry = frame(points, [[0, 1], [1, 2], [2, 3]], ["axis", "", "axis"])
    result = geometry.measure(local((-0.1, 0.03), (0.01, 0.03), (0.1, 0.03), (0.3, 0.03)))
    assert result.kind.tolist() == [FootKind.GAP] * 3 + [FootKind.INTERIOR]
    assert result.source.tolist() == ["", "", "", "axis"]
    assert np.all(result.distance_km[:3] < 205)
    remote = geometry.measure(local((0.02, 0.03)), maximum_km=10)
    assert remote.kind[0] == FootKind.OUTSIDE and np.isinf(remote.distance_km[0])


def test_three_arms_and_two_unrelated_axes_do_not_form_a_joint_source():
    points = local((-0.4, 0), (0, 0), (0.4, 0), (0, 0.3))
    query = points[1:2]
    triple = frame(points, [[0, 1], [1, 2], [1, 3]])
    assert triple.measure(query).kind[0] == FootKind.JUNCTION
    change = frame(points, [[0, 1], [1, 2]], ["old", "active"])
    assert change.measure(query).kind[0] == FootKind.TRANSITION
    flipped = frame(points, [[0, 1], [2, 1]])
    assert flipped.measure(query).kind[0] == FootKind.TRANSITION
    nearby = local((-0.5, -0.1), (0.5, -0.1), (-0.5, 0.1), (0.5, 0.1))
    separate = frame(nearby, [[0, 1], [2, 3]])
    assert separate.measure(query).kind[0] == FootKind.AMBIGUOUS


def test_closed_loop_across_date_line_and_over_pole():
    ring = _lonlat_to_xyz(np.array([-135, -45, 45, 135]), np.zeros(4))
    closed = frame(ring, [[0, 1], [1, 2], [2, 3], [3, 0]])
    query = _lonlat_to_xyz(np.array([180, -180, 45, 0]), np.array([4, -4, 4, 90]))
    result = closed.measure(query)
    np.testing.assert_allclose(result.distance_km, RADIUS * np.radians([4, 4, 4, 90]), atol=1e-8)
    assert result.kind.tolist() == [
        FootKind.INTERIOR,
        FootKind.INTERIOR,
        FootKind.JOIN,
        FootKind.AMBIGUOUS,
    ]
    polar = _lonlat_to_xyz(np.array([0, 0, 180]), np.array([75, 90, 75]))
    over = frame(polar, [[0, 1], [1, 2]])
    foot = over.measure(_lonlat_to_xyz(np.array([90]), np.array([89])))
    assert foot.kind[0] == FootKind.JOIN
    assert foot.distance_km[0] == pytest.approx(RADIUS * np.radians(1))


def test_reject_shared_node_drift_and_duplicate_arc():
    points = local((-0.3, 0), (0, 0), (0.3, 0))
    with pytest.raises(ValueError, match="Duplicate"):
        frame(points, [[0, 1], [1, 0]])
    network = PlateContacts(
        np.array([["a", "b"], ["b", "c"]]),
        points[[[0, 1], [2, 0]]],
        np.array([["north", "south"]] * 2),
        np.zeros((2, 2), int),
    )
    with pytest.raises(ValueError, match="Inconsistent"):
        ContactFrame(network, np.array(["axis", "axis"]), radius_km=RADIUS)
