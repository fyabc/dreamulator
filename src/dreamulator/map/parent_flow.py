"""Sample a fixed chart of stochastic TD detail conditioned on the routed cube parent."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.utils.resources import worker_budget

from . import parent_flow_worker
from .cube_grid import interpolate, inverse
from .cube_refinement import CubeTerrain, td_coordinates
from .native_td import TDField
from .refinement_grid import _array_sha256, _sample_bilinear
from .refinement_tiers import get_tier

if TYPE_CHECKING:
    from collections.abc import Iterable, Iterator, Sequence

    from .cube_grid import Tile
    from .refinement_grid import RefinementChartSpec
    from .terrain_pyramid import TerrainPyramid

STRIDE = 768
MARGIN = 256
SIDE = STRIDE + 2 * MARGIN
FEATHER = 64
Block = tuple[str, int, int]


def pixels(
    chart: RefinementChartSpec, lat: np.ndarray, lon: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    pitch = get_tier("90m").pixels_per_cell
    rows, cols = chart.latlon_to_cell(lat, lon)
    return (rows + 0.5) * pitch - 0.5, (cols + 0.5) * pitch - 0.5


def blocks(
    chart: RefinementChartSpec, rows: np.ndarray, cols: np.ndarray
) -> Iterator[tuple[Block, np.ndarray]]:
    def origins(axis: np.ndarray) -> range:
        first = int(np.floor((axis.min() - FEATHER) / STRIDE))
        last = int(np.floor((axis.max() + FEATHER) / STRIDE))
        return range(first * STRIDE, (last + 1) * STRIDE, STRIDE)

    def ramp(axis: np.ndarray) -> np.ndarray:
        distance = np.minimum(axis, STRIDE - axis)
        return np.asarray(np.clip((distance + FEATHER) / (2 * FEATHER), 0, 1))

    for top in origins(rows):
        for left in origins(cols):
            weight = ramp(rows - top) * ramp(cols - left)
            if weight.any():
                yield (chart.chart_id, top - MARGIN, left - MARGIN), weight


def project(spline: CubeTerrain, chart: RefinementChartSpec, top: int, left: int) -> np.ndarray:
    """Project the conserved spline, including stencils on both sides of a cube face edge."""
    pitch = get_tier("90m").pixels_per_cell
    axis = np.arange(SIDE) + 0.5
    lat, lon = chart.cell_to_latlon((axis + top) / pitch - 0.5, (axis + left) / pitch - 0.5)
    horizontal = np.radians(lon)
    size = spline.grid.level(3).size
    result = np.empty((SIDE, SIDE), dtype=np.float32)
    for start in range(0, SIDE, 128):
        vertical = np.radians(lat[start : start + 128, None])
        vectors = np.stack(
            np.broadcast_arrays(
                np.cos(vertical) * np.cos(horizontal),
                np.cos(vertical) * np.sin(horizontal),
                np.sin(vertical),
            ),
            axis=-1,
        )
        faces, coords = inverse(vectors)
        result[start : start + 128] = interpolate(
            faces, coords, size, lambda ids: spline.sample(3, ids)
        )
    return result


class ParentField(TDField):
    GENERATOR = "native-td-parent-flow-v1"

    def __init__(
        self, store: TerrainPyramid, tier: str, checkout: Path | None, directory: Path
    ) -> None:
        super().__init__(store, tier, checkout, directory)
        self.identity.update(
            generator=self.GENERATOR,
            flow_sha256=parent_flow_worker.FLOW_HASH,
            encoder_revision=parent_flow_worker.ENCODER_REVISION,
            decoder_sha256=parent_flow_worker.DECODER_HASH,
            steps=parent_flow_worker.STEPS,
        )
        self.images: dict[Block, np.ndarray] = {}
        self.sources: dict[Block, str] = {}

    def prepare(self, terrain: CubeTerrain, tiles: list[Tile]) -> None:
        """One batched worker invocation for all unpinned cores and transitions."""
        self.images.clear()
        self.sources.clear()
        self.conditioning.clear()
        needed: set[Block] = set()
        for tile in tiles:
            lat, lon = td_coordinates(terrain.grid, tile)
            for name, weight in self.belt_weights(lat, lon).items():
                chart = self.grid.chart(name)
                mask = weight > 0
                if chart.kind == "belt" and mask.any():
                    coords = pixels(chart, lat[mask], lon[mask])
                    needed.update(key for key, _ in blocks(chart, *coords))
        if not needed:
            return
        worker_budget(3 * 2**30 + 8 * len(needed) * SIDE**2, cap=1, memory_fraction=0.5)
        keys = sorted(needed)
        terrain.store.release_root_pages()
        with TemporaryDirectory(dir=self.directory) as temporary:
            folder = Path(temporary)

            def project_blocks() -> Iterator[tuple[int, int]]:
                spline = terrain.spline_context()
                for index, (name, top, left) in enumerate(keys):
                    source = project(spline, self.grid.chart(name), top, left)
                    self.sources[name, top, left] = _array_sha256(source)
                    np.save(folder / f"source-{index}.npy", source)
                    yield top, left

            run_worker(self.checkout, folder, self.identity, project_blocks())
            for index, key in enumerate(keys):
                result = np.load(folder / f"result-{index}.npy", allow_pickle=False)
                if result.shape != (SIDE, SIDE) or not np.isfinite(result).all():
                    raise ValueError("Invalid parent TD block")
                self.images[key] = result

    def _sample_belt(
        self, chart: RefinementChartSpec, lat: np.ndarray, lon: np.ndarray
    ) -> tuple[np.ndarray, int]:
        rows, cols = pixels(chart, lat, lon)
        result = np.zeros(np.broadcast(rows, cols).shape)
        sources = {}
        for key, weight in blocks(chart, rows, cols):
            _, top, left = key
            if key not in self.images:
                raise ValueError("Missing parent TD support block")
            result += weight * _sample_bilinear(
                self.images[key], rows - top, cols - left, wrap_x=False
            )
            sources[f"{top},{left}"] = self.sources[key]
        self.conditioning[chart.chart_id] = sources
        return result.astype(np.float32), len(sources)


def run_worker(
    checkout: Path | None, folder: Path, recipe: dict[str, Any], origins: Iterable[Sequence[int]]
) -> None:
    from dreamulator.media.terrain_refine import TdUnavailableError, _td_python, td_checkout

    (folder / "jobs.json").write_text(json.dumps({"recipe": recipe}), encoding="utf-8")
    try:
        repo = checkout.resolve() if checkout else td_checkout().path
        with subprocess.Popen(
            [
                str(_td_python(repo)),
                "-c",
                'import runpy,sys;sys.argv.pop(0);runpy.run_path(sys.argv[0],run_name="__main__")',
                str(Path(parent_flow_worker.__file__).resolve()),
                str(folder.resolve()),
            ],
            cwd=repo,
            stdin=subprocess.PIPE,
            encoding="utf-8",
            stdout=subprocess.DEVNULL,
        ) as worker:
            assert worker.stdin is not None
            with worker.stdin:
                for origin in origins:
                    print(json.dumps(origin), file=worker.stdin, flush=True)
            if worker.wait():
                raise subprocess.CalledProcessError(worker.returncode, worker.args)
    except (subprocess.CalledProcessError, TdUnavailableError, OSError) as error:
        raise ValueError(
            "90m parent TD failed; check the TD environment, autoencoder and model weights"
        ) from error
