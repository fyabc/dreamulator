"""G4 phase 1A — deterministic settlement allocation on the CVT mesh.

The module is pure: no IO, no RNG, no hydrology routing.  It turns the existing
civilisation inputs (agriculture/habitability scores, climate water balance and
water-cell adjacency) into a traceable settlement document.  Phase 1A uses only
the mesh fallback water evidence; the unified hydrology product will feed the
same document contract in phase 1B.
"""

from __future__ import annotations

import hashlib
import heapq
import math
from typing import TYPE_CHECKING

import numpy as np

from dreamulator.engine.seed_discovery import (
    discover_seed_candidates_with_regions,
)
from dreamulator.engine.settlement_names import assign_names
from dreamulator.engine.water_evidence import WaterEvidence, mesh_water_evidence
from dreamulator.entity_ids import settlement_id_for_cell
from dreamulator.map.coast_distance import mesh_radius_km
from dreamulator.map.query import lonlat_to_xyz, mesh_adjacency
from dreamulator.map.water_bodies import resolve_land_mask
from dreamulator.models.civilization import SettlementType
from dreamulator.models.settlement import (
    SettlementAlgorithm,
    SettlementConfig,
    SettlementDocument,
    SettlementFunction,
    SettlementHinterland,
    SettlementInputs,
    SettlementOverride,
    SettlementOverridesDocument,
    SettlementParent,
    SettlementPlanet,
    SettlementRecord,
    SettlementScores,
    SettlementSite,
    SettlementSitePrecision,
    SettlementSource,
    SettlementSummary,
    SettlementWaterBasis,
    SettlementWaterKind,
    SettlementWaterSource,
)

if TYPE_CHECKING:
    from dreamulator.map.models import CVTMesh

ALGORITHM_NAME = "capacity_central_place_allocation"
ALGORITHM_VERSION = 1

_DIFFUSION_DECAY = 0.5
_QUANTIZE_DISTANCE_DECIMALS = 6
_PRIMARY_PRIORITY = (
    SettlementFunction.ADMIN,
    SettlementFunction.PORT,
    SettlementFunction.FARM,
    SettlementFunction.MINE,
)


# ---------------------------------------------------------------------------
# Small deterministic helpers
# ---------------------------------------------------------------------------


def _population_for_capacity(capacity: int, config: SettlementConfig) -> int:
    """Settlement residents from a hinterland capacity (integer people)."""
    if capacity <= 0:
        return 0
    # The tiny epsilon keeps exact 10%-style products from flooring down on
    # binary-float representation noise; the validator uses the same helper.
    return int(math.floor(config.calibration.max_urban_share * float(capacity) + 1e-9))


def _primary_function(functions: list[SettlementFunction]) -> SettlementFunction:
    for candidate in _PRIMARY_PRIORITY:
        if candidate in functions:
            return candidate
    return functions[0]


def _cell_vectors(mesh: CVTMesh) -> list[tuple[float, float, float]]:
    """Unit vectors from stored xyz when valid, otherwise from lon/lat."""
    vectors: list[tuple[float, float, float]] = []
    for cell in mesh.cells:
        norm = math.sqrt(cell.x * cell.x + cell.y * cell.y + cell.z * cell.z)
        if norm > 0.5 and math.isfinite(norm):
            vectors.append((cell.x / norm, cell.y / norm, cell.z / norm))
        else:
            vectors.append(lonlat_to_xyz(cell.lon, cell.lat))
    return vectors


def _edge_km(vectors: list[tuple[float, float, float]], a: int, b: int, radius_km: float) -> float:
    ax, ay, az = vectors[a]
    bx, by, bz = vectors[b]
    dot = max(-1.0, min(1.0, ax * bx + ay * by + az * bz))
    return radius_km * math.acos(dot)


def _land_graph(
    mesh: CVTMesh,
    passable: np.ndarray,
    vectors: list[tuple[float, float, float]],
    radius_km: float,
    *,
    adjacency: list[list[int]] | None = None,
) -> tuple[list[list[int]], list[list[float]], float]:
    """Adjacency and edge lengths restricted to passable land cells."""
    adj = adjacency if adjacency is not None else mesh_adjacency(mesh)[0]
    land_adj: list[list[int]] = [[] for _ in mesh.cells]
    land_edge: list[list[float]] = [[] for _ in mesh.cells]
    total = 0.0
    count = 0
    for index in range(mesh.num_cells):
        if not passable[index]:
            continue
        for neighbor in adj[index]:
            if not passable[neighbor]:
                continue
            length = _edge_km(vectors, index, neighbor, radius_km)
            land_adj[index].append(neighbor)
            land_edge[index].append(length)
            if index < neighbor:
                total += length
                count += 1
    mean_edge_km = total / count if count else 1.0
    return land_adj, land_edge, mean_edge_km


