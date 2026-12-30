"""Geometry and column budgets of mobile material independent of the solver grid."""

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.plate_fan import solve_plate_fan
from dreamulator.map.plate_transport import transport_plates
from dreamulator.map.sphere_points import fibonacci_sphere
from dreamulator.map.terrane import MaterialMesh, _edges, triangle_area_sr


@pytest.mark.parametrize("count", [0, 1, 500])
def test_packed_edge_order_and_inverse_preserve_large_vertex_ids(count):
    triangles = np.random.default_rng(37).integers(0, 400000, size=(count, 3), dtype=np.int32)
    ends = triangles[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2)
    expected, labels = np.unique(np.sort(ends, axis=1), axis=0, return_inverse=True)
    edges, inverse = _edges(triangles)
    np.testing.assert_array_equal(edges, expected, strict=True)
    np.testing.assert_array_equal(inverse, labels.reshape(-1, 3))


def octants():
    vertices = np.array(
        [[1, 0, 0], [0, 1, 0], [-1, 0, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]], float
    )
    faces = np.array([[pole, start, (start + 1) % 4] for pole in (4, 5) for start in range(4)])
    return MaterialMesh(vertices, faces, np.tile([0, 0, 1, 1], 2))


@pytest.mark.parametrize("pole", [[1, 0, 0], [1, 0, 2], [0.7, -0.3, 1.1]])
@pytest.mark.parametrize("bound", [np.pi, 0.42])
def test_known_hemisphere_cut_crosses_whole_edges_vertices_and_interiors(pole, bound):
    mesh = octants().refine(bound)
    score = mesh.vertices @ pole
    result = mesh.cut(score, 0)
    assert abs(result.geometry.area_sr[result.continental].sum() - 2 * np.pi) < 1e-12
    assert len(np.unique(result.component)) == 2
    first, last = result.geometry.neighbours.T
    line = result.geometry.endpoints[result.continental[first] != result.continental[last]]
    np.testing.assert_allclose(result.mesh.vertices[line] @ pole, 0, atol=1e-14)
    np.testing.assert_allclose(
        np.bincount(result.parent_face, weights=result.geometry.area_sr),
        triangle_area_sr(mesh.vertices[mesh.triangles]),
        rtol=0,
        atol=1e-13,
    )
    assert mesh.threshold(score, 0.5) == pytest.approx(0, abs=1e-12)


@pytest.mark.parametrize("fraction", [0.033, 0.29, 0.81])
def test_refinement_preserves_fan_area_and_arbitrary_budget(fraction):
    fan = solve_plate_fan(fibonacci_sphere(23))
    mesh = fan.material_mesh().refine(0.23)
    assert (
        np.max(
            np.linalg.norm(
                mesh.vertices[mesh.triangles] - mesh.vertices[np.roll(mesh.triangles, 1, axis=1)],
                axis=-1,
            )
        )
        <= 2 * np.sin(0.23 / 2) + 1e-12
    )
    score = mesh.vertices[:, 0] + 0.2 * mesh.vertices[:, 2] ** 2
    level = mesh.threshold(score, fraction)
    result = mesh.cut(score, level)
    assert abs(result.geometry.area_sr[result.continental].sum() / (4 * np.pi) - fraction) < 1e-12
    np.testing.assert_allclose(
        np.bincount(result.mesh.plate, weights=result.geometry.area_sr),
        fan.area_sr,
        rtol=0,
        atol=1e-12,
    )
    rotation = Rotation.from_rotvec([0.6, 0.7, -0.1])
    other = MaterialMesh(
        rotation.apply(mesh.vertices), mesh.triangles[::-1, ::-1], mesh.plate[::-1]
    )
    assert other.threshold(score, fraction) == pytest.approx(level, abs=1e-12)
    changed = other.cut(score, level)
    for output in (result, changed):
        land = output.continental
        areas = np.bincount(
            output.mesh.plate[land], weights=output.geometry.area_sr[land], minlength=len(fan.sites)
        )
        if output is result:
            original = areas
        else:
            np.testing.assert_allclose(areas, original, atol=1e-13, rtol=0)


