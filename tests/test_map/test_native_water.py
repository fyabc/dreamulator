import numpy as np
import pytest

from dreamulator.map.native_water import (
    NativeGrid,
    first_contact,
    inherit_runoff,
    nested_drainage,
    seam_crossings,
    split_runoff,
)
from dreamulator.map.native_water_audit import (
    WaterSection,
    WaterTrace,
    confluences,
    missed_inlets,
    resolved_confluences,
    trace_water,
)
from dreamulator.map.river_routing import accumulate


def test_returning_source_can_use_padding_but_must_leave_four_outer_rings() -> None:
    from unittest.mock import Mock, patch

    from dreamulator.map import inland_review

    box = (20, 30, 28, 42)
    store = Mock()
    returning = inland_review._ReturningSourceError("returns")
    frame = Mock()
    with patch.object(
        inland_review, "_reference", side_effect=[returning, returning, frame]
    ) as ref:
        supply = inland_review._RootSupply(store, box)
        assert supply.frame is frame and supply.frame is frame
        assert [call.args[2] for call in ref.call_args_list] == [5, 6, 7]
    with patch.object(inland_review, "_reference", side_effect=returning) as ref:
        with pytest.raises(inland_review.UnsupportedFootprintError, match="returns"):
            _ = inland_review._RootSupply(store, box).frame
        assert [call.args[2] for call in ref.call_args_list] == [5, 6, 7, 8]


def test_same_face_returns_do_not_add_supply_or_cross_an_interior_section() -> None:
    from unittest.mock import Mock, patch

    from dreamulator.map import inland_review
    from dreamulator.map.world_hydrology import OCEAN

    store = Mock()
    width = store.truth.width = 20
    store.meta = {"radius_km": 6371}
    bodies = store.water.bodies = np.zeros((16, width), np.int32)
    bodies[:, 0] = OCEAN
    receiver = store.water.receiver = np.arange(bodies.size).reshape(bodies.shape) - 1
    receiver[:, 0] = -1
    receiver[3, 5] = 2 * width + 4
    receiver[2, 4] = 3 * width + 3
    source = np.ones_like(receiver, dtype=float)
    source[:, 0] = 0
    flow = accumulate(receiver.ravel(), source.ravel()).reshape(bodies.shape)
    store.water.discharge_m3s = flow
    box = (7, 7, 9, 10)
    with pytest.raises(inland_review.UnsupportedFootprintError, match="returns"):
        inland_review._reference(store, box, 4)
    frame = inland_review._reference(store, box, 4, fold_returns=True)
    assert frame.returns == (2,) and frame.links[2] == 0
    np.testing.assert_allclose(accumulate(frame.links, frame.source), frame.flow)
    assert frame.source[0] == 1 + flow[2, 4] - flow[3, 5]
    flux = flow.reshape(-1, 1) * np.linspace(0, 2, 12)
    with (
        patch.object(inland_review.ClimateRunoff, "read"),
        patch.object(
            inland_review, "monthly_discharge_m3s", side_effect=lambda *args: flux[args[-1]]
        ),
    ):
        monthly, external = inland_review._monthly_supply(store, frame, box)
    np.testing.assert_allclose(monthly, frame.source[:, None] * np.linspace(0, 2, 12), atol=1e-12)
    assert all(values.min() >= -1e-10 for values in external.values())
    assert not inland_review._same_outer_face(2, 97, frame.grid.shape)


def test_fixed_lake_and_sea_count_only_dry_inflow_and_keep_the_spill() -> None:
    from unittest.mock import Mock, patch

    from dreamulator.map import inland_review
    from dreamulator.map.world_hydrology import OCEAN

    store = Mock()
    width = store.truth.width = 24
    store.meta = {"radius_km": 6371}
    bodies = store.water.bodies = np.zeros((16, width), np.int32)
    bodies[:, :5] = OCEAN
    bodies[7, 6] = -1
    store.water.lake_levels_m = np.array([8.0])
    store.water.lake_outlets = np.array([7 * width + 5])
    receiver = store.water.receiver = np.arange(bodies.size).reshape(bodies.shape) - 1
    receiver[bodies < 0] = -1
    source = (bodies >= 0).astype(float)
    source[7, 5] += 3.0
    flow = accumulate(receiver.ravel(), source.ravel()).reshape(bodies.shape)
    store.water.discharge_m3s = flow
    box = (7, 8, 9, 10)
    frame = inland_review._reference(store, box, 4)
    assert frame.fixed is not None and frame.fixed.sum() == 11
    assert frame.destinations["-1"] == {"kind": "lake", "level_m": 8.0}
    assert frame.destinations[str(7 * width + 6)]["sea"] == 7 * width + 4
    assert frame.source.reshape(frame.grid.shape)[4, 1] == 4.0
    assert not frame.source[frame.fixed].any()
    np.testing.assert_allclose(accumulate(frame.links, frame.source), frame.flow)
    series = np.linspace(0, 2, 12)

    def read_land(*args: object) -> np.ndarray:
        pixels = np.asarray(args[-1])
        assert (bodies.ravel()[pixels] >= 0).all()
        return flow.ravel()[pixels, None] * series

    with (
        patch.object(inland_review.ClimateRunoff, "read"),
        patch.object(inland_review, "monthly_discharge_m3s", side_effect=read_land),
    ):
        monthly, external = inland_review._monthly_supply(store, frame, box)
    np.testing.assert_allclose(monthly, frame.source[:, None] * series, atol=1e-12)
    assert all(not values.any() for values in external.values())
    with pytest.raises(inland_review.UnsupportedFootprintError, match="intersects"):
        inland_review._reference(store, (7, 6, 9, 10), 4)
    with pytest.raises(inland_review.UnsupportedFootprintError, match="lake control"):
        inland_review._reference(store, (7, 5, 9, 6), 4)


def test_inland_join_keeps_only_verified_exterior_differences() -> None:
    from dreamulator.map.inland_review import (
        UnsupportedFootprintError,
        _Frame,
        _reconnect,
    )
    from dreamulator.map.prog_erosion import priority_flood
    from dreamulator.map.river_routing import two_ring_receivers

    shape = (24, 24)
    native = (84, 192)
    terrain = np.broadcast_to(np.arange(24, dtype=float), shape).copy()
    land = np.ones(shape, bool)
    levels, order, base = priority_flood(terrain, land, eps=0, native_rows=native)
    receiver, _ = two_ring_receivers(
        levels, land, base, native_rows=native, flood_order=order[order >= 0]
    )
    keep = np.arange(terrain.size).reshape(shape)[4:-4, 4:-4].ravel()
    mapping = np.full(terrain.size, -1)
    mapping[keep] = np.arange(len(keep))
    links = mapping[receiver[keep]]
    exits = np.column_stack(np.divmod(receiver[keep[links < 0]], shape[1])) - 4
    links[10] = 25
    frame = _Frame(
        NativeGrid(-6, -6, (16, 16), 1),
        links,
        exits,
        np.ones(256),
        np.ones(256),
        np.array([], int),
        np.zeros(256, int),
        {},
    )
    contacts: dict[str, int] = {}

    def join(*, local_control: bool = False) -> np.ndarray:
        return _reconnect(
            frame,
            receiver,
            shape,
            4,
            6,
            terrain=terrain,
            native=native,
            levels=levels.ravel(),
            contacts=contacts,
            local_control=local_control,
        )

    np.testing.assert_array_equal(join(), links)
    assert contacts["join_ring"] == 2
    links[[18, 35, 52, 69, 85]] -= 1
    with pytest.raises(UnsupportedFootprintError, match="No two stable"):
        join()
    np.testing.assert_array_equal(join(local_control=True), links)
    assert contacts["local_control"] == 1
    links[18] = 15
    with pytest.raises(UnsupportedFootprintError, match="No safe join"):
        join(local_control=True)
    links[18] = 16
    receiver[keep[10]] = keep[26]
    with pytest.raises(UnsupportedFootprintError, match="beyond"):
        join(local_control=True)


def test_shared_routes_reach_a_valid_exit_without_crossing_a_disputed_divide() -> None:
    from dreamulator.map._erosion_kernels import _angular_steps
    from dreamulator.map.native_repair import Passage, _shared_routes

    levels = np.tile(np.arange(7, dtype=float), (5, 1))
    expected = np.ones(levels.shape, np.int64)
    expected[:4, 3] = 0
    actual = np.zeros_like(expected)
    actual[:, -1] = 1
    passage = Passage(expected.ravel(), actual.ravel(), np.ones(levels.size, np.int64), 1, {0: 1})
    routes = _shared_routes(passage, levels, _angular_steps(5, 3, 128))
    assert routes[0] == 1
    for origin in np.flatnonzero(passage.missing()):
        seen = set()
        pixel = origin
        while not actual.flat[pixel]:
            assert pixel not in seen and expected.flat[pixel]
            seen.add(pixel)
            pixel = routes[pixel]
            assert pixel >= 0
    expected[-1, 3] = 0
    assert _shared_routes(passage, levels, _angular_steps(5, 3, 128))[0] < 0


@pytest.mark.parametrize("horizontal", [False, True])
def test_crossing_grades_protect_sections_but_ignore_future_tiles(horizontal: bool) -> None:
    from dataclasses import replace

    from dreamulator.map.native_repair import CrossingPlan
    from dreamulator.map.native_water_audit import SectionFlow

    root = NativeGrid(0, 0, (1, 2) if not horizontal else (2, 1), 1)
    fine = NativeGrid(0, 0, (3, 6) if not horizontal else (6, 3), 3)
    section = WaterSection(0, 1, False, 1, horizontal)
    gauge = SectionFlow(3.0, 0.0, 3.0, 0.5, 1)
    tiles = ((0, 0, 1, 1), (1, 0, 2, 1) if horizontal else (0, 1, 1, 2))
    parent = WaterTrace(
        (root,),
        None,
        (section,),
        tiles,
        np.ones(2),
        np.ones(2),
        (gauge,),
        (),
        np.array([7, 4]),
        np.array([2, 4]),
        None,
    )
    pixels = np.arange(18).reshape(fine.shape)
    if horizontal:
        pixels = pixels.T
    mapping = np.zeros(18, int)
    mapping[pixels[:, 3:]] = 1
    links = np.full(20, -1)
    links[2 + pixels[:, :-1]] = 2 + pixels[:, 1:]
    child = replace(
        parent,
        grids=(root, fine),
        gauges=(replace(gauge, main_m3s=1.0, rivers=0),),
        flow=np.ones(20),
        routes=np.r_[parent.routes, parent.routes[mapping] | 8],
        local=np.r_[parent.local, parent.local[mapping] | 8],
    )
    plan = CrossingPlan.capture(child, parent, links, mapping, len(tiles))
    np.testing.assert_array_equal(plan.exits, pixels[:, -1])
    planned = CrossingPlan.capture(child, parent, links, mapping, len(tiles), planned_visits=8)
    assert not planned.exits.size
    np.testing.assert_array_equal(planned.local, child.local[2:])
    assert not (plan.local & 8).any()
    np.testing.assert_array_equal(plan.permits(pixels[:, 2], pixels[:, 3]), [False, True, False])
    assert not plan.permits(pixels[:, 3], pixels[:, 2]).any()
    assert not plan.permits(pixels[:, 2], pixels[:, 1]).any()
    raw = np.zeros(fine.shape, dtype=np.float32)
    raw.ravel()[pixels] = np.arange(6, 0, -1)
    routes = plan.routes(raw, (24, 64))
    guides: dict[int, int] = {}
    original = links.copy()
    assert plan.extend(links[2:] - 2, routes, guides)
    assert set(guides) == set(pixels[[0, 2], 2])
    assert plan.extend(links[2:] - 2, routes, guides)
    assert set(guides) == set(pixels[[0, 2], 1:3].ravel())
    assert not plan.extend(links[2:] - 2, routes, guides)
    np.testing.assert_array_equal(links, original)


