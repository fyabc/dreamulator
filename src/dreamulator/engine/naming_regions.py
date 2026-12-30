"""Suggest related naming traditions from connected settlement catchments."""

from __future__ import annotations

import heapq
import math
from collections import Counter, defaultdict
from hashlib import blake2b
from typing import TYPE_CHECKING

import numpy as np

from dreamulator.engine.naming_diffusion import diffuse
from dreamulator.map.coast_distance import mesh_radius_km
from dreamulator.map.query import lonlat_to_xyz
from dreamulator.models.settlement import NamingRegion, NamingTradition

if TYPE_CHECKING:
    from dreamulator.map.models import SurfaceGrid
    from dreamulator.models.settlement import NameBasis, NamingTrait, SettlementRecord

LandGraph = tuple[list[list[int]], list[list[float]]]

# Creative palettes only. These describe word shapes, never ethnicity or actual biomes.
_ENDINGS: dict[NamingTradition, str] = {
    "fjord": "heim by sted gard torp hus stad bo lund feld",
    "valley": "ia ella ona ena ora ero ano ino aria esa",
    "reef": "loa nui kai moa vai tua rua noa rai lea",
    "steppe": "ar an ak un ir es or uk ai ash",
    "grove": "wyn eth en el ith ais iel aer os in",
    "han": "安 宁 昌 和 丰 泰 乐 华 平 林",
}
_SOUNDS = {
    "fjord": (
        "Falk Nord Lind Berg Hald Skar Ravn Ask Jor Birk Sund Dal Vest Grim Eik Tor",
        "en al er is a o",
    ),
    "valley": (
        "Val Lor Flor Mont Bel Sol Mir Ros Cast Riv Sal Vent Mar Cal Ser Luc",
        "av in el et an it",
    ),
    "reef": ("Ma Lua Ko Ha Nui Ra Mo Pi To Ka Pa Na Te La Aro Va", "na ki lo wa ta me"),
    "steppe": (
        "Kar Bar Ulg Tor Sar Khar Tem Bal Or Alt Tash Kur Bek Tam Dar Shan",
        "ag ul ik ay at um",
    ),
    "grove": (
        "Ael Bryn Cael Dor Eld Faer Glan Lir Mor Nym Ryn Syl Thal Vael Wyr Yll",
        "av an or al ir os",
    ),
}


_ROOTS = {
    "fjord": ("Br Sk St Fl H K D G N R S T L V M W", "a e i o u ei au y", "nd r l k n s m t"),
    "valley": ("V L M R S C F P T N D B G Fl Cl Pr", "a e i o u ia", "l r n s v t m d"),
    "reef": ("W K H P M N L T R V", "a e i o u ai ao ea", "ma lu na ri ki ta po ha"),
    "steppe": ("K Kh B T U S Sh Y D A Z M N R J G", "a e i o u ay", "g k r n m l t s"),
    "grove": ("Gl Th A F El L R N Y W Br D S M T V", "a e i o u ae y", "l r n s th v m d"),
}


def regional_name(
    region: NamingRegion, bits: bytes, site: SettlementRecord
) -> tuple[str, NameBasis]:
    """Use a shared stem inventory with endings particular to the local tradition."""
    stems, links = _SOUNDS[region.tradition]

    def pick(words: str, n: int) -> str:
        choices = words.split()
        return choices[bits[n] % len(choices)]

    first = pick(stems, 0)
    if bits[4] % 2:
        onset, vowel, coda = _ROOTS[region.tradition]
        first = pick(onset, 0) + pick(vowel, 5) + pick(coda, 6)
    link = pick(links, 1) if bits[2] % 2 else ""
    suffix = region.endings[bits[3] % len(region.endings)]
    water = site.water_source
    if water.basis in ("mesh_shore", "unified_hydrology") and bits[7] % 2:
        if region.tradition == "fjord" and water.kind == "ocean":
            return first + link + "vik", "ocean"
        if region.tradition == "reef" and water.kind in ("lake", "perennial_river"):
            return "Wai" + first.lower() + link, "lake" if water.kind == "lake" else "river"
    if region.tradition == "valley" and site.tier.value in ("hamlet", "village") and bits[7] % 2:
        return "Villa " + first + link + suffix, "village"
    # Join through a single boundary sound.
    stem = first + link
    if stem.lower() == suffix:
        stem += pick(links, 1)
    return stem + (suffix[1:] if stem[-1] == suffix[0] else suffix), "stem"


