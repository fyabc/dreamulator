"""Write plate-inference artifacts (PNG, JSON, optional GeoJSON)."""

from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np
from PIL import Image

from dreamulator.map.export import save_rgba_png

from .models import load_manifest

if TYPE_CHECKING:
    from .types import PlateInferenceResult


def _u16(values: np.ndarray) -> np.ndarray:
    return np.clip(np.rint(values * 65535.0), 0, 65535).astype(np.uint16)


def _write_u16(path: Path, values: np.ndarray) -> None:
    Image.fromarray(np.asarray(values, dtype=np.uint16)).save(path)


def _plate_rgba(result: PlateInferenceResult) -> np.ndarray:
    colors = np.zeros((result.mesh.num_cells, 4), dtype=np.uint8)
    for plate in result.plates:
        rgb = plate.color.lstrip("#")
        colors[result.labels == plate.index] = [
            int(rgb[0:2], 16),
            int(rgb[2:4], 16),
            int(rgb[4:6], 16),
            255,
        ]
    colors[result.domain == 0, 3] = 170
    colors[result.boundary] = [18, 18, 18, 255]
    return np.asarray(colors[result.grid_index])


def _geo_features(result: PlateInferenceResult) -> list[dict[str, object]]:
    grouped: dict[tuple[int, int], list[list[list[float]]]] = defaultdict(list)
    for i in range(result.mesh.num_cells):
        for nb in result.mesh.neighbors[result.mesh.offsets[i] : result.mesh.offsets[i + 1]]:
            j = int(nb)
            if i >= j:
                continue
            a, b = int(result.labels[i]), int(result.labels[j])
            if a == b:
                continue
            lon_i, lon_j = float(result.mesh.lon[i]), float(result.mesh.lon[j])
            if abs(lon_j - lon_i) > 180.0:
                continue
            key = (a, b) if a < b else (b, a)
            grouped[key].append(
                [
                    [lon_i, float(result.mesh.lat[i])],
                    [lon_j, float(result.mesh.lat[j])],
                ]
            )
    features: list[dict[str, object]] = []
    for (a, b), lines in sorted(grouped.items()):
        features.append(
            {
                "type": "Feature",
                "properties": {"plate_a": f"P{a + 1:02d}", "plate_b": f"P{b + 1:02d}"},
                "geometry": {"type": "MultiLineString", "coordinates": lines},
            }
        )
    return features


def write_artifacts(
    result: PlateInferenceResult,
    out_dir: Path,
    *,
    geojson: bool = False,
) -> list[Path]:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    height, width = result.grid_size
    grid = result.grid_index
    written: list[Path] = []

    plate_ids = out_dir / "plate-ids.png"
    _write_u16(plate_ids, (result.labels[grid] + 1).astype(np.uint16))
    written.append(plate_ids)

    field = out_dir / "boundary-field.png"
    _write_u16(field, _u16(result.boundary_field[grid]))
    written.append(field)

    plates_png = out_dir / "plates.png"
    save_rgba_png(_plate_rgba(result), plates_png)
    written.append(plates_png)

    boundaries = np.zeros((height, width, 4), dtype=np.uint8)
    boundary_cells = result.boundary[grid]
    boundaries[boundary_cells] = [12, 12, 12, 255]
    boundaries_png = out_dir / "plate-boundaries.png"
    save_rgba_png(boundaries, boundaries_png)
    written.append(boundaries_png)

    manifest = load_manifest()
    variant_info = manifest["variants"][result.variant]  # type: ignore[index]
    plates_json = {
        "schema": "dreamulator.plates.v1",
        "plate_count": len(result.plates),
        "plates": [
            {
                "id": p.id,
                "index": p.index,
                "cell_count": p.cell_count,
                "area_km2": p.area_km2,
                "area_share": p.area_share,
                "centroid_lon": p.centroid_lon,
                "centroid_lat": p.centroid_lat,
                "boundary_length_km": p.boundary_length_km,
                "color": p.color,
            }
            for p in result.plates
        ],
    }
    plates_path = out_dir / "plate-candidates.json"
    plates_path.write_text(json.dumps(plates_json, ensure_ascii=False, indent=2), encoding="utf-8")
    written.append(plates_path)

    run_json = {
        "schema": "plate-inference-run/v1",
        "source": {
            "filename": result.source.filename,
            "sha256": result.source.sha256,
            "format": result.source.source_format,
            "source_size": list(result.source.source_size),
            "output_size": list(result.source.output_size),
            "mapping": result.source.mapping,
            "land_fraction": result.source.land_fraction,
            "seafloor_assumed": result.source.seafloor_assumed,
        },
        "variant": result.variant,
        "model": {
            "variant": result.variant,
            "file": variant_info["file"],
            "sha256": variant_info["sha256"],
        },
        "mesh": {
            "cells": result.mesh.num_cells,
            "grid_id": result.mesh.grid_id,
            "face_size": result.mesh.face_size,
            "radius_km": result.mesh.radius_km,
            "source": result.mesh.source,
            "fingerprint": result.mesh.fingerprint,
        },
        "params": {
            "init_regions": result.params.init_regions,
            "barrier_threshold": result.params.barrier_threshold,
            "stop_confidence": result.params.stop_confidence,
            "max_plate_share": result.params.max_plate_share,
            "high_confidence": result.params.high_confidence,
            "high_confidence_fraction": result.params.high_confidence_fraction,
            "smooth_passes": result.params.smooth_passes,
        },
        "metrics": result.metrics,
        "timings_s": result.timings_s,
        "warnings": result.warnings,
        "artifacts": [p.name for p in written] + (["plate-boundaries.geojson"] if geojson else []),
    }
    run_path = out_dir / "run.json"
    run_path.write_text(json.dumps(run_json, ensure_ascii=False, indent=2), encoding="utf-8")
    written.append(run_path)

    if geojson:
        geo = {
            "type": "FeatureCollection",
            "features": _geo_features(result),
        }
        geo_path = out_dir / "plate-boundaries.geojson"
        geo_path.write_text(json.dumps(geo, ensure_ascii=False), encoding="utf-8")
        written.append(geo_path)
    return written