def naming_graph_for_document(
    mesh: CVTMesh, document: SettlementDocument
) -> tuple[list[list[int]], list[list[float]]] | None:
    """Only project missing names when the saved sites still match this land mesh."""
    indices = {cell.id: i for i, cell in enumerate(mesh.cells)}
    passable = resolve_land_mask(mesh.cells) & ~np.asarray([bool(c.is_lake) for c in mesh.cells])
    for site in document.settlements:
        i = indices.get(site.cell_id)
        if i is None or not passable[i]:
            return None
        cell = mesh.cells[i]
        if abs(cell.lon - site.cell_lon) > 1e-5 or abs(cell.lat - site.cell_lat) > 1e-5:
            return None
    adj, edges, _ = _land_graph(mesh, passable, _cell_vectors(mesh), mesh_radius_km(mesh))
    return adj, edges


def mesh_inputs_sha256(mesh: CVTMesh) -> str:
    """Deterministic digest of the settlement-relevant mesh inputs."""
    digest = hashlib.sha256()
    cells = mesh.cells

    def add_array(values: np.ndarray) -> None:
        digest.update(np.ascontiguousarray(values).tobytes())

    add_array(np.asarray([cell.id for cell in cells], dtype="<i8"))
    for field_name in (
        "lon",
        "lat",
        "area_km2",
        "elevation",
        "relief_std_m",
        "agriculture_score",
        "habitability_score",
        "temperature_C",
        "precipitation_mm",
        "npp_gc_m2_yr",
    ):
        values = []
        for cell in cells:
            value = getattr(cell, field_name)
            values.append(float("nan") if value is None else float(value))
        add_array(np.asarray(values, dtype="<f8"))
    add_array(
        np.asarray([1 if cell.water_class == "land" else 0 for cell in cells], dtype=np.uint8)
    )
    add_array(np.asarray([1 if cell.is_lake else 0 for cell in cells], dtype=np.uint8))
    digest.update(
        "\x1f".join(f"{cell.soil_fertility or ''}|{cell.biome or ''}" for cell in cells).encode(
            "utf-8"
        )
    )
    flat_neighbors: list[int] = []
    for cell in cells:
        flat_neighbors.extend(int(neighbor) for neighbor in cell.neighbors)
        flat_neighbors.append(-1)
    add_array(np.asarray(flat_neighbors, dtype="<i8"))
    return digest.hexdigest()


# ---------------------------------------------------------------------------
# Capacity and centre selection
# ---------------------------------------------------------------------------


def compute_cell_capacity(mesh: CVTMesh, config: SettlementConfig) -> np.ndarray:
    """Return per-cell supported population capacity (integer people)."""
    cells = mesh.cells
    n = len(cells)
    capacities = np.zeros(n, dtype=np.int64)
    if n == 0:
        return capacities
    is_land = resolve_land_mask(cells)
    f_arable = config.calibration.f_arable
    arable_pp = config.calibration.arable_per_person_ha
    for index, cell in enumerate(cells):
        if not is_land[index] or cell.is_lake:
            continue
        score = cell.agriculture_score
        if score is None or not math.isfinite(score) or score <= 0.0:
            continue
        area = cell.area_km2
        if not math.isfinite(area) or area <= 0.0:
            continue
        raw = area * (min(float(score), 100.0) / 100.0) * f_arable * 100.0 / arable_pp
        if raw > 0.0:
            capacities[index] = int(math.floor(raw + 0.5))
    return capacities


