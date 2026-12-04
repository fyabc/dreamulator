"""Data types shared by the plate-inference pipeline."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import numpy as np


@dataclass(frozen=True)
class PlateMesh:
    """Compact spherical mesh used by the plate segmenter (no pydantic cells)."""

    xyz: np.ndarray  # (n, 3) unit vectors
    lon: np.ndarray  # (n,) degrees
    lat: np.ndarray  # (n,) degrees
    area_km2: np.ndarray  # (n,)
    offsets: np.ndarray  # (n + 1,) CSR offsets
    neighbors: np.ndarray  # (E,) CSR neighbor indices
    num_cells: int
    source: str
    fingerprint: str

    @property
    def num_edges(self) -> int:
        return int(len(self.neighbors))


@dataclass(frozen=True)
class SourceInfo:
    """Provenance of the heightmap that produced a result."""

    filename: str
    sha256: str
    source_format: str
    source_size: tuple[int, int]
    output_size: tuple[int, int]
    mapping: dict[str, object]
    land_fraction: float
    seafloor_assumed: bool


@dataclass(frozen=True)
class SegmentationParams:
    """Knobs of the watershed + RAG segmentation."""

    init_regions: int = 2500
    barrier_threshold: float = 0.50
    stop_confidence: float = 0.58
    max_plate_share: float = 0.40
    high_confidence: float = 0.80
    high_confidence_fraction: float = 0.20
    area_weight: float = 1e-4
    compact_weight: float = 1e-5
    seed_min_km: float = 40.0
    seed_span_km: float = 360.0
    smooth_passes: int = 6
    radius_km: float = 6371.0


@dataclass
class SegmentationResult:
    labels: np.ndarray  # (n,) int32, dense 0..P-1
    boundary: np.ndarray  # (n,) bool
    stop_k: int
    merge_confidences: np.ndarray
    stats: dict[str, object] = field(default_factory=dict)


@dataclass(frozen=True)
class CellFeatures:
    """Feature matrices and domain masks, one row per mesh cell."""

    matrix_land: np.ndarray  # (n, 11) float32
    matrix_ocean: np.ndarray  # (n, 11) float32
    land: np.ndarray  # (n,) bool
    coastal: np.ndarray  # (n,) bool
    inland: np.ndarray  # (n,) bool
    ocean: np.ndarray  # (n,) bool
    backfilled: bool


@dataclass(frozen=True)
class PlateRecord:
    id: str
    index: int
    cell_count: int
    area_km2: float
    area_share: float
    centroid_lon: float
    centroid_lat: float
    boundary_length_km: float
    color: str


@dataclass
class PlateInferenceResult:
    labels: np.ndarray  # (n,) int32, P01 -> index 0
    plate_ids: list[str]
    plates: list[PlateRecord]
    boundary_field: np.ndarray  # (n,) float32
    boundary: np.ndarray  # (n,) bool
    domain: np.ndarray  # (n,) uint8: 0 ocean, 1 coastal, 2 inland
    mesh: PlateMesh
    grid_index: np.ndarray  # (H, W) int32 pixel -> cell
    grid_size: tuple[int, int]
    params: SegmentationParams
    source: SourceInfo
    variant: str
    metrics: dict[str, object]
    timings_s: dict[str, float]
    warnings: list[str] = field(default_factory=list)