def test_split_parent_preserves_mass_when_daughters_diverge_and_others_overlap():
    mesh = octants().refine(0.45)
    result = mesh.cut(mesh.vertices[:, 0], 0.35)
    geometry = result.geometry
    land = result.continental
    assert len(np.unique(result.component[land])) == 1
    assert set(result.mesh.plate[land]) == {0, 1}
    assert len(result.split_contacts()) > 0
    height = np.where(land, 35.0, 7.0)
    density = np.where(land, 2800.0, 2900.0)
    mass = result.mass_kg(height, density, radius_km=3)
    assert mass[land].sum() == pytest.approx(geometry.area_sr[land].sum() * 9 * 35 * 2800 * 1e9)
    motion = Rotation.from_rotvec([[0, 0, 0.13], [0, 0, -0.13]]).as_matrix()
    moved = transport_plates(
        geometry.centres,
        geometry.vertices,
        result.mesh.triangles.tolist(),
        result.mesh.plate,
        motion,
        radius_km=3,
    )
    assert moved.gap_km2 == pytest.approx(2 * 0.26 * 9, abs=1e-10)
    assert len(moved.overlaps) == 1
    assert not np.any(land[moved.overlaps[0].cells])
    summed = moved.exclusive_km2.copy()
    np.add.at(summed, moved.overlaps[0].cells, moved.overlaps[0].area_km2[:, None])
    np.testing.assert_allclose(summed * height * density * 1e9, mass, rtol=1e-11)


def test_interface_refinement_shares_midpoints_and_preserves_ownership():
    mesh = octants().refine(0.37)
    labels = mesh.vertices[:, 0] > 0.3
    changed = mesh.refine_interfaces(labels)
    assert len(mesh.triangles) < len(changed.triangles) < 4 * len(mesh.triangles)
    np.testing.assert_array_equal(changed.vertices[: len(mesh.vertices)], mesh.vertices)
    assert len(np.unique(changed.vertices, axis=0)) == len(changed.vertices)
    np.testing.assert_allclose(
        np.bincount(changed.plate, weights=changed.partition().area_sr),
        np.bincount(mesh.plate, weights=mesh.partition().area_sr),
        rtol=0,
        atol=1e-12,
    )
    assert mesh.refine_interfaces(np.zeros(len(labels))) is mesh
    with pytest.raises(ValueError, match="per vertex"):
        mesh.refine_interfaces(labels[:-1])


@pytest.mark.parametrize("radius_deg, expected", [(35, 2), (55, 1)])
def test_resampling_competing_caps_rejects_false_bridge_but_keeps_overlap(radius_deg, expected):
    mesh = octants()
    cores = mesh.vertices[:2]
    threshold = np.cos(np.radians(radius_deg))
    scores = mesh.vertices @ cores.T
    original = mesh.cut(scores.max(axis=1), threshold)
    assert len(np.unique(original.component[original.continental])) == 1
    finer = mesh.refine_interfaces(scores.argmax(axis=1))
    result = finer.cut((finer.vertices @ cores.T).max(axis=1), threshold)
    assert len(np.unique(result.component[result.continental])) == expected


def test_no_fake_contour_on_flat_scores_or_missing_material():
    mesh = octants()
    with pytest.raises(ValueError, match="flat"):
        mesh.threshold(np.ones(6), 0.5)
    with pytest.raises(ValueError, match="finite score"):
        mesh.cut(np.full(6, np.nan), 0.1)
    result = mesh.cut(mesh.vertices[:, 0], 0)
    with pytest.raises(ValueError, match="thickness"):
        result.mass_kg(np.ones(8), np.zeros(8), radius_km=1)


@pytest.mark.parametrize("level, expected", [(0.65, 2), (0.35, 1)])
def test_competition_distinguishes_a_strait_from_an_overlap_on_the_same_edge(level, expected):
    mesh = octants()
    fields = mesh.vertices[:, :2]
    separate = mesh.envelope(fields).cut(level)
    assert len(np.unique(separate.component[separate.continental])) == expected
    assert len(np.unique(separate.component[~separate.continental])) == 1
    if expected == 2:
        independent = [mesh.cut(field, level) for field in fields.T]
        area = sum(part.geometry.area_sr[part.continental].sum() for part in independent)
        assert separate.geometry.area_sr[separate.continental].sum() == pytest.approx(
            area, abs=1e-13
        )