def _diffuse_potential(
    capacity: np.ndarray,
    passable: np.ndarray,
    land_adj: list[list[int]],
    steps: int,
) -> np.ndarray:
    """Fixed-step graph-diffusion approximation of local demand potential.

    Exact distance decay within each order's service radius is expensive on a
    200k-cell mesh; a few neighbour-averaging steps preserve the ranking of
    well-connected demand clusters without introducing randomness.
    """
    base = capacity.astype(np.float64, copy=True)
    current = base.copy()
    indices = np.flatnonzero(passable)
    for _ in range(max(1, steps)):
        nxt = np.zeros_like(current)
        for index in indices:
            neighbors = land_adj[index]
            if not neighbors:
                continue
            total = 0.0
            for neighbor in neighbors:
                total += float(current[neighbor])
            nxt[index] = total / len(neighbors)
        current = base + _DIFFUSION_DECAY * nxt
        current[~passable] = 0.0
    return current


def _within_spacing(
    candidate: int,
    selected_mask: np.ndarray,
    land_adj: list[list[int]],
    land_edge: list[list[float]],
    radius_km: float,
) -> bool:
    """True when an already-selected centre lies within ``radius_km``."""
    if selected_mask[candidate]:
        return True
    heap: list[tuple[float, int]] = [(0.0, candidate)]
    best: dict[int, float] = {candidate: 0.0}
    while heap:
        distance, node = heapq.heappop(heap)
        if distance > radius_km:
            return False
        if distance > best.get(node, math.inf):
            continue
        for neighbor, weight in zip(land_adj[node], land_edge[node], strict=True):
            new_distance = distance + weight
            if new_distance > radius_km:
                continue
            if selected_mask[neighbor]:
                return True
            if new_distance < best.get(neighbor, math.inf):
                best[neighbor] = new_distance
                heapq.heappush(heap, (new_distance, neighbor))
    return False


def _select_centers(
    mesh: CVTMesh,
    config: SettlementConfig,
    capacity: np.ndarray,
    evidence: list[WaterEvidence | None],
    passable: np.ndarray,
    land_adj: list[list[int]],
    land_edge: list[list[float]],
    mean_edge_km: float,
) -> tuple[list[int], dict[int, float]]:
    """Hierarchical greedy central-place selection.

    Returns selected cell indices and the service range assigned to each.
    Candidates are ordered by local demand potential, capacity and stable cell
    id; an order's spacing is checked against all higher and same-order
    centres using the existing land graph.
    """
    n = mesh.num_cells
    selected_mask = np.zeros(n, dtype=bool)
    selected: list[int] = []
    range_by_center: dict[int, float] = {}

    for order in config.center_place.orders:
        steps = max(1, int(round(order.service_range_km / max(mean_edge_km, 1.0))))
        steps = min(steps, 6)
        potential = _diffuse_potential(capacity, passable, land_adj, steps)
        candidates = [
            int(index)
            for index in np.flatnonzero(passable)
            if capacity[index] > 0 and evidence[index] is not None and not selected_mask[index]
        ]
        candidates.sort(
            key=lambda index: (
                -round(float(potential[index]), 6),
                -int(capacity[index]),
                mesh.cells[index].id,
            )
        )
        for candidate in candidates:
            if _within_spacing(candidate, selected_mask, land_adj, land_edge, order.min_spacing_km):
                continue
            selected_mask[candidate] = True
            selected.append(candidate)
            range_by_center[candidate] = order.service_range_km
    return selected, range_by_center