def test_downhill_contacts_require_a_coincident_packed_ring_and_compatible_visits() -> None:
    from dataclasses import replace

    from dreamulator.map.native_repair import CrossingPlan
    from dreamulator.map.native_water import NestedDrainage

    raw = np.array([[7, 6], [5, 4]], dtype=np.float32)
    ring = NestedDrainage(
        np.full(10, -1),
        np.arange(10),
        np.array([0, 0, 3, 4, 5, 6, 7, 6, 5, 4]),
        np.zeros(10, bool),
        np.ones(10, bool),
        np.zeros(10, bool),
        (np.arange(2, 6), np.arange(6, 10), np.ones(4)),
    )
    pixels, rim, levels, inverse = ring.ring_contacts(raw.size, 8, 2)
    np.testing.assert_array_equal(inverse, np.full(4, 0.5))
    falls = raw.ravel()[pixels] > levels
    contacts = pixels[falls], rim[falls]
    np.testing.assert_array_equal(contacts, [[0, 1], [0, 1]])
    with pytest.raises(ValueError, match="complete parent ring"):
        ring.ring_contacts(raw.size, 7, 2)
    root = NativeGrid(0, 0, (2, 2), 1)
    child = NativeGrid(0, 0, raw.shape, 2)
    tiles = ((0, 0, 2, 1), (0, 1, 2, 2))
    parent = WaterTrace(
        (root,),
        None,
        (),
        tiles,
        np.ones(4),
        np.ones(4),
        (),
        (),
        np.array([3, 3, 1, 1]),
        np.array([1, 2, 1, 2]),
        None,
    )
    trace = replace(
        parent,
        grids=(root, child),
        routes=np.full(8, 3),
        local=np.r_[parent.local, np.ones(4, int)],
    )
    links = np.r_[np.full(4, -1), 5, 6, 7, 0]
    mapping = np.zeros(4, int)
    plan = CrossingPlan.capture(trace, parent, links, mapping, 2, rim_contacts=contacts)
    np.testing.assert_array_equal(plan.downhill, [0])
    for before, after in (
        (parent, replace(trace, routes=np.ones(8, int))),
        (replace(parent, routes=np.ones(4, int)), trace),
    ):
        assert not CrossingPlan.capture(
            after, before, links, mapping, 2, rim_contacts=contacts
        ).downhill.size


def test_ring_proposals_distinguish_unexpected_entry_from_premature_departure() -> None:
    from dreamulator.map.native_repair import RingSlopes

    root = NativeGrid(0, 0, (3, 4), 1)
    crop = NativeGrid(1, 1, (3, 6), 3)
    tiles = ((0, 0, 1, 2), (1, 1, 2, 3))
    parent_links = np.full(12, -1)
    parent_links[5] = 0
    parent = trace_water(
        parent_links,
        (root,),
        np.ones(12),
        None,
        (),
        tiles,
        terminals=(parent_links < 0).astype(int),
    )
    links = np.full(30, -1)
    links[12:15] = [0, 0, 3]
    source = np.ones(30)
    source[5:7] = 0
    base = np.full((1, 2), 100.0)
    contacts = np.array([0, 1, 1, 2]), np.array([0, 0, 3, 3]), np.full(4, 99.0), np.ones(4)

    def trace() -> WaterTrace:
        terminals = (links < 0).astype(int)
        terminals[5:7] = 0
        return trace_water(links, (root, crop), source, None, (), tiles, terminals=terminals)

    actual = trace()
    exit_fit = RingSlopes.capture(actual, parent, links, contacts, 2, 1, base)
    assert exit_fit == RingSlopes({}, {2: 1, 1: 0}, {0: (99.0, 1.0)})
    assert RingSlopes.capture(actual, parent, links, contacts, 2, 1, base - 1) is None
    links[3] = 13
    inlet_fit = RingSlopes.capture(trace(), parent, links, contacts, 2, 2, base)
    assert inlet_fit == RingSlopes({1: 99.0, 2: 99.0}, {}, {})


