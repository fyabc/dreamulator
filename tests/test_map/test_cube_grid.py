from __future__ import annotations

import math

import numpy as np
import pytest

from dreamulator.map.cube_grid import (
    FRAMES,
    JOINS,
    ROOT,
    CubeGrid,
    Edge,
    Tile,
    area_block,
    direction,
    edge_indices,
    face_areas_km2,
    from_engine_xyz,
    interpolate,
    inverse,
    pixel_directions,
    pixel_stencils,
    shared_face_areas,
    solid_angle,
    unfolded_pixels,
)
from dreamulator.map.cube_refinement import adoption_tiles
from dreamulator.map.native_adoption import corner_field
from dreamulator.map.pipeline_types import lonlat_to_xyz
from dreamulator.map.ridge_surface import _positions, _strip_pixels, _window


@pytest.mark.parametrize("size", [7, 127, 256])
def test_cube_strip_keeps_the_exact_profile_in_window_order(size: int) -> None:
    shape = (6, size, size)
    generator = np.random.default_rng(42)
    for center in ([1, 1, 1], [-1, 0, 0], [0, 1, 0], [0, -1, 1]):
        axis = np.asarray(center) / np.linalg.norm(center)
        normal = np.cross(axis, generator.normal(size=3))
        normal /= np.linalg.norm(normal)
        pixels = _window(axis, 0.56, shape)
        for lower, upper in ((-0.15, 0.03), (0.2, 0.24), (-2.0, -0.4)):
            retained = _strip_pixels(pixels, size, normal, lower, upper)
            across = np.arcsin(np.clip(_positions(pixels, shape) @ normal, -1, 1))
            inside = (across >= lower) & (across < upper)
            np.testing.assert_array_equal(
                retained[np.isin(retained, pixels[inside])], pixels[inside]
            )
            if size >= 127:
                assert len(retained) < len(pixels)


def test_rectangular_axes_match_direct_spherical_positions():
    shape = (97, 194)
    pixels = np.arange(np.prod(shape))
    rows, cols = np.divmod(pixels, shape[1])
    direct = lonlat_to_xyz(
        (cols + 0.5) * (360 / shape[1]) - 180, 90 - (rows + 0.5) * (180 / shape[0])
    )
    np.testing.assert_array_equal(_positions(pixels, shape), np.column_stack(direct))


def test_mixed_faces_only_rotate_border_stencils():
    size = 7
    faces = np.arange(6)[:, None].repeat(25, axis=1)
    coords = np.array(np.meshgrid(*([np.linspace(0, 1, 5)] * 2))).reshape(2, -1).T
    coordinates = np.broadcast_to(coords, (*faces.shape, 2))
    values = np.random.default_rng(22).normal(size=(6 * size**2, 2))
    expected = np.zeros((*faces.shape, 2))
    for face in range(6):
        positions = coords * size - 0.5
        left, top = np.floor(positions).astype(int).T
        for across, down in ((0, 0), (0, 1), (1, 0), (1, 1)):
            side, col, row = unfolded_pixels(face, size, left + across, top + down)
            delta = positions - np.column_stack((left + across, top + down))
            weight = np.prod(1 - np.abs(delta), axis=1)
            expected[face] += weight[:, None] * values[(side * size + row) * size + col]
    actual = interpolate(faces, coordinates, size, values.__getitem__, channels=2)
    np.testing.assert_array_equal(expected, actual)


@pytest.mark.parametrize("size", [37, 12800, 307200])
def test_fine_centres_and_shared_area_corners_are_exact(size: int) -> None:
    cols = np.arange(size - 17, size)
    rows = np.arange(13)[:, None]
    expected = solid_angle(cols, rows, size)
    assert area_block(size - 17, 0, size, 13, size).tobytes() == expected.tobytes()
    for face in range(6):
        pixels = ((face * size + rows) * size + cols).ravel()
        reference = direction(face, (cols + 0.5) / size, (rows + 0.5) / size)
        assert pixel_directions(pixels, size).tobytes() == reference.tobytes()


