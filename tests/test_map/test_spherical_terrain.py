"""Spherical source continuity and independent exhaustive coastline distances."""

from __future__ import annotations

import numpy as np

from dreamulator.map.paleo_sutures import lonlat_to_xyz
from dreamulator.map.spherical_terrain import SphericalCoastGeometry, SphericalPointTerrainField
from dreamulator.map.terrain_source import SphericalSegmentGeometry


def globe_points(n: int = 300) -> np.ndarray:
    index = np.arange(n)
    z = 1 - 2 * (index + 0.5) / n
    phi = index * np.pi * (3 - np.sqrt(5))
    return np.column_stack([np.sqrt(1 - z * z) * np.cos(phi), np.sqrt(1 - z * z) * np.sin(phi), z])


def test_spherical_interpolation_preserves_vertices_and_convex_combinations() -> None:
    xyz = globe_points()
    data = np.column_stack([xyz[:, 0] * 1000, xyz[:, 2] * 2000])
    field = SphericalPointTerrainField(xyz, data)
    np.testing.assert_allclose(field(xyz), data, atol=1e-8)
    ids = field.faces[:30]
    w = np.array([0.2, 0.3, 0.5])
    q = np.einsum("i,nij->nj", w, xyz[ids])
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    expected = np.einsum("i,nij->nj", w, data[ids])
    np.testing.assert_allclose(field(q), expected, atol=1e-8)
    xyz[:] = 0
    data[:] = 0
    np.testing.assert_allclose(field(q), expected, atol=1e-8)


def test_bucket_index_preserves_face_ties_and_interpolation_weights() -> None:
    from dreamulator.map._spherical_index import TriangleIndex
    from dreamulator.map.terrane import MaterialMesh
    from dreamulator.map.terrane_atlas import locate_faces

    points = globe_points(1400)
    field = SphericalPointTerrainField(points, points)
    geometry = MaterialMesh(points, field.faces, np.zeros(len(field.faces), int)).partition()
    edges = points[geometry.endpoints].sum(axis=1)
    query = np.vstack(
        [points, edges / np.linalg.norm(edges, axis=1, keepdims=True), globe_points(8000)]
    )
    index = TriangleIndex(
        geometry.points.reshape(-1, 3, 3), geometry.centres, geometry.normals.reshape(-1, 3, 3)
    )
    expected = locate_faces(geometry, query)
    np.testing.assert_array_equal(index.find(query, -1e-13), expected)
    np.testing.assert_array_equal(index._find_batched(query, -1e-13), expected)
    dateline = lonlat_to_xyz(np.array([[179.99999, 0], [-180, 0]]))
    seams = np.vstack([np.eye(3), -np.eye(3), dateline])
    np.testing.assert_array_equal(index._find_batched(seams, -1e-13), locate_faces(geometry, seams))
    original, weights = field.locate(query)
    field.index_triangles()
    faces, indexed = field.locate(query)
    np.testing.assert_array_equal(original, faces)
    np.testing.assert_array_equal(weights, indexed)


def test_batched_triangle_index_splits_dense_buckets_and_keeps_empty_queries() -> None:
    from dreamulator.map._spherical_index import TriangleIndex

    vertices = np.tile(np.eye(3), (128, 1, 1))
    centres = np.ones((128, 3)) / np.sqrt(3)
    index = TriangleIndex(vertices, centres, vertices)
    points = np.vstack([np.tile(centres, (6, 1)), -centres[:1]])
    np.testing.assert_array_equal(index._find_batched(points, -1e-13), index.find(points, -1e-13))
    assert index._find_batched(points[:0], -1e-13).shape == (0,)


def test_source_contour_is_on_the_same_reconstructed_surface() -> None:
    xyz = globe_points()
    field = SphericalPointTerrainField(xyz, xyz[:, 0] * 3000)
    segments = field.contour_segments()
    assert len(segments) > 10
    q = segments.mean(axis=1)
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    np.testing.assert_allclose(field(q), 0, atol=1e-8)
    coast = SphericalCoastGeometry(segments, 6371)
    np.testing.assert_allclose(coast.distance_km(q), 0, atol=1e-7)


def test_interior_batches_share_cubics_without_changing_weights_or_edge_limits() -> None:
    from dreamulator.map.spherical_terrain import SphericalC1Field

    points = globe_points(120)
    field = SphericalC1Field(points, np.column_stack((points, points[:, 0] ** 2)))
    generator = np.random.default_rng(14)
    ids = generator.integers(len(field.linear.faces), size=33001)
    weights = generator.uniform(0.1, 1, size=(len(ids), 3))
    query = np.einsum("ni,nij->nj", weights, points[field.linear.faces[ids]])
    query /= np.linalg.norm(query, axis=1, keepdims=True)
    original, bary = field.linear.locate(query)
    field.linear.index_triangles()
    indexed, fast = field.linear.locate(query)
    np.testing.assert_array_equal(ids, original)
    np.testing.assert_array_equal(indexed, original)
    np.testing.assert_array_equal(fast, bary)
    for limit in (False, True):
        result = field.evaluate_located(ids, bary, ids.shape, bound_edge_values=limit)
        parts = [
            field.evaluate_located(ids[part], bary[part], part.shape, bound_edge_values=limit)
            for part in np.array_split(np.arange(len(ids)), 10)
        ]
        np.testing.assert_array_equal(result, np.concatenate(parts))


