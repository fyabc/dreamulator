"""Derived settlement models for the civilization layer (G4 phase 1A).

These models describe the generated settlement document written to
``layers/civilization/derived/settlements.json`` and its optional config /
override inputs.  They are deliberately separate from the legacy authored
``Settlement`` model in :mod:`dreamulator.models.civilization`: that model
stores a hand-authored world entity with a ``Vec3`` position, while this module
describes a deterministic, map-anchored derived layer.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from dreamulator.entity_ids import SETTLEMENT_ID_PATTERN
from dreamulator.models.civilization import SettlementType

# ---------------------------------------------------------------------------
# Enumerations
# ---------------------------------------------------------------------------


class SettlementFunction(StrEnum):
    """Functions attached to a derived settlement."""

    FARM = "farm"
    PORT = "port"
    ADMIN = "admin"
    MINE = "mine"


class SettlementWaterKind(StrEnum):
    """Kind of water source supporting a settlement site."""

    OCEAN = "ocean"
    LAKE = "lake"
    PERENNIAL_RIVER = "perennial_river"
    SEASONAL_RIVER = "seasonal_river"
    HUMID_RAINFED = "humid_rainfed"


class SettlementWaterBasis(StrEnum):
    """Evidence basis behind a settlement's water access."""

    UNIFIED_HYDROLOGY = "unified_hydrology"
    MESH_SHORE = "mesh_shore"
    MESH_WATER_BALANCE_PROXY = "mesh_water_balance_proxy"


class SettlementSitePrecision(StrEnum):
    """How precisely the settlement site was located inside its parent cell."""

    CIVILIZATION_CELL = "civilization_cell"
    CELL_CENTROID = "cell_centroid"
    UNIFIED_HYDROLOGY_WINDOW = "unified_hydrology_window"


class SettlementSource(StrEnum):
    """Whether a record is generated or altered by an authored override."""

    GENERATED = "generated"
    AUTHOR = "author"


# ---------------------------------------------------------------------------
# Config (optional civilization input: settlement_config.yaml)
# ---------------------------------------------------------------------------

#: Derived settlement tiers (``SettlementType.capital`` is a political role,
#: never a size tier).
DERIVED_TIERS: tuple[SettlementType, ...] = (
    SettlementType.HAMLET,
    SettlementType.VILLAGE,
    SettlementType.TOWN,
    SettlementType.CITY,
    SettlementType.METROPOLIS,
)


class SettlementCalibration(BaseModel):
    """Observation-fitted / author-selectable carrying-capacity parameters."""

    model_config = ConfigDict(extra="forbid")

    #: Fraction of a score-100 cell that is actually cultivated.
    f_arable: float = Field(default=0.4, ge=0.2, le=0.6)
    #: Arable land needed per person (hectares).
    arable_per_person_ha: float = Field(default=1.1, ge=0.7, le=1.6)
    #: Maximum settlement residents as a share of hinterland supported people.
    max_urban_share: float = Field(default=0.10, ge=0.05, le=0.15)


class SettlementTierThresholds(BaseModel):
    """Population thresholds (settlement residents) for the size tiers."""

    model_config = ConfigDict(extra="forbid")

    hamlet: int = Field(default=50, ge=10, description="Minimum emitted settlement population")
    village: int = Field(default=500, gt=10)
    town: int = Field(default=2000, gt=10)
    city: int = Field(default=10000, gt=10)
    metropolis: int = Field(default=50000, gt=10)

    @model_validator(mode="after")
    def _strictly_increasing(self) -> SettlementTierThresholds:
        values = [self.hamlet, self.village, self.town, self.city, self.metropolis]
        if any(b <= a for a, b in zip(values, values[1:], strict=False)):
            raise ValueError(
                "tier thresholds must increase: hamlet < village < town < city < metropolis"
            )
        return self

    def as_dict(self) -> dict[str, int]:
        return {
            "hamlet": self.hamlet,
            "village": self.village,
            "town": self.town,
            "city": self.city,
            "metropolis": self.metropolis,
        }

    def tier_for(self, population: int) -> SettlementType:
        if population >= self.metropolis:
            return SettlementType.METROPOLIS
        if population >= self.city:
            return SettlementType.CITY
        if population >= self.town:
            return SettlementType.TOWN
        if population >= self.village:
            return SettlementType.VILLAGE
        return SettlementType.HAMLET


class SettlementTiersConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    thresholds: SettlementTierThresholds = Field(default_factory=SettlementTierThresholds)


class CenterPlaceOrder(BaseModel):
    """One central-place selection pass: which tiers it targets and its spacing."""

    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1)
    tiers: list[SettlementType]
    min_spacing_km: float = Field(gt=0.0)
    service_range_km: float = Field(gt=0.0)

    @model_validator(mode="after")
    def _valid_tiers(self) -> CenterPlaceOrder:
        if not self.tiers:
            raise ValueError("center_place order needs at least one tier")
        if any(tier not in DERIVED_TIERS for tier in self.tiers):
            raise ValueError("center_place orders may only use derived size tiers")
        if len(set(self.tiers)) != len(self.tiers):
            raise ValueError("center_place order has duplicate tiers")
        return self