@pytest.mark.parametrize("horizontal", [False, True])
def test_backflow_fit_respects_crop_offset_and_leaves_distant_banks_alone(horizontal: bool) -> None:
    from dataclasses import replace

    from dreamulator.map.native_repair import DrainageConflict
    from dreamulator.map.native_spline import parent_means, row_weights
    from dreamulator.map.native_water_audit import SectionFlow, _project

    root = NativeGrid(0, 0, (12, 12), 1)
    crop = NativeGrid(4, 2, (12, 24), 3) if horizontal else NativeGrid(2, 4, (24, 12), 3)
    tiles = ((0, 0, 6, 12), (6, 0, 12, 12)) if horizontal else ((0, 0, 12, 6), (0, 6, 12, 12))
    side = np.indices(root.shape)[0 if horizontal else 1].ravel() < 6
    section = WaterSection(2, 10, False, 6, horizontal)
    parent = WaterTrace(
        (root,),
        None,
        (section,),
        tiles,
        np.ones(144),
        np.ones(144),
        (SectionFlow(10, 0, 10, 5, 1),),
        (),
        np.where(side, 7, 4),
        np.where(side, 2, 4),
        None,
    )
    grids = (root, crop)
    mapping = _project(grids, parent.grids)
    child = replace(
        parent,
        grids=grids,
        runoff=np.ones(mapping.size),
        flow=np.ones(mapping.size),
        routes=parent.routes[mapping],
        local=parent.local[mapping],
        gauges=(SectionFlow(10, 0.1, 10, 5, 1),),
    )
    raw = np.full(crop.shape, 100.0, dtype=np.float32)
    pixels = np.arange(raw.size).reshape(crop.shape)
    if horizontal:
        pixels = pixels.T
    links = np.full(mapping.size, -1)
    links[144 + pixels[:, :-1]] = 144 + pixels[:, 1:]
    links[144 + pixels[4, 6]] = 144 + pixels[4, 5]
    links[144 + pixels[4, 5]] = 144 + pixels[3, 6]
    original = links.copy()
    weights = row_weights(8, len(raw) // 3, 64, 3)
    empty = np.array([], int)
    state = DrainageConflict.capture(
        child,
        (parent,),
        links,
        empty,
        raw.ravel(),
        set(),
        set(),
        (24, 192),
        weights,
        empty,
        (0,),
        [],
        crossing_tiles=2,
    )
    plan = state.crossing
    assert plan is not None
    np.testing.assert_array_equal(np.flatnonzero(plan.reverse), [pixels[4, 6]])
    assert plan.permits(pixels[:, 5], pixels[:, 6]).all()
    assert not plan.permits(pixels[:, 6], pixels[:, 5]).any()
    routes = plan.routes(raw, state.native)
    fitted = plan.fit_banks(state, raw, routes, {}, reverse_only=True)
    assert fitted is not None and np.any(fitted != raw)
    np.testing.assert_array_equal(fitted.ravel()[pixels[12:]], raw.ravel()[pixels[12:]])
    np.testing.assert_allclose(parent_means(fitted, weights), 100.0, atol=1e-5, rtol=0)
    routes = np.full(raw.size, -1)
    channel = pixels[4, 2:9]
    routes[channel[:-1]] = channel[1:]
    ground = raw.copy()
    ground.ravel()[channel] = [100, 99, 98, 97, 96, 95, 94]
    levels = ground.copy()
    levels.ravel()[channel[:4]] = 100
    conflict = replace(state, filled_m=levels, crossing=replace(plan, wrong_steps=channel[:2]))
    guides: dict[int, int] = {}
    result = plan.drain_banks(conflict, ground, raw, routes, guides)
    assert result is not None and set(guides) == set(channel[:4])
    assert plan.drain_banks(conflict, ground, raw, routes, guides) is None
    np.testing.assert_allclose(parent_means(result, weights), 100.0, atol=1e-5, rtol=0)
    np.testing.assert_array_equal(links, original)
    links = np.full(raw.shape, -1)
    main, tributary = pixels[4, 5], pixels[6, 5]
    links.flat[main] = pixels[4, 6]
    links.flat[pixels[4, 6]] = pixels[5, 8]
    links.flat[pixels[5, 8]] = pixels[5, 9]
    links.flat[tributary] = pixels[6, 6]
    valley = raw.copy()
    valley.flat[pixels[5, 7]] = 99
    valley.flat[pixels[5, 9]] = 98
    flooded = raw.copy()
    flooded.flat[pixels[5, 9]] = 98
    original_links = links.copy()
    split = replace(plan, branches={0: np.array([main, tributary])})
    joined = split.gather(replace(state, filled_m=flooded, links=links), valley)
    assert joined[main] == pixels[4, 6]
    assert joined[pixels[4, 6]] == pixels[5, 7]
    assert joined[pixels[5, 7]] == pixels[5, 8]
    assert pixels[5, 8] not in joined
    assert tributary in joined
    np.testing.assert_array_equal(links, original_links)


def test_channel_grades_follow_joint_inlets_to_the_exit_without_mutating_receivers() -> None:
    from dreamulator.map.inland_review import _Frame
    from dreamulator.map.native_repair import channel_grades
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    grid = NativeGrid(-1, -1, (5, 5), 1)
    links = np.full(25, -1)
    links[[2, 11, 12, 13, 17]] = [12, 12, 13, 14, 12]
    flow = np.zeros(25)
    flow[[2, 11, 12, 13]] = CHANNEL_Q_M3S
    flow[17] = np.nextafter(CHANNEL_Q_M3S, 0)
    frame = _Frame(grid, links, np.empty((0, 2)), flow, flow, np.array([2]), np.zeros(25, int), {})
    original = links.copy()
    guides = channel_grades(frame, (9, 9), 3)
    assert guides == {
        4: 13,
        13: 22,
        22: 31,
        31: 40,
        37: 38,
        38: 39,
        39: 40,
        40: 41,
        41: 42,
        42: 43,
        43: 44,
    }
    np.testing.assert_array_equal(frame.links, original)
    flow[:] = 0
    assert channel_grades(frame, (9, 9), 3) == {}


def test_channel_repair_recovers_a_join_from_elevation_alone() -> None:
    from dreamulator.map.inland_review import _Frame
    from dreamulator.map.native_repair import DrainageConflict, repair_channels
    from dreamulator.map.native_spline import parent_means, row_weights
    from dreamulator.map.prog_erosion import priority_flood
    from dreamulator.map.river_routing import two_ring_receivers
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    grid = NativeGrid(-1, -1, (5, 5), 1)
    links = np.full(25, -1)
    links[[7, 11, 12, 13]] = [12, 12, 13, 14]
    flow = np.where(links >= 0, CHANNEL_Q_M3S, 0.0)
    frame = _Frame(grid, links, np.empty((0, 2)), flow, flow, np.array([]), np.zeros(25, int), {})
    ground = np.tile(np.linspace(101, 100, 9, dtype="<f4"), (9, 1))
    land = np.ones(ground.shape, bool)
    land[:, -1] = False
    native = (90, 192)

    def route(field: np.ndarray) -> np.ndarray:
        filled, order, initial = priority_flood(field, land, eps=0, native_rows=native)
        result, _ = two_ring_receivers(filled, land, initial, flood_order=order, native_rows=native)
        return result

    original = route(ground)
    assert original[13] == 14
    labels = np.zeros(ground.shape, int)
    weights = row_weights(30, 3, 64, 3)
    state = DrainageConflict(
        labels,
        labels,
        land,
        ground.copy(),
        original.reshape(ground.shape),
        ground,
        ground,
        native,
        weights,
        ((3, False),),
        3,
        {},
        set(),
        set(),
    )
    repaired = repair_channels(state, ground, frame)
    recovered = route(repaired)
    assert recovered[[13, 22, 31, 37, 38, 39, 40, 41, 42, 43]].tolist() == [
        22,
        31,
        40,
        38,
        39,
        40,
        41,
        42,
        43,
        44,
    ]
    np.testing.assert_array_equal(original, route(ground))
    np.testing.assert_allclose(
        parent_means(repaired, weights), parent_means(ground, weights), atol=1e-5, rtol=0
    )


def test_coastal_cut_keeps_land_above_sea_without_shifting_parent_means() -> None:
    from dreamulator.map.native_repair import _limit_coastal_cut
    from dreamulator.map.native_spline import parent_means, row_weights

    ground = np.array([[1.1, 2, 2, 3], [0, 1, 2, 3]], dtype="<f4")
    proposal = ground.copy()
    proposal[0] += [-1, 1, 0.2, -0.2]
    outside = proposal[:, 2:].copy()
    _limit_coastal_cut(ground, proposal, 2, 1.0)
    assert 1 < proposal[0, 0] < ground[0, 0]
    np.testing.assert_array_equal(proposal[ground <= 1], ground[ground <= 1])
    np.testing.assert_array_equal(proposal[:, 2:], outside)
    weights = row_weights(30, 1, 64, 2)
    np.testing.assert_allclose(parent_means(proposal, weights), parent_means(ground, weights))


def test_coastal_slope_repairs_a_lost_tributary_without_editing_sea_or_links() -> None:
    from dreamulator.map.native_repair import CoastalSlopes, DrainageConflict
    from dreamulator.map.native_spline import parent_means, row_weights
    from dreamulator.map.prog_erosion import priority_flood
    from dreamulator.map.river_routing import two_ring_receivers

    ground = np.tile(np.linspace(1, 0, 9, dtype="<f4"), (9, 1))
    native = (90, 192)
    dry = ground > 0
    weights = row_weights(30, 3, 64, 3)

    def route(field: np.ndarray) -> np.ndarray:
        filled, order, initial = priority_flood(field, dry, eps=0, native_rows=native)
        links, _ = two_ring_receivers(filled, dry, initial, flood_order=order, native_rows=native)
        return links

    actual = np.zeros(ground.shape, np.int64)
    actual[4, :-1] = 1
    target = actual.copy()
    target[3, 1:5] = 1
    original = route(ground)
    state = DrainageConflict(
        actual,
        target,
        dry,
        ground.copy(),
        original.reshape(ground.shape),
        ground,
        ground,
        native,
        weights,
        (),
        3,
        {},
        set(),
        set(),
    )
    slopes = CoastalSlopes()
    candidate = slopes.propose(state, ground, ground, {}, ~dry.ravel(), np.array([43]), 0)
    assert 31 in slopes.guides
    assert original[31] == 32 and actual.flat[route(candidate)[31]] == 1
    np.testing.assert_array_equal(candidate[~dry], ground[~dry])
    np.testing.assert_array_equal(original, route(ground))
    np.testing.assert_allclose(
        parent_means(candidate, weights), parent_means(ground, weights), atol=1e-6
    )


def test_corridor_does_not_stop_at_a_temporarily_working_slope() -> None:
    from dreamulator.map._erosion_kernels import _angular_steps
    from dreamulator.map.native_repair import Passage, _shared_routes

    levels = np.tile(np.arange(7, 0, -1, dtype=float), (5, 1))
    expected = np.full(levels.shape, 2, np.int64)
    actual = expected.copy()
    actual[:, :2] = 0
    outside = expected.copy()
    outside[:, 5:] = 0
    passage = Passage(expected.ravel(), actual.ravel(), outside.ravel(), 2, {})
    steps = _angular_steps(5, 3, 128)
    live = _shared_routes(passage, levels, steps)
    corridor = _shared_routes(passage, levels, steps, required=outside.ravel())
    assert live[2] < 0
    for origin in range(5):
        assert corridor[origin] == origin + 1
    assert corridor[5] < 0


def test_corridor_follows_shared_grades_only_until_the_required_visit() -> None:
    from dreamulator.map.native_repair import _extend_corridors

    required = np.array([2, 2, 2, 2, 0, 1, 1, 1])
    routes = np.array([2, 2, 3, 4, -1, 6, 7, -1])
    leaks = np.array([2, 2, 0, 0, 0, 0, 0, 0])
    masks = np.array([2, 2, 0, 0, 1, 0, 0, 0])
    _extend_corridors(leaks, required, routes, masks)
    np.testing.assert_array_equal(masks, [2, 2, 2, 2, 1, 0, 0, 0])
    np.testing.assert_array_equal(routes, [2, 2, 3, 4, -1, 6, 7, -1])


def test_roundoff_compensation_is_limited_to_one_step_on_edited_children() -> None:
    from dreamulator.map.native_repair import balance_roundoff
    from dreamulator.map.native_spline import parent_means, row_weights

    raw = np.full((8, 16), 2050, dtype="<f4")
    weights = row_weights(12, 1, 64, 8)
    base = parent_means(raw, weights)
    proposed = raw.copy()
    proposed[:, :4] += 1
    proposed[:, 4:8] -= 1
    proposed[:, :8] = np.nextafter(proposed[:, :8], np.float32(np.inf))
    before = proposed.copy()
    assert abs(parent_means(before, weights) - base).max() > 1e-4
    result = balance_roundoff(proposed, raw, base, weights)
    assert np.all((result == before) | (result == np.nextafter(before, np.float32(-np.inf))))
    assert abs(parent_means(result, weights) - base).max() <= 1e-4
    np.testing.assert_array_equal(result[:, 8:], raw[:, 8:])
    proposed = raw.copy()
    proposed[:, :4] += 1
    proposed[:, 4:8] -= 1
    proposed[:, :4] = np.nextafter(proposed[:, :4], np.float32(np.inf))
    result = balance_roundoff(proposed, raw, base, weights)
    assert abs(parent_means(result, weights) - base).max() <= 1e-4


def test_passage_repair_fits_interior_slopes_only_for_missing_visits() -> None:
    from dreamulator.map.native_repair import DrainageConflict, Passage, repair_passages
    from dreamulator.map.native_spline import parent_means, row_weights

    shape = (18, 18)
    ground = np.full(shape, 102, dtype="<f4")
    ground[8, 7:10] = (99.5, 100, 99)
    links = np.full(shape, -1)
    origin = 8 * shape[1] + 8
    links.flat[origin] = origin + 1
    expected = np.zeros(shape, np.int64)
    expected[:, :9] = 4
    actual = expected.copy()
    actual.flat[origin] = 0
    outside = np.full(ground.size, 4, np.int64)
    passage = Passage(expected.ravel(), actual.ravel(), outside, 4, {})
    weights = row_weights(28, 6, 64, 3)
    state = DrainageConflict(
        actual,
        expected,
        np.ones(shape, bool),
        ground.copy(),
        links,
        np.ones(shape),
        np.ones(shape),
        (84, 192),
        weights,
        (),
        3,
        {},
        set(),
        set(),
        passage,
    )
    masks = np.zeros(ground.size, np.int64)
    outside[origin] = 0
    assert repair_passages(state, ground, ground, masks) is ground
    outside[origin] = 4
    candidate = repair_passages(state, ground, ground, masks)
    assert np.flatnonzero(masks).tolist() == [origin]
    assert candidate[8, 7] < min(candidate[8, 8], candidate[8, 9])
    np.testing.assert_allclose(
        parent_means(candidate, weights), parent_means(ground, weights), atol=1e-5, rtol=0
    )
    np.testing.assert_array_equal(candidate[:6], ground[:6])
    np.testing.assert_array_equal(
        candidate, repair_passages(state, ground, ground, np.zeros_like(masks))
    )
    assert repair_passages(state, candidate, ground, masks) is candidate
    assert links.flat[origin] == origin + 1


def test_source_proposal_only_changes_the_disputed_parent_and_keeps_its_mean() -> None:
    from unittest.mock import patch

    from scipy import optimize

    from dreamulator.map.native_repair import DrainageConflict, repair_headwaters
    from dreamulator.map.native_spline import parent_means, row_weights

    shape = (24, 24)
    ground = np.full(shape, 100, dtype="<f4")
    ground[10, 11] = 99
    ground[10, 12] = 98
    target = np.zeros(shape, np.int64)
    target[:, :12] = 1
    current = target.copy()
    current[10, 11] = 0
    weights = row_weights(20, 8, 64, 3)
    conflict = DrainageConflict(
        current,
        target,
        np.ones(shape, bool),
        ground.copy(),
        np.full(shape, -1),
        np.ones(shape),
        np.ones(shape),
        (60, 192),
        weights,
        (),
        12,
        {},
        set(),
        set(),
    )
    scale = np.full(shape, 20.0)
    raw = ground.copy()
    solve = optimize.milp
    limits = []

    def bounded(*args, **kwargs):
        limits.append(kwargs["options"]["node_limit"])
        result = solve(*args, **kwargs)
        kwargs["options"].clear()
        return result

    with patch.object(optimize, "milp", side_effect=bounded):
        candidate = repair_headwaters(conflict, ground, raw, scale)
    assert limits == [2048, 2048]
    neighborhood = np.s_[9:12, 10:13]
    inward = current[neighborhood] == 1
    assert candidate[neighborhood][inward].min() < min(candidate[10, 11], candidate[10, 12])
    assert np.count_nonzero(candidate != raw) > 0
    np.testing.assert_allclose(
        parent_means(candidate, weights), parent_means(raw, weights), atol=1e-4, rtol=0
    )
    unchanged = np.ones(shape, bool)
    unchanged[9:12, 9:12] = False
    np.testing.assert_array_equal(candidate[unchanged], raw[unchanged])
    np.testing.assert_array_equal(ground, raw)
    conflict.agreement[10, 11] = False
    np.testing.assert_array_equal(repair_headwaters(conflict, ground, raw, scale), raw)


def test_inset_mouth_must_touch_its_own_marine_face_not_a_diagonal_or_other_bay() -> None:
    from dreamulator.map.coastal_review import _inset_contact

    wet = np.zeros((9, 9), bool)
    wet[4, 4:7] = True
    wet[2, 3] = True

    def reaches(neighbor: int) -> bool:
        return _inset_contact(wet, 40, 3, 12, np.array([neighbor]), 5)

    assert reaches(13)
    assert not reaches(7) and not reaches(8)
    wet[3, 3] = True
    assert not reaches(7)
    wet[3, 4] = True
    assert reaches(7)
    wet[4, 6] = False
    assert not reaches(13)
    assert _inset_contact(wet[:, :6], 28, 3, 12, np.array([13]), 5)


def test_diagonal_mouth_keeps_its_shore_but_cannot_detour_or_cross_a_headland() -> None:
    from dreamulator.map.coastal_review import _reaches_shore, _shore_segment

    ocean = np.zeros((5, 5), bool)
    ocean.flat[[6, 11, 18]] = True
    segment = _shore_segment(ocean, 12, 6)
    np.testing.assert_array_equal(segment, [6, 11])
    links = np.array([1, 2, 3, 4, -1])

    def accepts(path: list[int]) -> bool:
        return _reaches_shore(links, 0, 3, np.array(path), 12, segment, 5)

    assert accepts([13, 12, 7, 6, 6])
    assert accepts([13, 12, 12, 11, 11])
    assert not accepts([13, 12, 8, 6, 6])
    assert not accepts([13, 12, 17, 18, 18])
    assert not accepts([13, 8, 7, 6, 6])


def test_only_a_subdivision_inside_the_original_confluence_cell_is_resolved() -> None:
    root = (NativeGrid(0, 0, (1, 5), 1),)
    grids = (*root, NativeGrid(0, 3, (2, 4), 2))
    parent = np.array([3, 3, 3, 4, -1])
    child = np.full(13, -1, dtype=int)
    child[[0, 1, 2, 5, 6]] = [5, 5, 6, 6, 7]
    inlets = np.arange(3)
    annual = np.full(3, 100.0)
    wet = np.zeros(len(child), dtype=bool)

    def resolved() -> set[tuple[int, ...]]:
        return resolved_confluences(
            parent,
            child,
            root,
            grids,
            inlets,
            annual,
            parent_ocean=parent < 0,
            ocean=wet,
        )

    assert confluences(child, inlets, annual) == {(0, 1), (0, 1, 2)}
    assert resolved() == {(0, 1)}
    child[[5, 11]] = [11, 6]
    assert not resolved()
    child[5] = 6
    wet[6] = True
    assert not resolved()
    wet[6] = False
    child[[0, 1]] = 11
    assert not resolved()
    child[11] = 11
    with pytest.raises(ValueError, match="Cycle"):
        resolved()


def test_native_inlet_protects_exact_landing_but_not_an_interior_waypoint() -> None:
    from dreamulator.map.native_water_audit import missed_contacts

    grids = (NativeGrid(-1, -1, (5, 5), 1), NativeGrid(0, 0, (9, 9), 3))
    links = np.full(106, -1, dtype=int)
    source, target = np.array([5]), np.array([12])
    contact = 25 + 2 * 9
    links[5] = contact
    assert missed_contacts(links, grids, source, target) == []
    assert missed_inlets(links, grids, source, target) == [0]
    links[5] = contact + 9
    links[contact + 9] = 25 + 4 * 9 + 4
    assert missed_contacts(links, grids, source, target) == [0]
    assert missed_inlets(links, grids, source, target) == []


def test_inlet_must_visit_target_before_leaving_either_refined_grid() -> None:
    grids = (NativeGrid(0, 0, (1, 4), 1), NativeGrid(0, 1, (2, 4), 2), NativeGrid(0, 2, (4, 4), 4))
    links = np.full(28, -1, dtype=int)
    links[[0, 4, 5]] = [4, 5, 12]
    source, target = np.array([0]), np.array([2])
    assert missed_inlets(links, grids, source, target) == []
    links[[5, 3]] = [3, 12]
    assert missed_inlets(links, grids, source, target) == [0]


def test_missed_entry_without_budget_leak_has_an_interior_slope_proposal() -> None:
    from dreamulator.map.native_repair import DrainageConflict, repair_passages
    from dreamulator.map.native_spline import parent_means, row_weights

    root = NativeGrid(-1, -1, (5, 5), 1)
    child = NativeGrid(0, 0, (9, 9), 3)
    tiles = ((0, 0, 3, 3),)
    coarse = np.full(25, -1, dtype=int)
    coarse[5] = 12
    prior = trace_water(
        coarse, (root,), np.ones(25), 1, (), tiles, terminals=(coarse < 0).astype(int)
    )
    links = np.full(106, -1, dtype=int)
    links[5] = 25 + 2 * 9
    terminals = (links < 0).astype(int)
    terminals[:25].reshape(5, 5)[1:-1, 1:-1] = 0
    source = terminals.astype(float)
    source[5] = 1
    trace = trace_water(links, (root, child), source, 1, (), tiles, terminals=terminals)
    inlets, targets = np.array([5]), np.array([12])
    missed = missed_inlets(links, trace.grids, inlets, targets)
    assert missed == [0]
    rows, cols = np.indices(child.shape)
    ground = (100 - rows * 0.2 + cols * 0.005).astype("<f4")
    weights = row_weights(8, 3, 256, 3)
    state = DrainageConflict.capture(
        trace,
        (prior,),
        links,
        inlets,
        ground.ravel(),
        set(),
        set(),
        (24, 768),
        weights,
        targets,
        (0,),
        missed,
    )
    assert state.passage is not None
    assert state.passage.approaches == {18: 28, 28: 38, 38: 48}
    masks = np.zeros(ground.size, np.int64)
    retained: dict[int, int] = {}
    candidate = repair_passages(state, ground, ground, masks, retained)
    assert not masks.any() and retained == state.passage.approaches
    assert np.any(candidate[:, 1:] != ground[:, 1:])
    np.testing.assert_allclose(
        parent_means(candidate, weights), parent_means(ground, weights), atol=1e-5, rtol=0
    )
    assert repair_passages(state, candidate, ground, masks, retained) is candidate
    assert missed_inlets(links, trace.grids, inlets, targets) == [0]


def test_interior_marine_roundoff_is_not_a_new_runoff_source() -> None:
    from unittest.mock import Mock

    from dreamulator.map.inland_review import _reference
    from dreamulator.map.world_hydrology import OCEAN

    store = Mock()
    store.truth.width = 5
    store.water.bodies = np.full((5, 5), OCEAN)
    store.water.receiver = np.full((5, 5), -1)
    flow = store.water.discharge_m3s = np.zeros((5, 5))
    flow[2, 2] = 1e-15
    flow[0, 0] = 5.0
    frame = _reference(store, (2, 2, 3, 3), 2, coastal=True)
    assert frame.source[12] == 0 and frame.source[0] == 5
    flow[2, 2] = 0.01
    with pytest.raises(ValueError, match="Interior ocean"):
        _reference(store, (2, 2, 3, 3), 2, coastal=True)


def test_water_allowance_counts_tier_steps_not_tiles_or_subdivision_ratio() -> None:
    from dreamulator.map.inland_review import _compare, _seasonal_changes, _source_limits

    limits = _source_limits("30m")
    assert limits == {"truth": 0.015, "720m": 0.01, "90m": 0.005}
    assert _source_limits("90m") == {"truth": 0.01, "720m": 0.005}
    grids = (NativeGrid(0, 0, (2, 3), 1),)
    links = np.array([-1, 0, 1, -1, 3, 4])
    terminals = np.array([11, 0, 0, 51, 0, 0])
    source = np.array([0, 0, 8, 0, 0, 992])
    tiles = ((0, 0, 2, 2), (0, 2, 2, 3))
    before = trace_water(links, grids, source, 2, (), tiles, terminals=terminals)
    links[1] = 3
    after = trace_water(links, grids, source, 2, (), tiles, terminals=terminals)
    for name, limit in limits.items():
        failures: set[str] = set()
        _compare(after, before, failures, limit)
        _seasonal_changes(
            {"monthly_m3s": {"outlet/51": [1008.0] * 12}},
            {"monthly_m3s": {"outlet/51": [1000.0] * 12}},
            failures,
            limit,
        )
        expected = {"local_runoff", "inherited_runoff", "seasonal_discharge"}
        assert failures == (expected if name == "90m" else set())


def test_monthly_review_detects_equal_annual_water_in_different_months() -> None:
    from dreamulator.map.inland_review import _seasonal_changes

    before = {"monthly_m3s": {"outlet/-17": [1.0, 0.0] * 6}}
    after = {"monthly_m3s": {"outlet/-17": [0.0, 1.0] * 6}}
    failures: set[str] = set()
    _seasonal_changes(before, before, failures)
    assert not failures
    changes = _seasonal_changes(after, before, failures)
    assert failures == {"active_months", "lake_monthly_inflow", "seasonal_discharge"}
    assert changes["outlet/-17"]["changed_months"] == list(range(1, 13))


def test_native_tile_intersections_and_sections_use_both_axes() -> None:
    from dreamulator.map.inland_review import _Frame, _interior_tiles, _monthly_trace, _shore_tiles
    from dreamulator.map.native_water_audit import tile_seams

    box = (255, 254, 259, 260)
    tiles = _shore_tiles(box)
    assert tiles == ((0, 0, 1, 2), (0, 2, 1, 6), (1, 0, 4, 2), (1, 2, 4, 6))
    nested = _interior_tiles(box, None, (256, 255, 258, 259))
    assert nested == ((1, 1, 3, 2), (1, 2, 3, 5))
    assert tile_seams(tiles + nested, None) == ((2, False), (1, True))
    assert tile_seams(_shore_tiles((240, 240, 256, 256)), None) == ()
    assert tile_seams(_shore_tiles((254, 254, 513, 513)), None) == (
        (2, False),
        (258, False),
        (2, True),
        (258, True),
    )
    grid = NativeGrid(0, 0, (4, 6), 1)
    links = np.full(24, -1, dtype=int)
    links[[1, 14, 4, 11]] = [2, 13, 10, 5]
    supply = np.zeros((24, 12))
    supply[[1, 14, 4, 11]] = np.arange(1, 5)[:, None] * np.arange(1, 13)
    runoff = supply.mean(axis=1)
    terminals = (links < 0).astype(int)
    sections = (WaterSection(0, 3, False, 2), WaterSection(4, 6, False, 1, True))
    trace = trace_water(links, (grid,), runoff, None, sections, tiles, terminals=terminals)
    frame = _Frame(grid, links, terminals, trace.flow, runoff, np.array([], int), terminals, {})
    season, _ = _monthly_trace(frame, trace, links, supply, {}, 255, 4096)
    for index, (forward, reverse) in enumerate(((1, 14), (4, 11))):
        assert trace.gauges[index].forward_m3s == runoff[forward]
        assert trace.gauges[index].reverse_m3s == runoff[reverse]
        assert season["monthly_m3s"][f"forward/{index}"] == supply[forward].tolist()
        assert season["monthly_m3s"][f"reverse/{index}"] == supply[reverse].tolist()


def test_section_charges_diffuse_return_without_cancelling_forward_change() -> None:
    from dreamulator.map.inland_review import _seasonal_changes
    from dreamulator.map.prog_erosion import REGIME_ACTIVE_DISCHARGE_M3S

    reference = {"monthly_m3s": {"forward/0": [100.0] * 12, "reverse/0": [0.0] * 12}}
    candidate = {"monthly_m3s": {"forward/0": [100.0] * 12, "reverse/0": [0.0008] * 12}}
    failures: set[str] = set()
    result = _seasonal_changes(candidate, reference, failures)
    assert not failures
    assert result["reverse/0"]["absolute_sum_m3s"] == pytest.approx(0.0096)
    candidate["monthly_m3s"]["forward/0"] = [100.4998] * 12
    _seasonal_changes(candidate, reference, failures)
    assert failures == {"seasonal_discharge"}
    failures.clear()
    candidate["monthly_m3s"]["forward/0"] = [100.0] * 12
    candidate["monthly_m3s"]["reverse/0"][5] = REGIME_ACTIVE_DISCHARGE_M3S
    _seasonal_changes(candidate, reference, failures)
    assert failures == {"active_months", "reverse_flow"}


def test_river_allowance_is_bounded_and_depends_only_on_the_reference() -> None:
    from dreamulator.map.native_water_audit import discharge_allowance_m3s
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    for steps in (1, 2, 3):
        limit = 0.005 * steps
        assert discharge_allowance_m3s(0, limit) == 0
        assert discharge_allowance_m3s(0.1, limit) == pytest.approx(0.01 * steps)
        for reference in (CHANNEL_Q_M3S, 5.0, 10.0, 20 * CHANNEL_Q_M3S):
            assert discharge_allowance_m3s(reference, limit) == pytest.approx(
                0.1 * CHANNEL_Q_M3S * steps
            )
        assert discharge_allowance_m3s(100, limit) == pytest.approx(0.5 * steps)


def test_small_river_relaxation_never_excuses_changed_sources_or_a_missing_river() -> None:
    from dreamulator.map.inland_review import _compare, _seasonal_changes

    grids = (NativeGrid(0, 0, (2, 3), 1),)
    links = np.array([-1, 0, 1, -1, 3, 4])
    ocean = links < 0
    source = np.array([0, 2.9, 0.1, 0, 3, 0])

    def trace() -> WaterTrace:
        return trace_water(
            links, grids, source, 0, (), ((0, 0, 2, 3),), mouths={1: 1, 4: 4}, ocean=ocean
        )

    before = trace()
    links[2] = 4
    failures: set[str] = set()
    _compare(trace(), before, failures, 0.005)
    assert failures == {"local_runoff"}
    expected = {"monthly_m3s": {"mouth/1": [3.0] * 12, "mouth/4": [3.0] * 12}}
    actual = {"monthly_m3s": {"mouth/1": [2.9] * 12, "mouth/4": [3.1] * 12}}
    _seasonal_changes(actual, expected, failures)
    assert failures == {"local_runoff"}
    actual["monthly_m3s"]["mouth/1"] = [2.75, 3.25] * 6
    _seasonal_changes(actual, expected, failures)
    assert "seasonal_discharge" in failures
    failures.clear()
    links[2] = 1
    source[1] = 2.0
    marginal = trace()
    links[2] = 4
    _compare(trace(), marginal, failures, 0.005)
    assert failures == {"local_runoff", "channel_count"}


def test_graded_donor_can_move_within_the_receiving_tile_but_not_bypass_it() -> None:
    from dreamulator.map.inland_review import _Frame, _missed_tile_inlets

    grid = NativeGrid(0, 0, (2, 3), 1)
    links = np.array([1, 2, -1, 4, 5, -1])
    source = np.array([60.0, 0, 0, 1, 0, 0])
    terminals = np.array([0, 0, -1, 0, 0, -1])
    tiles = ((0, 1, 2, 2),)
    frame = _Frame(grid, links, np.empty((0, 2)), source, source, np.array([0, 3]), terminals, {})
    parent = trace_water(links, (grid,), source, None, (), tiles, terminals=terminals)

    def missed(first: int, destination: int) -> list[int]:
        moved = links.copy()
        moved[[0, 3]] = [first, -1]
        ends = terminals.copy()
        ends[3] = -1
        ends[5] = destination
        child = trace_water(moved, (grid,), source, None, (), tiles, terminals=ends)
        return _missed_tile_inlets(frame, parent, child, 50, 1)

    assert missed(4, -1) == []
    assert missed(4, -2) == [0]
    assert missed(3, -1) == [0]


def test_graded_river_can_move_or_merge_but_must_keep_its_source_and_outlet() -> None:
    from dreamulator.map.inland_review import _match_crossings, _river_crossings

    grids = (NativeGrid(0, 0, (2, 4), 1),)
    tiles = ((0, 0, 2, 2), (0, 2, 2, 4))
    source = np.array([0.0, 0, 0, 60, 0, 0, 0, 3])
    parent = np.array([-1, 0, 1, 2, -1, 4, 5, 6])
    terminals = (parent < 0).astype(int)

    def audit(links: np.ndarray, ends: np.ndarray):
        trace = trace_water(links, grids, source, None, (), tiles, terminals=ends)
        sections = _river_crossings(trace, links, ((2, False),), (0, 254, 2, 258), 0.0)
        for section in sections:
            section.monthly[:] = trace.flow[section.pixel]
        return trace, sections

    root, previous = audit(parent, terminals)
    moved = parent.copy()
    moved[[3, 7]] = [6, 2]
    child, current = audit(moved, terminals)
    failures: set[str] = set()
    matches = _match_crossings(root, parent, previous, child, moved, current, 50, failures)
    assert not failures and len(matches) == 1
    assert matches[0]["shared_m3s"] == 63 and matches[0]["before"] != matches[0]["after"]
    altered = terminals.copy()
    altered[4] = -2
    child, current = audit(moved, altered)
    _match_crossings(root, parent, previous, child, moved, current, 50, failures)
    assert "section_discharge" in failures
    failures.clear()
    source[7] = 60
    root, previous = audit(parent, terminals)
    moved[7] = 6
    child, current = audit(moved, terminals)
    matches = _match_crossings(root, parent, previous, child, moved, current, 50, failures)
    assert not failures and len(matches) == 1
    assert matches[0]["reference_m3s"] == matches[0]["candidate_m3s"] == 120
    assert matches[0]["shared_m3s"] == 120
    current[-1].monthly[:] = [100, 140] * 6
    _match_crossings(root, parent, previous, child, moved, current, 50, failures)
    assert failures == {"seasonal_discharge"}
    failures.clear()
    _match_crossings(root, parent, previous, child, moved, [], 50, failures)
    assert failures == {"channel_count"}
    failures.clear()
    source[7] = 0
    source[3] = 0
    source[2] = 60
    child, current = audit(parent, terminals)
    _match_crossings(root, parent, previous[1:], child, parent, current, 50, failures)
    assert "section_discharge" in failures


def test_shore_group_needs_adjacent_land_and_sea_and_preserves_lakes() -> None:
    from dreamulator.map.inland_review import _Frame, _shore_groups

    terminals = np.array([11, 21, 31, -2, -3])
    outlets = {
        "11": {"last_land": 10, "sea": 11},
        "21": {"last_land": 20, "sea": 21},
        "31": {"last_land": 30, "sea": 38},
        "-2": {"kind": "lake"},
        "-3": {"kind": "lake"},
    }
    frame = _Frame(
        NativeGrid(0, 0, (1, 5), 1),
        np.full(5, -1),
        np.empty((0, 2)),
        np.zeros(5),
        np.zeros(5),
        np.empty(0, int),
        terminals,
        outlets,
    )
    external = {key: np.full(12, int(key), float) for key in ("11", "21", "31")}
    grouped, supply = _shore_groups(frame, external, 10)
    np.testing.assert_array_equal(grouped.terminals, [11, 11, 31, -2, -3])
    np.testing.assert_array_equal(frame.terminals, [11, 21, 31, -2, -3])
    assert set(grouped.destinations) == {"11", "31", "-2", "-3"}
    np.testing.assert_array_equal(supply["11"], np.full(12, 32))


def test_tiny_inflow_floor_does_not_excuse_a_large_monthly_lake_transfer() -> None:
    from dreamulator.map.inland_review import _seasonal_changes

    reference = {"monthly_m3s": {"outlet/-1": [0.0] * 12}}
    trial = {"monthly_m3s": {"outlet/-1": [0.00042] * 12}}
    failures: set[str] = set()
    _seasonal_changes(trial, reference, failures, floor=0.001)
    assert not failures
    trial["monthly_m3s"]["outlet/-1"][7] = 0.002
    _seasonal_changes(trial, reference, failures, floor=0.001)
    assert "lake_monthly_inflow" in failures


def test_external_lake_uses_one_annual_allowance_not_one_for_each_stream() -> None:
    from dreamulator.map.inland_review import _seasonal_changes
    from dreamulator.map.world_hydrology import RIVER_Q_M3S

    reference = {"monthly_m3s": {"outlet/-1": [100.0] * 12}}
    trial = {"monthly_m3s": {"outlet/-1": [100.0] * 9 + [104.0] * 3}}
    failures: set[str] = set()
    for tier in ("720m", "90m"):
        _seasonal_changes(trial, reference, failures, floor=RIVER_Q_M3S[tier], aggregate_lakes=True)
        if tier == "720m":
            assert not failures
        else:
            assert failures == {"seasonal_discharge", "lake_monthly_inflow"}


def test_internal_mouth_changes_are_distinct_from_crossing_a_tile_boundary() -> None:
    from dreamulator.map.inland_review import _compare, _shore_tiles

    grids = (NativeGrid(0, 0, (2, 4), 1),)
    links = np.array([-1, 0, 1, 2, -1, 4, 5, 6])
    sea = links < 0
    source = np.array([0.0, 0, 0, 10, 0, 0, 0, 10])
    whole = _shore_tiles((254, 100, 256, 104))
    split = _shore_tiles((255, 100, 257, 104))
    assert whole == ((0, 0, 2, 4),)
    assert split == ((0, 0, 1, 4), (1, 0, 2, 4))

    def trace(tiles):
        return trace_water(
            links,
            grids,
            source,
            0,
            (),
            tiles,
            mouths={17: 1, 21: 5},
            ocean=sea,
            terminals=sea.astype(np.int64),
        ).boundary({17, 21})

    same, separate = trace(whole), trace(split)
    links[2], links[6] = 5, 1
    failures: set[str] = set()
    _compare(trace(whole), same, failures, 0.005)
    assert not failures
    changed = _compare(trace(split), separate, failures, 0.005)
    assert failures == {"local_runoff", "inherited_runoff"}
    assert all(item["local"]["changed_m3s"] == 10 for item in changed)


def test_tile_view_retains_exterior_mouth_and_counts_a_return_once() -> None:
    from dreamulator.map.inland_review import _compare

    grids = (NativeGrid(0, 0, (3, 3), 1),)
    links = np.array([-1, 0, 1, -1, 3, 4, -1, 6, 7])
    source = np.array([0.0, 0, 6, 0, 0, 0, 0, 0, 0])

    def trace():
        return trace_water(
            links,
            grids,
            source,
            0,
            (),
            ((0, 0, 2, 3),),
            mouths={13: 1, 27: 4, 19: 7},
            ocean=links < 0,
            terminals=(links < 0).astype(np.int64),
        ).boundary({13, 27})

    original = trace()
    assert original.mouth_ids == (19,)
    links[2] = 8
    diverted = trace()
    assert diverted.visits(0)[2]
    failures: set[str] = set()
    _compare(diverted, original, failures, 0.005)
    assert {"local_runoff", "section_discharge"} <= failures
    links[8] = 4
    returned = trace()
    assert not returned.visits(0)[2]
    assert returned.budgets(original)[0]["local"].changed_m3s == 6
    assert returned.exchanges[0].residual_m3s == 0


def test_shore_support_is_not_a_new_tile_but_real_adjacent_land_is_protected() -> None:
    from dreamulator.map.inland_review import _shore_tiles

    grids = (NativeGrid(-1, -1, (3, 5), 1),)
    links = np.full(15, -1, dtype=int)
    links[[5, 6, 7]] = [10, 11, 6]
    wet = links < 0
    runoff = np.zeros(15)
    runoff[7] = 8

    def trace(west):
        return trace_water(
            links,
            grids,
            runoff,
            0,
            (),
            _shore_tiles((20, west, 21, west + 3)),
            terminals=-wet.astype(int),
            shared_sink=-1,
            shore_origin=(20, west),
        )

    interior, edge = trace(10), trace(256)
    links[6] = 5
    assert trace(10).budgets(interior)[0]["local"].changed_m3s == 0
    assert trace(256).budgets(edge)[0]["local"].changed_m3s == 8
    assert not trace(256).same_interfaces(edge, np.array([7]))
    assert trace(10).exchanges[0].outgoing_m3s == 8
    assert trace(10).exchanges[0].residual_m3s == 0


def test_shore_grade_restores_a_land_exit_by_free_drainage() -> None:
    from dreamulator.map.native_repair import fit_shore_exits
    from dreamulator.map.native_spline import parent_means, row_weights

    frame = NativeGrid(-2, -2, (5, 5), 1)
    support = NativeGrid(498, 254, (5, 5), 1)
    origin = (500, 256)
    weights = row_weights(500, 1, 1024, 3)
    field = (10 + np.arange(1, -2, -1)[:, None] * 0.5 + np.arange(-1, 2) * 0.1).astype("f4")
    parent = np.zeros(frame.shape)
    parent[1:4, 1:4] = [[12, 12, 12], [9, 10, 11], [9.1, 9.3, 10]]
    parent[2, 2] = parent_means(field, weights)[0, 0]

    def trace(links: np.ndarray) -> WaterTrace:
        terminals = (links < 0).astype(int)
        runoff = np.zeros(len(links))
        grids = (frame,)
        if links.size == parent.size:
            runoff[12] = 9
        else:
            grids = (frame, NativeGrid(0, 0, field.shape, 3))
            runoff[-field.size :] = 1
            terminals[12] = 0
        return trace_water(
            links,
            grids,
            runoff,
            0,
            (),
            ((0, 0, 1, 1),),
            terminals=terminals,
            ocean=np.zeros(len(links), bool),
            shore_origin=origin,
        )

    def solve(ground: np.ndarray):
        return nested_drainage(
            parent, ground, (2, 2, 3, 3), native_rows=(498, 1024), radius_km=6371
        )

    links = np.full(parent.size, -1)
    links[12], links[11] = 11, 10
    prior = trace(links)
    original = solve(field)
    trial = trace(original.receiver)
    assert trial.budgets(prior)[0]["local"].changed_m3s == 3
    proposal = fit_shore_exits(
        field,
        field,
        weights,
        0,
        prior=prior,
        trace=trial,
        wet=original.ocean,
        drainage=original,
        support=support,
        origin=origin,
        height=1024,
    )
    np.testing.assert_array_equal(original.receiver, solve(field).receiver)
    np.testing.assert_allclose(
        parent_means(proposal, weights), parent_means(field, weights), atol=1e-5
    )
    assert trace(solve(proposal).receiver).budgets(prior)[0]["local"].changed_m3s == 0


def test_bank_limit_preserves_parent_means_and_unaffected_blocks() -> None:
    from dreamulator.map.native_adoption import NORMAL_PEAK
    from dreamulator.map.native_repair import limit_bank_cost
    from dreamulator.map.native_spline import parent_means, row_weights

    raw = np.full((3, 6), 40, dtype="f4")
    raw[:, 1] = -5
    proposal = raw + np.array([[30, 0, -30, 1, -3, 2]], dtype="f4")
    scale = np.full_like(raw, 20)
    weights = row_weights(15, 1, 1024, 3)
    bounded = limit_bank_cost(proposal, raw, scale, 3)
    assert 0 < np.max(abs(bounded - raw) / scale) <= NORMAL_PEAK
    np.testing.assert_array_equal(bounded[:, 3:], proposal[:, 3:])
    np.testing.assert_array_equal(bounded[:, 1], raw[:, 1])
    np.testing.assert_allclose(parent_means(bounded, weights), parent_means(raw, weights))
    assert limit_bank_cost(bounded, raw, scale, 3) is bounded


def test_coastal_basin_separates_an_inlet_from_a_competing_mouth() -> None:
    from dreamulator.map.inland_review import _Frame
    from dreamulator.map.native_repair import DrainageConflict, fit_coastal_basins
    from dreamulator.map.native_spline import parent_means, row_weights

    grid = NativeGrid(-2, -2, (5, 5), 1)
    parent = np.full(grid.shape, 12.0)
    parent.flat[[2, 14]] = 0
    parent.flat[[7, 13]] = [9.5, 9.0]
    raw = np.repeat(np.array([[9.8], [10], [10.2]], dtype="f4"), 3, axis=1)
    weights = row_weights(500, 1, 1024, 3)
    parent[2, 2] = parent_means(raw, weights).item()
    links = np.full(parent.size, -1)
    links[[7, 12, 13, 17]] = [2, 13, 14, 12]
    source = np.zeros(parent.size)
    source[17] = 40
    prior = trace_water(
        links,
        (grid,),
        source,
        0,
        (),
        ((0, 0, 1, 1),),
        terminals=(links < 0).astype(int),
        ocean=parent.ravel() == 0,
        mouths={7: 7, 13: 13},
    )
    frame = _Frame(
        grid,
        links,
        np.empty((0, 2)),
        prior.flow,
        source,
        np.array([17]),
        (links < 0).astype(int),
        {},
    )

    def solve(ground: np.ndarray):
        return nested_drainage(
            parent,
            ground,
            (2, 2, 3, 3),
            native_rows=(498, 1024),
            radius_km=6371,
            parent_ocean=parent == 0,
            sea_level_m=0,
        )

    initial = solve(raw)
    assert 7 in initial.receiver[parent.size :]
    empty = np.zeros_like(raw, dtype=int)
    state = DrainageConflict(
        empty,
        empty,
        raw > 0,
        raw,
        empty,
        empty,
        empty,
        (1500, 3072),
        weights,
        (),
        3,
        {},
        set(),
        set(),
        exterior=initial.exterior_slopes(raw.size, 3),
    )
    proposal = fit_coastal_basins(
        state,
        raw,
        raw,
        frame,
        prior,
        np.full(raw.size, 12),
        initial.receiver[: parent.size] - parent.size,
        initial,
        0,
        0,
    )
    np.testing.assert_allclose(
        parent_means(proposal, weights), parent_means(raw, weights), atol=1e-5
    )
    final = solve(proposal)
    assert 7 not in final.receiver[parent.size :]
    assert 13 in final.receiver[parent.size :]
    np.testing.assert_array_equal(initial.receiver, solve(raw).receiver)


def test_lake_entry_connects_only_to_wet_rim_in_the_same_root_cell() -> None:
    from dreamulator.map.lake_review import _Trial, _wet_approaches

    frame = NativeGrid(-1, -1, (4, 3), 1)
    tiles = ((0, 0, 2, 1),)
    mask = np.zeros((8, 4), bool)
    mask[0, 0] = mask[4, 0] = True
    wet = np.zeros_like(mask)

    def sample(refined: bool) -> _Trial:
        grids = (frame, NativeGrid(0, 0, mask.shape, 4)) if refined else (frame,)
        links = np.full(12 + int(refined) * mask.size, -1)
        supply = np.zeros(links.size)
        supply[6] = 1
        terminals = np.ones(links.size, int)
        terminals[6] = 0
        if refined:
            terminals[[4, 7]] = 0
            terminals[12:] = np.where(mask.ravel(), -1, 1)
            links[6], links[24], terminals[24] = 24, 28, 0
        else:
            links[6], terminals[4] = 4, -1
        trace = trace_water(links, grids, supply, 0, (), tiles, terminals=terminals, shared_sink=-1)
        return _Trial(trace, links, terminals == -1, {}, set(), np.zeros_like(links))

    root, trial = sample(False), sample(True)
    desired = _wet_approaches(root, trial, mask, wet)
    assert desired[:4, 0].all() and desired.sum() == 4
    assert not wet.any()
    mask[0, 0] = False
    assert not _wet_approaches(root, trial, mask, wet).any()


def test_shared_lake_exposed_tail_only_ignores_the_original_approach() -> None:
    grids = (NativeGrid(0, 0, (1, 3), 1),)
    root = np.array([1, -1, 1])
    wet = root < 0
    tiles = ((0, 1, 1, 2),)
    links = np.array([3, -1, 3, 4, -1, -1, -1])
    source = np.array([3.0, 0, 4, 0, 0, 0, 0])
    terminals = np.array([0, 0, 0, 0, -1, -1, -1])

    def trace():
        return trace_water(
            links,
            (*grids, NativeGrid(0, 1, (2, 2), 2)),
            source,
            0,
            (),
            tiles,
            terminals=terminals,
            shared_sink=-1,
            lake_registration=(root, wet),
        )

    assert trace().routes[0] == 0 and trace().routes[2] == 0
    assert trace().exchanges[0].incoming_m3s == 7
    links[0] = 2
    assert trace().routes[0] == 1 and trace().routes[2] == 0
    links[0], links[3], links[2] = 3, 2, 4
    assert trace().routes[0] == 1


def test_exposed_lake_tail_accounts_for_both_sides_of_a_land_seam() -> None:
    frame = NativeGrid(0, 0, (1, 3), 1)
    tiles = ((0, 0, 1, 1), (0, 1, 1, 2), (0, 2, 1, 3))
    original = np.array([1, -1, 1])
    wet = original == -1
    prior = trace_water(
        original,
        (frame,),
        np.array([3.0, 0, 4]),
        0,
        (),
        tiles,
        terminals=-wet.astype(int),
        shared_sink=-1,
    )
    links = np.array([3, -1, 3, 4, -1, -1, -1])

    def trace() -> WaterTrace:
        return trace_water(
            links,
            (frame, NativeGrid(0, 1, (2, 2), 2)),
            np.array([3.0, 0, 4, 0, 0, 0, 0]),
            0,
            (),
            tiles,
            terminals=np.array([0, 0, 0, 0, -1, -1, -1]),
            shared_sink=-1,
            lake_registration=(original, wet),
        )

    current = trace()
    assert current.same_interfaces(prior, np.array([0, 2]))
    assert current.terrain_exits is not None and current.land_exits is not None
    assert current.terrain_exits[0] == 1 and current.land_exits[0] == 0
    assert current.exchanges[0].outgoing_m3s == 3
    assert current.exchanges[1].incoming_m3s == 7
    assert current.exchanges[2].outgoing_m3s == 4
    links[0] = 2
    altered = trace()
    assert altered.budgets(prior)[0]["local"].changed_m3s == 3
    assert altered.budgets(prior)[2]["local"].changed_m3s == 0
    assert altered.budgets(prior)[1]["inherited"].changed_m3s == 3


def test_shared_lake_is_not_a_land_crossing_or_a_different_sink() -> None:
    from dreamulator.map.world_hydrology import OCEAN

    grids = (NativeGrid(0, 0, (2, 3), 1),)
    tiles = ((0, 0, 2, 1), (0, 1, 2, 3))
    source = np.array([4.0, 0, 0, 0, 0, 0])
    terminals = np.array([0, 0, -2, -1, -1, OCEAN])
    links = np.array([3, 4, -1, -1, -1, -1])

    def trace(code: int = -1) -> WaterTrace:
        return trace_water(
            links, grids, source, 0, (), tiles, terminals=terminals, shared_sink=code
        )

    before = trace()
    links[0] = 4
    assert trace().budgets(before)[1]["inherited"].changed_m3s == 0
    assert trace().exchanges[1].incoming_m3s == 4
    links[0] = 1
    assert trace().budgets(before)[1]["inherited"].changed_m3s == 4
    links[1] = 2
    assert trace().budgets(before)[0]["local"].changed_m3s == 4
    for invalid in (OCEAN, -3, 0):
        with pytest.raises(ValueError, match="registered shared lake"):
            trace(invalid)


def test_small_inflow_does_not_relax_lake_or_dry_month_checks() -> None:
    from dreamulator.map.inland_review import _seasonal_changes

    failures: set[str] = set()
    reference = {"monthly_m3s": {"outlet/-17": [3.0] * 12, "mouth/8": [0.0] + [3.0] * 11}}
    actual = {"monthly_m3s": {"outlet/-17": [3.1] * 12, "mouth/8": [0.01] + [3.0] * 11}}
    _seasonal_changes(actual, reference, failures)
    assert failures == {"lake_monthly_inflow", "active_months", "seasonal_discharge"}


def test_native_runoff_is_conservative_across_each_ancestor_and_dry_area() -> None:
    source = np.array([[3, 0], [2, 4]])
    parent = split_runoff(source, 5, 40, 7)
    intermediate = split_runoff(parent, 35, 280, 8)
    child = split_runoff(intermediate, 280, 2240, 3)
    np.testing.assert_allclose(child, split_runoff(source, 5, 40, 168), rtol=1e-12)
    ocean = np.zeros(parent.shape, dtype=bool)
    ocean[:7, 1:] = True
    dry = split_runoff(source, 5, 40, 7, ocean=ocean)
    assert not dry[ocean].any()
    np.testing.assert_allclose(dry.reshape(2, 7, 2, 7).sum(axis=(1, 3)), source)
    assert dry[6, 0] > dry[0, 0]
    ocean[:7, 0] = True
    with pytest.raises(ValueError, match="drowned"):
        split_runoff(source, 5, 40, 7, ocean=ocean)
    with pytest.raises(ValueError, match="mask"):
        split_runoff(source, 5, 40, 7, ocean=ocean.T.astype(int))
    for invalid in (-1.0, np.inf, np.nan):
        with pytest.raises(ValueError, match="nonnegative"):
            split_runoff(np.array([[invalid]]), 5, 40, 7)


def test_receding_shore_does_not_take_runoff_from_dry_siblings() -> None:
    source = np.array([[12.0]])
    intermediate = np.array([[True, False], [False, False]])
    fine = np.zeros((6, 6), dtype=bool)
    fine[3:5, 3:] = True
    inherited = inherit_runoff(source, 4, 32, [intermediate, fine])
    expected = split_runoff(source, 4, 32, 2, ocean=intermediate)
    np.testing.assert_allclose(inherited.reshape(2, 3, 2, 3).sum(axis=(1, 3)), expected)
    assert not inherited[:3, :3].any()
    assert not inherited[fine].any()
    assert split_runoff(source, 4, 32, 6, ocean=fine)[:3, :3].sum() > 0
    with pytest.raises(ValueError, match="Non-nested"):
        inherit_runoff(source, 4, 32, [intermediate, fine[:, :-1]])
    with pytest.raises(ValueError, match="at least one"):
        inherit_runoff(source, 4, 32, [])
    fine[5, 3:] = True
    with pytest.raises(ValueError, match="drowned"):
        inherit_runoff(source, 4, 32, [intermediate, fine])


@pytest.mark.parametrize("factor", [7, 56, 168])
def test_first_contact_enters_the_correct_side_of_a_corner(factor: int) -> None:
    start = np.array([[10, 20], [10, 25], [-1, 4], [7, -1], [-1, -1]])
    dest = np.array([[9, 19], [9, 23], [0, 5], [6, 0], [0, 0]])
    cells = first_contact(start, dest, (10, 30), factor)
    rows, cols = np.divmod(cells, 30 * factor)
    np.testing.assert_array_equal(rows, [10 * factor - 1, 10 * factor - 1, 0, 7 * factor - 1, 0])
    np.testing.assert_array_equal(cols, [20 * factor - 1, (49 * factor - 1) // 2, 5 * factor, 0, 0])
    with pytest.raises(ValueError, match="exterior"):
        first_contact(dest, dest, (10, 30), factor)


def test_seam_keeps_cross_tier_links_reverse_and_two_ring_steps() -> None:
    grids = (NativeGrid(-1, -1, (3, 4), 1), NativeGrid(0, 0, (2, 2), 2))
    links = np.full(16, -1, np.int32)
    links[[2, 6, 14]] = [0, 13, 9]
    sources, positions, decreasing = seam_crossings(links, grids, 1)
    np.testing.assert_array_equal(sources, [2, 6])
    np.testing.assert_allclose(positions, [-0.5, 1 / 3])
    np.testing.assert_array_equal(decreasing, [True, True])
    sources, positions, decreasing = seam_crossings(links, grids, 1, horizontal=True)
    np.testing.assert_array_equal(sources, [14])
    np.testing.assert_allclose(positions, [1 / 3])
    np.testing.assert_array_equal(decreasing, [False])
    links[0] = 16
    with pytest.raises(ValueError, match="receiver index"):
        seam_crossings(links, grids, 1)


def test_tile_trace_counts_oblique_entry_but_not_corner_contact() -> None:
    grid = NativeGrid(0, 0, (3, 4), 1)
    links = np.full(12, -1, int)
    links[[10, 11]] = 5
    source = np.zeros(12)
    source[[10, 11]] = [3, 7]
    section = WaterSection(1, 2, True)
    trace = trace_water(links, (grid,), source, 2, (section,), ((1, 2, 2, 4),))
    assert trace.gauges[0].forward_m3s == 7
    assert trace.gauges[0].centre == 1.75
    assert trace.exchanges[0].incoming_m3s == trace.exchanges[0].outgoing_m3s == 7
    assert trace.exchanges[0].residual_m3s == 0
    assert trace.budgets(trace)[0]["inherited"].original_m3s == 7
    assert not trace.visits(0)[10]
    links[11] = -1
    changed = trace_water(links, (grid,), source, 2, (section,), ((1, 2, 2, 4),))
    assert changed.budgets(trace)[0]["inherited"].lost_m3s == 7
    assert not trace.budgets(changed)[0]["inherited"].within_limit


def test_crossing_errors_start_at_the_turn_not_its_feeders_or_future_crop() -> None:
    grid = NativeGrid(0, 0, (2, 4), 1)
    tiles = ((0, 0, 2, 2), (0, 2, 2, 4), (1, 1, 2, 2))
    section = WaterSection(0, 1, False, 2)
    links = np.array([1, 2, 3, -1, 5, 6, 7, -1])
    runoff = np.ones(8)
    prior = trace_water(links, (grid,), runoff, None, (section,), tiles)
    assert not prior.crossing_errors(links, prior, 2)[1].any()
    links[1] = 5
    trial = trace_water(links, (grid,), runoff, None, (section,), tiles)
    mismatch, wrong = trial.crossing_errors(links, prior, 2)
    np.testing.assert_array_equal(mismatch, [1, 1, 0, 0, 0, 0, 0, 0])
    np.testing.assert_array_equal(wrong, [0, 1, 0, 0, 0, 0, 0, 0])
    assert trial.crossing_errors(links, prior, 3)[1][1] == 9


def test_future_crop_is_diagnostic_until_its_edge_exists() -> None:
    from dreamulator.map.inland_review import _compare

    grid = NativeGrid(0, 0, (2, 3), 1)
    tiles = ((0, 0, 2, 3), (0, 1, 1, 2))
    links = np.array([1, 2, -1, 4, 2, 2])
    source = np.array([2, 0, 0, 0, 0, 0], float)
    terminals = (links < 0).astype(int)
    prior = trace_water(links, (grid,), source, 1, (), tiles, terminals=terminals)
    links[0] = 4
    trial = trace_water(links, (grid,), source, 1, (), tiles, terminals=terminals)
    failures: set[str] = set()
    accounts = _compare(trial, prior, failures, 0.005, active_count=1)
    assert not failures and accounts[1]["inherited"]["lost_m3s"] == 2
    assert _compare(trial, prior, failures, 0.01, active_count=2) == accounts
    assert failures == {"inherited_runoff"}


def test_future_crop_checks_both_ancestor_allowances_before_preparing() -> None:
    from dreamulator.map.inland_pair import _incompatible_reservation, _reservation_excess

    tile = (1, 1, 3, 2)
    account = {"original_m3s": 100.0, "changed_m3s": 1.3}
    projection = {"tiles": [tile], "budgets": {"truth": [{"inherited": account}]}}
    report = {
        "source_limits": {"720m": {"truth": 0.005}},
        "tiers": {"720m": {"failures": [], "projection": projection}},
    }
    assert not _incompatible_reservation(report, "720m", {tile: 1})
    assert _reservation_excess(report, "720m", {tile: 1}, allow_child_repair=False) == {tile}
    assert not _reservation_excess(report, "720m", {tile: 2}, allow_child_repair=False)
    account["changed_m3s"] = 2.0
    assert _incompatible_reservation(report, "720m", {tile: 1})
    assert not _incompatible_reservation(report, "720m", {tile: 2})
    assert not _incompatible_reservation(report, "720m", {(1, 2, 3, 3): 1})


def test_gross_reentry_counts_both_crossings_but_one_inherited_source() -> None:
    grid = NativeGrid(0, 0, (3, 2), 1)
    links = np.array([-1, 0, 3, 1, 5, 2])
    source = np.array([0, 0, 0, 0, 3, 0])
    trace = trace_water(links, (grid,), source, 1, (WaterSection(0, 3, True),), ((0, 1, 3, 2),))
    assert trace.gauges[0].reverse_m3s == trace.gauges[0].forward_m3s == 6
    assert trace.exchanges[0].incoming_m3s == trace.exchanges[0].outgoing_m3s == 6
    assert trace.budgets(trace)[0]["inherited"].original_m3s == 3


def test_slope_targets_use_nearest_violated_ancestor_for_each_tile() -> None:
    from dreamulator.map.native_repair import DrainageConflict

    grid = NativeGrid(0, 0, (2, 3), 1)
    tiles = ((0, 1, 1, 2), (1, 1, 2, 2))
    links = np.array([1, 2, -1, 4, 2, 2])
    source = np.array([2, 0, 0, 0, 0, 0], float)
    terminals = (links < 0).astype(int)
    root = trace_water(links, (grid,), source, 1, (), tiles, terminals=terminals)
    links[0] = 4
    parent = trace_water(links, (grid,), source, 1, (), tiles, terminals=terminals)
    links[0] = -1
    terminals[0] = 1
    trial = trace_water(links, (grid,), source, 1, (), tiles, terminals=terminals)
    empty = np.array([], dtype=int)
    state = DrainageConflict.capture(
        trial,
        (root, parent),
        links,
        empty,
        np.zeros(6),
        set(),
        set(),
        (1, 8),
        np.ones((2, 1)),
        empty,
        (3, 2),
        [],
    )
    assert state.passage is not None
    assert state.passage.expected[0] == 3 and state.passage.failed == 3
    assert state.passage.actual[0] == 0
    assert root.routes[0] == 1 and parent.routes[0] == 2


def test_tile_budgets_reject_swapped_sources_even_with_equal_discharge() -> None:
    grids = (NativeGrid(0, 0, (2, 4), 1),)
    tiles = ((0, 0, 2, 2), (0, 2, 2, 4))
    sections = (WaterSection(0, 1, True), WaterSection(1, 2, True))
    source = np.array([400, 0, 0, 1, 0, 0, 0, 1], float)
    links = np.array([-1, 0, 1, 2, -1, 4, 5, 6])
    before = trace_water(links, grids, source, 2, sections, tiles)
    links[[3, 7]] = [6, 2]
    after = trace_water(links, grids, source, 2, sections, tiles)
    assert before.gauges == after.gauges
    west, east = after.budgets(before)
    assert west["local"].within_limit
    assert not west["inherited"].within_limit
    assert east["local"].original_m3s == 2
    assert not east["local"].within_limit
    assert east["local"].lost_m3s == east["local"].gained_m3s == east["local"].changed_m3s == 2


def test_regional_mouth_counts_each_source_once_across_all_months() -> None:
    from unittest.mock import Mock

    from dreamulator.map.coastal_review import _group_contacts, _match_mouths
    from dreamulator.map.inland_review import _compare, _monthly_trace

    grid = NativeGrid(0, 0, (2, 3), 1)
    links = np.array([-1, 0, 1, -1, 1, 4])
    ocean = links < 0
    source = np.array([0.0, 1.0, 18.0, 0.0, 1.0, 8.0])
    tiles = ((0, 0, 2, 3),)
    before = trace_water(links, (grid,), source, 0, (), tiles, mouths={101: 1}, ocean=ocean)
    links[4] = 3
    access = {1: 101, 4: 101}
    matched = _match_mouths(links, {101: 2}, np.array([1, 4]), access)
    mouths = _group_contacts(matched, access)
    assert mouths == {101: (1, 4)}
    after = trace_water(links, (grid,), source, 0, (), tiles, mouths=mouths, ocean=ocean)
    assert after.gauges[0].forward_m3s == before.gauges[0].forward_m3s == 28.0
    assert after.gauges[0].main_m3s == 19.0
    failures: set[str] = set()
    assert _compare(after, before, failures, 0.005)[0]["local"]["changed_m3s"] == 0
    assert not failures
    supply = source[:, None] * np.linspace(0, 2, 12)
    season, _ = _monthly_trace(Mock(destinations={}), after, links, supply, {}, 0, 2, mouths=mouths)
    np.testing.assert_allclose(season["monthly_m3s"]["mouth/101"], supply.sum(axis=0))
    with pytest.raises(ValueError, match="Overlapping"):
        trace_water(links, (grid,), source, 0, (), tiles, mouths={101: (1, 4), 102: 4}, ocean=ocean)
    with pytest.raises(ValueError, match="lost or shared"):
        _match_mouths(links, {101: 2, 102: 1}, np.array([1, 4]), access)


def test_exposed_shore_requires_one_root_mouth_and_counts_merged_branches_once() -> None:
    from dreamulator.map.coastal_review import _group_contacts, _shore_extensions

    links = np.array([2, 3, 4, 4, 5, -1, 5, 6])
    projected = np.array([12, 12, 7, 7, 7, 7, 12, 12])
    segments = {12: np.array([7, 8]), 13: np.array([7, 8])}
    source = np.array([3.0, 1, 0, 0, 0, 0, 0, 30])

    def extensions() -> dict[int, int]:
        return _shore_extensions(
            links, links < 0, projected, segments, 5, accumulate(links, source), source
        )

    assert extensions() == {4: 12}
    groups = _group_contacts({12: 6}, extensions())
    trace = trace_water(
        links,
        (NativeGrid(0, 0, (2, 4), 1),),
        source,
        0,
        (),
        ((0, 0, 2, 4),),
        mouths=groups,
        ocean=links < 0,
    )
    assert trace.gauges[0].forward_m3s == 34 and trace.gauges[0].main_m3s == 30
    assert _group_contacts({12: 4}, extensions()) == {12: (4,)}
    projected[1] = 13
    assert extensions() == {}
    projected[1] = 11
    assert extensions() == {}
    projected[1] = 12
    projected[3] = 8
    assert extensions() == {}
    projected[5] = 8
    assert extensions() == {4: 12}
    source[4] = 0.01
    assert extensions() == {}
    source[4] = 0
    projected[5] = 17
    assert extensions() == {}


def test_access_zone_cannot_expand_to_a_neighboring_bay_or_new_land_cell() -> None:
    from dreamulator.map.coastal_review import _access_contacts, _match_mouths

    grid = NativeGrid(0, 0, (2, 4), 2)
    links = np.array([-1, -1, 0, 1, 0, 1, 0, 0, 0, 1])
    projected = np.array([7, 18, 12, 12, 13, 13, 12, 12, 13, 13])
    access = _access_contacts(links, links < 0, projected, grid, {12: np.array([7])}, 5)
    assert access == {2: 12, 6: 12, 7: 12}
    for illegal in (3, 4):
        with pytest.raises(ValueError, match="Unregistered"):
            _match_mouths(links, {12: 2}, np.array([2, illegal]), access)


def test_coastal_gauges_distinguish_two_rivers_at_one_ocean_pixel() -> None:
    from dreamulator.map.coastal_review import _match_mouths

    grids = (NativeGrid(0, 0, (2, 3), 1),)
    links = np.array([-1, 0, 1, -1, 0, 4])
    ocean = np.array([True, False, False, True, False, False])
    source = np.array([0, 1, 3, 0, 1, 3])

    def trace(mouths: dict[int, int]) -> WaterTrace:
        return trace_water(links, grids, source, 0, (), ((0, 0, 2, 2),), mouths=mouths, ocean=ocean)

    before = trace({101: 1, 205: 4})
    starts = {101: 2, 205: 5}
    assert _match_mouths(links, starts, np.array([4, 1])) == {101: 1, 205: 4}
    with pytest.raises(ValueError, match="lost or shared"):
        _match_mouths(links, {101: 2, 205: 1}, np.array([1, 4]))
    with pytest.raises(ValueError, match="Unregistered"):
        _match_mouths(links, {101: 2}, np.array([1, 4]))
    assert before.mouth_ids == (101, 205)
    np.testing.assert_array_equal(np.flatnonzero(before.visits(0)), [1, 2])
    links[[2, 5]] = [4, 1]
    assert _match_mouths(links, starts, np.array([4, 1])) == {101: 4, 205: 1}
    after = trace({205: 4, 101: 1})
    assert before.gauges == after.gauges
    assert after.exchanges[0].incoming_m3s == 6
    budget = after.budgets(before)[0]
    assert budget["local"].within_limit
    assert budget["inherited"].changed_m3s == 6
    with pytest.raises(ValueError, match="registrations"):
        trace({101: 1}).budgets(before)
    with pytest.raises(ValueError, match="Overlapping"):
        trace({101: 1, 205: 1})
    with pytest.raises(ValueError, match="last dry"):
        trace({101: 0})
    with pytest.raises(ValueError, match="marine terminal"):
        trace({101: 2})


@pytest.mark.parametrize("gauged", [False, True])
def test_unchanged_seam_cannot_hide_swapped_lake_and_ocean_outlets(gauged: bool) -> None:
    grids = (NativeGrid(0, 0, (2, 3), 1),)
    links = np.array([-1, 0, 1, -1, 3, 4])
    terminals = np.array([-12, 0, 0, 51, 0, 0])
    source = np.array([0, 0, 1, 0, 0, 1])
    sections = (WaterSection(0, 1, True), WaterSection(1, 2, True)) if gauged else ()
    tiles = ((0, 0, 2, 2), (0, 2, 2, 3))
    before = trace_water(links, grids, source, 2, sections, tiles, terminals=terminals)
    links[[1, 4]] = [3, 0]
    after = trace_water(links, grids, source, 2, sections, tiles, terminals=terminals)
    assert before.gauges == after.gauges
    assert not after.budgets(before)[1]["local"].within_limit
    with pytest.raises(ValueError, match="downstream"):
        after.budgets(trace_water(links, grids, source, 2, sections, tiles))
    terminals[0] = 0
    with pytest.raises(ValueError, match="downstream identity"):
        trace_water(links, grids, source, 2, sections, tiles, terminals=terminals)


def test_inner_patch_preserves_every_ancestor_source_and_rejects_double_count() -> None:
    root = NativeGrid(-1, -1, (3, 4), 1)
    middle = NativeGrid(0, 0, (2, 4), 2)
    fine = NativeGrid(0, 1, (4, 4), 4)
    sections = (WaterSection(0, 1, True),)
    tiles = ((0, 0, 1, 1), (0, 1, 1, 2))
    source = np.zeros(12)
    source[6] = 16
    links = np.full(12, -1)
    links[6] = 5
    baseline = trace_water(links, (root,), source, 1, sections, tiles)
    links = np.full(20, -1)
    links[[14, 15, 18, 19]] = [13, 14, 17, 18]
    source = np.zeros(20)
    source[[14, 15, 18, 19]] = 4
    parent = trace_water(links, (root, middle), source, 1, sections, tiles)
    links = np.full(36, -1)
    links[20:] = np.arange(19, 35)
    links[20::4] = [13, 13, 17, 17]
    source = np.r_[np.zeros(20), np.ones(16)]
    child = trace_water(links, (root, middle, fine), source, 1, sections, tiles)
    for prior in (baseline, parent):
        assert child.budgets(prior)[1]["local"].within_limit
        assert child.gauges[0].forward_m3s == prior.gauges[0].forward_m3s == 16
    source = source.copy()
    source[[20, 22]] = [0, 2]
    moved = trace_water(links, (root, middle, fine), source, 1, sections, tiles)
    assert moved.budgets(baseline)[1]["local"].within_limit
    with pytest.raises(ValueError, match="Changed source"):
        moved.budgets(parent)
    source[14] = 1
    with pytest.raises(ValueError, match="Covered"):
        trace_water(links, (root, middle, fine), source, 1, sections, tiles)


def test_nested_slope_uses_both_faces_without_creating_water() -> None:
    parent = np.broadcast_to(np.arange(17, dtype=float), (13, 17)).copy()
    child = np.broadcast_to(4.5 + (np.arange(21) + 0.5) / 3, (15, 21)).copy()
    box = (4, 5, 9, 12)
    water = nested_drainage(parent, child, box, native_rows=(32, 120), radius_km=6371)
    exterior = water.exterior_slopes(child.size, 3)
    assert len(exterior) == 2 * (sum(child.shape) - 2)
    assert len(exterior[0]) == 3 and len(exterior[1]) == 1
    assert all(inverse > 0 for options in exterior.values() for _, inverse in options)
    assert exterior[child.shape[1] * 7][0][0] == 4
    covered = np.s_[4:9, 5:12]
    assert not water.active[: parent.size].reshape(parent.shape)[covered].any()
    assert water.active.sum() == parent.size - 35 + child.size
    np.testing.assert_array_equal(water.filled_m, np.r_[parent.ravel(), child.ravel()])
    assert not water.lakes.any()
    assert (water.receiver[parent.size :] >= 0).all()
    positions = np.full(water.active.size, -1)
    positions[water.order] = np.arange(len(water.order))
    assert (positions[water.receiver[water.order]] < positions[water.order]).all()
    assert water.active[water.receiver[water.order]].all()
    weights = np.zeros(len(water.receiver))
    start = 6 * 17 + 14
    weights[start] = 1
    flow = accumulate(water.receiver, weights)
    assert flow[parent.size :].sum() >= child.shape[1]
    assert flow[6 * 17] == 1
    assert flow[water.receiver < 0].sum() == 1
    parent[covered] = -10000
    other = nested_drainage(parent, child, box, native_rows=(32, 120), radius_km=6371)
    np.testing.assert_array_equal(other.receiver, water.receiver)


def test_two_fine_cores_drain_through_the_unmodified_middle_gap() -> None:
    parent = np.tile(np.arange(17, dtype=float), (13, 1))
    middle = np.tile(4.5 + (np.arange(21) + 0.5) / 3, (15, 1))
    west = np.tile(5.5 + (np.arange(8) + 0.5) / 6, (14, 1))
    east = np.tile(8.5 + (np.arange(12) + 0.5) / 6, (14, 1))
    options = dict(native_rows=(50, 120), radius_km=6371, refinements=(((4, 3, 11, 7), west),))
    water = nested_drainage(
        parent, middle, (4, 5, 9, 12), peers=(((4, 12, 11, 18), east),), **options
    )
    assert (~water.active).sum() == 35 + 7 * (4 + 6)
    source = np.zeros(len(water.active))
    source[6 * 17 + 14] = 1
    flow = accumulate(water.receiver, source)
    gap = flow[parent.size : parent.size + middle.size].reshape(middle.shape)
    assert gap[:, 7:12].sum() == 5
    assert flow[-east.size :].sum() == 12
    assert flow[-east.size - west.size : -east.size].sum() == 8
    assert flow[6 * 17] == flow[water.receiver < 0].sum() == 1
    assert not flow[~water.active].any()
    for left in (6, 7):
        with pytest.raises(ValueError, match="parent gap"):
            nested_drainage(
                parent, middle, (4, 5, 9, 12), peers=(((4, left, 11, left + 6), east),), **options
            )


def test_exterior_donor_tie_uses_verified_parent_not_child_roundoff() -> None:
    from dreamulator.map.native_spline import ParentMeanError
    from dreamulator.map.native_water import inland_contacts

    parent = np.tile(100.0 - abs(np.arange(15) - 7), (15, 1))
    box = (7, 8, 8, 9)
    native = (50, 120)

    def donor(error: float) -> int:
        child = np.full((3, 3), parent[7, 8] + error)
        water = nested_drainage(parent, child, box, native_rows=native, radius_km=6371)
        inland_contacts(water, parent, child, box, native)
        return int(water.receiver[7 * 15 + 7])

    assert donor(-1e-5) == donor(0) == donor(1e-5)
    with pytest.raises(ParentMeanError):
        donor(0.001)


def test_exterior_donor_can_reach_unchanged_lake_at_a_refined_corner() -> None:
    from dreamulator.map.native_spline import parent_means, row_weights
    from dreamulator.map.native_water import inland_contacts

    parent = np.full((15, 16), 50.0)
    parent[7:12, 4:8] = 4
    parent[7, :4] = [0, 5, 8, 12]
    parent[6, 8] = 22
    child = np.full((3, 3), 20.0)
    child[0] = 13
    parent[7, 8] = parent_means(child, row_weights(57, 1, 120, 3))[0, 0]
    box = (7, 8, 8, 9)
    native = (50, 120)
    water = nested_drainage(parent, child, box, native_rows=native, radius_km=6371)
    source, target = 6 * 16 + 8, 7 * 16 + 7
    assert water.receiver[source] >= parent.size
    assert water.filled_m[target] == 12 and water.lakes[target] == 1
    inland_contacts(water, parent, child, box, native, exterior_lake=2)
    assert water.receiver[source] >= parent.size
    inland_contacts(water, parent, child, box, native, exterior_lake=1)
    assert water.receiver[source] == target
    assert water.filled_m[source] > water.filled_m[target]


def test_lake_straddles_resolution_change_and_spills_downstream() -> None:
    parent = np.full((15, 16), 50.0)
    parent[3:11, 4:13] = 4
    parent[7, :4] = [0, 5, 8, 12]
    child = np.full((10, 8), 3.0)
    water = nested_drainage(parent, child, (5, 7, 10, 11), native_rows=(34, 120), radius_km=6371)
    assert np.all(water.filled_m[parent.size :] == 12)
    assert np.all(water.lakes[parent.size :] == 1)
    assert water.lakes[7 * 16 + 6] == water.lakes[7 * 16 + 11] == 1
    assert water.lakes[7 * 16 + 7] == 0
    weights = np.zeros(water.active.size)
    weights[parent.size :] = 1
    assert accumulate(water.receiver, weights)[7 * 16] == child.size


def test_ocean_only_crosses_faces_and_does_not_count_as_a_lake() -> None:
    parent = np.full((12, 14), 25.0)
    parent[:, :3] = -12
    parent[2, 3:5] = -3
    child = np.full((12, 12), 15.0)
    child[5, :7] = -8
    child[6, 7] = -8
    child[0, 0] = -8
    child[5, 7:] = [5, 6, 7, 8, 9]
    water = nested_drainage(
        parent,
        child,
        (3, 5, 9, 11),
        native_rows=(10, 90),
        radius_km=6371,
        parent_ocean=parent <= 4,
        sea_level_m=4,
    )
    assert not water.ocean[parent.size :].any()
    parent[5, 3:5] = -2
    water = nested_drainage(
        parent,
        child,
        (3, 5, 9, 11),
        native_rows=(10, 90),
        radius_km=6371,
        parent_ocean=parent <= 4,
        sea_level_m=4,
    )
    expected = np.zeros_like(child, dtype=bool)
    expected[5, :7] = True
    np.testing.assert_array_equal(water.ocean[parent.size :].reshape(child.shape), expected)
    assert np.all(water.filled_m[water.ocean] == 4)
    assert np.all(water.receiver[water.ocean] == -1)
    assert not water.lakes[water.ocean].any()
    assert water.lakes[parent.size] > 0
    assert water.lakes[parent.size + 6 * 12 + 7] > 0
    source = np.zeros(water.active.size)
    source[parent.size + 5 * 12 + 9] = 10
    assert accumulate(water.receiver, source)[water.ocean].sum() == 10


def test_sea_passes_two_interfaces_but_cannot_capture_an_exterior_basin() -> None:
    parent = np.full((12, 14), 20.0)
    parent[5, :4] = -1
    ocean = parent <= 0
    middle = np.full((12, 12), 8.0)
    middle[5, :] = -1
    inner = np.full((12, 12), 4.0)
    inner[4, :6] = -1
    options = dict(native_rows=(10, 90), radius_km=6371, parent_ocean=ocean, sea_level_m=0.0)
    water = nested_drainage(
        parent, middle, (3, 4, 9, 10), refinements=(((3, 3, 9, 9), inner),), **options
    )
    assert water.ocean[-inner.size :].sum() == 6
    assert water.ocean[parent.size : -inner.size].sum() == 3
    parent[5, 10] = -1
    with pytest.raises(ValueError, match="connectivity changed"):
        nested_drainage(parent, middle, (3, 4, 9, 10), **options)
    with pytest.raises(ValueError, match="both"):
        nested_drainage(
            parent, middle, (3, 4, 9, 10), native_rows=(10, 90), radius_km=6371, parent_ocean=ocean
        )


@pytest.mark.parametrize("lake", [True, False])
def test_three_nested_surfaces_share_one_outlet_and_order(lake: bool) -> None:
    parent = np.broadcast_to(np.arange(17, dtype=float), (13, 17)).copy()
    middle = np.broadcast_to(4.5 + (np.arange(21) + 0.5) / 3, (15, 21)).copy()
    child = np.broadcast_to(6.5 + (np.arange(18) + 0.5) / 6, (14, 18)).copy()
    if lake:
        parent.fill(60)
        parent[3:10, 4:13] = 4
        parent[6, :4] = [0, 5, 8, 12]
        middle.fill(3)
        child.fill(2)
    parent[4:9, 5:12] = -500
    middle[4:11, 6:15] = 5000
    water = nested_drainage(
        parent,
        middle,
        (4, 5, 9, 12),
        native_rows=(50, 120),
        radius_km=6371,
        refinements=(((4, 6, 11, 15), child),),
    )
    active = water.active
    assert (~active).sum() == 35 + 63
    assert (water.receiver[~active] == -1).all()
    assert (water.lakes[~active] == 0).all()
    assert len(water.order) == active.sum() - 2 * sum(parent.shape) + 4
    rank = np.full(len(active), -1)
    rank[water.order] = np.arange(len(water.order))
    assert (rank[water.receiver[water.order]] < rank[water.order]).all()
    assert active[water.receiver[water.order]].all()
    source = np.zeros(len(active))
    if lake:
        assert water.lakes[6 * 17 + 4] == 1
        assert np.all(water.lakes[-child.size :] == 1)
        assert np.all(water.filled_m[-child.size :] == 12)
        source[-child.size :] = 1
    else:
        assert not water.lakes.any()
        source[6 * 17 + 14] = 1
    flow = accumulate(water.receiver, source)
    assert flow[-child.size :].sum() >= child.shape[1]
    assert flow[6 * 17] == source.sum()


@pytest.mark.parametrize("box", [(1, 0, 3, 2), (1, 2, 2, 5), (4, 3, 2, 5)])
def test_invalid_nested_footprint_rejected(box: tuple[int, int, int, int]) -> None:
    with pytest.raises(ValueError):
        nested_drainage(np.zeros((6, 7)), np.zeros((6, 6)), box, native_rows=(0, 8), radius_km=2)