def test_indexed_centres_and_multichannel_stencils_are_exact():
    size = 37
    pixels = np.arange(6 * size**2)
    row, col = np.divmod(pixels[: size**2], size)
    expected = np.vstack(
        [direction(face, (col + 0.5) / size, (row + 0.5) / size) for face in range(6)]
    )
    np.testing.assert_array_equal(pixel_directions(pixels, size), expected)
    faces, coords = inverse(expected)
    joined = interpolate(faces, coords, 9, expected.__getitem__, channels=3)
    for axis in range(3):
        np.testing.assert_array_equal(
            joined[:, axis], interpolate(faces, coords, 9, expected[:, axis].take)
        )


@pytest.mark.parametrize("size", [192, 2560])
def test_cube_centers_follow_scalar_equiangular_reference(size: int) -> None:
    positions = (np.arange(size) + 0.5) / size
    tangent = np.array([math.tan((value - 0.5) * math.pi / 2) for value in positions])
    expected = np.column_stack([np.ones(size), tangent, -tangent[::-1]])
    expected /= np.linalg.norm(expected, axis=1, keepdims=True)
    pixels = np.arange(size - 1, -1, -1) * size + np.arange(size)
    actual = pixel_directions(pixels, size)
    np.testing.assert_array_equal(actual, direction(0, positions, positions[::-1]))
    np.testing.assert_allclose(actual, expected, rtol=0, atol=2 * np.finfo(float).eps)


@pytest.mark.parametrize("depth", [2, 3, 4])
def test_adoption_shares_vertices_even_at_rotated_edges_and_cube_corners(depth: int) -> None:
    grid = CubeGrid.plan(6371)
    count = grid.level(depth).count
    for face in range(6):
        core = Tile(depth, face * count, 0)
        masks = adoption_tiles(grid, [core])
        assert len(masks) == 8 and len(masks[core]) == 4
        for tile, corners in masks.items():
            assert corners
            for edge in Edge:
                other, opposite = grid.neighbour(tile, edge)
                along = [
                    (pos, edge.value % 2) if edge < 2 else (edge.value % 2, pos) for pos in (0, 1)
                ]
                reverse = (
                    tile.x // count != other.x // count and JOINS[tile.x // count][edge].reverse
                )
                for pos, corner in enumerate(along):
                    slot = 1 - pos if reverse else pos
                    target = (slot, opposite % 2) if opposite < 2 else (opposite % 2, slot)
                    assert (corner in corners) == (target in masks.get(other, []))


def test_cube_adoption_uses_actual_rectangular_width_and_diagonal() -> None:
    grid = CubeGrid.plan(6371)
    core = Tile(2, 50, 50)
    masks = adoption_tiles(grid, [core])
    assert len(masks) == 9
    assert masks[Tile(2, 49, 49)] == [(1, 1)]
    diagonal = corner_field(95, 100, masks[Tile(2, 49, 49)])
    assert 0 < diagonal[0, 0] < diagonal[-1, 0] < diagonal[-1, -1] < 1
    assert diagonal[-1, -1] > 0.999
    assert np.all(corner_field(100, 95, masks[core]) == 1)
    extended = adoption_tiles(grid, [core, Tile(2, 49, 49)])
    for tile, active in masks.items():
        assert set(active) <= set(extended[tile])


def test_stencil_orientation_including_rotated_edges() -> None:
    size = 18
    edge_ids = edge_indices(size)
    for face in range(6):
        faces, cols, rows = unfolded_pixels(
            face, size, np.arange(-2, size + 2), np.arange(-2, size + 2)[:, None]
        )
        ids = (faces * size + rows) * size + cols
        np.testing.assert_array_equal(ids[2:-2, 1], edge_ids[face, Edge.WEST])
        np.testing.assert_array_equal(ids[2:-2, -2], edge_ids[face, Edge.EAST])
        np.testing.assert_array_equal(ids[1, 2:-2], edge_ids[face, Edge.NORTH])
        np.testing.assert_array_equal(ids[-2, 2:-2], edge_ids[face, Edge.SOUTH])
        assert (ids >= 0).all() and (ids < 6 * size**2).all()
        assert np.unique(ids[2:-2]).size == size * (size + 4)