def _default_orders() -> list[CenterPlaceOrder]:
    return [
        CenterPlaceOrder(
            id="high",
            tiers=[SettlementType.CITY, SettlementType.METROPOLIS],
            min_spacing_km=150.0,
            service_range_km=300.0,
        ),
        CenterPlaceOrder(
            id="low",
            tiers=[SettlementType.HAMLET, SettlementType.VILLAGE, SettlementType.TOWN],
            min_spacing_km=70.0,
            service_range_km=140.0,
        ),
    ]


class SettlementCenterPlaceConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    orders: list[CenterPlaceOrder] = Field(default_factory=_default_orders)

    @model_validator(mode="after")
    def _coverage(self) -> SettlementCenterPlaceConfig:
        if not self.orders:
            raise ValueError("center_place.orders must not be empty")
        seen: list[SettlementType] = []
        for order in self.orders:
            seen.extend(order.tiers)
        if len(seen) != len(set(seen)):
            raise ValueError("center_place orders overlap in tiers")
        missing = [tier.value for tier in DERIVED_TIERS if tier not in seen]
        if missing:
            raise ValueError(f"center_place orders do not cover tiers: {missing}")
        ids = [order.id for order in self.orders]
        if len(ids) != len(set(ids)):
            raise ValueError("center_place order ids must be unique")
        return self


class SettlementWaterConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    policy: Literal["auto", "surface_only"] = "auto"
    #: Maximum site distance to mapped surface water (phase 1B / unified hydrology).
    max_distance_km: float = Field(default=1.0, ge=0.5, le=5.0)
    allow_seasonal_rivers: bool = False


class SettlementSiteConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_slope_deg: float = Field(default=15.0, ge=5.0, le=30.0)


NamingStyle = Literal["regional", "geographic", "syllabic"]


NameBasis = Literal["stem", "village", "ocean", "lake", "river", "port", "syllables"]
NamingTradition = Literal["fjord", "valley", "reef", "steppe", "grove", "han"]


NamingTrait = Literal["land", "mountain", "dry", "maritime"]


class NamingRegion(BaseModel):
    """A creative naming convention, not a historical or political claim."""

    center_id: str
    origin_id: str
    coastal_contact_id: str | None = None
    origin_trait: NamingTrait | None = None
    local_trait: NamingTrait | None = None
    origin_population: int | None = None
    relative_influence: float | None = None
    tradition: NamingTradition
    endings: list[str]
    cell_ids: list[int]


class SettlementNaming(BaseModel):
    style: NamingStyle
    regions: list[NamingRegion] = Field(default_factory=list)
    version: int
    seed: int


class SettlementConfig(BaseModel):
    """Optional world/branch input ``settlement_config.yaml``.

    Defaults live here and are the single source of truth; world input files
    only carry overrides.
    """

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: Literal["settlement-config-v1"] = Field(
        default="settlement-config-v1", alias="schema"
    )
    grid_level: Literal[1, 2] = 1
    naming: NamingStyle = "regional"
    calibration: SettlementCalibration = Field(default_factory=SettlementCalibration)
    tiers: SettlementTiersConfig = Field(default_factory=SettlementTiersConfig)
    center_place: SettlementCenterPlaceConfig = Field(default_factory=SettlementCenterPlaceConfig)
    water: SettlementWaterConfig = Field(default_factory=SettlementWaterConfig)
    site: SettlementSiteConfig = Field(default_factory=SettlementSiteConfig)

    def effective_dict(self) -> dict[str, object]:
        """Serializable effective config recorded in ``settlements.json``."""
        return self.model_dump(mode="json", by_alias=True, exclude={"schema_version"})


# ---------------------------------------------------------------------------
# Overrides (optional civilization input: settlement_overrides.yaml)
# ---------------------------------------------------------------------------