def _assign_hinterlands(
    mesh: CVTMesh,
    centers: list[int],
    range_by_center: dict[int, float],
    capacity: np.ndarray,
    passable: np.ndarray,
    land_adj: list[list[int]],
    land_edge: list[list[float]],
) -> tuple[dict[int, list[int]], dict[int, float]]:
    """Multi-source cost-distance assignment to the nearest centre.

    Each centre expands only within its own order's service range; ties are
    broken by the smaller centre cell id.  Only demand cells (capacity > 0)
    become hinterland members, while passable non-demand cells still carry
    paths.
    """
    n = mesh.num_cells
    if not centers:
        return {}, {}
    distances = np.full(n, math.inf, dtype=np.float64)
    owner = np.full(n, -1, dtype=np.int64)
    owner_cid = np.full(n, -1, dtype=np.int64)
    heap: list[tuple[float, int, int]] = []
    for center in centers:
        distances[center] = 0.0
        owner[center] = center
        owner_cid[center] = mesh.cells[center].id
        heapq.heappush(heap, (0.0, mesh.cells[center].id, center))

    while heap:
        distance, center_cell_id, node = heapq.heappop(heap)
        center = int(owner[node])
        if center < 0:
            continue
        if distance != float(distances[node]) or center_cell_id != int(owner_cid[node]):
            continue
        limit = range_by_center.get(center, 0.0)
        if distance > limit:
            continue
        for neighbor, weight in zip(land_adj[node], land_edge[node], strict=True):
            new_distance = distance + weight
            if new_distance > limit:
                continue
            current_distance = float(distances[neighbor])
            current_owner_cid = int(owner_cid[neighbor])
            if new_distance < current_distance or (
                new_distance == current_distance
                and (current_owner_cid < 0 or center_cell_id < current_owner_cid)
            ):
                distances[neighbor] = new_distance
                owner[neighbor] = center
                owner_cid[neighbor] = center_cell_id
                heapq.heappush(heap, (new_distance, center_cell_id, neighbor))

    hinterlands: dict[int, list[int]] = {center: [] for center in centers}
    assigned_distance: dict[int, float] = {}
    for index in np.flatnonzero(passable & (capacity > 0)):
        center = int(owner[index])
        if center < 0:
            continue
        hinterlands[center].append(int(index))
        assigned_distance[int(index)] = float(distances[index])
    return hinterlands, assigned_distance


# ---------------------------------------------------------------------------
# Overrides, records and document
# ---------------------------------------------------------------------------


def _cradle_parents(
    mesh: CVTMesh,
    sub_planet_longitude_deg: float,
    regions: list[list[int]] | None = None,
) -> dict[int, tuple[str, int]]:
    if regions is None:
        _candidates, regions = discover_seed_candidates_with_regions(
            mesh, sub_planet_longitude_deg=sub_planet_longitude_deg
        )
    parents: dict[int, tuple[str, int]] = {}
    for rank, region in enumerate(regions, 1):
        cradle_id = f"cradle_{rank:02d}"
        for index in region:
            parents[index] = (cradle_id, rank)
    return parents


def _functions_for(water: SettlementWaterSource) -> list[SettlementFunction]:
    functions = [SettlementFunction.FARM]
    if water.kind in (
        SettlementWaterKind.OCEAN,
        SettlementWaterKind.LAKE,
        SettlementWaterKind.PERENNIAL_RIVER,
    ):
        functions.append(SettlementFunction.PORT)
    return functions


def _record_from_center(
    mesh: CVTMesh,
    cell_index: int,
    hinterland: list[int],
    evidence: WaterEvidence,
    parents: dict[int, tuple[str, int]],
) -> SettlementRecord:
    cell = mesh.cells[cell_index]
    cell_ids = sorted(mesh.cells[i].id for i in hinterland)
    water = SettlementWaterSource(
        kind=evidence.kind,
        basis=evidence.basis,
        cell_id=evidence.water_cell_id,
        distance_km=evidence.distance_km,
        evidence=dict(evidence.evidence),
    )
    functions = _functions_for(water)
    parent = None
    if cell_index in parents:
        cradle_id, rank = parents[cell_index]
        parent = SettlementParent(cradle_id=cradle_id, cradle_rank=rank)
    return SettlementRecord(
        id=settlement_id_for_cell(cell.id),
        cell_id=cell.id,
        lon=cell.lon,
        lat=cell.lat,
        cell_lon=cell.lon,
        cell_lat=cell.lat,
        site=SettlementSite(
            lon=cell.lon,
            lat=cell.lat,
            precision=SettlementSitePrecision.CELL_CENTROID,
            elevation_m=cell.elevation,
        ),
        tier=SettlementType.HAMLET,  # filled by caller
        population=0,  # filled by caller
        supported_population=0,  # filled by caller
        rural_population=0,  # filled by caller
        functions=functions,
        primary_function=_primary_function(functions),
        water_source=water,
        hinterland=SettlementHinterland(
            cell_count=0,
            area_km2=0.0,
            cell_ids=cell_ids,
            capacity_persons=0,
        ),
        scores=SettlementScores(
            agriculture_score=cell.agriculture_score,
            habitability_score=cell.habitability_score,
            npp_gc_m2_yr=cell.npp_gc_m2_yr,
            soil_fertility=cell.soil_fertility,
            temperature_c=cell.temperature_C,
            precipitation_mm=cell.precipitation_mm,
        ),
        parent=parent,
        source=SettlementSource.GENERATED,
    )