def test_sparse_cube_graph_has_no_extra_corner_neighbor() -> None:
    size = 8
    pixels = np.arange(6 * size**2)
    stencil = pixel_stencils(pixels, size).reshape(-1, 9)
    assert (stencil < 0).sum() == 24
    for pixel, neighbors in enumerate(stencil):
        assert len(set(neighbors)) == 9
        assert all(pixel in stencil[other] for other in neighbors if other >= 0)


def test_engine_climate_coordinate_frame() -> None:
    longitude = np.array([0, 90, 180, -90, 0, 0])
    latitude = np.array([0, 0, 0, 0, 90, -90])
    positions = np.column_stack(lonlat_to_xyz(longitude, latitude))
    np.testing.assert_allclose(from_engine_xyz(positions), FRAMES[:, 0], atol=1e-15)
    for face in range(6):
        for horizontal in (0, 1):
            for vertical in (0, 1):
                corner = direction(face, horizontal, vertical)
                assert inverse(corner)[0] == np.flatnonzero(FRAMES[:, 0] @ corner > 0).min()


def test_default_grid_and_virtual_root() -> None:
    grid = CubeGrid.plan(6371)
    assert [level.size for level in grid.levels] == [2560, 12800, 102400, 307200, 921600]
    assert [level.count for level in grid.levels] == [10, 130, 520, 2080, 6240]
    roots = set(grid.children(ROOT))
    assert len(roots) == 600 and grid.parent(ROOT) is None
    assert all(grid.parent(tile) == ROOT for tile in roots)
    assert not list(grid.children(Tile(5, 0, 0)))
    assert grid.grid_id == CubeGrid.plan(6371.0).grid_id
    assert grid.grid_id != CubeGrid.plan(6371, 2048).grid_id
    assert grid.grid_id != CubeGrid.plan(6371.001).grid_id
    assert grid.bounds(Tile(1, 59, 9)) == (5, 2304, 2304, 2560, 2560)
    assert grid.locate(1, np.array([0, 0, 1])) == Tile(1, 45, 5)
    assert grid.locate(1, np.array([0, 0, -1])) == Tile(1, 55, 5)
    assert grid.locate(1, np.array([-1, 0, 0])) == Tile(1, 25, 5)
    assert grid.locate(1, np.ones(3)) == Tile(1, 9, 0)


@pytest.mark.parametrize("size", [1500, 2048, 2560, 4096])
@pytest.mark.parametrize("radius", [500, 3389.5, 6371, 6816.97, 12742])
def test_hierarchy(radius: float, size: int) -> None:
    grid = CubeGrid.plan(radius, size)
    rng = np.random.default_rng(657)
    vectors = rng.normal(size=(20, 3))
    for depth, level in enumerate(grid.levels, 1):
        edges = np.array(level.edges)
        assert edges[0] == 0 and edges[-1] == level.size and np.diff(edges).min() > 0
        assert np.array_equal(edges, level.size - edges[::-1])
        if depth > 1:
            parent = grid.level(depth - 1)
            assert np.array_equal(edges[:: level.split], np.array(parent.edges) * level.ratio)
            assert np.all(edges % level.ratio == 0)
        for vector in vectors:
            tile = grid.locate(depth, vector)
            assert grid.parent(tile) == grid.locate(depth - 1, vector)
            face, left, top, right, bottom = grid.bounds(tile)
            assert grid.tile_at_pixel(depth, face, left, top) == tile
            assert grid.tile_at_pixel(depth, face, right - 1, bottom - 1) == tile
            centre = direction(
                face, (left + right) / (2 * level.size), (top + bottom) / (2 * level.size)
            )
            assert grid.locate(depth, centre) == tile
        if depth > 1:
            ancestor = grid.locate(depth - 1, vectors[0])
            descendants = set(grid.children(ancestor))
            assert len(descendants) == level.split**2
            assert all(grid.parent(child) == ancestor for child in descendants)