def test_three_sources_can_enclose_water_inside_one_original_face():
    mesh = octants()
    envelope = mesh.envelope(mesh.vertices)
    result = envelope.cut(0.4)
    assert len(np.unique(result.component[~result.continental])) == 2
    inside = (result.parent_face == 0) & ~result.continental
    assert np.any(inside)
    corners = result.mesh.vertices[result.mesh.triangles[inside]]
    assert np.all(corners > 0)
    assert np.all(corners / corners.sum(axis=2, keepdims=True) <= 0.4 + 1e-14)
    np.testing.assert_allclose(
        np.bincount(result.parent_face, weights=result.geometry.area_sr),
        triangle_area_sr(mesh.vertices[mesh.triangles]),
        atol=1e-13,
        rtol=0,
    )


def test_source_order_and_radial_subdivision_do_not_change_the_solved_budget():
    mesh = octants()
    rng = np.random.default_rng(426)
    scores = rng.normal(size=(len(mesh.vertices), 5))
    rotation = Rotation.from_rotvec([0.3, 0.7, 1.2])
    other = MaterialMesh(rotation.apply(mesh.vertices), mesh.triangles[:, ::-1], mesh.plate)
    target = 0.37
    baseline = mesh.envelope(scores)
    level = baseline.threshold(target)
    for current, order in ((mesh, np.arange(5)), (other, rng.permutation(5))):
        fields = current.envelope(scores[:, order])
        assert fields.threshold(target) == pytest.approx(level, abs=1e-12)
        result = fields.cut(level)
        assert result.geometry.area_sr[result.continental].sum() == pytest.approx(
            4 * np.pi * target, abs=1e-12
        )
        np.testing.assert_array_equal(result.mesh.plate, mesh.plate[result.parent_face])
        source = current.triangles[result.parent_face]
        weights = np.linalg.solve(
            current.vertices[source].transpose(0, 2, 1), result.geometry.centres[:, :, None]
        )[:, :, 0]
        weights /= weights.sum(axis=1, keepdims=True)
        original = np.einsum("ij,ijk->ik", weights, scores[source])
        np.testing.assert_array_equal(order[result.source], original.argmax(axis=1))
        np.testing.assert_array_equal(result.continental, original.max(axis=1) >= level)


def test_sparse_envelope_keeps_face_order_and_preserves_read_only_scores():
    mesh = octants().refine(0.7)
    scores = np.column_stack((np.zeros(len(mesh.vertices)), mesh.vertices - 0.75))
    scores.flags.writeable = False
    envelope = mesh.envelope(scores)
    assert len(envelope.mesh.vertices) > len(mesh.vertices)
    assert np.all(np.diff(envelope.parent_face) >= 0)
    unchanged = np.flatnonzero(np.bincount(envelope.parent_face) == 1)
    assert len(unchanged)
    np.testing.assert_array_equal(
        envelope.mesh.triangles[np.isin(envelope.parent_face, unchanged)], mesh.triangles[unchanged]
    )
    np.testing.assert_array_equal(envelope.scores[: len(scores)], scores.max(axis=1))


def test_envelope_validates_sources_and_keeps_first_of_identical_fields():
    mesh = octants()
    single = mesh.vertices[:, 0]
    for scores in (single[:, None], np.column_stack((single, single))):
        envelope = mesh.envelope(scores)
        np.testing.assert_array_equal(envelope.source, 0)
        np.testing.assert_array_equal(envelope.mesh.triangles, mesh.triangles)
        assert envelope.threshold(0.31) == mesh.threshold(single, 0.31)
    for invalid in (single, np.zeros((6, 0)), np.full((6, 2), np.inf), np.zeros((5, 2))):
        with pytest.raises(ValueError, match="finite scores"):
            mesh.envelope(invalid)
    with pytest.raises(ValueError, match="finite contour"):
        envelope.cut(np.nan)