class SettlementOverride(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str | None = Field(default=None, min_length=1)
    cell_id: int | None = Field(default=None, ge=0)
    name: str | None = Field(default=None, min_length=1)
    name_zh: str | None = Field(default=None, pattern=r"\S")
    note: str | None = None
    lock: bool = False
    exclude: bool = False
    functions: list[SettlementFunction] | None = Field(default=None, min_length=1)

    @model_validator(mode="after")
    def _target(self) -> SettlementOverride:
        if self.id is None and self.cell_id is None:
            raise ValueError("override needs id or cell_id")
        if self.exclude and (self.name or self.name_zh or self.functions or self.lock):
            raise ValueError("exclude override cannot also rename, lock or change functions")
        if self.functions is not None and len(set(self.functions)) != len(self.functions):
            raise ValueError("override functions contain duplicates")
        return self


class SettlementOverridesDocument(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: Literal["settlement-overrides-v1"] = Field(
        default="settlement-overrides-v1", alias="schema"
    )
    grid_id: str | None = None
    overrides: list[SettlementOverride] = Field(default_factory=list)

    @model_validator(mode="after")
    def _unique_targets(self) -> SettlementOverridesDocument:
        seen: set[tuple[str, object]] = set()
        for item in self.overrides:
            keys: list[tuple[str, object]] = []
            if item.id is not None:
                keys.append(("id", item.id))
            elif item.cell_id is not None:
                keys.append(("cell", item.cell_id))
            for key in keys:
                if key in seen:
                    raise ValueError(f"duplicate override target: {key}")
                seen.add(key)
        return self


# ---------------------------------------------------------------------------
# Derived document (layers/civilization/derived/settlements.json)
# ---------------------------------------------------------------------------


class SettlementPlanet(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    name: str


class SettlementAlgorithm(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = "capacity_central_place_allocation"
    version: int = 1


class SettlementSite(BaseModel):
    model_config = ConfigDict(extra="forbid")

    lon: float
    lat: float
    child_slot: int | None = Field(default=None, ge=0, lt=53)
    precision: SettlementSitePrecision = SettlementSitePrecision.CELL_CENTROID
    elevation_m: float | None = None


class SettlementWaterSource(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: SettlementWaterKind
    basis: SettlementWaterBasis
    cell_id: int | None = None
    distance_km: float | None = Field(default=None, ge=0.0)
    evidence: dict[str, float | int | str | None] = Field(default_factory=dict)


class SettlementHinterland(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cell_count: int = Field(ge=0)
    area_km2: float = Field(ge=0.0)
    cell_ids: list[int] = Field(default_factory=list)
    capacity_persons: int = Field(ge=0)
    # Per parent in cell_ids order. Each pair is a child bit mask and its capacity.
    claims: list[tuple[int, int]] = Field(default_factory=list)


class SettlementScores(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agriculture_score: float | None = None
    habitability_score: float | None = None
    npp_gc_m2_yr: float | None = None
    soil_fertility: str | None = None
    temperature_c: float | None = None
    precipitation_mm: float | None = None


class SettlementParent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cradle_id: str | None = None
    cradle_rank: int | None = None


class SettlementRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(pattern=SETTLEMENT_ID_PATTERN)
    cell_id: int
    lon: float
    lat: float
    cell_lon: float
    cell_lat: float
    site: SettlementSite
    name: str | None = None
    name_zh: str | None = None
    note: str | None = None
    name_source: Literal["provided", "geographic", "syllabic", "regional"] | None = None
    name_basis: NameBasis | None = None
    naming_center_id: str | None = None
    naming_port_count: int | None = None
    locked: bool = False
    tier: SettlementType
    population: int = Field(ge=0)
    supported_population: int = Field(ge=0)
    rural_population: int = Field(ge=0)
    functions: list[SettlementFunction]
    primary_function: SettlementFunction
    water_source: SettlementWaterSource
    hinterland: SettlementHinterland
    scores: SettlementScores
    parent: SettlementParent | None = None
    source: SettlementSource = SettlementSource.GENERATED

    @model_validator(mode="after")
    def _derived_tier(self) -> SettlementRecord:
        if self.tier not in DERIVED_TIERS:
            raise ValueError("derived settlement tier cannot be a political role")
        return self


class SettlementInputs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    grid_id: str | None = None
    mesh_cells_sha256: str
    config_source: str = "default"
    config_sha256: str | None = None
    overrides_source: str | None = None
    overrides_sha256: str | None = None
    hydrology: list[dict[str, object]] = Field(default_factory=list)


class CivilizationGrid(BaseModel):
    level: Literal[1, 2]
    fingerprint: str
    surface: Literal["truth", "exchange", "mesh"]
    cells: int
    land: int
    capacity_persons: int
    unplaced_persons: int
    lost_parents: int
    unserved_persons: int
    network_key: str | None = None
    shipping_routes: int = Field(default=0, ge=0)


class SettlementSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")

    n_settlements: int = 0
    total_population: int = 0
    total_supported_population: int = 0
    by_tier: dict[str, int] = Field(default_factory=dict)
    by_function: dict[str, int] = Field(default_factory=dict)
    excluded_candidates: dict[str, int] = Field(default_factory=dict)
    rank_size_slope: float | None = None
    violations: int = 0


class SettlementDocument(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: Literal["settlements-v3"] = Field(default="settlements-v3", alias="schema")
    planet: SettlementPlanet
    grid: CivilizationGrid | None = None
    algorithm: SettlementAlgorithm = Field(default_factory=SettlementAlgorithm)
    config: dict[str, object] = Field(default_factory=dict)
    naming: SettlementNaming | None = None
    inputs: SettlementInputs
    summary: SettlementSummary = Field(default_factory=SettlementSummary)
    settlements: list[SettlementRecord] = Field(default_factory=list)