def _region(center: str, origin: str, style: NamingTradition, seed: int) -> NamingRegion:
    def key(ident: str, ending: str) -> bytes:
        return blake2b(f"{seed}:{ident}:{ending}".encode(), digest_size=8).digest()

    words = _ENDINGS[style].split()
    shared = sorted(words, key=lambda word: key(origin, word))[:2]
    local = sorted(set(words) - set(shared), key=lambda word: (key(center, word), word))[:3]
    return NamingRegion(
        center_id=center, origin_id=origin, tradition=style, endings=shared + local, cell_ids=[]
    )


def _land_cost(km: float, elevation_a: float, elevation_b: float) -> float:
    # Creative travel proxy. A 100 m climb costs 1 km of level walking.
    # Use the mean of the two directions for a symmetric edge.
    return km + abs(elevation_a - elevation_b) / 200


def _coastal_contact(
    root: int,
    mesh: SurfaceGrid,
    index: dict[int, int],
    family: list[int],
    sources: set[int],
    sites: dict[int, SettlementRecord],
    radius_km: float,
    limit: float,
) -> int | None:
    """Find an established settlement across one bounded stretch of sea.

    Land links never change. A route can leave the local island once, cross
    ocean cells and finish on a source landmass. Lakes and relays are excluded.
    """
    cells = mesh.cells
    best = {root: 0.0}
    queue = [(0.0, cells[root].id, root)]
    while queue:
        cost, _, i = heapq.heappop(queue)
        if cost != best[i]:
            continue
        if family[i] in sources and i in sites:
            return i
        a = cells[i]
        at_sea = family[i] < 0
        pos = lonlat_to_xyz(a.lon, a.lat)
        for neighbor in a.neighbors:
            j = index.get(neighbor)
            if j is None or cells[j].is_lake:
                continue
            b = cells[j]
            sea = family[j] < 0
            if sea and b.water_class != "ocean":
                continue
            if not at_sea and family[i] != family[j] and not (sea and family[i] == root):
                continue
            if at_sea and not sea and family[j] not in sources:
                continue
            chord = math.dist(pos, lonlat_to_xyz(b.lon, b.lat))
            step = 2 * radius_km * math.asin(min(1.0, chord / 2))
            # Approximate each coast at the midpoint of a mixed edge. This
            # measures the water gap plus inland access, not a sailing route.
            if at_sea != sea:
                step *= 0.5
            elif not sea:
                step = _land_cost(step, a.elevation, b.elevation)
            total = cost + step
            if total <= limit and total < best.get(j, math.inf):
                best[j] = total
                heapq.heappush(queue, (total, b.id, j))
    return None


