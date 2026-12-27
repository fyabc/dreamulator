"""Versioned creative naming rules shared by native builds and the browser solver."""

from __future__ import annotations

from hashlib import blake2b
from typing import TYPE_CHECKING, Any

from dreamulator.engine.naming_regions import naming_regions, regional_name
from dreamulator.models.settlement import (
    SettlementCenterPlaceConfig,
    SettlementDocument,
    SettlementNaming,
)

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.engine.naming_regions import LandGraph
    from dreamulator.map.models import CVTMesh
    from dreamulator.models.settlement import NameBasis, NamingRegion, NamingStyle, SettlementRecord

# Bump when changing the vocabulary or the ordering of choices.
LEXICON_VERSION = 1
REGIONAL_VERSION = 3
_PREFIX = (
    "长新安宁松柏青白赤金玉东南西北云清平明翠石远望永崇双三九上中广锦嘉荣"
    "景丰元紫丹临怀朝春秋瑞天昭文星洛延和碧苍柳枫荆桐竹桃梅银高兴建隆福庆"
)
_ROOT = (
    "华光宁平阳明安和祥丰吉兴泰林野原松石月风霞云岚柳桐竹兰沙清宜田柏榆枫"
    "柘关乐成晖锦瑞玉鸿德顺康昌新榕文贤苑遥秀武"
)
# Settlement rank is not a grant of municipal status. Reserve street,
# fortress, market and administrative terms for future explicit evidence.
_VILLAGE = "村庄里"
_SHORES: dict[str, tuple[str, NameBasis]] = {
    "ocean": ("浦滨津", "ocean"),
    "lake": ("湖汀滨", "lake"),
    "perennial_river": ("川津浦", "river"),
}
_ONSETS = (
    "",
    "b",
    "d",
    "f",
    "g",
    "h",
    "k",
    "l",
    "m",
    "n",
    "p",
    "r",
    "s",
    "t",
    "v",
    "z",
    "sh",
    "th",
)
_VOWELS = ("a", "e", "i", "o", "u", "ai", "ei", "ia")
_ENDINGS = ("", "", "n", "l", "r", "s", "th", "m", "nd")


def _geographic(
    record: SettlementRecord, bits: bytes, region: NamingRegion | None = None
) -> tuple[str, NameBasis]:
    first = _PREFIX[bits[0] % len(_PREFIX)]
    root = _ROOT[bits[1] % len(_ROOT)]
    if region and bits[5] % 2:
        root = region.endings[bits[1] % len(region.endings)]
    if root == first:
        root = "和" if first != "和" else "宁"
    stem = first + root
    water = record.water_source
    if water.basis in ("mesh_shore", "unified_hydrology") and water.kind in _SHORES and bits[2] % 2:
        endings, basis = _SHORES[water.kind]
        if "port" in record.functions and bits[6] % 3 == 0:
            endings, basis = "港", "port"
        suffix = endings[bits[3] % len(endings)]
        return (first if bits[4] % 2 else stem) + suffix, basis
    if record.tier.value in ("hamlet", "village") and bits[4] % 2:
        # Related villages tend to share a local generic.
        choice = bits[3] if not region else int(region.center_id.rsplit("/", 1)[-1])
        return stem + _VILLAGE[choice % len(_VILLAGE)], "village"
    return stem, "stem"


def _syllabic(bits: bytes) -> str:
    """Two or three open syllables followed by an optional coda."""
    parts = []
    for index in range(2 + bits[0] % 2):
        # Only the initial onset can be empty.
        onsets = _ONSETS if index == 0 else _ONSETS[1:]
        onset = onsets[bits[1 + index] % len(onsets)]
        vowel = _VOWELS[bits[4 + index] % (8 if index == 0 else 5)]
        parts.append(onset + vowel)
    return ("".join(parts) + _ENDINGS[bits[7] % len(_ENDINGS)]).capitalize()