def test_basis_reconstructs_inactive_bound_responses_continuously() -> None:
    xyz = globe_points()
    field = SphericalPointTerrainField(xyz, xyz[:, 0] * 3000)
    face = field.faces[10]
    proportions = np.array([[0.2, 0.3, 0.5], [0.0, 0.0, 1.0]])
    q = proportions @ field.points[face]
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    vertices, weights = field.basis(q)
    np.testing.assert_array_equal(np.einsum("ni,ni->n", weights, field.values[vertices]), field(q))
    cap = np.full(len(xyz), np.inf)
    cap[face[0]] = 100.0
    response = np.sum(weights * np.maximum(1000.0 - cap[vertices], 0), axis=1)
    np.testing.assert_allclose(response, [180.0, 0.0], atol=1e-7)
    assert (weights >= 0).all()
    np.testing.assert_allclose(weights.sum(axis=1), 1.0, atol=1e-15)


def test_indexed_coast_distances_match_exhaustive_arcs_across_the_dateline() -> None:
    nodes = lonlat_to_xyz(np.array([[165, 70], [175, 71], [-179, 69], [-168, 72], [-160, 65]]))
    arcs = np.stack([nodes[:-1], nodes[1:]], axis=1)
    coast = SphericalCoastGeometry(arcs, 6371)
    q = globe_points(400)
    expected = SphericalSegmentGeometry(arcs).project(q).distance_rad * 6371
    np.testing.assert_allclose(coast.distance_km(q), expected, atol=1e-7)
    limit = 5000.0
    actual = coast.distance_km(q, maximum_km=limit)
    np.testing.assert_allclose(actual[expected <= limit], expected[expected <= limit], atol=1e-7)
    assert np.isinf(actual[expected > limit]).all()


def test_local_weights_preserve_fine_controls_and_spherical_face_interiors() -> None:
    controls = lonlat_to_xyz(np.array([[10.0, 20.0], [10.00002, 20.0], [10.0, 20.0001]]))
    xyz = np.r_[globe_points(), controls]
    values = np.r_[np.zeros(300), [-130.0, 0.0, 100.0]]
    field = SphericalPointTerrainField(xyz, values, stable_weights=True)
    np.testing.assert_allclose(field(xyz), values, rtol=0, atol=1e-7)
    faces = field.faces[np.all(field.faces >= 300, axis=1)]
    assert len(faces) == 1
    weights = np.array([0.2, 0.3, 0.5])
    q = np.einsum("i,nij->nj", weights, xyz[faces])
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    expected = np.einsum("i,ni->n", weights, values[faces])
    np.testing.assert_allclose(field(q), expected, rtol=0, atol=1e-6)


def test_local_face_walk_resolves_dense_curve_triangle_interiors() -> None:
    controls = lonlat_to_xyz(np.column_stack([np.linspace(-5, 5, 1201), np.zeros(1201)]))
    xyz = np.r_[globe_points(), controls]
    values = xyz[:, 2] * 1200 + xyz[:, 1] * 340
    field = SphericalPointTerrainField(xyz, values, stable_weights=True)
    faces = field.faces[np.any(field.faces >= 300, axis=1)]
    weights = np.array([0.15, 0.35, 0.5])
    q = np.einsum("i,nij->nj", weights, xyz[faces])
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    expected = np.einsum("i,ni->n", weights, values[faces])
    np.testing.assert_allclose(field(q), expected, rtol=0, atol=1e-7)
    np.testing.assert_allclose(
        field(q), np.concatenate([field(p) for p in np.array_split(q, 5)]), rtol=0, atol=1e-10
    )


