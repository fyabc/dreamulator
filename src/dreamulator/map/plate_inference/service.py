"""High-level plate-inference service."""

from __future__ import annotations

import hashlib
import time
from collections import defaultdict
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np

from ..importer import import_heightmap_metres, land_area_fraction
from .features import extract_cell_features
from .mesh import (
    DEFAULT_CELLS,
    DEFAULT_JITTER,
    DEFAULT_LLOYD,
    DEFAULT_RADIUS_KM,
    DEFAULT_SEED,
    build_raster_grid,
    load_or_generate_base_mesh,
)
from .models import choose_variant, load_model_set, predict_boundary_field
from .segmentation import segment_plates
from .types import (
    PlateInferenceResult,
    PlateMesh,
    PlateRecord,
    SegmentationParams,
    SourceInfo,
)

if TYPE_CHECKING:
    from collections.abc import Callable

    from ..importer import MetricImport
    from ..models import ElevationMapping

FEATURE_SIZE = (4096, 2048)


def _plate_color(index: int) -> str:
    import colorsys

    r, g, b = colorsys.hsv_to_rgb((index * 0.61803398875) % 1.0, 0.62, 0.94)
    return f"#{int(r * 255):02x}{int(g * 255):02x}{int(b * 255):02x}"


def _boundary_lengths(mesh: PlateMesh, labels: np.ndarray) -> dict[int, float]:
    lengths: dict[int, float] = defaultdict(float)
    for i in range(mesh.num_cells):
        for nb in mesh.neighbors[mesh.offsets[i] : mesh.offsets[i + 1]]:
            j = int(nb)
            if i >= j:
                continue
            a, b = int(labels[i]), int(labels[j])
            if a == b:
                continue
            dot = float(np.dot(mesh.xyz[i], mesh.xyz[j]))
            d = 6371.0 * float(np.arccos(np.clip(dot, -1.0, 1.0)))
            lengths[a] += d
            lengths[b] += d
    return dict(lengths)


def _plate_records(mesh: PlateMesh, labels: np.ndarray) -> tuple[list[PlateRecord], np.ndarray]:
    unique = np.unique(labels)
    area = np.array([float(mesh.area_km2[labels == p].sum()) for p in unique])
    total = float(area.sum())
    boundary = _boundary_lengths(mesh, labels)
    order = sorted(
        range(len(unique)),
        key=lambda i: (-area[i], int(np.flatnonzero(labels == unique[i])[0])),
    )
    remap = {int(unique[old]): int(new) for new, old in enumerate(order)}
    new_labels = np.empty_like(labels)
    for old, new in remap.items():
        new_labels[labels == old] = new

    records: list[PlateRecord] = []
    for new, old in enumerate(order):
        pid = int(unique[old])
        ids = np.flatnonzero(new_labels == new)
        w = mesh.area_km2[ids]
        xyz = mesh.xyz[ids]
        c = (xyz * w[:, None]).sum(axis=0)
        c /= max(float(np.linalg.norm(c)), 1e-12)
        lon = float(np.degrees(np.arctan2(c[1], c[0])))
        lat = float(np.degrees(np.arcsin(np.clip(c[2], -1.0, 1.0))))
        records.append(
            PlateRecord(
                id=f"P{new + 1:02d}",
                index=new,
                cell_count=int(len(ids)),
                area_km2=float(area[old]),
                area_share=float(area[old] / total),
                centroid_lon=lon,
                centroid_lat=lat,
                boundary_length_km=float(boundary.get(pid, 0.0)),
                color=_plate_color(new),
            )
        )
    return records, new_labels.astype(np.int32)


def _source_info(
    *,
    filename: str,
    data: bytes,
    metric: MetricImport,
    mapping: ElevationMapping,
) -> SourceInfo:
    return SourceInfo(
        filename=Path(filename).name,
        sha256=hashlib.sha256(data).hexdigest(),
        source_format=metric.source_format,
        source_size=(metric.source_width, metric.source_height),
        output_size=FEATURE_SIZE,
        mapping=mapping.model_dump(mode="json"),
        land_fraction=float(metric.land_fraction),
        seafloor_assumed=bool(metric.seafloor_assumed),
    )