def _apply_overrides(
    records: list[SettlementRecord],
    overrides: SettlementOverridesDocument | None,
) -> list[SettlementRecord]:
    by_id = {record.id: record for record in records}
    by_cell = {record.cell_id: record for record in records}
    matched: dict[int, list[SettlementOverride]] = {}
    if overrides is None:
        overrides = SettlementOverridesDocument()
    for override in overrides.overrides:
        target: SettlementRecord | None = None
        if override.id is not None:
            target = by_id.get(override.id)
            if target is None:
                raise ValueError(f"settlement override references unknown id: {override.id}")
        if override.cell_id is not None:
            from_cell = by_cell.get(override.cell_id)
            if from_cell is None:
                raise ValueError(
                    f"settlement override references unknown cell_id: {override.cell_id}"
                )
            if target is not None and target is not from_cell:
                raise ValueError(
                    "settlement override id and cell_id refer to different settlements"
                )
            target = from_cell
        assert target is not None
        matched.setdefault(target.cell_id, []).append(override)

    excluded: set[int] = set()
    per_record: dict[int, SettlementOverride] = {}
    for cell_id, items in matched.items():
        if len(items) > 1:
            raise ValueError(f"multiple overrides target settlement cell {cell_id}")
        override = items[0]
        if override.exclude:
            excluded.add(cell_id)
        else:
            per_record[cell_id] = override

    kept = [record for record in records if record.cell_id not in excluded]

    # Auto-administrative centre per agricultural cradle, after exclusions and
    # before authored function overrides (an author function list is final).
    groups: dict[str, list[SettlementRecord]] = {}
    for record in kept:
        if record.parent is not None and record.parent.cradle_id:
            groups.setdefault(record.parent.cradle_id, []).append(record)
    for group in groups.values():
        top = max(group, key=lambda record: (record.population, -record.cell_id))
        if SettlementFunction.ADMIN not in top.functions:
            top.functions.append(SettlementFunction.ADMIN)
            top.primary_function = _primary_function(top.functions)

    for record in kept:
        record_override = per_record.get(record.cell_id)
        if record_override is None:
            continue
        record.source = SettlementSource.AUTHOR
        if record_override.name is not None:
            record.name = record_override.name
        if record_override.note is not None:
            record.note = record_override.note
        if record_override.lock:
            record.locked = True
        if record_override.functions is not None:
            record.functions = list(record_override.functions)
            record.primary_function = _primary_function(record.functions)
    return kept


def _rank_size_slope(records: list[SettlementRecord]) -> float | None:
    populations = sorted((record.population for record in records), reverse=True)
    if len(populations) < 2:
        return None
    xs = np.log(np.arange(1, len(populations) + 1, dtype=np.float64))
    ys = np.log(np.asarray(populations, dtype=np.float64))
    var = float(np.var(xs))
    if var <= 0.0:
        return None
    slope = float(np.mean((xs - xs.mean()) * (ys - ys.mean())) / var)
    return round(slope, 4)