def naming_regions(
    sites: list[SettlementRecord],
    mesh: SurfaceGrid,
    land: LandGraph,
    seed: int,
    *,
    contact_range_km: float,
    service_radius_km: float,
) -> list[NamingRegion]:
    """Partition inhabited land. The second pass subdivides large families locally."""
    if not sites:
        return []
    adj, lengths = land
    index = {cell.id: i for i, cell in enumerate(mesh.cells)}
    heights = [cell.elevation for cell in mesh.cells]
    ranked = sorted(sites, key=lambda s: (-s.population, s.id))
    centers: dict[str, int] = {}
    for site in ranked:
        if site.parent and site.parent.cradle_id:
            centers.setdefault(site.parent.cradle_id, index[site.cell_id])

    distance = [math.inf] * len(adj)
    owner = [-1] * len(adj)

    def expand(sources: list[int]) -> None:
        queue: list[tuple[float, int, int, int]] = []
        for i in sources:
            distance[i], owner[i] = 0.0, i
            heapq.heappush(queue, (0.0, mesh.cells[i].id, i, i))
        while queue:
            cost, key, source, i = heapq.heappop(queue)
            if cost != distance[i] or owner[i] != source:
                continue
            for j, km in zip(adj[i], lengths[i], strict=True):
                candidate = cost + _land_cost(km, heights[i], heights[j])
                if candidate < distance[j] or (
                    candidate == distance[j] and key < mesh.cells[owner[j]].id
                ):
                    distance[j], owner[j] = candidate, source
                    heapq.heappush(queue, (candidate, key, source, j))

    expand(list(centers.values()))
    groups: dict[int, list[int]] = defaultdict(list)
    # Culture still spreads on the environmental graph. A shared
    # parent uses the highest-ranked settlement as its contact hub.
    by_index = {index[s.cell_id]: s for s in reversed(ranked)}
    for i in by_index:
        if owner[i] == -1:
            expand([i])
        groups[owner[i]].append(i)
    family = owner
    # Cradles and extensive inhabited regions are independent sources. A
    # compact, unanchored island can borrow from them or a larger independent
    # island. Never let a recipient relay the palette across another strait.
    sources = set(centers.values())
    sources.update(
        root
        for root, members in groups.items()
        if any(distance[i] > contact_range_km for i in members)
    )
    contacts: dict[int, int] = {}
    radius_km = mesh_radius_km(mesh)
    for root in sorted(
        groups, key=lambda i: (-sum(by_index[j].population for j in groups[i]), by_index[i].id)
    ):
        if root in sources:
            continue
        if not sources:
            sources.add(root)
            continue
        contact = _coastal_contact(
            root, mesh, index, family, sources, by_index, radius_km, contact_range_km
        )
        if contact is None:
            sources.add(root)
        else:
            contacts[root] = contact

    # Compact the inhabited portions in stable cell ID order.
    cells = sorted((i for i, x in enumerate(owner) if x >= 0), key=lambda i: mesh.cells[i].id)
    pos = {u: k for k, u in enumerate(cells)}
    records = {pos[i]: r for i, r in by_index.items()}
    borrowed = {pos[u]: pos[v] for u, v in contacts.items()}
    result = diffuse(mesh, land, cells, records, index, borrowed, service_radius_km, seed)

    # Give the largest original centres different palettes, then minimise
    # the length of borders between other groups sharing the same lexicon.
    styles = sorted(_ENDINGS, key=lambda name: blake2b(f"{seed}:{name}".encode()).digest())
    vectors: dict[NamingTradition, list[tuple[float, float, float]]] = {s: [] for s in styles}
    original: dict[int, NamingTradition] = {}
    for root in sorted(sources, key=lambda i: (-len(groups[i]), by_index[i].id)):
        at = by_index[root]
        v = lonlat_to_xyz(at.cell_lon, at.cell_lat)
        style = min(
            styles,
            key=lambda s: max(
                (sum(a * b for a, b in zip(v, w, strict=True)) for w in vectors[s]), default=-2.0
            ),
        )
        vectors[style].append(v)
        original[pos[root]] = style
    palette: dict[int, NamingTradition] = {}
    for k in sorted(original, key=lambda i: -records[i].population):
        palette.setdefault(int(result.boundaries[1][k]), original[k])
    borders: dict[int, Counter[int]] = defaultdict(Counter)
    a = np.repeat(np.arange(len(cells)), [len(adj[i]) for i in cells])
    b = np.fromiter((pos[j] for i in cells for j in adj[i]), int)
    for assignment in result.boundaries:
        diff = assignment[a] != assignment[b]
        for x, y in zip(assignment[a[diff]].tolist(), assignment[b[diff]].tolist(), strict=True):
            borders[x][y] += 1
    counts = Counter(palette.values())
    origins = np.unique(result.origin)
    for k in sorted(
        set(origins.tolist()) - palette.keys(),
        key=lambda i: (-sum(borders[i].values()), records[i].id),
    ):

        def score(name: NamingTradition, border: Counter[int] = borders[k]) -> tuple[int, int, str]:
            return (
                sum(w for other, w in border.items() if palette.get(other) == name),
                counts[name],
                name,
            )

        palette[k] = min(_ENDINGS, key=score)
        counts[palette[k]] += 1

    median = max(1.0, float(np.median(result.mass[origins])))
    traits: tuple[NamingTrait, ...] = ("land", "mountain", "dry", "maritime")
    regions: dict[int, NamingRegion] = {}
    for center in np.unique(result.local).tolist():
        origin = int(result.origin[center])
        region = _region(records[center].id, records[origin].id, palette[origin], seed)
        region.origin_trait = traits[result.major[origin]]
        region.local_trait = traits[result.minor[center]]
        region.origin_population = int(result.mass[origin])
        region.relative_influence = round(math.sqrt(max(1.0, result.mass[origin]) / median), 4)
        if center in borrowed and result.origin[borrowed[center]] == origin:
            region.coastal_contact_id = records[borrowed[center]].id
        regions[center] = region
    for i, center in enumerate(result.local.tolist()):
        region = regions[center]
        region.cell_ids.append(mesh.cells[cells[i]].id)
        if i in records:
            site = records[i]
            site.naming_center_id = region.center_id
            site.naming_port_count = (
                int(result.ports[i])
                if "port" in site.functions
                and site.water_source.kind == "ocean"
                and site.water_source.basis == "mesh_shore"
                else None
            )
    for site in ranked:
        hub = by_index[index[site.cell_id]]
        if site is not hub:
            site.naming_center_id = hub.naming_center_id
            site.naming_port_count = hub.naming_port_count if "port" in site.functions else None
    return list(regions.values())