def infer_plates_from_heightmap(
    data: bytes,
    *,
    filename: str = "",
    mapping: ElevationMapping,
    ocean_mode: str = "auto",
    cells: int = DEFAULT_CELLS,
    seed: int = DEFAULT_SEED,
    jitter_sigma: float = DEFAULT_JITTER,
    lloyd_iterations: int = DEFAULT_LLOYD,
    radius_km: float = DEFAULT_RADIUS_KM,
    mesh: PlateMesh | None = None,
    mesh_path: Path | None = None,
    force_mesh: bool = False,
    params: SegmentationParams | None = None,
    progress: Callable[[str], None] | None = None,
) -> PlateInferenceResult:
    if params is None:
        params = SegmentationParams()
    timings: dict[str, float] = {}
    started = time.perf_counter()

    def note(message: str) -> None:
        if progress is not None:
            progress(message)

    note("importing heightmap")
    metric = import_heightmap_metres(
        data,
        mapping,
        filename=filename,
        target_width=FEATURE_SIZE[0],
        target_height=FEATURE_SIZE[1],
        global_map=True,
    )
    timings["import_s"] = time.perf_counter() - started

    note("loading mesh")
    t0 = time.perf_counter()
    if mesh is None:
        mesh = load_or_generate_base_mesh(
            cells,
            seed=seed,
            jitter_sigma=jitter_sigma,
            lloyd_iterations=lloyd_iterations,
            radius_km=radius_km,
            force=force_mesh,
            mesh_path=mesh_path,
        )
    timings["mesh_s"] = time.perf_counter() - t0

    t0 = time.perf_counter()
    grid_index = build_raster_grid(mesh, *FEATURE_SIZE)
    timings["raster_grid_s"] = time.perf_counter() - t0

    ocean = ~metric.land
    ocean_std = float(np.std(metric.metres[ocean])) if ocean.any() else 0.0
    variant = choose_variant(
        ocean_mode,  # type: ignore[arg-type]
        seafloor_assumed=bool(metric.seafloor_assumed),
        land_fraction=float(metric.land_fraction),
        ocean_depth_std_m=ocean_std,
    )
    warnings = list(metric.warnings)
    if ocean_mode == "full" and metric.seafloor_assumed:
        warnings.append("full model requested for a land-only map; seafloor features are assumed")
    if variant == "backfill":
        warnings.append(
            "ocean seafloor is estimated from the ocean mask; ocean plates are extrapolated"
        )

    t0 = time.perf_counter()
    note("extracting features")
    features = extract_cell_features(
        metric.metres,
        metric.land,
        mesh,
        grid_index=grid_index,
        backfill=variant == "backfill",
    )
    timings["features_s"] = time.perf_counter() - t0

    t0 = time.perf_counter()
    note(f"predicting boundary field ({variant})")
    model_set = load_model_set(variant)
    field = predict_boundary_field(features, model_set)
    timings["model_s"] = time.perf_counter() - t0

    t0 = time.perf_counter()
    note("segmenting plates")
    segmentation = segment_plates(field, mesh, params)
    timings["segmentation_s"] = time.perf_counter() - t0

    plates, labels = _plate_records(mesh, segmentation.labels)
    domain = np.zeros(mesh.num_cells, dtype=np.uint8)
    domain[features.coastal] = 1
    domain[features.inland] = 2

    metrics: dict[str, object] = {
        "plate_count": len(plates),
        "stop_k": segmentation.stop_k,
        "boundary_cells": int(segmentation.boundary.sum()),
        "boundary_fraction": float(segmentation.boundary.mean()),
        "land_fraction": float(land_area_fraction(metric.land)),
        "ocean_depth_std_m": ocean_std,
    }
    metrics.update(segmentation.stats)
    timings["total_s"] = time.perf_counter() - started

    return PlateInferenceResult(
        labels=labels,
        plate_ids=[p.id for p in plates],
        plates=plates,
        boundary_field=field.astype(np.float32, copy=False),
        boundary=segmentation.boundary,
        domain=domain,
        mesh=mesh,
        grid_index=grid_index,
        grid_size=(grid_index.shape[0], grid_index.shape[1]),
        params=params,
        source=_source_info(filename=filename, data=data, metric=metric, mapping=mapping),
        variant=variant,
        metrics=metrics,
        timings_s=timings,
        warnings=warnings,
    )