def build_settlement_document(
    mesh: CVTMesh,
    planet_id: str,
    planet_name: str,
    config: SettlementConfig | None = None,
    overrides: SettlementOverridesDocument | None = None,
    *,
    seed: int = 0,
    config_source: str = "default",
    config_sha256: str | None = None,
    overrides_source: str | None = None,
    overrides_sha256: str | None = None,
    sub_planet_longitude_deg: float = 0.0,
    cradle_regions: list[list[int]] | None = None,
) -> SettlementDocument:
    """Build the deterministic settlement document for one CVT mesh."""
    cfg = config or SettlementConfig()
    cells = mesh.cells
    adjacency, _ = mesh_adjacency(mesh)
    is_land = resolve_land_mask(cells)
    is_lake = np.asarray([bool(cell.is_lake) for cell in cells], dtype=bool)
    passable = is_land & ~is_lake
    capacity = compute_cell_capacity(mesh, cfg)
    evidence = mesh_water_evidence(mesh, cfg, adjacency=adjacency)

    demand_mask = passable & (capacity > 0)
    excluded_no_water = int(
        np.count_nonzero(demand_mask & np.asarray([item is None for item in evidence], dtype=bool))
    )
    excluded_no_capacity = int(np.count_nonzero(passable & (capacity <= 0)))

    vectors = _cell_vectors(mesh)
    radius_km = mesh_radius_km(mesh)
    land_adj, land_edge, mean_edge_km = _land_graph(
        mesh, passable, vectors, radius_km, adjacency=adjacency
    )
    selected, range_by_center = _select_centers(
        mesh, cfg, capacity, evidence, passable, land_adj, land_edge, mean_edge_km
    )
    centers = list(selected)
    dropped_below_min = 0
    hinterlands: dict[int, list[int]] = {}
    while centers:
        hinterlands, _assigned_distance = _assign_hinterlands(
            mesh, centers, range_by_center, capacity, passable, land_adj, land_edge
        )
        surviving: list[int] = []
        for center in centers:
            members = hinterlands.get(center, [])
            support = int(sum(int(capacity[index]) for index in members))
            if _population_for_capacity(support, cfg) < cfg.tiers.thresholds.hamlet:
                dropped_below_min += 1
                continue
            surviving.append(center)
        if len(surviving) == len(centers):
            break
        centers = surviving
        range_by_center = {center: range_by_center[center] for center in centers}

    parents = _cradle_parents(mesh, sub_planet_longitude_deg, cradle_regions)
    records: list[SettlementRecord] = []
    for center in centers:
        members = hinterlands.get(center, [])
        support = int(sum(int(capacity[index]) for index in members))
        population = _population_for_capacity(support, cfg)
        if population <= 0:
            continue
        evidence_for_center = evidence[center]
        if evidence_for_center is None:  # defensive; selected centres always have evidence
            continue
        record = _record_from_center(mesh, center, members, evidence_for_center, parents)
        record.tier = cfg.tiers.thresholds.tier_for(population)
        record.population = population
        record.supported_population = support
        record.rural_population = support - population
        record.hinterland = SettlementHinterland(
            cell_count=len(members),
            area_km2=round(sum(float(cells[index].area_km2) for index in members), 3),
            cell_ids=sorted(cells[index].id for index in members),
            capacity_persons=support,
        )
        records.append(record)

    records.sort(key=lambda record: record.cell_id)
    records = _apply_overrides(records, overrides)

    by_tier: dict[str, int] = {}
    by_function: dict[str, int] = {}
    for record in records:
        by_tier[record.tier.value] = by_tier.get(record.tier.value, 0) + 1
        for function in record.functions:
            by_function[function.value] = by_function.get(function.value, 0) + 1
    excluded_candidates = {
        "no_water": excluded_no_water,
        "no_capacity": excluded_no_capacity,
        "below_min_population": dropped_below_min,
    }
    summary = SettlementSummary(
        n_settlements=len(records),
        total_population=sum(record.population for record in records),
        total_supported_population=sum(record.supported_population for record in records),
        by_tier=by_tier,
        by_function=by_function,
        excluded_candidates=excluded_candidates,
        rank_size_slope=_rank_size_slope(records),
        violations=0,
    )
    document = SettlementDocument(
        planet=SettlementPlanet(id=planet_id, name=planet_name),
        algorithm=SettlementAlgorithm(name=ALGORITHM_NAME, version=ALGORITHM_VERSION),
        config=cfg.effective_dict(),
        inputs=SettlementInputs(
            mesh_cells_sha256=mesh_inputs_sha256(mesh),
            config_source=config_source,
            config_sha256=config_sha256,
            overrides_source=overrides_source,
            overrides_sha256=overrides_sha256,
            hydrology=[],
        ),
        summary=summary,
        settlements=records,
    )
    assign_names(document, seed, cfg.naming, mesh=mesh, land=(land_adj, land_edge))
    return document


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------


def _is_finite(value: object) -> bool:
    if isinstance(value, float):
        return math.isfinite(value)
    if isinstance(value, dict):
        return all(_is_finite(item) for item in value.values())
    if isinstance(value, list):
        return all(_is_finite(item) for item in value)
    return True


