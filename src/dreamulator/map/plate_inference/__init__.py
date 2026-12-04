"""Plate-boundary inference from global heightmaps."""

from .artifacts import write_artifacts
from .service import infer_plates_from_heightmap
from .types import (
    CellFeatures,
    PlateInferenceResult,
    PlateMesh,
    PlateRecord,
    SegmentationParams,
    SegmentationResult,
    SourceInfo,
)

__all__ = [
    "CellFeatures",
    "PlateInferenceResult",
    "PlateMesh",
    "PlateRecord",
    "SegmentationParams",
    "SegmentationResult",
    "SourceInfo",
    "infer_plates_from_heightmap",
    "write_artifacts",
]
