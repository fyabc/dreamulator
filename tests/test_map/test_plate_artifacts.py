"""Artifact writers for plate inference."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

import numpy as np
from PIL import Image

if TYPE_CHECKING:
    from pathlib import Path

from dreamulator.map.plate_inference.artifacts import write_artifacts
from dreamulator.map.plate_inference.mesh import (
    boundary_mask,
    build_raster_grid,
    generate_plate_mesh,
)
from dreamulator.map.plate_inference.types import (
    PlateInferenceResult,
    PlateRecord,
    SegmentationParams,
    SourceInfo,
)


def _result() -> PlateInferenceResult:
    mesh = generate_plate_mesh(64, lloyd_iterations=1)
    labels = (mesh.lon > 0.0).astype(np.int32)
    grid = build_raster_grid(mesh, 32, 16)
    plates = [
        PlateRecord("P01", 0, 32, 1.0, 0.5, -90.0, 0.0, 10.0, "#ff0000"),
        PlateRecord("P02", 1, 32, 1.0, 0.5, 90.0, 0.0, 10.0, "#00ff00"),
    ]
    return PlateInferenceResult(
        labels=labels,
        plate_ids=["P01", "P02"],
        plates=plates,
        boundary_field=np.where(labels == 1, 0.8, 0.2).astype(np.float32),
        boundary=boundary_mask(mesh, labels),
        domain=np.where(labels == 1, 1, 0).astype(np.uint8),
        mesh=mesh,
        grid_index=grid,
        grid_size=(16, 32),
        params=SegmentationParams(init_regions=8),
        source=SourceInfo(
            filename="demo.png",
            sha256="0" * 64,
            source_format="png-16bit",
            source_size=(64, 32),
            output_size=(32, 16),
            mapping={"mode": "range"},
            land_fraction=0.5,
            seafloor_assumed=False,
        ),
        variant="full",
        metrics={"plate_count": 2},
        timings_s={"total_s": 1.0},
        warnings=[],
    )


def test_write_artifacts(tmp_path: Path) -> None:
    result = _result()
    catalog = tmp_path / "plates.json"
    catalog.write_text("[]", encoding="utf-8")
    written = write_artifacts(result, tmp_path, geojson=True)
    assert catalog.read_text(encoding="utf-8") == "[]"
    names = {p.name for p in written}
    assert {
        "plates.png",
        "plate-ids.png",
        "plate-boundaries.png",
        "boundary-field.png",
        "plate-candidates.json",
        "run.json",
        "plate-boundaries.geojson",
    } <= names
    assert Image.open(tmp_path / "plates.png").size == (32, 16)
    assert Image.open(tmp_path / "plate-ids.png").mode == "I;16"
    assert Image.open(tmp_path / "boundary-field.png").mode == "I;16"
    plates = json.loads((tmp_path / "plate-candidates.json").read_text(encoding="utf-8"))
    assert plates["schema"] == "dreamulator.plates.v1"
    assert len(plates["plates"]) == 2
    run = json.loads((tmp_path / "run.json").read_text(encoding="utf-8"))
    assert run["variant"] == "full"
    geo = json.loads((tmp_path / "plate-boundaries.geojson").read_text(encoding="utf-8"))
    assert geo["type"] == "FeatureCollection"
    assert geo["features"]
