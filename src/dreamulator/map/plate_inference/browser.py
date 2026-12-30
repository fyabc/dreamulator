"""File exchange with the geology worker. All computations use the CLI service."""

from __future__ import annotations

import json
from dataclasses import asdict
from typing import TYPE_CHECKING
from zipfile import ZIP_DEFLATED, ZipFile

import numpy as np

from ..importer import import_heightmap_metres
from ..models import ElevationMapping
from .artifacts import write_artifacts
from .mesh import _column_mesh
from .models import load_manifest
from .service import FEATURE_SIZE, adjust_partition, infer_plates_from_heightmap, select_ocean_model

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from .types import PlateInferenceResult


class PlateTrial:
    """One worker per trial. Only transfer the small display buffers to the UI."""

    def __init__(self, folder: Path, mapping_json: str, mode: str) -> None:
        self.folder = folder
        self.mapping = ElevationMapping.model_validate_json(mapping_json)
        self.data = (folder / "elevation.png").read_bytes()
        self.metric = import_heightmap_metres(
            self.data,
            self.mapping,
            filename="elevation.png",
            target_width=FEATURE_SIZE[0],
            target_height=FEATURE_SIZE[1],
        )
        if not self.metric.land.any() or np.ptp(self.metric.metres[self.metric.land]) == 0:
            raise ValueError("insufficient land relief")
        self.variant, _ = select_ocean_model(self.metric, mode)
        self.result: PlateInferenceResult
        self.automatic: PlateInferenceResult

    def model_file(self) -> str:
        variants = load_manifest()["variants"]
        return str(variants[self.variant]["file"])  # type: ignore[index]

    def run(self, progress: Callable[[str], None]) -> str:
        geometry = self.folder / "geometry"
        if geometry.exists():
            from dreamulator.map.cube_grid import SIMULATION_GRID
            from dreamulator.world_creation import MAX_TRIAL_CELLS

            from .mesh import generate_plate_mesh

            spec = json.loads(geometry.read_bytes())
            size = spec["face_size"]
            if (
                type(size) is not int
                or size < 2
                or size % 2
                or 6 * size**2 > MAX_TRIAL_CELLS
                or spec["id"] != f"{SIMULATION_GRID}:{size}"
                or spec["num_cells"] != 6 * size**2
            ):
                raise ValueError("Invalid plate simulation grid")
            mesh = generate_plate_mesh(spec["num_cells"], radius_km=spec["radius_km"])
        else:
            offsets = (self.folder / "offsets").read_bytes()
            mesh = _column_mesh(
                {
                    "num_cells": len(offsets) // 4 - 1,
                    "columns": {
                        name: {"t": "d", "data": (self.folder / name).read_bytes()}
                        for name in ("x", "y", "z", "lon", "lat", "area_km2")
                    },
                    "neighbors": {"off": offsets, "idx": (self.folder / "neighbors").read_bytes()},
                }
            )
        self.automatic = infer_plates_from_heightmap(
            self.data,
            filename="elevation.png",
            mapping=self.mapping,
            mesh=mesh,
            ocean_mode=self.variant,
            progress=progress,
            prepared=self.metric,
            keep_history=True,
        )
        del self.metric, self.data
        self.result = self.automatic
        self.result.grid_index[::2, ::2].astype("<u4").tofile(self.folder / "grid")
        self.result.boundary_field.tofile(self.folder / "field")
        return self.describe()

    def preview(self, regions: int) -> None:
        history = self.automatic.history
        assert history is not None
        history.preview(regions).astype("<u2").tofile(self.folder / "preview")

    def adjust(self, regions: int) -> str:
        history = self.automatic.history
        assert history is not None
        self.result = (
            self.automatic
            if regions == history.automatic
            else adjust_partition(self.automatic, regions)
        )
        return self.describe()

    def describe(self) -> str:
        result = self.result
        history = result.history
        assert history is not None
        result.labels.astype("<u2").tofile(self.folder / "labels")
        result.boundary.astype("u1").tofile(self.folder / "boundary")
        return json.dumps(
            {
                "automatic": history.automatic,
                "minimum": history.minimum,
                "maximum": history.seed_count,
                "regions": result.metrics["stop_k"],
                "variant": result.variant,
                "plates": [asdict(p) for p in result.plates],
                "timings": result.timings_s,
            },
            allow_nan=False,
        )

    def export(self) -> None:
        files = write_artifacts(self.result, self.folder / "maps")
        with ZipFile(self.folder / "plates.zip", "w", ZIP_DEFLATED) as archive:
            for path in files:
                archive.write(path, path.name)