def test_c1_field_reproduces_vertices_and_joins_faces_smoothly() -> None:
    from dreamulator.map.spherical_terrain import SphericalC1Field

    xyz = globe_points(2000)
    smooth = np.sin(3 * xyz[:, 0]) * np.cos(2 * xyz[:, 1]) + xyz[:, 2] ** 2
    field = SphericalC1Field(xyz, np.column_stack([smooth * 1000, xyz[:, 0]]))
    np.testing.assert_allclose(field(xyz), np.column_stack([smooth * 1000, xyz[:, 0]]), atol=1e-6)
    # Off-vertex accuracy beats the linear reconstruction on the same faces.
    rng = np.random.default_rng(4)
    q = rng.normal(size=(4000, 3))
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    truth = (np.sin(3 * q[:, 0]) * np.cos(2 * q[:, 1]) + q[:, 2] ** 2) * 1000
    c1 = np.abs(field(q)[:, 0] - truth).max()
    linear = np.abs(field.linear(q)[:, 0] - truth).max()
    assert c1 < 0.35 * linear
    # The located fast path must reproduce the direct call exactly; it lets
    # per-face clipping reuse the locate instead of running it twice per pixel.
    ids, bary = field.linear.locate(q)
    np.testing.assert_array_equal(field(q), field.evaluate_located(ids, bary, ids.shape))
    # Directional derivative across a shared edge agrees from both faces.
    face = field.linear.faces[50]
    a, b = field.linear.points[face[0]], field.linear.points[face[1]]
    mid = (a + b) / np.linalg.norm(a + b)
    tangent = np.cross(mid, b - a)
    tangent /= np.linalg.norm(tangent)
    h = 1e-5
    sides = []
    for sign in (1, -1):
        near = mid + sign * h * tangent
        far = mid + sign * 2 * h * tangent
        near, far = (p / np.linalg.norm(p) for p in (near, far))
        sides.append((field(far[None])[0, 0] - field(near[None])[0, 0]) / h * sign)
    jump_c1 = abs(sides[0] - sides[1])
    lin = []
    for sign in (1, -1):
        near = mid + sign * h * tangent
        far = mid + sign * 2 * h * tangent
        near, far = (p / np.linalg.norm(p) for p in (near, far))
        lin.append((field.linear(far[None])[0, 0] - field.linear(near[None])[0, 0]) / h * sign)
    assert jump_c1 < 1e-3 * max(abs(lin[0] - lin[1]), 1.0) + 1e-2


def test_limited_cubic_has_one_bounded_value_on_each_shared_edge() -> None:
    from dreamulator.map.spherical_terrain import SphericalC1Field

    points = globe_points(160)
    height = np.random.default_rng(42).normal(size=len(points)) * 2000
    field = SphericalC1Field(points, np.column_stack((height, np.full(len(points), 37))))
    single = SphericalC1Field(points, height)
    faces = field.linear.faces
    edges = np.sort(faces[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
    order = np.lexsort(edges.T[::-1]).reshape(-1, 2)
    vertices = edges[order[:, 0]]
    values = height[vertices]
    escaped = False
    for pos in (0.0, 0.15, 0.5, 0.81, 1.0):
        results = []
        for ids in (order // 3).T:
            weights = (faces[ids] == vertices[:, 0, None]) * (1 - pos)
            weights += (faces[ids] == vertices[:, 1, None]) * pos
            actual = field.evaluate_located(ids, weights, ids.shape, bound_edge_values=True)
            scalar = single.evaluate_located(ids, weights, ids.shape, bound_edge_values=True)
            np.testing.assert_allclose(actual[:, 0], scalar, atol=1e-9)
            np.testing.assert_allclose(actual[:, 1], 37, atol=1e-12)
            raw = single.evaluate_located(ids, weights, ids.shape)
            expected = np.clip(raw, values.min(axis=1), values.max(axis=1))
            escaped |= bool(np.any(abs(raw - expected) > 1))
            np.testing.assert_allclose(scalar, expected, atol=1e-9)
            if pos in (0.0, 1.0):
                np.testing.assert_allclose(scalar, values[:, int(pos)], atol=1e-9)
            results.append(actual)
        np.testing.assert_allclose(*results, atol=1e-9)
    assert escaped


def test_edge_limiter_keeps_subtriangle_joins_and_batch_order() -> None:
    from dreamulator.map.spherical_terrain import SphericalC1Field

    points = globe_points(100)
    field = SphericalC1Field(points, np.random.default_rng(3).normal(size=len(points)))
    ids = np.arange(len(field.linear.faces))
    for axis in range(3):
        centre = np.roll([0.6, 0.2, 0.2], axis)
        delta = np.roll([0, 1e-10, -1e-10], axis)
        values = []
        for shift in (delta, -delta, np.zeros(3)):
            weights = np.tile(centre + shift, (len(ids), 1))
            result = field.evaluate_located(ids, weights, ids.shape, bound_edge_values=True)
            pieces = [
                field.evaluate_located(batch, weights[batch], batch.shape, bound_edge_values=True)
                for batch in np.array_split(ids[::-1], 7)
            ]
            np.testing.assert_array_equal(result, np.concatenate(pieces)[::-1])
            values.append(result)
        np.testing.assert_allclose(values[0], values[1], atol=1e-8, rtol=0)
        np.testing.assert_allclose(values[0], values[2], atol=1e-8, rtol=0)
