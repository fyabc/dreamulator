import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.plate_fan import solve_plate_fan
from dreamulator.map.sphere_points import fibonacci_sphere
from dreamulator.map.terrane import MaterialMesh, triangle_area_sr
from dreamulator.map.terrane_assembly import TerraneSeeds, assemble_terranes, attach_terranes


def frames():
    return dict(
        cores_xyz=np.eye(3)[:2],
        axes_xyz=np.eye(3)[1:],
        groups=np.array([0, 0, 1, 0]),
        shares=np.array([0.06, 0.018, 0.1, 0.012]),
        aspects=np.array([1.9, 1.5, 1.4, 1.2]),
        positions=np.array([0, 0.31, 0, 0.72]),
        samples=512,
    )


def test_satellites_continue_tips_but_primary_assembly_is_unchanged():
    data = frames()
    data["positions"][-1] = 0.0
    original = attach_terranes(**data)
    trial = attach_terranes(**data, primary=np.array([True, True, True, False]))
    np.testing.assert_array_equal(original.axes[:-1], trial.axes[:-1])
    np.testing.assert_array_equal(original.centres, trial.centres)
    assert abs(original.axes[-1] @ trial.axes[-1]) < 0.99
    np.testing.assert_allclose(np.sum(trial.axes * trial.centres, axis=1), 0, atol=1e-12)


def test_attached_centres_are_exposed_and_geometry_is_rotation_equivariant():
    data = frames()
    seeds = attach_terranes(**data)
    np.testing.assert_array_equal(seeds.parents[:3], [-1, 0, -1])
    assert seeds.parents[3] in (0, 1)
    cost = seeds.costs(seeds.centres)
    for index in (1, 3):
        parent = seeds.parents[index]
        assert cost[index, parent] == pytest.approx(seeds.shares[parent], abs=1e-5)
        assert np.all(cost[index, :parent] >= seeds.shares[:parent] - 1e-5)
    rotation = Rotation.from_rotvec([1.13, 0.58, -0.99])
    for key in ("cores_xyz", "axes_xyz"):
        data[key] = rotation.apply(data[key])
    other = attach_terranes(**data)
    np.testing.assert_array_equal(other.parents, seeds.parents)
    np.testing.assert_allclose(other.centres, rotation.apply(seeds.centres), atol=1e-13)
    np.testing.assert_allclose(other.axes, rotation.apply(seeds.axes), atol=1e-13)


def test_round_terrane_cost_is_spherical_cap_area_including_antipode():
    seeds = attach_terranes(**{**frames(), "aspects": np.ones(4)})
    points = np.vstack((seeds.centres, -seeds.centres, fibonacci_sphere(500)))
    np.testing.assert_allclose(seeds.costs(points), (1 - points @ seeds.centres.T) / 2, atol=1e-14)


def test_exclusive_areas_preserve_plates_and_are_independent_of_source_order():
    mesh = solve_plate_fan(fibonacci_sphere(11)).material_mesh().refine(0.17)
    seeds = attach_terranes(**frames())
    fitted = assemble_terranes(mesh, seeds)
    original = mesh.partition().area_sr
    envelope = fitted.envelope
    area = envelope.mesh.partition().area_sr
    np.testing.assert_allclose(
        np.bincount(envelope.parent_face, weights=area), original, atol=1e-12
    )
    np.testing.assert_array_equal(envelope.mesh.plate, mesh.plate[envelope.parent_face])
    np.testing.assert_allclose(
        np.bincount(envelope.source, weights=area) / (4 * np.pi),
        np.r_[1 - seeds.shares.sum(), seeds.shares],
        atol=1e-10,
        rtol=0,
    )
    reversed_seeds = TerraneSeeds(
        seeds.centres[::-1],
        seeds.axes[::-1],
        seeds.aspect[::-1],
        seeds.shares[::-1],
        np.where(seeds.parents[::-1] < 0, -1, len(seeds.shares) - 1 - seeds.parents[::-1]),
    )
    other = assemble_terranes(mesh, reversed_seeds)
    np.testing.assert_allclose(other.levels[::-1], fitted.levels, atol=1e-10, rtol=0)
    reversed_mesh = other.envelope.mesh
    reverse_area = triangle_area_sr(reversed_mesh.vertices[reversed_mesh.triangles])
    np.testing.assert_allclose(
        np.bincount(other.envelope.source, weights=reverse_area)[:0:-1] / (4 * np.pi),
        seeds.shares,
        atol=1e-10,
        rtol=0,
    )


@pytest.mark.parametrize(
    "changes",
    [
        dict(axes_xyz=np.eye(3)[:2]),
        dict(samples=2),
        dict(aspects=np.ones(3)),
        dict(shares=np.array([0.01, 0, 0.03, 0.2])),
        dict(shares=np.ones(4)),
        dict(groups=np.zeros(4, dtype=int)),
        dict(positions=np.ones(4)),
    ],
)
def test_invalid_attachment_inputs_fail_before_solving(changes):
    with pytest.raises(ValueError):
        attach_terranes(**{**frames(), **changes})


def test_terrane_preferences_reject_broadcasting_and_nonfinite_values():
    mesh = solve_plate_fan(fibonacci_sphere(11)).material_mesh()
    seeds = attach_terranes(**frames())
    for values in (np.ones((len(mesh.vertices), 1)), np.full((len(mesh.vertices), 4), np.nan)):
        with pytest.raises(ValueError, match="finite preference"):
            assemble_terranes(mesh, seeds, preference=values)


def test_partial_cover_cannot_be_used_as_a_global_budget():
    mesh = MaterialMesh(np.eye(3), np.array([[0, 1, 2]]), np.array([0]))
    with pytest.raises(ValueError, match="full sphere"):
        assemble_terranes(mesh, attach_terranes(**frames()))