def test_seam_rotations_match_pixel_edges_and_reversed_tiles() -> None:
    grid = CubeGrid.plan(6816.97, 1500)
    for depth, level in enumerate(grid.levels, 1):
        size = level.count
        across = edge_indices(size)
        for face in range(6):
            for edge in Edge:
                target, opposite, reverse = JOINS[face][edge]
                assert JOINS[target][opposite] == (face, edge, reverse)
                for offset in (0, size // 3, size - 1):
                    col, row = ((0, offset), (size - 1, offset), (offset, 0), (offset, size - 1))[
                        edge
                    ]
                    tile = Tile(depth, face * size + col, row)
                    other, return_edge = grid.neighbour(tile, edge)
                    assert grid.neighbour(other, return_edge) == (tile, edge)
                    assert (
                        across[face, edge, offset]
                        == (target * size + other.y) * size + other.x % size
                    )
                    first = _ends(grid.bounds(tile), edge, level.size)
                    second = _ends(grid.bounds(other), return_edge, level.size)
                    np.testing.assert_allclose(
                        first, second[::-1] if reverse else second, atol=1e-14
                    )
    for tile in grid.children(ROOT):
        for edge in Edge:
            other, back = grid.neighbour(tile, edge)
            assert grid.neighbour(other, back) == (tile, edge)


def _ends(bounds: tuple[int, int, int, int, int], edge: Edge, size: int) -> np.ndarray:
    face, left, top, right, bottom = bounds
    cols, rows = (
        ([left, left], [top, bottom]),
        ([right, right], [top, bottom]),
        ([left, right], [top, top]),
        ([left, right], [bottom, bottom]),
    )[edge]
    return direction(face, np.array(cols) / size, np.array(rows) / size)


def test_area_orientation_and_closure() -> None:
    face, positions = inverse(FRAMES[:, 0])
    np.testing.assert_array_equal(face, np.arange(6))
    np.testing.assert_array_equal(positions, 0.5)
    axis = np.arange(64)
    assert 6 * solid_angle(axis, axis[:, None], 64).sum() == pytest.approx(4 * math.pi, rel=1e-13)
    for size in (2560, 102400, 307200):
        for col, row in [(0, 0), (size // 2, 0), (size - 1, size - 1)]:
            sub = solid_angle(col * 3 + axis[:3], row * 3 + axis[:3, None], size * 3)
            assert sub.sum() / solid_angle(col, row, size) == pytest.approx(1, rel=1e-8)


def test_shared_area_tables_preserve_pixel_geometry_and_build_scope() -> None:
    size = 67
    radius = 6371.25
    expected = solid_angle(np.arange(size), np.arange(size)[:, None], size) * radius**2
    with shared_face_areas():
        table = face_areas_km2(size, radius)
        np.testing.assert_array_equal(table.view(np.uint64), expected.view(np.uint64))
        assert not table.flags.writeable
        assert face_areas_km2(size, radius) is table
        assert face_areas_km2(size, radius / 2) is not table
        assert face_areas_km2(size + 1, radius).shape == (size + 1, size + 1)
        with pytest.raises(RuntimeError), shared_face_areas():
            assert face_areas_km2(size, radius) is not table
            raise RuntimeError("interrupted build")
        assert face_areas_km2(size, radius) is table
    assert face_areas_km2(size, radius) is not table


def test_reject_invalid_grid_and_coordinates() -> None:
    grid = CubeGrid.plan(6371)
    with pytest.raises(ValueError):
        grid.tile_at_pixel(1, 5, 2560, 0)
    for radius in (-1, 0, math.nan, math.inf):
        with pytest.raises(ValueError):
            CubeGrid.plan(radius)
    for size in (-2, 0, 31):
        with pytest.raises(ValueError):
            CubeGrid.plan(6371, size)
    for tile in (ROOT, Tile(6, 0, 0), Tile(1, 60, 0), Tile(1, -1, 0), Tile(1, 0, 10)):
        with pytest.raises(ValueError):
            grid.bounds(tile)
    for vector in (np.zeros(3), np.ones(2), np.full(3, np.nan)):
        with pytest.raises(ValueError):
            inverse(vector)