def validate_settlement_document(
    document: SettlementDocument,
    mesh: CVTMesh,
    config: SettlementConfig | None = None,
) -> list[str]:
    """Check every hard invariant and return human-readable violations."""
    errors: list[str] = []
    cfg = config or SettlementConfig.model_validate(document.config)
    cells = mesh.cells
    adjacency, id_to_index = mesh_adjacency(mesh)
    is_land = resolve_land_mask(cells)
    is_lake = np.asarray([bool(cell.is_lake) for cell in cells], dtype=bool)
    passable = is_land & ~is_lake
    capacity = compute_cell_capacity(mesh, cfg)
    evidence = mesh_water_evidence(mesh, cfg, adjacency=adjacency)

    if not _is_finite(document.model_dump(mode="json")):
        errors.append("settlement document contains non-finite numbers")

    seen_ids: set[str] = set()
    seen_cells: set[int] = set()
    seen_hinterland: set[int] = set()
    admin_by_group: dict[str, int] = {}

    for record in document.settlements:
        prefix = f"{record.id or '<missing id>'}: "
        if record.id in seen_ids:
            errors.append(prefix + "duplicate settlement id")
        seen_ids.add(record.id)
        if record.cell_id in seen_cells:
            errors.append(prefix + "duplicate settlement cell_id")
        seen_cells.add(record.cell_id)
        if record.id != settlement_id_for_cell(record.cell_id):
            errors.append(prefix + "id is not anchored to its cell_id")
        index = id_to_index.get(record.cell_id)
        if index is None:
            errors.append(prefix + "cell_id not present in mesh")
            continue
        cell = cells[index]
        if not passable[index]:
            errors.append(prefix + "settlement cell is ocean or lake")
        if record.tier not in (
            SettlementType.HAMLET,
            SettlementType.VILLAGE,
            SettlementType.TOWN,
            SettlementType.CITY,
            SettlementType.METROPOLIS,
        ):
            errors.append(prefix + "tier is not a derived size tier")
        threshold = cfg.tiers.thresholds
        if record.population < threshold.hamlet:
            errors.append(prefix + "population below minimum settlement size")
        expected_tier = threshold.tier_for(record.population)
        if record.tier != expected_tier:
            errors.append(prefix + f"tier {record.tier.value} does not match population")
        if record.rural_population != record.supported_population - record.population:
            errors.append(prefix + "rural_population is not supported minus population")
        if record.population > _population_for_capacity(record.supported_population, cfg):
            errors.append(prefix + "population exceeds carrying-capacity share")

        # Site and grid anchor fields
        if abs(record.lon - cell.lon) > 1e-9 or abs(record.lat - cell.lat) > 1e-9:
            errors.append(prefix + "top-level lon/lat must equal the cell centroid in 1A")
        if abs(record.cell_lon - cell.lon) > 1e-9 or abs(record.cell_lat - cell.lat) > 1e-9:
            errors.append(prefix + "cell_lon/cell_lat do not match the mesh cell")
        if record.site.precision == SettlementSitePrecision.CELL_CENTROID:
            if abs(record.site.lon - cell.lon) > 1e-9 or abs(record.site.lat - cell.lat) > 1e-9:
                errors.append(prefix + "cell_centroid site does not match cell centroid")
        elif record.site.precision == SettlementSitePrecision.UNIFIED_HYDROLOGY_WINDOW:
            errors.append(prefix + "unified hydrology site precision is not available in phase 1A")

        # Hinterland partition and capacity conservation
        hinterland_ids = record.hinterland.cell_ids
        if not hinterland_ids:
            errors.append(prefix + "hinterland is empty")
        if len(hinterland_ids) != len(set(hinterland_ids)):
            errors.append(prefix + "hinterland has duplicate cell ids")
        if hinterland_ids != sorted(hinterland_ids):
            errors.append(prefix + "hinterland cell_ids must be sorted")
        support_sum = 0
        area_sum = 0.0
        for hinterland_id in hinterland_ids:
            if hinterland_id in seen_hinterland:
                errors.append(prefix + f"cell {hinterland_id} appears in multiple hinterlands")
            seen_hinterland.add(hinterland_id)
            h_index = id_to_index.get(hinterland_id)
            if h_index is None:
                errors.append(prefix + f"hinterland cell {hinterland_id} not in mesh")
                continue
            if not passable[h_index] or capacity[h_index] <= 0:
                errors.append(prefix + f"hinterland cell {hinterland_id} is not arable land")
            support_sum += int(capacity[h_index])
            area_sum += float(cells[h_index].area_km2)
        if record.hinterland.cell_count != len(hinterland_ids):
            errors.append(prefix + "hinterland cell_count mismatch")
        if record.hinterland.capacity_persons != support_sum:
            errors.append(prefix + "hinterland capacity does not match recomputed capacity")
        if record.supported_population != support_sum:
            errors.append(prefix + "supported_population does not match hinterland capacity")
        if abs(record.hinterland.area_km2 - area_sum) > max(0.01, area_sum * 1e-4):
            errors.append(prefix + "hinterland area mismatch")

        # Water evidence
        recomputed = evidence[index]
        source_info = record.water_source
        if recomputed is None:
            errors.append(prefix + "settlement cell has no water evidence")
        elif source_info.basis in (
            SettlementWaterBasis.MESH_SHORE,
            SettlementWaterBasis.MESH_WATER_BALANCE_PROXY,
        ):
            if source_info.kind != recomputed.kind or source_info.basis != recomputed.basis:
                errors.append(prefix + "water source does not match recomputed mesh evidence")
            if source_info.cell_id != recomputed.water_cell_id:
                errors.append(prefix + "water source cell_id does not match recomputed evidence")
            if (
                source_info.basis == SettlementWaterBasis.MESH_SHORE
                and source_info.distance_km not in (None, 0.0)
            ):
                errors.append(prefix + "mesh shore source must not claim a measured distance")
            if (
                source_info.basis == SettlementWaterBasis.MESH_WATER_BALANCE_PROXY
                and source_info.distance_km is not None
            ):
                errors.append(prefix + "rain-fed proxy must not claim a measured distance")
        elif source_info.basis == SettlementWaterBasis.UNIFIED_HYDROLOGY:
            if source_info.distance_km is None:
                errors.append(prefix + "unified hydrology source needs a measured distance")
            elif source_info.distance_km > cfg.water.max_distance_km + 1e-9:
                errors.append(prefix + "unified hydrology distance exceeds threshold")
            if (
                source_info.kind == SettlementWaterKind.SEASONAL_RIVER
                and not cfg.water.allow_seasonal_rivers
            ):
                errors.append(prefix + "seasonal river source is disabled by config")
        else:
            errors.append(prefix + "unknown water evidence basis")
        if (
            recomputed is not None
            and source_info.kind != recomputed.kind
            and source_info.basis
            in (
                SettlementWaterBasis.MESH_SHORE,
                SettlementWaterBasis.MESH_WATER_BALANCE_PROXY,
            )
        ):
            errors.append(prefix + "water kind mismatch")

        # Functions and primary
        if not record.functions:
            errors.append(prefix + "settlement needs at least one function")
        if len(set(record.functions)) != len(record.functions):
            errors.append(prefix + "duplicate functions")
        if record.primary_function not in record.functions:
            errors.append(prefix + "primary_function is not in functions")
        if (
            SettlementFunction.PORT in record.functions
            and source_info.kind
            not in (
                SettlementWaterKind.OCEAN,
                SettlementWaterKind.LAKE,
                SettlementWaterKind.PERENNIAL_RIVER,
            )
            and not (
                source_info.kind == SettlementWaterKind.SEASONAL_RIVER
                and cfg.water.allow_seasonal_rivers
            )
        ):
            errors.append(prefix + "port function lacks a navigable water source")
        if SettlementFunction.MINE in record.functions and record.source != SettlementSource.AUTHOR:
            errors.append(prefix + "mine function is only allowed from an authored override")
        if SettlementFunction.ADMIN in record.functions:
            group = (
                record.parent.cradle_id
                if record.parent is not None and record.parent.cradle_id
                else "__unparented__"
            )
            admin_by_group[group] = admin_by_group.get(group, 0) + 1
            if admin_by_group[group] > 1:
                errors.append(prefix + f"multiple admin settlements in region {group}")
        if (
            not record.water_source.evidence
            and source_info.basis == SettlementWaterBasis.MESH_WATER_BALANCE_PROXY
        ):
            errors.append(prefix + "rain-fed proxy lacks water-balance evidence")

    # Summary consistency
    if document.summary.n_settlements != len(document.settlements):
        errors.append("summary n_settlements mismatch")
    if document.summary.total_population != sum(r.population for r in document.settlements):
        errors.append("summary total_population mismatch")
    if document.summary.total_supported_population != sum(
        r.supported_population for r in document.settlements
    ):
        errors.append("summary total_supported_population mismatch")
    if document.summary.violations != 0:
        errors.append("summary violations must be zero for a published document")
    return errors