def _choose(
    record: SettlementRecord,
    style: NamingStyle,
    scope: str,
    used: set[str],
    region: NamingRegion | None,
) -> tuple[str, NameBasis]:
    # Retry only the colliding site. A bounded fallback handles very dense maps.
    basis: NameBasis
    for attempt in range(48 if style != "syllabic" else 16):
        key = f"{scope}:{record.id}:{attempt}".encode()
        bits = blake2b(key, digest_size=8).digest()
        if region and region.tradition != "han":
            name, basis = regional_name(region, bits, record)
        elif style == "syllabic":
            name, basis = _syllabic(bits), "syllables"
        else:
            name, basis = _geographic(record, bits, region)
            if attempt >= 10 and basis == "stem":
                name = "新永长景太广"[bits[7] % 6] + name
        if name.casefold() not in used:
            return name, basis
    name += "·" + record.id.rsplit("/", 1)[-1]
    while name.casefold() in used:
        name += "·"
    return name, basis


def assign_names(
    document: SettlementDocument,
    seed: int,
    style: NamingStyle,
    *,
    mesh: CVTMesh | None = None,
    land: LandGraph | None = None,
) -> None:
    """Keep supplied names and stable identifiers. Never draw from the physics RNG."""
    scope = f"{LEXICON_VERSION}:{style}:{seed}:{document.planet.id}"
    regions: list[NamingRegion] = []
    if style == "regional":
        if mesh is None or land is None:
            raise ValueError("Regional naming requires the settlement land graph")
        orders = SettlementCenterPlaceConfig.model_validate(
            document.config.get("center_place", {})
        ).orders
        regions = naming_regions(
            document.settlements,
            mesh,
            land,
            seed,
            service_radius_km=max(order.service_range_km for order in orders),
            contact_range_km=min(order.service_range_km for order in orders),
        )
    by_center = {region.center_id: region for region in regions}
    used: set[str] = set()
    pending = []
    for record in document.settlements:
        if style != "regional":
            record.naming_center_id = None
            record.naming_port_count = None
        if (
            record.name
            and record.name.strip()
            and (record.locked or record.name_source in (None, "provided"))
        ):
            used.add(record.name.strip().casefold())
            if record.name_source is None:
                record.name_source = "provided"
            if record.name_source == "provided":
                record.name_basis = None
        else:
            pending.append(record)
    for record in sorted(pending, key=lambda site: site.id):
        record.name, record.name_basis = _choose(
            record, style, scope, used, by_center.get(record.naming_center_id or "")
        )
        record.name_source = style
        used.add(record.name.casefold())
    document.naming = SettlementNaming(
        style=style,
        version=REGIONAL_VERSION if style == "regional" else LEXICON_VERSION,
        seed=seed,
        regions=regions,
    )


def name_legacy_document(data: dict[str, Any], world_dir: Path, branch: str | None = None) -> None:
    """Fill old v2 exports in memory only, preserving all non-name fields."""
    if data.get("naming") or data.get("schema") != "settlements-v2":
        return
    rows = data.get("settlements")
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        return
    if not any(not str(row.get("name") or "").strip() for row in rows):
        return
    from dreamulator.io.loader import load_world

    try:
        doc = SettlementDocument.model_validate(data)
        seed = load_world(world_dir).seed.seed
    except (OSError, ValueError):
        # An older or extended schema must remain readable even without automatic names.
        return
    from dreamulator.map.export import load_cvt_mesh_model
    from dreamulator.map.manager import MapManager

    planet = doc.planet.id
    path = None
    if planet and planet not in (".", "..") and not any(c in planet for c in "/\\:"):
        path = MapManager(world_dir, branch).find_map_artifact(planet, "mesh_combined")
    if path:
        from dreamulator.engine.settlement_allocation import naming_graph_for_document

        mesh = load_cvt_mesh_model(path)
        graph = naming_graph_for_document(mesh, doc)
        if graph is not None:
            assign_names(doc, seed, "regional", mesh=mesh, land=graph)
    if not doc.naming:
        assign_names(doc, seed, "geographic")
    assert doc.naming
    data["naming"] = doc.naming.model_dump(exclude_defaults=True)
    for row, site in zip(data["settlements"], doc.settlements, strict=True):
        row.update(name=site.name, name_source=site.name_source, name_basis=site.name_basis)
        if site.naming_center_id:
            row["naming_center_id"] = site.naming_center_id
        if site.naming_port_count is not None:
            row["naming_port_count"] = site.naming_port_count
